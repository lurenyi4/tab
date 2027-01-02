/**
 * Live & Deterministic Prefix-Cache Acceptance Verification Harness (`accept:cache`).
 *
 * Verifies real KV-Cache prefix reuse properties rather than assuming reuse:
 * 1. Deterministic offline / mock-provider multi-turn session verification:
 *    - Builds actual Form A `buildPredictionSuffix()` prompts across evolving turns
 *      (changing dialogue, history snippets, and git state) while keeping static
 *      instructions + SOUL.md prefix byte-identical.
 *    - Measures exact UTF-8 shared prefix byte ratio, shared prefix token estimate,
 *      volatile-leak checks, and mock-provider cache-read vs. cache-creation telemetry.
 *    - Runs an adversarial drift self-check confirming volatile leaks are caught.
 * 2. Live provider telemetry inspection:
 *    - Accepts persisted `CacheTelemetryRecord[]` from SQLite OR external JSON
 *      provider usage payloads (Claude, Codex, Pi, Antigravity, or raw `CacheMetrics`).
 *    - Reports honest verified hit rates (never fabricates hit rates when unverified)
 *      and enforces configurable pass/fail thresholds.
 */

import {
  estimateTokens,
  type CacheMetrics,
  type ObjectiveProjectState,
  type VisibleTurn,
} from "../core/index.ts";
import {
  buildPredictionSuffix,
  computeSharedBytePrefix,
  verifyPrefixStability,
  type BuiltPredictionSuffix,
  type PrefixStabilityReport,
} from "../predictor/prompt-builder.ts";
import {
  classifyCacheTurn,
  type CacheMissClassification,
  type CacheTurnObservation,
} from "./prefixwise-classifier.ts";
import {
  createEphemeralSalt,
  fingerprintPromptSections,
  type PromptPrefixFingerprint,
} from "./prefixwise-fingerprint.ts";
import {
  classifyCacheSession,
  formatCacheDiagnosticsMarkdown,
  type CacheSessionDiagnosticsReport,
} from "./prefixwise-session.ts";
import type { ProviderApiStyle } from "./prefixwise-specs.ts";

export type CacheHarnessMode = "offline_deterministic" | "live_telemetry";

export interface CacheAcceptanceThresholds {
  /** Minimum byte-identical prefix ratio across multi-turn prompts (default 1.0). */
  minPrefixByteMatchRatio: number;
  /** Minimum cache-read hit rate on warm turns (default 0.70). */
  minWarmCacheHitRate: number;
  /** Maximum allowed volatile leak violations inside cacheable prefixes (default 0). */
  maxVolatileViolations: number;
  /** When true, fail if no verified provider cache telemetry is present (default false in offline, true in live). */
  requireVerifiedTelemetry: boolean;
}

export const DEFAULT_CACHE_ACCEPTANCE_THRESHOLDS: Readonly<CacheAcceptanceThresholds> =
  Object.freeze({
    minPrefixByteMatchRatio: 1.0,
    minWarmCacheHitRate: 0.7,
    maxVolatileViolations: 0,
    requireVerifiedTelemetry: false,
  });

export interface CacheHarnessTurnReport {
  turnIndex: number;
  cacheablePrefixHash: string;
  cacheablePrefixBytes: number;
  totalPromptBytes: number;
  sharedBytesWithPrev: number | null;
  prefixByteMatchRatio: number | null;
  estimatedPrefixTokens: number;
  estimatedTotalTokens: number;
  volatileViolations: string[];
  telemetry: {
    source: "mock_kv_cache" | "live_provider";
    status: CacheMetrics["status"];
    inputTokens: number | null;
    cachedInputTokens: number | null;
    cacheCreationInputTokens: number | null;
    outputTokens: number | null;
    hitRate: number | null;
  };
  /** 19-cause deterministic cache-miss / accounting classification for this turn. */
  classification?: CacheMissClassification;
}

export interface LiveProviderUsageInput {
  /** Optional label or prediction/turn identifier. */
  id?: string;
  /** Optional session identifier for per-session cold-creation grouping. */
  sessionId?: string;
  agent?: string;
  provider?: string;
  model?: string;
  apiStyle?: ProviderApiStyle;
  sentAt?: string;
  completedAt?: string;
  createdAt?: string;
  latencyMs?: number | null;
  generationDurationMs?: number | null;
  ttlSeconds?: number | null;
  extendedTtl?: boolean;
  promptCacheKey?: string | null;
  interrupted?: boolean;
  fingerprint?: PromptPrefixFingerprint | null;
  /** Direct `tab` CacheMetrics payload. */
  cacheMetrics?: Partial<CacheMetrics>;
  /** Claude / Anthropic `usage` shape. */
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
    /** Codex / OpenAI shape */
    inputTokens?: number;
    cachedInputTokens?: number;
    outputTokens?: number;
    /** Pi shape */
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
    /** Antigravity ACP shape */
    cachedReadTokens?: number;
    cachedWriteTokens?: number;
  };
  /** Flat CacheMetrics fields (e.g. from `PredictionStore.getRecentCacheTelemetry()`). */
  status?: CacheMetrics["status"];
  prefixConsistent?: boolean;
  inputTokens?: number | null;
  cachedInputTokens?: number | null;
  cacheCreationInputTokens?: number | null;
  outputTokens?: number | null;
  hitRate?: number | null;
}

