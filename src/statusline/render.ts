/**
 * Statusline view-model resolution, ANSI/control-char sanitization, CJK-aware
 * width truncation, platform paste hint formatting, and terminal rendering.
 */

import type { ClipboardWriteStatus } from "../core/index.ts";
import { getStatuslineWord } from "../ux/status-words.ts";
import {
  ansiWrap,
  displayWidth,
  formatFreshnessAge,
  formatHonestNonClipboardBadge,
  formatPercent,
  getPasteShortcut,
  sanitizeStatuslineText,
  truncateToDisplayWidth,
} from "./format.ts";
import type { ParsedHostStatuslinePayload } from "./parser.ts";
import type { ActiveClipboardOwnership, StatuslinePredictionSnapshot } from "./state.ts";

export {
  displayWidth,
  formatFreshnessAge,
  getPasteShortcut,
  sanitizeStatuslineText,
  truncateToDisplayWidth,
};

export const DEFAULT_STATUSLINE_TTL_MS = 15 * 60 * 1000;
export const DEFAULT_STATUSLINE_WIDTH = 120;

export type StatuslinePredictionState =
  | "clipboard_ready"
  | "queued"
  | "clipboard_failed"
  | "clipboard_disabled"
  | "stale"
  | "human_required"
  | "abstained"
  | "v2_injected"
  | "idle";

export type KvCacheSource = "host" | "tab" | "none";

export interface StatuslineViewModel {
  model: string | null;
  contextUsedPercentage: number | null;
  costUsd: number | null;
  kvCacheHitRate: number | null;
  kvCacheSource: KvCacheSource;
  /** Concise truthful freshness age label (e.g., "12s", "2m") when a real timestamp exists; null otherwise. */
  kvCacheAgeLabel: string | null;
  hostKvCacheHitRate: number | null;
  tabKvCacheHitRate: number | null;
  state: StatuslinePredictionState;
  predictionPreview: string | null;
  clipboardReady: boolean;
  clipboardStatus: ClipboardWriteStatus | null;
  pasteShortcut: string;
  pasteHint: string | null;
  statusBadge: string;
  /** Plain-language summary (`end` copy) sourced from centralized `STATUS_WORDS`. */
  statusSummary: string;
  stale: boolean;
  ageMs: number | null;
}

export interface ResolveStatuslineViewModelOptions {
  host: ParsedHostStatuslinePayload | null;
  snapshot: StatuslinePredictionSnapshot | null;
  /** Global active clipboard owner from `statusline.json`; when provided, gates `clipboardReady`. */
  activeClipboard?: ActiveClipboardOwnership | null;
  /** Optional non-blocking live OS ownership verification result (`false` downgrades to queued). */
  clipboardOwnershipLive?: boolean | null;
  platform?: NodeJS.Platform;
  nowMs?: number;
  staleTtlMs?: number;
}

export interface RenderStatuslineOptions {
  width?: number;
  color?: boolean;
}

/**
 * Merge host stdin telemetry and local `tab-intent` prediction snapshot into
 * a truthful, strictly non-fabricated `StatuslineViewModel`.
 */
