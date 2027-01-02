/**
 * Canonical 19-Cause Prompt/Prefix Cache-Miss Taxonomy & Remediation Hints.
 *
 * Inspired by `tejachavali/prefixwise` (`src/prefixwise/classifier.py`).
 */

export const CACHE_MISS_CAUSES = [
  // Cold / lifecycle causes (5)
  "FIRST_WRITE",
  "TTL_EXPIRED",
  "EVICTED",
  "BELOW_MIN_PREFIX",
  "NO_CACHE_DATA",
  // Provider / model / routing causes (3)
  "MODEL_CHANGED",
  "PROVIDER_SWITCHED",
  "PROMPT_CACHE_KEY_CHANGED",
  // Structural & micro-perturbation causes (8)
  "WHITESPACE_ONLY",
  "TOOL_RESERIALIZE",
  "TOOL_CHANGED",
  "VOLATILE_SYSTEM",
  "SYSTEM_CHANGED",
  "BREAKPOINT_MISPLACED",
  "HISTORY_EDIT",
  "HISTORY_TRUNCATED",
  // Accounting / rounding slack & honest fallback (3)
  "READ_GRANULARITY",
  "GENERATION_TAIL",
  "UNKNOWN",
] as const;

export type CacheMissCauseCode = (typeof CACHE_MISS_CAUSES)[number];

export type CacheMissCauseCategory =
  | "lifecycle"
  | "routing"
  | "structural"
  | "accounting"
  | "fallback";

export type CacheMissCauseSeverity = "miss" | "accounting" | "lifecycle" | "unverified";

export interface CacheMissCauseMetadata {
  code: CacheMissCauseCode;
  category: CacheMissCauseCategory;
  severity: CacheMissCauseSeverity;
  label: string;
  remediation: string;
}

export const CACHE_MISS_CAUSE_METADATA: Readonly<
  Record<CacheMissCauseCode, CacheMissCauseMetadata>