export interface RunCacheAcceptanceOptions {
  mode?: CacheHarnessMode;
  /** Optional custom SOUL.md runtime pack to test with in offline mode. */
  soulPack?: string;
  /** Optional custom multi-turn built suffixes to verify instead of default synthetic session. */
  customTurns?: readonly BuiltPredictionSuffix[];
  /** Live provider telemetry payloads (used when `mode === "live_telemetry"` or supplied explicitly). */
  telemetryPayloads?: readonly LiveProviderUsageInput[];
  /** Pass/fail threshold overrides. */
  thresholds?: Partial<CacheAcceptanceThresholds>;
  /** Run adversarial volatile-leak negative check in offline mode (default true). */
  runAdversarialCheck?: boolean;
}

export interface CacheAcceptanceReport {
  passed: boolean;
  mode: CacheHarnessMode;
  generatedAt: string;
  thresholds: CacheAcceptanceThresholds;
  prefixStability: PrefixStabilityReport | null;
  adversarialDriftCaught: boolean | null;
  summary: {
    turnsEvaluated: number;
    prefixByteMatchRatio: number | null;
    estimatedSharedPrefixTokens: number | null;
    verifiedSamples: number;
    unverifiedSamples: number;
    totalCacheReadTokens: number;
    totalCacheCreationTokens: number;
    totalUncachedInputTokens: number;
    warmCacheHitRate: number | null;
    volatileViolationCount: number;
  };
  turns: CacheHarnessTurnReport[];
  /** Aggregated 19-cause prefixwise cache-miss & accounting diagnostics. */
  missDiagnostics?: CacheSessionDiagnosticsReport;
  failures: string[];
}

const DEFAULT_HARNESS_SOUL_PACK = `### Testing & Verification
- **When:** After implementing code changes or bug fixes -> **Judgment:** Prefer running targeted tests or typechecks before considering work done -> **Action:** Suggest running the narrowest relevant test or typecheck command first

### Code Quality
- **When:** Fixing a focused defect -> **Judgment:** Value minimal, surgical diffs over opportunistic refactoring -> **Action:** Keep predicted next steps scoped strictly to the immediate task`;