export function resolveStatuslineViewModel(
  options: ResolveStatuslineViewModelOptions,
): StatuslineViewModel {
  const { host, snapshot } = options;
  const platform = options.platform ?? process.platform;
  const nowMs = options.nowMs ?? Date.now();
  const staleTtlMs = options.staleTtlMs ?? DEFAULT_STATUSLINE_TTL_MS;
  const pasteShortcut = getPasteShortcut(platform);

  const model =
    sanitizeStatuslineText(host?.modelDisplayName ?? host?.modelId ?? snapshot?.model ?? "") ||
    null;

  const contextUsedPercentage =
    host?.contextUsedPercentage !== undefined && Number.isFinite(host.contextUsedPercentage)
      ? Math.max(0, Math.min(100, Math.round(host.contextUsedPercentage)))
      : null;

  const costUsd =
    host?.costUsd !== undefined && Number.isFinite(host.costUsd) ? host.costUsd : null;

  const hostKvCacheHitRate =
    host?.cache?.hitRate !== undefined &&
    host.cache.hitRate !== null &&
    Number.isFinite(host.cache.hitRate)
      ? host.cache.hitRate
      : null;

  const tabKvCacheHitRate =
    snapshot &&
    (snapshot.cacheMetrics.status === "verified_hit" ||
      snapshot.cacheMetrics.status === "verified_miss") &&
    snapshot.cacheMetrics.hitRate !== null &&
    Number.isFinite(snapshot.cacheMetrics.hitRate)
      ? snapshot.cacheMetrics.hitRate
      : null;

  const kvCacheHitRate = hostKvCacheHitRate ?? tabKvCacheHitRate;
  const kvCacheSource: KvCacheSource =
    hostKvCacheHitRate !== null ? "host" : tabKvCacheHitRate !== null ? "tab" : "none";

  if (!snapshot) {
    const idleWord = getStatuslineWord("idle");
    return {
      model,
      contextUsedPercentage,
      costUsd,
      kvCacheHitRate,
      kvCacheSource,
      kvCacheAgeLabel: null,
      hostKvCacheHitRate,
      tabKvCacheHitRate,
      state: "idle",
      predictionPreview: null,
      clipboardReady: false,
      clipboardStatus: null,
      pasteShortcut,
      pasteHint: null,
      statusBadge: idleWord.pill,
      statusSummary: idleWord.end,
      stale: false,
      ageMs: null,
    };
  }

  const createdMs = Date.parse(snapshot.createdAt);
  const ageMs = Number.isFinite(createdMs) ? Math.max(0, nowMs - createdMs) : null;
  const expiredByTtl = staleTtlMs > 0 && ageMs !== null && ageMs > staleTtlMs;
  const isStale = snapshot.stale || snapshot.deliveryStatus === "stale" || expiredByTtl;
  const kvCacheAgeLabel =
    kvCacheHitRate !== null && ageMs !== null && !isStale ? formatFreshnessAge(ageMs) : null;

  if (isStale) {
    const staleWord = getStatuslineWord("stale");
    return {
      model,
      contextUsedPercentage,
      costUsd,
      kvCacheHitRate,
      kvCacheSource,
      kvCacheAgeLabel: null,
      hostKvCacheHitRate,
      tabKvCacheHitRate,
      state: "stale",
      predictionPreview: null,
      clipboardReady: false,
      clipboardStatus: snapshot.clipboard.status,
      pasteShortcut,
      pasteHint: null,
      statusBadge: staleWord.pill,
      statusSummary: staleWord.end,
      stale: true,
      ageMs,
    };
  }

  if (snapshot.decision === "HUMAN_REQUIRED") {
    const humanWord = getStatuslineWord("human_required");
    return {
      model,
      contextUsedPercentage,
      costUsd,
      kvCacheHitRate,
      kvCacheSource,
      kvCacheAgeLabel,
      hostKvCacheHitRate,
      tabKvCacheHitRate,
      state: "human_required",
      predictionPreview: null,
      clipboardReady: false,
      clipboardStatus: snapshot.clipboard.status,
      pasteShortcut,
      pasteHint: null,
      statusBadge: humanWord.pill,
      statusSummary: humanWord.end,
      stale: false,
      ageMs,
    };
  }

  if (snapshot.decision === "ABSTAIN" || !snapshot.suggestion) {
    const abstainedWord = getStatuslineWord("abstained");
    return {
      model,
      contextUsedPercentage,
      costUsd,
      kvCacheHitRate,
      kvCacheSource,
      kvCacheAgeLabel,
      hostKvCacheHitRate,
      tabKvCacheHitRate,
      state: "abstained",
      predictionPreview: null,
      clipboardReady: false,
      clipboardStatus: snapshot.clipboard.status,
      pasteShortcut,
      pasteHint: null,
      statusBadge: abstainedWord.pill,
      statusSummary: abstainedWord.end,
      stale: false,
      ageMs,
    };
  }

  const sanitizedPreview = sanitizeStatuslineText(snapshot.suggestion);
  if (!sanitizedPreview) {
    const abstainedWord = getStatuslineWord("abstained");
    return {
      model,
      contextUsedPercentage,
      costUsd,
      kvCacheHitRate,
      kvCacheSource,
      kvCacheAgeLabel,
      hostKvCacheHitRate,
      tabKvCacheHitRate,
      state: "abstained",
      predictionPreview: null,
      clipboardReady: false,
      clipboardStatus: snapshot.clipboard.status,
      pasteShortcut,
      pasteHint: null,
      statusBadge: abstainedWord.pill,
      statusSummary: abstainedWord.end,
      stale: false,
      ageMs,
    };
  }

  if (snapshot.deliveryStatus === "v2_injected") {
    const v2Word = getStatuslineWord("v2_injected");
    return {
      model,
      contextUsedPercentage,
      costUsd,
      kvCacheHitRate,
      kvCacheSource,
      kvCacheAgeLabel,
      hostKvCacheHitRate,
      tabKvCacheHitRate,
      state: "v2_injected",
      predictionPreview: sanitizedPreview,
      clipboardReady: false,
      clipboardStatus: snapshot.clipboard.status,
      pasteShortcut,
      pasteHint: null,
      statusBadge: v2Word.pill,
      statusSummary: v2Word.end,
      stale: false,
      ageMs,
    };
  }

  // Truthful clipboard readiness gate: ONLY true when actually written, fresh,
  // verified as the global active clipboard owner, and live ownership is explicitly confirmed.
  const snapshotClaimsWritten =
    snapshot.clipboard.written === true && snapshot.clipboard.status === "written";
  const matchesActiveClipboard =
    options.activeClipboard !== null &&
    options.activeClipboard !== undefined &&
    options.activeClipboard.predictionId === snapshot.predictionId;
  const ownershipConfirmedLive = options.clipboardOwnershipLive === true;
  const clipboardReady = snapshotClaimsWritten && matchesActiveClipboard && ownershipConfirmedLive;

  if (clipboardReady) {
    const readyWord = getStatuslineWord("clipboard_ready", { shortcut: pasteShortcut });
    return {
      model,
      contextUsedPercentage,
      costUsd,
      kvCacheHitRate,
      kvCacheSource,
      kvCacheAgeLabel,
      hostKvCacheHitRate,
      tabKvCacheHitRate,
      state: "clipboard_ready",
      predictionPreview: sanitizedPreview,
      clipboardReady: true,
      clipboardStatus: "written",
      pasteShortcut,
      pasteHint: readyWord.pill,
      statusBadge: readyWord.pill,
      statusSummary: readyWord.end,
      stale: false,
      ageMs,
    };
  }

  const effectiveClipboardStatus: ClipboardWriteStatus = snapshotClaimsWritten
    ? "skipped_user_owns_clipboard"
    : snapshot.clipboard.status;

  const nonClipState: StatuslinePredictionState =
    effectiveClipboardStatus === "failed"
      ? "clipboard_failed"
      : effectiveClipboardStatus === "skipped_disabled"
        ? "clipboard_disabled"
        : "queued";
  const nonClipWord = getStatuslineWord(nonClipState, {
    clipboardStatus: effectiveClipboardStatus,
  });

  return {
    model,
    contextUsedPercentage,
    costUsd,
    kvCacheHitRate,
    kvCacheSource,
    kvCacheAgeLabel,
    hostKvCacheHitRate,
    tabKvCacheHitRate,
    state: nonClipState,
    predictionPreview: sanitizedPreview,
    clipboardReady: false,
    clipboardStatus: effectiveClipboardStatus,
    pasteShortcut,
    pasteHint: null,
    statusBadge: formatHonestNonClipboardBadge(effectiveClipboardStatus),
    statusSummary: nonClipWord.end,
    stale: false,
    ageMs,
  };
}