> = Object.freeze({
  FIRST_WRITE: {
    code: "FIRST_WRITE",
    category: "lifecycle",
    severity: "lifecycle",
    label: "Cold Start / First Cache Write",
    remediation:
      "Expected on turn 0 of a session; subsequent turns should reuse this prefix if kept byte-identical.",
  },
  TTL_EXPIRED: {
    code: "TTL_EXPIRED",
    category: "lifecycle",
    severity: "miss",
    label: "Cache TTL Expired",
    remediation:
      "Turn send-to-send age exceeded provider cache TTL; use extended TTL (e.g., 1h) or keep-alive cadence if idle gaps are frequent.",
  },
  EVICTED: {
    code: "EVICTED",
    category: "lifecycle",
    severity: "miss",
    label: "Server-Side Cache Eviction",
    remediation:
      "Prefix was unchanged and within TTL, indicating capacity-based KV-cache eviction; reduce idle gaps or use sticky routing.",
  },
  BELOW_MIN_PREFIX: {
    code: "BELOW_MIN_PREFIX",
    category: "lifecycle",
    severity: "miss",
    label: "Prefix Below Model Minimum Threshold",
    remediation:
      "Cacheable prefix is shorter than the model's minimum cacheable token threshold; consolidate static instructions/tools before breakpoints.",
  },
  NO_CACHE_DATA: {
    code: "NO_CACHE_DATA",
    category: "lifecycle",
    severity: "unverified",
    label: "Missing or Interrupted Cache Telemetry",
    remediation:
      "Provider/runtime omitted cache token telemetry or the turn was interrupted; verify host usage reporting before assuming reuse.",
  },
  MODEL_CHANGED: {
    code: "MODEL_CHANGED",
    category: "routing",
    severity: "miss",
    label: "Model Identifier Changed",
    remediation:
      "Keep the forked prediction branch pinned to the exact main-session model ID to preserve KV-cache affinity.",
  },
  PROVIDER_SWITCHED: {
    code: "PROVIDER_SWITCHED",
    category: "routing",
    severity: "miss",
    label: "Provider / Backend Switched",
    remediation:
      "Avoid switching providers or API gateways mid-session; prompt caches are isolated per provider backend.",
  },
  PROMPT_CACHE_KEY_CHANGED: {
    code: "PROMPT_CACHE_KEY_CHANGED",
    category: "routing",
    severity: "miss",
    label: "Prompt Cache Routing Key Changed",
    remediation:
      "Keep `prompt_cache_key` stable across turns in the same session so OpenAI Responses API routes to the same cache shard.",
  },
  WHITESPACE_ONLY: {
    code: "WHITESPACE_ONLY",
    category: "structural",
    severity: "miss",
    label: "Whitespace / Line-Ending Micro-Perturbation",
    remediation:
      "Normalize line endings to LF and strip trailing spaces before prompt serialization (`normalizePrefixText`).",
  },
  TOOL_RESERIALIZE: {
    code: "TOOL_RESERIALIZE",
    category: "structural",
    severity: "miss",
    label: "Semantically Identical Tool Reserialization",
    remediation:
      "Sort tool definitions and JSON schema object keys deterministically so identical tools serialize byte-for-byte identically.",
  },
  TOOL_CHANGED: {
    code: "TOOL_CHANGED",
    category: "structural",
    severity: "miss",
    label: "Tool Definitions Changed",
    remediation:
      "Keep tool schemas static for the lifetime of a session; avoid dynamically adding/removing tools mid-conversation.",
  },
  VOLATILE_SYSTEM: {
    code: "VOLATILE_SYSTEM",
    category: "structural",
    severity: "miss",
    label: "Tail-Volatile System Prompt (near_end >= 0.9)",
    remediation:
      "Move dynamic timestamps, UUIDs, or volatile session metadata out of the system prompt tail into the dynamic user suffix.",
  },
  SYSTEM_CHANGED: {
    code: "SYSTEM_CHANGED",
    category: "structural",
    severity: "miss",
    label: "Early / Structural System Prompt Mutation",
    remediation:
      "Keep the system prompt strictly immutable across turns; append per-turn context at the end of the dynamic suffix instead.",
  },
  BREAKPOINT_MISPLACED: {
    code: "BREAKPOINT_MISPLACED",
    category: "structural",
    severity: "miss",
    label: "Cache Breakpoint Missing or Misplaced",
    remediation:
      "Place explicit cache breakpoints (`cache_control`) on stable boundaries after `min_prefix` and before any volatile content.",
  },
  HISTORY_EDIT: {
    code: "HISTORY_EDIT",
    category: "structural",
    severity: "miss",
    label: "Prior Conversation History Edited In-Place",
    remediation:
      "Treat prior turns as append-only; avoid rewriting or reformatting earlier messages in the prompt prefix.",
  },
  HISTORY_TRUNCATED: {
    code: "HISTORY_TRUNCATED",
    category: "structural",
    severity: "miss",
    label: "Conversation History Truncated or Compacted",
    remediation:
      "Dropping or compacting earlier turns shifts the prefix; expect one cold rewrite after compaction, then keep subsequent turns append-only.",
  },
  READ_GRANULARITY: {
    code: "READ_GRANULARITY",
    category: "accounting",
    severity: "accounting",
    label: "Block-Read Granularity Rounding Slack",
    remediation:
      "Small uncached delta is within provider KV-cache block alignment granularity (not a prefix bust); no action required.",
  },
  GENERATION_TAIL: {
    code: "GENERATION_TAIL",
    category: "accounting",
    severity: "accounting",
    label: "Uncached Newly Generated Tail Tokens",
    remediation:
      "Prefix was reused; uncached input tokens reflect newly appended conversation tail since the prior turn.",
  },
  UNKNOWN: {
    code: "UNKNOWN",
    category: "fallback",
    severity: "unverified",
    label: "Insufficient Evidence / Unattributed Cache Miss",
    remediation:
      "Capture privacy-preserving section fingerprints and send-time timestamps to attribute future misses deterministically.",
  },
});