function makeDefaultSessionTurns(
  soulPack: string = DEFAULT_HARNESS_SOUL_PACK,
): BuiltPredictionSuffix[] {
  const baseTurns: VisibleTurn[] = [
    {
      turnIndex: 0,
      role: "user",
      text: "Refactor the auth middleware to validate token expiry cleanly.",
      provenance: "human_direct",
      timestamp: "2026-12-20T10:00:00.000Z",
    },
    {
      turnIndex: 1,
      role: "assistant",
      text: "Updated src/auth/middleware.ts to reject expired tokens with 401.",
      provenance: "unknown",
      timestamp: "2026-12-20T10:01:00.000Z",
    },
  ];

  const turnSnapshots: Array<{
    extraTurns: VisibleTurn[];
    history: Array<{ text: string; timestamp: string }>;
    git: ObjectiveProjectState;
  }> = [
    {
      extraTurns: [],
      history: [{ text: "run targeted auth unit tests first", timestamp: "2026-12-18" }],
      git: {
        cwd: "/workspace/demo",
        projectKey: "demo-project-0001",
        projectRoot: "/workspace/demo",
        isGitRepo: true,
        branch: "feat/auth-expiry",
        headCommitHash: "1111aaa",
        headCommitSubject: "feat: initial middleware",
        recentCommits: [{ hash: "1111aaa", subject: "feat: initial middleware" }],
        stagedCount: 0,
        unstagedCount: 1,
        untrackedCount: 0,
        stagedFiles: [],
        unstagedFiles: ["src/auth/middleware.ts"],
        untrackedFiles: [],
        filesTruncated: false,
        collectedAt: "2026-12-20T10:01:05.000Z",
      },
    },
    {
      extraTurns: [
        {
          turnIndex: 2,
          role: "user",
          text: "Run the targeted auth unit tests first.",
          provenance: "human_direct",
          timestamp: "2026-12-20T10:02:00.000Z",
        },
        {
          turnIndex: 3,
          role: "assistant",
          text: "Auth unit tests ran: 14 passed, 1 failed on clock-skew boundary.",
          provenance: "unknown",
          timestamp: "2026-12-20T10:03:00.000Z",
        },
      ],
      history: [
        { text: "run targeted auth unit tests first", timestamp: "2026-12-18" },
        { text: "check clock skew tolerance in token verifier", timestamp: "2026-12-19" },
      ],
      git: {
        cwd: "/workspace/demo",
        projectKey: "demo-project-0001",
        projectRoot: "/workspace/demo",
        isGitRepo: true,
        branch: "feat/auth-expiry",
        headCommitHash: "1111aaa",
        headCommitSubject: "feat: initial middleware",
        recentCommits: [{ hash: "1111aaa", subject: "feat: initial middleware" }],
        stagedCount: 1,
        unstagedCount: 1,
        untrackedCount: 0,
        stagedFiles: ["src/auth/middleware.ts"],
        unstagedFiles: ["test/auth.test.ts"],
        untrackedFiles: [],
        filesTruncated: false,
        collectedAt: "2026-12-20T10:03:05.000Z",
      },
    },
    {
      extraTurns: [
        {
          turnIndex: 2,
          role: "user",
          text: "Run the targeted auth unit tests first.",
          provenance: "human_direct",
          timestamp: "2026-12-20T10:02:00.000Z",
        },
        {
          turnIndex: 3,
          role: "assistant",
          text: "Auth unit tests ran: 14 passed, 1 failed on clock-skew boundary.",
          provenance: "unknown",
          timestamp: "2026-12-20T10:03:00.000Z",
        },
        {
          turnIndex: 4,
          role: "user",
          text: "Fix the clock-skew leeway to 30 seconds and re-run tests.",
          provenance: "human_direct",
          timestamp: "2026-12-20T10:04:00.000Z",
        },
        {
          turnIndex: 5,
          role: "assistant",
          text: "Added 30s clock-skew leeway in src/auth/middleware.ts. All 15/15 auth tests pass.",
          provenance: "unknown",
          timestamp: "2026-12-20T10:05:00.000Z",
        },
      ],
      history: [{ text: "check callers after changing auth options", timestamp: "2026-12-19" }],
      git: {
        cwd: "/workspace/demo",
        projectKey: "demo-project-0001",
        projectRoot: "/workspace/demo",
        isGitRepo: true,
        branch: "feat/auth-expiry",
        headCommitHash: "2222bbb",
        headCommitSubject: "fix: add 30s clock skew leeway",
        recentCommits: [
          { hash: "2222bbb", subject: "fix: add 30s clock skew leeway" },
          { hash: "1111aaa", subject: "feat: initial middleware" },
        ],
        stagedCount: 0,
        unstagedCount: 0,
        untrackedCount: 0,
        stagedFiles: [],
        unstagedFiles: [],
        untrackedFiles: [],
        filesTruncated: false,
        collectedAt: "2026-12-20T10:05:05.000Z",
      },
    },
    {
      extraTurns: [
        {
          turnIndex: 2,
          role: "user",
          text: "Run the targeted auth unit tests first.",
          provenance: "human_direct",
          timestamp: "2026-12-20T10:02:00.000Z",
        },
        {
          turnIndex: 3,
          role: "assistant",
          text: "Auth unit tests ran: 14 passed, 1 failed on clock-skew boundary.",
          provenance: "unknown",
          timestamp: "2026-12-20T10:03:00.000Z",
        },
        {
          turnIndex: 4,
          role: "user",
          text: "Fix the clock-skew leeway to 30 seconds and re-run tests.",
          provenance: "human_direct",
          timestamp: "2026-12-20T10:04:00.000Z",
        },
        {
          turnIndex: 5,
          role: "assistant",
          text: "Added 30s clock-skew leeway in src/auth/middleware.ts. All 15/15 auth tests pass.",
          provenance: "unknown",
          timestamp: "2026-12-20T10:05:00.000Z",
        },
        {
          turnIndex: 6,
          role: "user",
          text: "Also check all callers of verifyToken across the repo.",
          provenance: "human_direct",
          timestamp: "2026-12-20T10:06:00.000Z",
        },
        {
          turnIndex: 7,
          role: "assistant",
          text: "Verified all 4 callers of verifyToken; typecheck and full test suite pass cleanly.",
          provenance: "unknown",
          timestamp: "2026-12-20T10:07:00.000Z",
        },
      ],
      history: [],
      git: {
        cwd: "/workspace/demo",
        projectKey: "demo-project-0001",
        projectRoot: "/workspace/demo",
        isGitRepo: true,
        branch: "feat/auth-expiry",
        headCommitHash: "2222bbb",
        headCommitSubject: "fix: add 30s clock skew leeway",
        recentCommits: [{ hash: "2222bbb", subject: "fix: add 30s clock skew leeway" }],
        stagedCount: 0,
        unstagedCount: 0,
        untrackedCount: 0,
        stagedFiles: [],
        unstagedFiles: [],
        untrackedFiles: [],
        filesTruncated: false,
        collectedAt: "2026-12-20T10:07:05.000Z",
      },
    },
  ];

  return turnSnapshots.map((snap) =>
    buildPredictionSuffix({
      soulPack,
      projectHistorySnippets: snap.history,
      projectKey: "demo-project-0001",
      visibleTurns: [...baseTurns, ...snap.extraTurns],
      objectiveProjectState: snap.git,
    }),
  );
}