/**
 * Render a `StatuslineViewModel` into a single crisp terminal line respecting
 * terminal column width (`options.width`) and optional ANSI color (`options.color`).
 */
export function renderStatuslineText(
  vm: StatuslineViewModel,
  options: RenderStatuslineOptions = {},
): string {
  const maxWidth =
    options.width !== undefined && Number.isFinite(options.width) && options.width > 0
      ? Math.floor(options.width)
      : DEFAULT_STATUSLINE_WIDTH;
  const color = options.color === true;
  const sep = " │ ";
  const sepWidth = displayWidth(sep);

  const secondarySegments: Array<{ plain: string; styled: string }> = [];
  if (vm.model) {
    secondarySegments.push({ plain: vm.model, styled: ansiWrap(vm.model, "1;36", color) });
  }
  if (vm.contextUsedPercentage !== null) {
    const label = `Ctx ${vm.contextUsedPercentage}%`;
    secondarySegments.push({ plain: label, styled: ansiWrap(label, "33", color) });
  }

  const kvBaseLabel =
    vm.kvCacheHitRate !== null
      ? `KV ${formatPercent(vm.kvCacheHitRate)}`
      : vm.model !== null || vm.predictionPreview !== null
        ? "KV n/a"
        : null;
  const kvFullLabel =
    kvBaseLabel && vm.kvCacheHitRate !== null && vm.kvCacheAgeLabel
      ? `${kvBaseLabel} (${vm.kvCacheAgeLabel})`
      : kvBaseLabel;
  const kvColor = vm.kvCacheHitRate !== null ? "32" : "90";
  const kvSegmentFull = kvFullLabel
    ? { plain: kvFullLabel, styled: ansiWrap(kvFullLabel, kvColor, color) }
    : null;
  const kvSegmentShort = kvBaseLabel
    ? { plain: kvBaseLabel, styled: ansiWrap(kvBaseLabel, kvColor, color) }
    : null;

  const metricSegments = kvSegmentFull
    ? [...secondarySegments, kvSegmentFull]
    : [...secondarySegments];

  const badgeColor =
    vm.clipboardReady
      ? "1;32"
      : vm.state === "clipboard_failed" || vm.state === "human_required"
        ? "33"
        : "90";
  const badgePlain = vm.statusBadge;
  const badgeStyled = ansiWrap(badgePlain, badgeColor, color);

  if (!vm.predictionPreview) {
    if (metricSegments.length === 0) {
      return ansiWrap(truncateToDisplayWidth("tab: idle (no predictions yet)", maxWidth), "90", color);
    }
    const plainLine = [...metricSegments.map((s) => s.plain), badgePlain].join(sep);
    if (displayWidth(plainLine) <= maxWidth) {
      return [...metricSegments.map((s) => s.styled), badgeStyled].join(sep);
    }
    // Drop secondary metrics first so KV cache hit % and status badge stay intact
    for (const kvSeg of [kvSegmentFull, kvSegmentShort]) {
      if (!kvSeg) continue;
      const kvOnlyPlain = `${kvSeg.plain}${sep}${badgePlain}`;
      if (displayWidth(kvOnlyPlain) <= maxWidth) {
        return `${kvSeg.styled}${sep}${badgeStyled}`;
      }
    }
    return truncateToDisplayWidth(plainLine, maxWidth);
  }

  const nextPrefix = 'Next: "';
  const nextSuffix = '"';
  const quoteOverhead = displayWidth(nextPrefix) + displayWidth(nextSuffix);

  // Tier 1: Full metrics (model, Ctx, KV + freshness) + Next preview + full badge
  const metricsWidth =
    metricSegments.reduce((sum, s) => sum + displayWidth(s.plain), 0) +
    (metricSegments.length > 0 ? metricSegments.length * sepWidth : 0);
  const fullBadgeWidth = displayWidth(badgePlain) + sepWidth;
  const fullPreviewBudget = maxWidth - (metricsWidth + fullBadgeWidth + quoteOverhead);
  if (fullPreviewBudget >= 8) {
    const truncatedPreview = truncateToDisplayWidth(vm.predictionPreview, fullPreviewBudget);
    const nextStyled = `${ansiWrap("Next:", "1", color)} "${truncatedPreview}"`;
    return [...metricSegments.map((s) => s.styled), nextStyled, badgeStyled].join(sep);
  }

  // Tier 2: Drop secondary metrics (model, Ctx), keeping KV(+age) + Next preview + full badge
  for (const kvSeg of [kvSegmentFull, kvSegmentShort]) {
    const kvParts = kvSeg ? [kvSeg] : [];
    const kvOverhead = kvSeg ? displayWidth(kvSeg.plain) + sepWidth : 0;
    const tier2Budget = maxWidth - (kvOverhead + fullBadgeWidth + quoteOverhead);
    if (tier2Budget >= 6) {
      const truncatedPreview = truncateToDisplayWidth(vm.predictionPreview, tier2Budget);
      const nextStyled = `${ansiWrap("Next:", "1", color)} "${truncatedPreview}"`;
      return [...kvParts.map((s) => s.styled), nextStyled, badgeStyled].join(sep);
    }
  }

  // Tier 3: Narrow terminal — keep KV cache hit % and truthful paste hint intact,
  // truncating or dropping preview so the paste hint is NEVER clipped off-screen.
  const compactWord = getStatuslineWord(vm.state, {
    shortcut: vm.pasteShortcut,
    clipboardStatus: vm.clipboardStatus,
  });
  const compactBadgePlain =
    vm.clipboardReady || vm.state === "clipboard_failed" || vm.state === "clipboard_disabled"
      ? compactWord.compactPill
      : badgePlain;
  const compactBadgeStyled = ansiWrap(compactBadgePlain, badgeColor, color);
  const compactBadgeWidth = displayWidth(compactBadgePlain);

  for (const kvSeg of [kvSegmentFull, kvSegmentShort]) {
    const kvWidth = kvSeg ? displayWidth(kvSeg.plain) : 0;
    const kvPlusSep = kvSeg ? kvWidth + sepWidth : 0;
    // Try with `"<preview>"`
    const minimalQuoteOverhead = 2; // opening + closing `"`
    const previewBudget = maxWidth - (kvPlusSep + minimalQuoteOverhead + sepWidth + compactBadgeWidth);
    if (previewBudget >= 4) {
      const truncatedPreview = truncateToDisplayWidth(vm.predictionPreview, previewBudget);
      const parts = [
        ...(kvSeg ? [kvSeg.styled] : []),
        `"${truncatedPreview}"`,
        compactBadgeStyled,
      ];
      return parts.join(sep);
    }
    // Ultra-narrow: drop preview entirely, preserve KV + compact paste hint intact
    if (kvSeg && kvWidth + sepWidth + compactBadgeWidth <= maxWidth) {
      return `${kvSeg.styled}${sep}${compactBadgeStyled}`;
    }
  }

  // Extreme-narrow fallback: preserve compact paste hint intact if it fits
  if (compactBadgeWidth <= maxWidth) {
    return compactBadgeStyled;
  }
  return truncateToDisplayWidth(compactBadgePlain, maxWidth);
}

