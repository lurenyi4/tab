/**
 * Dual-Source Context Window Telemetry & Deterministic Model-Limit Fallback.
 *
 * Invariants:
 * - NEVER fabricates `usedTokens` from heuristics or character counts.
 * - Host-reported `maxTokens` always has highest precedence, followed by
 *   transcript-reported `maxTokens`, followed by the deterministic model-limit
 *   lookup table ONLY when `usedTokens` is already known.
 * - Reconciles post-branch `usedTokens` / `maxTokens` from `BranchPredictionResponse`
 *   (`response.contextWindow` or real `response.cacheMetrics` prompt tokens) when
 *   pre-branch transcript flush lagged.
 */

import type { BranchPredictionResponse } from "../adapters/types.ts";

export type ContextWindowMaxTokensSource =
  | "host"
  | "transcript"
  | "response"
  | "nominal_fallback";

export interface ContextWindowUsage {
  usedTokens?: number;
  maxTokens?: number;
  /** Origin of `maxTokens` so callers can distinguish measured limits from nominal fallbacks. */
  maxTokensSource?: ContextWindowMaxTokensSource;
  /** True when `maxTokens` came from the nominal model-family lookup table rather than host/transcript telemetry. */
  maxTokensNominal?: boolean;
}

function isPositiveFinite(n: unknown): n is number {
  return typeof n === "number" && Number.isFinite(n) && n > 0;
}

function isNonNegativeFinite(n: unknown): n is number {
  return typeof n === "number" && Number.isFinite(n) && n >= 0;
}

/**
 * Deterministic context window limit lookup table for well-known model families.
 * Used ONLY as a fallback for `maxTokens` when `usedTokens` is known and the
 * host / transcript omitted `maxTokens`.
 */
export function lookupModelContextLimit(model?: string | null): number | undefined {
  if (!model || typeof model !== "string") return undefined;
  const m = model.trim().toLowerCase();
  if (!m) return undefined;

  // Gemini 1.5 / 2.0 / 2.5 / 3.x models (1M context window)
  if (/(?:^|[/:_-])gemini[-._]?(?:1\.5|2(?:\.\d+)?|3(?:\.\d+)?)/.test(m)) {
    return 1_000_000;
  }

  // Claude 3 / 3.5 / 3.7 / 4 / Opus / Sonnet / Haiku (200k default; 1M if explicitly suffixed [1m])
  if (/claude/.test(m)) {
    if (/\[1m\]|1m\b/.test(m)) {
      return 1_000_000;
    }
    return 200_000;
  }

  // OpenAI GPT-4.1 family (1,047,576 context window)
  if (/gpt-4\.1/.test(m)) {
    return 1_047_576;
  }

  // OpenAI GPT-5 / Codex / o3 / o4 / o1 families
  if (/(?:^|[/:_-])(?:gpt-5|codex|o3|o4|o1)\b/.test(m)) {
    if (/codex|gpt-5/.test(m)) {
      return 272_000;
    }
    return 200_000;
  }

  // OpenAI GPT-4o / GPT-4-turbo
  if (/gpt-4o|gpt-4-turbo/.test(m)) {
    return 128_000;
  }

  return undefined;
}

function isNominalMaxTokens(window?: ContextWindowUsage | null): boolean {
  return window?.maxTokensNominal === true || window?.maxTokensSource === "nominal_fallback";
}

/**
 * Merge host hook `contextWindow` and transcript `contextWindow`, applying the
 * deterministic model-limit fallback for `maxTokens` ONLY when `usedTokens` is
 * known and neither host nor transcript supplied `maxTokens`.
 */