/**
 * Normalize heterogeneous provider usage payloads (Claude, Codex, Pi,
 * Antigravity, or raw `CacheMetrics`) into a canonical telemetry record.
 */
export function normalizeProviderCacheUsage(payload: LiveProviderUsageInput): {
  status: CacheMetrics["status"];
  inputTokens: number | null;
  cachedInputTokens: number | null;
  cacheCreationInputTokens: number | null;
  outputTokens: number | null;
  hitRate: number | null;
  prefixConsistent: boolean | null;
} {
  const cm = payload.cacheMetrics;
  const u = payload.usage;

  const cacheRead =
    cm?.cachedInputTokens ??
    payload.cachedInputTokens ??
    u?.cache_read_input_tokens ??
    u?.cachedInputTokens ??
    u?.cacheRead ??
    u?.cachedReadTokens ??
    null;

  const cacheCreate =
    cm?.cacheCreationInputTokens ??
    payload.cacheCreationInputTokens ??
    u?.cache_creation_input_tokens ??
    u?.cacheWrite ??
    u?.cachedWriteTokens ??
    null;

  const rawInput =
    cm?.inputTokens ??
    payload.inputTokens ??
    u?.input_tokens ??
    u?.inputTokens ??
    u?.input ??
    null;

  const outputTokens =
    cm?.outputTokens ??
    payload.outputTokens ??
    u?.output_tokens ??
    u?.outputTokens ??
    u?.output ??
    null;

  const prefixConsistent: boolean | null =
    typeof cm?.prefixConsistent === "boolean"
      ? cm.prefixConsistent
      : typeof payload.prefixConsistent === "boolean"
        ? payload.prefixConsistent
        : null;

  const validCacheRead =
    typeof cacheRead === "number" && Number.isFinite(cacheRead) && cacheRead >= 0;
  const validRawInput =
    typeof rawInput === "number" && Number.isFinite(rawInput) && rawInput >= 0;
  const validCacheCreate =
    typeof cacheCreate === "number" && Number.isFinite(cacheCreate) && cacheCreate >= 0
      ? cacheCreate
      : 0;

  const explicitStatus = cm?.status ?? payload.status;

  if (explicitStatus === "unverified") {
    return {
      status: "unverified",
      inputTokens: validRawInput ? rawInput : null,
      cachedInputTokens: validCacheRead ? cacheRead : null,
      cacheCreationInputTokens:
        typeof cacheCreate === "number" && Number.isFinite(cacheCreate) && cacheCreate >= 0
          ? cacheCreate
          : null,
      outputTokens:
        typeof outputTokens === "number" && Number.isFinite(outputTokens) && outputTokens >= 0
          ? outputTokens
          : null,
      hitRate: null,
      prefixConsistent,
    };
  }

  if (validCacheRead && validRawInput) {
    // Distinguish additive semantics (tab CacheMetrics / SQLite CacheTelemetryRecord where
    // `inputTokens` is uncached input per src/core/types.ts:88, plus Anthropic/Pi usage objects)
    // from inclusive provider usage objects (OpenAI/Codex/Antigravity where `inputTokens`
    // already includes cached input tokens).
    const isTabCacheMetrics =
      cm !== undefined ||
      (u === undefined &&
        (payload.inputTokens !== undefined || payload.cachedInputTokens !== undefined));
    const isAdditiveStyle =
      isTabCacheMetrics ||
      u?.cache_read_input_tokens !== undefined ||
      u?.cacheRead !== undefined ||
      (validCacheCreate > 0 && rawInput < cacheRead);
    const totalInput = isAdditiveStyle
      ? rawInput + cacheRead + validCacheCreate
      : Math.max(rawInput, cacheRead);

    if (totalInput > 0) {
      const computedHitRate = Number(Math.min(1, cacheRead / totalInput).toFixed(4));
      const status: CacheMetrics["status"] =
        explicitStatus === "expired_or_compacted"
          ? "expired_or_compacted"
          : cacheRead > 0
            ? "verified_hit"
            : "verified_miss";

      return {
        status,
        inputTokens: totalInput,
        cachedInputTokens: cacheRead,
        cacheCreationInputTokens: validCacheCreate,
        outputTokens:
          typeof outputTokens === "number" && Number.isFinite(outputTokens) && outputTokens >= 0
            ? outputTokens
            : null,
        hitRate: computedHitRate,
        prefixConsistent,
      };
    }
  }

  return {
    status: explicitStatus === "expired_or_compacted" ? "expired_or_compacted" : "unverified",
    inputTokens: validRawInput ? rawInput : null,
    cachedInputTokens: validCacheRead ? cacheRead : null,
    cacheCreationInputTokens:
      typeof cacheCreate === "number" && Number.isFinite(cacheCreate) && cacheCreate >= 0
        ? cacheCreate
        : null,
    outputTokens:
      typeof outputTokens === "number" && Number.isFinite(outputTokens) && outputTokens >= 0
        ? outputTokens
        : null,
    hitRate: null,
    prefixConsistent,
  };
}

