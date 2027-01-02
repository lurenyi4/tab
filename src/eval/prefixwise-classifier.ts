/**
 * 19-Cause Deterministic Prompt/Prefix Cache-Miss Classifier.
 *
 * Inspired by `tejachavali/prefixwise` (`src/prefixwise/classifier.py`), with:
 * - Full 19-cause deterministic taxonomy + actionable remediation hints
 * - Multi-cause surfacing (`primary` + `secondary`, never hiding co-occurring causes)
 * - Verified provider prefix-order precedence (Anthropic, OpenAI Chat, OpenAI Responses, vLLM/SGLang)
 * - Unverified-provider honesty (Gemini & generic OpenAI-compatible degrade cleanly)
 * - `cache_age_seconds` measured from request send time (including generation duration)
 * - Privacy-preserving HMAC-SHA256 first-changed pinpointing (zero raw prompt text)
 */

import type { CacheVerificationStatus } from "../core/index.ts";
import type { CacheMissCauseCode } from "./prefixwise-causes.ts";
import type { FirstChangedSegment, PromptPrefixFingerprint } from "./prefixwise-fingerprint.ts";
import {
  normalizeModelId,
  normalizeProviderName,
  resolveProviderModelSpec,
  type PrefixSectionName,
  type ProviderApiStyle,
  type ProviderPrefixSpec,
  type ProviderSpecOverrides,
} from "./prefixwise-specs.ts";
import {
  collectStructuralCauses,
  makeCauseDetail,
  type DetectedCauseDetail,
} from "./prefixwise-structural.ts";

export type { DetectedCauseDetail } from "./prefixwise-structural.ts";

export interface CacheTurnObservation {
  turnIndex?: number;
  sessionId?: string;
  agent?: string;
  provider?: string;
  model?: string;
  apiStyle?: ProviderApiStyle;
  /** ISO timestamp when the request was sent (preferred for `cache_age_seconds`). */
  sentAt?: string;
  /** ISO timestamp when the response completed (used with `latencyMs`/`generationDurationMs` to reconstruct send time). */
  completedAt?: string;
  /** Alias for `completedAt` (e.g. SQLite `created_at`). */
  createdAt?: string;
  latencyMs?: number | null;
  generationDurationMs?: number | null;
  cacheAgeSeconds?: number | null;
  ttlSeconds?: number | null;
  extendedTtl?: boolean;
  promptCacheKey?: string | null;
  inputTokens?: number | null;
  cachedInputTokens?: number | null;
  cacheCreationInputTokens?: number | null;
  outputTokens?: number | null;
  prefixTokens?: number | null;
  status?: CacheVerificationStatus;
  interrupted?: boolean;
  /** Suffix-only stability check from tab runtime (NOT full-prompt invariance; never used to assert EVICTED). */
  prefixConsistent?: boolean | null;
  /** Explicit full-prompt invariance signal (true only when full prompt including host system/tools/history was verified unchanged). */
  fullPromptConsistent?: boolean | null;
  fingerprint?: PromptPrefixFingerprint | null;
}

export interface ClassifyCacheTurnOptions {
  providerSpecOverrides?: ProviderSpecOverrides;
}

export type CacheTurnOutcome = "hit" | "partial_hit" | "miss" | "cold_write" | "unverified";

export interface CacheMissClassification {
  primary: CacheMissCauseCode;
  secondary: CacheMissCauseCode[];
  causes: DetectedCauseDetail[];
  cacheAgeSeconds: number | null;
  providerSpec: ProviderPrefixSpec;
  firstChanged: FirstChangedSegment | null;
  cacheOutcome: CacheTurnOutcome;
  remediationHints: string[];
  caveats: string[];
}