export function mergeContextWindow(
  hostWindow?: ContextWindowUsage | null,
  transcriptWindow?: ContextWindowUsage | null,
  model?: string | null,
): ContextWindowUsage | undefined {
  const usedTokens = isNonNegativeFinite(hostWindow?.usedTokens)
    ? hostWindow.usedTokens
    : isNonNegativeFinite(transcriptWindow?.usedTokens)
      ? transcriptWindow.usedTokens
      : undefined;

  let maxTokens: number | undefined;
  let maxTokensSource: ContextWindowMaxTokensSource | undefined;
  let maxTokensNominal: boolean | undefined;

  const hostHasMax = isPositiveFinite(hostWindow?.maxTokens);
  const hostNominal = isNominalMaxTokens(hostWindow);
  const transcriptHasMax = isPositiveFinite(transcriptWindow?.maxTokens);
  const transcriptNominal = isNominalMaxTokens(transcriptWindow);

  // Real measured limits (host > transcript) ALWAYS outrank nominal fallbacks.
  if (hostHasMax && !hostNominal) {
    maxTokens = hostWindow!.maxTokens;
    maxTokensSource = hostWindow!.maxTokensSource ?? "host";
    maxTokensNominal = false;
  } else if (transcriptHasMax && !transcriptNominal) {
    maxTokens = transcriptWindow!.maxTokens;
    maxTokensSource = transcriptWindow!.maxTokensSource ?? "transcript";
    maxTokensNominal = false;
  } else if (hostHasMax) {
    maxTokens = hostWindow!.maxTokens;
    maxTokensSource = hostWindow!.maxTokensSource ?? "nominal_fallback";
    maxTokensNominal = true;
  } else if (transcriptHasMax) {
    maxTokens = transcriptWindow!.maxTokens;
    maxTokensSource = transcriptWindow!.maxTokensSource ?? "nominal_fallback";
    maxTokensNominal = true;
  } else if (usedTokens !== undefined) {
    const fallbackLimit = lookupModelContextLimit(model);
    if (fallbackLimit !== undefined) {
      maxTokens = fallbackLimit;
      maxTokensSource = "nominal_fallback";
      maxTokensNominal = true;
    }
  }

  if (usedTokens === undefined && maxTokens === undefined) {
    return undefined;
  }

  return {
    ...(usedTokens !== undefined ? { usedTokens } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(maxTokensSource !== undefined ? { maxTokensSource } : {}),
    ...(maxTokensNominal !== undefined ? { maxTokensNominal } : {}),
  };
}

/**
 * Reconcile context window usage after `adapter.runBranchPrediction()` finishes,
 * filling in `usedTokens` (or `maxTokens`) from ACP `usage_update` or verified
 * `cacheMetrics` prompt token counts when pre-branch usage was unavailable.
 */
export function reconcilePostBranchContextWindow(
  preBranchWindow: ContextWindowUsage | undefined,
  response: Pick<BranchPredictionResponse, "contextWindow" | "cacheMetrics" | "model">,
  fallbackModel?: string | null,
): ContextWindowUsage | undefined {
  const effectiveModel = response.model ?? fallbackModel;

  // Prefer explicit protocol contextWindow (e.g., ACP `usage_update` used/size)
  const respWin: ContextWindowUsage | undefined = response.contextWindow;
  let usedTokens = isNonNegativeFinite(preBranchWindow?.usedTokens)
    ? preBranchWindow.usedTokens
    : isNonNegativeFinite(respWin?.usedTokens)
      ? respWin.usedTokens
      : undefined;

  // If pre-branch AND response.contextWindow both lack usedTokens, fall back to
  // real prompt token counters from `response.cacheMetrics` (never fabricated).
  if (usedTokens === undefined && response.cacheMetrics) {
    const cm = response.cacheMetrics;
    const hasVerifiedCounters =
      cm.status === "verified_hit" || cm.status === "verified_miss";
    if (hasVerifiedCounters) {
      const uncached = isNonNegativeFinite(cm.inputTokens) ? cm.inputTokens : 0;
      const cached = isNonNegativeFinite(cm.cachedInputTokens) ? cm.cachedInputTokens : 0;
      const created = isNonNegativeFinite(cm.cacheCreationInputTokens)
        ? cm.cacheCreationInputTokens
        : 0;
      const totalPromptTokens = uncached + cached + created;
      if (totalPromptTokens > 0) {
        usedTokens = totalPromptTokens;
      }
    }
  }

  // Real measured maxTokens (pre-branch host/transcript > response) ALWAYS outrank
  // nominal_fallback (`maxTokensNominal: true`), followed by nominal fallback.
  let maxTokens: number | undefined;
  let maxTokensSource: ContextWindowMaxTokensSource | undefined;
  let maxTokensNominal: boolean | undefined;

  const preHasMax = isPositiveFinite(preBranchWindow?.maxTokens);
  const preNominal = isNominalMaxTokens(preBranchWindow);
  const respHasMax = isPositiveFinite(respWin?.maxTokens);
  const respNominal = isNominalMaxTokens(respWin);

  if (preHasMax && !preNominal) {
    maxTokens = preBranchWindow!.maxTokens;
    maxTokensSource = preBranchWindow!.maxTokensSource ?? "host";
    maxTokensNominal = false;
  } else if (respHasMax && !respNominal) {
    maxTokens = respWin!.maxTokens;
    maxTokensSource = respWin!.maxTokensSource ?? "response";
    maxTokensNominal = false;
  } else if (preHasMax) {
    maxTokens = preBranchWindow!.maxTokens;
    maxTokensSource = preBranchWindow!.maxTokensSource ?? "nominal_fallback";
    maxTokensNominal = true;
  } else if (respHasMax) {
    maxTokens = respWin!.maxTokens;
    maxTokensSource = respWin!.maxTokensSource ?? "nominal_fallback";
    maxTokensNominal = true;
  } else if (usedTokens !== undefined) {
    const fallbackLimit = lookupModelContextLimit(effectiveModel);
    if (fallbackLimit !== undefined) {
      maxTokens = fallbackLimit;
      maxTokensSource = "nominal_fallback";
      maxTokensNominal = true;
    }
  }

  if (usedTokens === undefined && maxTokens === undefined) {
    return undefined;
  }

  return {
    ...(usedTokens !== undefined ? { usedTokens } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(maxTokensSource !== undefined ? { maxTokensSource } : {}),
    ...(maxTokensNominal !== undefined ? { maxTokensNominal } : {}),
  };
}