/**
 * Execute the prefix-cache acceptance verification harness.
 */
export function runCacheAcceptanceHarness(
  options: RunCacheAcceptanceOptions = {},
): CacheAcceptanceReport {
  const mode: CacheHarnessMode =
    options.mode ?? (options.telemetryPayloads ? "live_telemetry" : "offline_deterministic");

  const thresholds: CacheAcceptanceThresholds = {
    ...DEFAULT_CACHE_ACCEPTANCE_THRESHOLDS,
    requireVerifiedTelemetry: mode === "live_telemetry",
    ...options.thresholds,
  };

  const failures: string[] = [];

  if (mode === "live_telemetry") {
    const payloads = options.telemetryPayloads ?? [];
    const turns: CacheHarnessTurnReport[] = [];
    let verifiedSamples = 0;
    let unverifiedSamples = 0;
    let totalCacheReadTokens = 0;
    let totalCacheCreationTokens = 0;
    let totalUncachedInputTokens = 0;
    let warmHitRateSum = 0;
    let warmHitRateCount = 0;
    let prefixVerifiedCount = 0;
    let prefixConsistentCount = 0;
    const sessionTurnCounts = new Map<string, number>();
    const observations: CacheTurnObservation[] = [];

    for (let i = 0; i < payloads.length; i++) {
      const payload = payloads[i]!;
      const sessionKey = payload.sessionId?.trim() || "__default__";
      const turnIdxInSession = sessionTurnCounts.get(sessionKey) ?? 0;
      sessionTurnCounts.set(sessionKey, turnIdxInSession + 1);

      const norm = normalizeProviderCacheUsage(payload);
      observations.push({
        turnIndex: i,
        sessionId: sessionKey,
        agent: payload.agent,
        provider: payload.provider,
        model: payload.model,
        apiStyle: payload.apiStyle,
        sentAt: payload.sentAt,
        completedAt: payload.completedAt,
        createdAt: payload.createdAt,
        latencyMs: payload.latencyMs ?? payload.cacheMetrics?.latencyMs ?? null,
        generationDurationMs: payload.generationDurationMs ?? null,
        ttlSeconds: payload.ttlSeconds ?? null,
        extendedTtl: payload.extendedTtl,
        promptCacheKey: payload.promptCacheKey ?? null,
        inputTokens: norm.inputTokens,
        cachedInputTokens: norm.cachedInputTokens,
        cacheCreationInputTokens: norm.cacheCreationInputTokens,
        outputTokens: norm.outputTokens,
        status: norm.status,
        interrupted: payload.interrupted,
        fingerprint: payload.fingerprint ?? null,
      });
      const isInterrupted = payload.interrupted === true;
      const isVerified =
        !isInterrupted && (norm.status === "verified_hit" || norm.status === "verified_miss");
      if (isVerified) {
        verifiedSamples++;
        const read = norm.cachedInputTokens ?? 0;
        const create = norm.cacheCreationInputTokens ?? 0;
        const total = norm.inputTokens ?? read + create;
        const uncached = Math.max(0, total - read - create);
        totalCacheReadTokens += read;
        totalCacheCreationTokens += create;
        totalUncachedInputTokens += uncached;
        if (typeof norm.hitRate === "number" && Number.isFinite(norm.hitRate)) {
          // Treat turn 0 of each session as cold cache-creation turn if cacheCreation > 0 and cacheRead === 0
          const isColdCreation = turnIdxInSession === 0 && read === 0 && create > 0;
          if (!isColdCreation) {
            warmHitRateSum += norm.hitRate;
            warmHitRateCount++;
          }
        }
      } else {
        unverifiedSamples++;
      }

      if (!isInterrupted && norm.prefixConsistent !== null) {
        prefixVerifiedCount++;
        if (norm.prefixConsistent) {
          prefixConsistentCount++;
        }
      }

      turns.push({
        turnIndex: i,
        cacheablePrefixHash: "live_provider_session",
        cacheablePrefixBytes: 0,
        totalPromptBytes: 0,
        sharedBytesWithPrev: null,
        prefixByteMatchRatio: null,
        estimatedPrefixTokens: norm.cachedInputTokens ?? 0,
        estimatedTotalTokens: norm.inputTokens ?? 0,
        volatileViolations: [],
        telemetry: {
          source: "live_provider",
          status: norm.status,
          inputTokens: norm.inputTokens,
          cachedInputTokens: norm.cachedInputTokens,
          cacheCreationInputTokens: norm.cacheCreationInputTokens,
          outputTokens: norm.outputTokens,
          hitRate: norm.hitRate,
        },
      });
    }

    const sessionDiag = classifyCacheSession(observations);
    for (let i = 0; i < turns.length; i++) {
      turns[i]!.classification = sessionDiag.perTurn[i];
    }

    const warmCacheHitRate =
      warmHitRateCount > 0 ? Number((warmHitRateSum / warmHitRateCount).toFixed(4)) : null;
    const prefixRatio =
      prefixVerifiedCount > 0
        ? Number((prefixConsistentCount / prefixVerifiedCount).toFixed(4))
        : null;

    if (thresholds.requireVerifiedTelemetry && verifiedSamples === 0) {
      failures.push(
        "No verified provider cache telemetry samples found (refusing to assume KV-Cache reuse).",
      );
    }
    if (warmCacheHitRate === null) {
      if (thresholds.minWarmCacheHitRate > 0) {
        failures.push(
          `No warm cache turns observed (warmCacheHitRate is null); cannot satisfy minWarmCacheHitRate threshold ${(thresholds.minWarmCacheHitRate * 100).toFixed(1)}%.`,
        );
      } else if (thresholds.requireVerifiedTelemetry) {
        failures.push(
          "Verified warm cache telemetry is required, but 0 warm turns were observed.",
        );
      }
    } else if (warmCacheHitRate < thresholds.minWarmCacheHitRate) {
      failures.push(
        `Warm cache hit rate ${(warmCacheHitRate * 100).toFixed(1)}% is below threshold ${(thresholds.minWarmCacheHitRate * 100).toFixed(1)}%.`,
      );
    }
    if (prefixRatio !== null && prefixRatio < thresholds.minPrefixByteMatchRatio) {
      failures.push(
        `Prefix consistency ratio ${(prefixRatio * 100).toFixed(1)}% is below threshold ${(thresholds.minPrefixByteMatchRatio * 100).toFixed(1)}%.`,
      );
    }

    return {
      passed: failures.length === 0,
      mode,
      generatedAt: new Date().toISOString(),
      thresholds,
      prefixStability: null,
      adversarialDriftCaught: null,
      summary: {
        turnsEvaluated: payloads.length,
        prefixByteMatchRatio: null,
        estimatedSharedPrefixTokens: null,
        verifiedSamples,
        unverifiedSamples,
        totalCacheReadTokens,
        totalCacheCreationTokens,
        totalUncachedInputTokens,
        warmCacheHitRate,
        volatileViolationCount: 0,
      },
      turns,
      missDiagnostics: sessionDiag.report,
      failures,
    };
  }

  // Offline deterministic multi-turn verification
  const builtTurns = options.customTurns
    ? [...options.customTurns]
    : makeDefaultSessionTurns(options.soulPack ?? DEFAULT_HARNESS_SOUL_PACK);

  const stability = verifyPrefixStability(builtTurns);

  // Mock provider KV-cache model:
  // A realistic host main-session prefix (system prompt + tool declarations + conversation history)
  // is shared across forked turns alongside our byte-stable Form A static+SOUL prefix.
  // Turn 0 populates cache (cache_creation); Turns 1..N read the exact byte-identical shared prefix!
  const HOST_BASE_CONTEXT_TOKENS = 1800;
  const turns: CacheHarnessTurnReport[] = [];
  const offlineSalt = createEphemeralSalt();
  const offlineObservations: CacheTurnObservation[] = [];
  let totalCacheReadTokens = 0;
  let totalCacheCreationTokens = 0;
  let totalUncachedInputTokens = 0;
  let warmHitRateSum = 0;
  let warmHitRateCount = 0;

  for (let i = 0; i < builtTurns.length; i++) {
    const cur = builtTurns[i]!;
    const totalPromptBytes = Buffer.byteLength(cur.prompt, "utf8");
    const estimatedPrefixTokens = estimateTokens(cur.prompt.slice(0, cur.prefixBoundaryOffset));
    const estimatedTotalTokens = cur.estimatedTokens;
    const dynamicTokens = Math.max(0, estimatedTotalTokens - estimatedPrefixTokens);

    let sharedBytesWithPrev: number | null = null;
    let prefixByteMatchRatio: number | null = null;

    if (i > 0) {
      const prev = builtTurns[i - 1]!;
      const shared = computeSharedBytePrefix(prev.prompt, cur.prompt);
      sharedBytesWithPrev = shared.sharedBytes;
      const expected = Math.min(prev.cacheablePrefixByteLength, cur.cacheablePrefixByteLength);
      prefixByteMatchRatio =
        expected > 0 ? Number(Math.min(1, shared.sharedBytes / expected).toFixed(6)) : 1;
    }

    const totalInputTokens = HOST_BASE_CONTEXT_TOKENS + estimatedTotalTokens;
    let cachedInputTokens: number;
    let cacheCreationInputTokens: number;
    let status: CacheMetrics["status"];

    if (i === 0) {
      // Turn 0: cold cache creation of base context + cacheable prefix
      cachedInputTokens = 0;
      cacheCreationInputTokens = HOST_BASE_CONTEXT_TOKENS + estimatedPrefixTokens;
      status = "verified_miss";
    } else {
      // Warm turn: exact shared byte prefix determines KV-cache hit tokens
      const sharedRatio = prefixByteMatchRatio ?? 0;
      const reusablePrefixTokens = Math.floor(
        (HOST_BASE_CONTEXT_TOKENS + estimatedPrefixTokens) * sharedRatio,
      );
      cachedInputTokens = reusablePrefixTokens;
      cacheCreationInputTokens = Math.max(
        0,
        HOST_BASE_CONTEXT_TOKENS + estimatedPrefixTokens - reusablePrefixTokens,
      );
      status = cachedInputTokens > 0 ? "verified_hit" : "verified_miss";
    }

    const hitRate =
      totalInputTokens > 0 ? Number((cachedInputTokens / totalInputTokens).toFixed(4)) : 0;

    totalCacheReadTokens += cachedInputTokens;
    totalCacheCreationTokens += cacheCreationInputTokens;
    totalUncachedInputTokens += dynamicTokens;
    if (i > 0) {
      warmHitRateSum += hitRate;
      warmHitRateCount++;
    }

    const fp = fingerprintPromptSections(
      {
        system: [cur.prompt.slice(0, cur.prefixBoundaryOffset)],
        messages: builtTurns.slice(0, i + 1).map((t) => ({
          role: "user",
          content: t.prompt.slice(t.prefixBoundaryOffset),
        })),
      },
      { salt: offlineSalt },
    );
    offlineObservations.push({
      turnIndex: i,
      sessionId: "offline_deterministic",
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      inputTokens: totalInputTokens,
      cachedInputTokens,
      cacheCreationInputTokens,
      outputTokens: 64,
      prefixTokens: HOST_BASE_CONTEXT_TOKENS + estimatedPrefixTokens,
      status,
      fingerprint: fp,
    });

    turns.push({
      turnIndex: i,
      cacheablePrefixHash: cur.cacheablePrefixHash,
      cacheablePrefixBytes: cur.cacheablePrefixByteLength,
      totalPromptBytes,
      sharedBytesWithPrev,
      prefixByteMatchRatio,
      estimatedPrefixTokens,
      estimatedTotalTokens,
      volatileViolations: cur.volatilePrefixViolations,
      telemetry: {
        source: "mock_kv_cache",
        status,
        inputTokens: totalInputTokens,
        cachedInputTokens,
        cacheCreationInputTokens,
        outputTokens: 64,
        hitRate,
      },
    });
  }

  const offlineDiag = classifyCacheSession(offlineObservations);
  for (let i = 0; i < turns.length; i++) {
    turns[i]!.classification = offlineDiag.perTurn[i];
  }

  const warmCacheHitRate =
    warmHitRateCount > 0 ? Number((warmHitRateSum / warmHitRateCount).toFixed(4)) : null;
  const volatileViolationCount = stability.volatileViolations.reduce(
    (sum, item) => sum + item.violations.length,
    0,
  );

  if (stability.prefixByteMatchRatio < thresholds.minPrefixByteMatchRatio) {
    failures.push(
      `Prefix byte-match ratio ${(stability.prefixByteMatchRatio * 100).toFixed(2)}% is below threshold ${(thresholds.minPrefixByteMatchRatio * 100).toFixed(2)}%.`,
    );
  }
  if (stability.uniquePrefixHashCount > 1) {
    failures.push(
      `Detected ${stability.uniquePrefixHashCount} distinct cacheable prefix hashes across ${stability.turnCount} turns (expected 1).`,
    );
  }
  if (volatileViolationCount > thresholds.maxVolatileViolations) {
    failures.push(
      `Detected ${volatileViolationCount} volatile leak(s) inside cacheable prefix (max allowed: ${thresholds.maxVolatileViolations}).`,
    );
  }
  if (warmCacheHitRate === null) {
    if (thresholds.minWarmCacheHitRate > 0) {
      failures.push(
        `No warm cache turns observed (warmCacheHitRate is null); cannot satisfy minWarmCacheHitRate threshold ${(thresholds.minWarmCacheHitRate * 100).toFixed(1)}%.`,
      );
    }
  } else if (warmCacheHitRate < thresholds.minWarmCacheHitRate) {
    failures.push(
      `Warm cache hit rate ${(warmCacheHitRate * 100).toFixed(1)}% is below threshold ${(thresholds.minWarmCacheHitRate * 100).toFixed(1)}%.`,
    );
  }

  // Adversarial self-check: verify that injecting a volatile timestamp into SOUL prefix is caught
  let adversarialDriftCaught: boolean | null = null;
  if (options.runAdversarialCheck !== false) {
    const poisonedA = buildPredictionSuffix({
      soulPack: `${DEFAULT_HARNESS_SOUL_PACK}\nGeneratedAt: 2026-12-20T10:00:01.000Z`,
    });
    const poisonedB = buildPredictionSuffix({
      soulPack: `${DEFAULT_HARNESS_SOUL_PACK}\nGeneratedAt: 2026-12-20T10:00:02.000Z`,
    });
    const poisonedCheck = verifyPrefixStability([poisonedA, poisonedB]);
    const advSalt = createEphemeralSalt();
    const fpA = fingerprintPromptSections(
      { system: [poisonedA.prompt.slice(0, poisonedA.prefixBoundaryOffset)] },
      { salt: advSalt },
    );
    const fpB = fingerprintPromptSections(
      { system: [poisonedB.prompt.slice(0, poisonedB.prefixBoundaryOffset)] },
      { salt: advSalt },
    );
    const advClassification = classifyCacheTurn(
      {
        provider: "anthropic",
        model: "claude-sonnet-4-5",
        inputTokens: 2000,
        prefixTokens: 2000,
        cachedInputTokens: 0,
        cacheCreationInputTokens: 2000,
        status: "verified_miss",
        fingerprint: fpB,
      },
      {
        provider: "anthropic",
        model: "claude-sonnet-4-5",
        inputTokens: 2000,
        prefixTokens: 2000,
        cachedInputTokens: 0,
        cacheCreationInputTokens: 2000,
        status: "verified_miss",
        fingerprint: fpA,
      },
    );
    const classifierCaughtVolatile =
      advClassification.primary === "VOLATILE_SYSTEM" &&
      advClassification.firstChanged !== null;
    adversarialDriftCaught =
      !poisonedCheck.stable &&
      poisonedCheck.volatileViolations.length === 2 &&
      classifierCaughtVolatile;
    if (!adversarialDriftCaught) {
      failures.push("Adversarial volatile-timestamp drift self-check failed to trigger.");
    }
  }

  if (thresholds.requireVerifiedTelemetry) {
    failures.push(
      "Verified live provider cache telemetry is required (--require-verified), but offline_deterministic mode uses mock_kv_cache simulation with 0 verified live samples.",
    );
  }

  return {
    passed: failures.length === 0,
    mode,
    generatedAt: new Date().toISOString(),
    thresholds,
    prefixStability: stability,
    adversarialDriftCaught,
    summary: {
      turnsEvaluated: builtTurns.length,
      prefixByteMatchRatio: stability.prefixByteMatchRatio,
      estimatedSharedPrefixTokens: stability.estimatedSharedPrefixTokens,
      verifiedSamples: 0,
      unverifiedSamples: builtTurns.length,
      totalCacheReadTokens,
      totalCacheCreationTokens,
      totalUncachedInputTokens,
      warmCacheHitRate,
      volatileViolationCount,
    },
    turns,
    missDiagnostics: offlineDiag.report,
    failures,
  };
}