/**
 * Format a concise statusline string for Pi's native `ctx.ui.setStatus("tab-intent", ...)`.
 * Always preserves truthful clipboard readiness, honest KV cache hit rate, and freshness age.
 */
export function formatPiStatusline(
  snapshot: StatuslinePredictionSnapshot,
  options: {
    platform?: NodeJS.Platform;
    width?: number;
    nowMs?: number;
    activeClipboard?: ActiveClipboardOwnership | null;
    clipboardOwnershipLive?: boolean | null;
  } = {},
): string {
  const vm = resolveStatuslineViewModel({
    host: null,
    snapshot,
    ...(options.activeClipboard !== undefined ? { activeClipboard: options.activeClipboard } : {}),
    ...(options.clipboardOwnershipLive !== undefined
      ? { clipboardOwnershipLive: options.clipboardOwnershipLive }
      : {}),
    platform: options.platform,
    nowMs: options.nowMs ?? Date.now(),
    staleTtlMs: DEFAULT_STATUSLINE_TTL_MS,
  });

  const maxWidth = options.width ?? 100;
  const kvBase = vm.kvCacheHitRate !== null ? `KV ${formatPercent(vm.kvCacheHitRate)}` : "KV n/a";
  const kvTag = vm.kvCacheHitRate !== null && vm.kvCacheAgeLabel ? `${kvBase} (${vm.kvCacheAgeLabel})` : kvBase;
  if (!vm.predictionPreview) {
    return truncateToDisplayWidth(`tab │ ${kvTag} │ ${vm.statusBadge}`, maxWidth);
  }

  const prefix = `tab │ ${kvTag} │ Next: "`;
  const suffix = `" │ ${vm.statusBadge}`;
  const budget = maxWidth - displayWidth(prefix) - displayWidth(suffix);
  if (budget >= 8) {
    const preview = truncateToDisplayWidth(vm.predictionPreview, budget);
    return `${prefix}${preview}${suffix}`;
  }
  const compactBadge = vm.clipboardReady ? `📋 ${vm.pasteShortcut}` : vm.statusBadge;
  const compactPrefix = `tab │ ${kvBase} │ "`;
  const compactSuffix = `" │ ${compactBadge}`;
  const compactBudget = maxWidth - displayWidth(compactPrefix) - displayWidth(compactSuffix);
  if (compactBudget >= 4) {
    return `${compactPrefix}${truncateToDisplayWidth(vm.predictionPreview, compactBudget)}${compactSuffix}`;
  }
  return truncateToDisplayWidth(`${kvBase} │ ${compactBadge}`, maxWidth);
}