function parseIsoMs(iso?: string | null): number | null {
  if (!iso || typeof iso !== "string") return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function isFiniteNonNeg(n: unknown): n is number {
  return typeof n === "number" && Number.isFinite(n) && n >= 0;
}

function resolveRequestSentMs(turn: CacheTurnObservation): number | null {
  const explicitSent = parseIsoMs(turn.sentAt);
  if (explicitSent !== null) return explicitSent;
  const completed = parseIsoMs(turn.completedAt ?? turn.createdAt);
  if (completed === null) return null;
  const rawDur = isFiniteNonNeg(turn.generationDurationMs)
    ? turn.generationDurationMs
    : isFiniteNonNeg(turn.latencyMs)
      ? turn.latencyMs
      : 0;
  return completed - rawDur;
}

/**
 * Compute `cache_age_seconds` from **request send time** (including generation
 * duration, not response completion time) so `TTL_EXPIRED` vs `EVICTED`
 * attribution stays accurate on long-running turns.
 */
export function computeCacheAgeSeconds(
  prev: CacheTurnObservation | null | undefined,
  cur: CacheTurnObservation,
): number | null {
  if (isFiniteNonNeg(cur.cacheAgeSeconds)) return Number(cur.cacheAgeSeconds.toFixed(3));
  if (!prev) return null;
  const prevSent = resolveRequestSentMs(prev);
  const curSent = resolveRequestSentMs(cur);
  if (prevSent === null || curSent === null) return null;
  return Number((Math.max(0, curSent - prevSent) / 1000).toFixed(3));
}

function computeCauseRank(detail: DetectedCauseDetail, spec: ProviderPrefixSpec): number {
  switch (detail.cause) {
    case "NO_CACHE_DATA":
      return 0;
    case "FIRST_WRITE":
      return 1;
    case "PROVIDER_SWITCHED":
      return 10;
    case "MODEL_CHANGED":
      return 11;
    case "PROMPT_CACHE_KEY_CHANGED":
      return 12;
    case "BELOW_MIN_PREFIX":
      return 20;
    case "TTL_EXPIRED":
      return 21;
    case "TOOL_RESERIALIZE":
    case "TOOL_CHANGED":
    case "VOLATILE_SYSTEM":
    case "SYSTEM_CHANGED":
    case "HISTORY_TRUNCATED":
    case "HISTORY_EDIT":
    case "WHITESPACE_ONLY": {
      const section: PrefixSectionName =
        detail.section ??
        (detail.cause === "TOOL_RESERIALIZE" || detail.cause === "TOOL_CHANGED"
          ? "tools"
          : detail.cause === "VOLATILE_SYSTEM" || detail.cause === "SYSTEM_CHANGED"
            ? "system"
            : "messages");
      const order: readonly PrefixSectionName[] =
        spec.prefixOrderVerified && spec.prefixOrder
          ? spec.prefixOrder
          : ["tools", "system", "messages"];
      const idx = order.indexOf(section);
      const base = 30 + (idx >= 0 ? idx * 3 : 9);
      return detail.cause === "WHITESPACE_ONLY" ? base + 1 : base;
    }
    case "BREAKPOINT_MISPLACED":
      return 39;
    case "EVICTED":
      return 40;
    case "READ_GRANULARITY":
      return 50;
    case "GENERATION_TAIL":
      return 51;
    case "UNKNOWN":
      return 99;
  }
}

/**
 * Deterministically classify a turn's prompt/prefix cache outcome across all 19 causes.
 * Never hides secondary causes behind first-match-wins.
 */
export function classifyCacheTurn(
  cur: CacheTurnObservation,
  prev: CacheTurnObservation | null = null,
  options: ClassifyCacheTurnOptions = {},
): CacheMissClassification {
  const providerSpec = resolveProviderModelSpec({
    provider: cur.provider,
    model: cur.model,
    agent: cur.agent,
    apiStyle: cur.apiStyle,
    overrides: options.providerSpecOverrides,
  });

  const caveats: string[] = [...providerSpec.notes];
  const detected: DetectedCauseDetail[] = [];

  const totalInput = isFiniteNonNeg(cur.inputTokens) ? cur.inputTokens : null;
  const cachedRead = isFiniteNonNeg(cur.cachedInputTokens) ? cur.cachedInputTokens : null;
  const cacheCreate = isFiniteNonNeg(cur.cacheCreationInputTokens) ? cur.cacheCreationInputTokens : 0;
  const hasVerifiedTelemetry =
    cur.interrupted !== true &&
    cur.status !== "unverified" &&
    totalInput !== null &&
    cachedRead !== null &&
    totalInput > 0;

  const cacheAgeSeconds = computeCacheAgeSeconds(prev, cur);

  if (!hasVerifiedTelemetry) {
    detected.push(
      makeCauseDetail(
        "NO_CACHE_DATA",
        cur.interrupted
          ? "Turn was interrupted before cache telemetry was finalized."
          : "Provider did not report verified input/cached token telemetry.",
        {
          interrupted: cur.interrupted === true,
          status: cur.status ?? "unverified",
          inputTokens: totalInput,
          cachedInputTokens: cachedRead,
        },
      ),
    );
  }

  if (!prev && hasVerifiedTelemetry && (cachedRead === 0 || cacheCreate > 0)) {
    detected.push(
      makeCauseDetail(
        "FIRST_WRITE",
        "Cold-start turn populated the prompt cache (no prior session turn).",
        { cacheCreationInputTokens: cacheCreate, cachedInputTokens: cachedRead, totalInputTokens: totalInput },
      ),
    );
  }

  if (prev) {
    const prevProvider = normalizeProviderName(prev.provider, prev.agent);
    const curProvider = normalizeProviderName(cur.provider, cur.agent);
    if (prevProvider !== "unknown" && curProvider !== "unknown" && prevProvider !== curProvider) {
      detected.push(
        makeCauseDetail(
          "PROVIDER_SWITCHED",
          `Provider switched from "${prevProvider}" to "${curProvider}".`,
          { prevProvider, curProvider },
        ),
      );
    }

    const prevModel = normalizeModelId(prev.model);
    const curModel = normalizeModelId(cur.model);
    if (prevModel && curModel && prevModel !== curModel) {
      detected.push(
        makeCauseDetail("MODEL_CHANGED", `Model changed from "${prevModel}" to "${curModel}".`, {
          prevModel,
          curModel,
        }),
      );
    }

    const prevKey = prev.promptCacheKey?.trim() || null;
    const curKey = cur.promptCacheKey?.trim() || null;
    if ((prevKey !== null || curKey !== null) && prevKey !== curKey) {
      detected.push(
        makeCauseDetail(
          "PROMPT_CACHE_KEY_CHANGED",
          "OpenAI Responses API `prompt_cache_key` routing value changed between turns.",
          {
            prevKeyPresent: prevKey !== null,
            curKeyPresent: curKey !== null,
            supportsPromptCacheKey: providerSpec.supportsPromptCacheKey,
          },
        ),
      );
    }
  }

  const candidatePrefixTokens = isFiniteNonNeg(cur.prefixTokens)
    ? cur.prefixTokens
    : totalInput !== null
      ? totalInput
      : cur.fingerprint
        ? cur.fingerprint.estimatedPrefixTokens
        : null;
  if (
    providerSpec.minPrefixVerified &&
    providerSpec.minPrefixTokens !== null &&
    candidatePrefixTokens !== null &&
    candidatePrefixTokens < providerSpec.minPrefixTokens &&
    (cachedRead === null || cachedRead === 0)
  ) {
    detected.push(
      makeCauseDetail(
        "BELOW_MIN_PREFIX",
        `Prefix (~${candidatePrefixTokens} tokens) is below verified min_prefix (${providerSpec.minPrefixTokens} tokens) for ${providerSpec.provider}.`,
        {
          prefixTokens: candidatePrefixTokens,
          minPrefixTokens: providerSpec.minPrefixTokens,
          provider: providerSpec.provider,
        },
      ),
    );
  }

  const { fingerprintConfirmedUnchanged } = collectStructuralCauses(
    prev?.fingerprint,
    cur.fingerprint,
    providerSpec,
    detected,
    caveats,
  );

  const effectiveTtl = isFiniteNonNeg(cur.ttlSeconds)
    ? cur.ttlSeconds
    : cur.extendedTtl && providerSpec.extendedTtlSeconds !== null
      ? providerSpec.extendedTtlSeconds
      : providerSpec.defaultTtlSeconds;

  const prevCached = prev && isFiniteNonNeg(prev.cachedInputTokens) ? prev.cachedInputTokens : 0;
  const prevCreate = prev && isFiniteNonNeg(prev.cacheCreationInputTokens) ? prev.cacheCreationInputTokens : 0;
  const prevTotal = prev && isFiniteNonNeg(prev.inputTokens) ? prev.inputTokens : 0;
  const prevCacheable = prev ? Math.max(prevCached + prevCreate, prevTotal) : 0;
  const cacheDropped =
    hasVerifiedTelemetry &&
    prev !== null &&
    ((cachedRead === 0 && prevCacheable > 0) || (prevCached > 0 && cachedRead! < prevCached * 0.5));

  if (
    prev !== null &&
    cacheAgeSeconds !== null &&
    effectiveTtl !== null &&
    cacheAgeSeconds > effectiveTtl &&
    (cacheDropped || cur.status === "expired_or_compacted" || cachedRead === 0)
  ) {
    detected.push(
      makeCauseDetail(
        "TTL_EXPIRED",
        `Send-to-send cache age (${cacheAgeSeconds}s) exceeded TTL (${effectiveTtl}s).`,
        { cacheAgeSeconds, ttlSeconds: effectiveTtl },
      ),
    );
  }

  const hasInvalidationCause = detected.some(
    (d) => d.severity === "miss" || d.cause === "FIRST_WRITE" || d.cause === "NO_CACHE_DATA",
  );

  const fullPromptUnchanged =
    fingerprintConfirmedUnchanged || cur.fullPromptConsistent === true;
  const isVerifiedLruWithoutTtl =
    providerSpec.apiStyle === "self_hosted" && effectiveTtl === null;
  const withinVerifiedTtl =
    effectiveTtl !== null && cacheAgeSeconds !== null && cacheAgeSeconds <= effectiveTtl;

  if (prev !== null && cacheDropped && !hasInvalidationCause) {
    if (fullPromptUnchanged && (isVerifiedLruWithoutTtl || withinVerifiedTtl)) {
      detected.push(
        makeCauseDetail(
          "EVICTED",
          isVerifiedLruWithoutTtl
            ? "Full prompt prefix remained unchanged on self-hosted LRU KV-cache, indicating capacity-based server-side eviction."
            : "Full prompt prefix remained unchanged within verified TTL, indicating capacity-based server-side KV-cache eviction.",
          {
            cacheAgeSeconds,
            ttlSeconds: effectiveTtl,
            prevCachedTokens: prevCached,
            curCachedTokens: cachedRead,
          },
        ),
      );
    } else if (!fullPromptUnchanged && cur.prefixConsistent === true) {
      caveats.push(
        "Suffix-only prefixConsistent=true does not verify full-prompt invariance (host system prompt, tools, and history); degrading to UNKNOWN instead of asserting EVICTED.",
      );
    } else if (fullPromptUnchanged && !isVerifiedLruWithoutTtl && !withinVerifiedTtl) {
      caveats.push(
        effectiveTtl === null
          ? `Provider "${providerSpec.provider}" has unknown cache TTL (not verified LRU); cannot distinguish TTL expiration from capacity eviction, degrading to UNKNOWN.`
          : "Request send-time cacheAgeSeconds is unavailable; cannot verify whether miss occurred within TTL, degrading to UNKNOWN.",
      );
    }
  }

  if (prev !== null && hasVerifiedTelemetry && cachedRead! > 0 && !hasInvalidationCause) {
    const uncachedInput = Math.max(0, totalInput! - cachedRead! - cacheCreate);
    const granularity = providerSpec.readGranularityTokens;
    const expectedReusable = isFiniteNonNeg(prev.prefixTokens)
      ? prev.prefixTokens
      : prevTotal > 0
        ? prevTotal
        : prevCached;
    const roundingSlack = expectedReusable > 0 ? expectedReusable - cachedRead! : 0;

    let granularityMatched = false;
    if (granularity !== null && roundingSlack > 0 && roundingSlack <= granularity) {
      granularityMatched = true;
      detected.push(
        makeCauseDetail(
          "READ_GRANULARITY",
          `Uncached prefix slack (${roundingSlack} tokens) is within ${providerSpec.provider} block granularity (${granularity} tokens).`,
          { roundingSlackTokens: roundingSlack, readGranularityTokens: granularity, cachedInputTokens: cachedRead },
        ),
      );
    }

    const tailTokens = Math.max(0, uncachedInput - (granularityMatched ? roundingSlack : 0));
    if (tailTokens > 0 || (!granularityMatched && uncachedInput > 0)) {
      detected.push(
        makeCauseDetail(
          "GENERATION_TAIL",
          `Prefix reused (${cachedRead} cached tokens); ${uncachedInput} uncached tokens reflect newly generated tail.`,
          { cachedInputTokens: cachedRead, uncachedInputTokens: uncachedInput, estimatedTailTokens: tailTokens },
        ),
      );
    }
  }

  if (detected.length === 0) {
    if (hasVerifiedTelemetry && cachedRead! > 0) {
      detected.push(
        makeCauseDetail(
          "GENERATION_TAIL",
          `Full prefix cache hit (${cachedRead}/${totalInput} tokens cached, 0 uncached tail).`,
          { cachedInputTokens: cachedRead, uncachedInputTokens: 0 },
        ),
      );
    } else {
      detected.push(
        makeCauseDetail(
          "UNKNOWN",
          "Cache miss could not be attributed from available telemetry alone (no section fingerprints or verified cause).",
          {
            provider: providerSpec.provider,
            prefixOrderVerified: providerSpec.prefixOrderVerified,
            cachedInputTokens: cachedRead,
            totalInputTokens: totalInput,
          },
        ),
      );
    }
  }

  const sorted = [...detected].sort(
    (a, b) => computeCauseRank(a, providerSpec) - computeCauseRank(b, providerSpec),
  );
  const seen = new Set<CacheMissCauseCode>();
  const ordered: DetectedCauseDetail[] = [];
  for (const item of sorted) {
    if (!seen.has(item.cause)) {
      seen.add(item.cause);
      ordered.push(item);
    }
  }

  const primary = ordered[0]!.cause;
  const secondary = ordered.slice(1).map((d) => d.cause);
  const firstChanged = ordered.find((d) => d.firstChanged !== null)?.firstChanged ?? null;

  const distinctStructuralSections = new Set(
    ordered.map((d) => d.section).filter((s): s is PrefixSectionName => s !== undefined),
  );
  if (distinctStructuralSections.size > 1 && !providerSpec.prefixOrderVerified) {
    caveats.push(
      `Multiple sections changed (${[...distinctStructuralSections].join(", ")}) on unverified provider "${providerSpec.provider}"; section-order causality is NOT asserted.`,
    );
  }

  const cacheOutcome: CacheTurnOutcome = !hasVerifiedTelemetry
    ? "unverified"
    : primary === "FIRST_WRITE"
      ? "cold_write"
      : cachedRead === 0
        ? "miss"
        : cachedRead! / totalInput! >= 0.5
          ? "hit"
          : "partial_hit";

  return {
    primary,
    secondary,
    causes: ordered,
    cacheAgeSeconds,
    providerSpec,
    firstChanged,
    cacheOutcome,
    remediationHints: [...new Set(ordered.map((d) => d.remediation))],
    caveats: [...new Set(caveats)],
  };
}