/** Format a `CacheAcceptanceReport` as concise human-readable Markdown. */
export function formatCacheAcceptanceMarkdown(report: CacheAcceptanceReport): string {
  const s = report.summary;
  const lines: string[] = [
    `# Prefix-Cache Acceptance Verification (${report.passed ? "PASS" : "FAIL"})`,
    "",
    `- **Mode:** \`${report.mode}\``,
    `- **Turns Evaluated:** ${s.turnsEvaluated} (verified=${s.verifiedSamples}, unverified=${s.unverifiedSamples})`,
    `- **Prefix Byte-Match Ratio:** ${s.prefixByteMatchRatio === null ? "n/a" : `${(s.prefixByteMatchRatio * 100).toFixed(2)}%`} (threshold >= ${(report.thresholds.minPrefixByteMatchRatio * 100).toFixed(1)}%)`,
    `- **Warm Cache Hit Rate:** ${s.warmCacheHitRate === null ? "unverified" : `${(s.warmCacheHitRate * 100).toFixed(1)}%`} (threshold >= ${(report.thresholds.minWarmCacheHitRate * 100).toFixed(1)}%)`,
    `- **Token Telemetry:** cacheRead=${s.totalCacheReadTokens}, cacheCreate=${s.totalCacheCreationTokens}, uncachedInput=${s.totalUncachedInputTokens}`,
    `- **Volatile Prefix Violations:** ${s.volatileViolationCount} (max ${report.thresholds.maxVolatileViolations})`,
  ];

  if (report.adversarialDriftCaught !== null) {
    lines.push(
      `- **Adversarial Drift Detection:** ${report.adversarialDriftCaught ? "VERIFIED" : "FAILED"}`,
    );
  }

  if (report.missDiagnostics && report.missDiagnostics.turnsClassified > 0) {
    lines.push("", formatCacheDiagnosticsMarkdown(report.missDiagnostics));
  }

  if (report.failures.length > 0) {
    lines.push("", "## Failures", "");
    for (const f of report.failures) {
      lines.push(`- ${f}`);
    }
  }

  return `${lines.join("\n")}\n`;
}
