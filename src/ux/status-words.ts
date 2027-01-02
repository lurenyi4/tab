/**
 * Single Source of Truth (SSoT) for user-facing status wording (`pill` + `end` copy).
 *
 * Centralizes all semantic state-to-copy mappings shared across CLI output,
 * statusline rendering, interactive views, and doctor/verify diagnostics so
 * raw internal enum strings, state keys, or seat/worker IDs never leak into
 * primary human-facing surfaces.
 */

import type {
  CacheVerificationStatus,
  ClipboardWriteStatus,
  PredictionDecision,
  SoulRuleStatus,
} from "../core/index.ts";

export type StatusTone = "positive" | "neutral" | "warning" | "danger" | "muted";

export interface StatusWordEntry {
  /** Concise statusline / badge pill label. */
  readonly pill: string;
  /** Ultra-compact pill label for narrow terminals. */
  readonly compactPill: string;
  /** Plain-language summary explanation (`end` copy) for CLI/interactive views. */
  readonly end: string;
  readonly tone: StatusTone;
}

export type StatuslineStateKey =
  | "clipboard_ready"
  | "queued"
  | "clipboard_failed"
  | "clipboard_disabled"
  | "stale"
  | "human_required"
  | "abstained"
  | "v2_injected"
  | "idle";

export type DoctorHealthKey = "ok" | "warn" | "fail" | "ready" | "degraded" | "unavailable";

export type VerifyStatusKey =
  | "passed"
  | "failed"
  | "unverified"
  | "skipped_uninstalled"
  | "skipped_unsupported_standalone";

export type V2ModeKey = "enabled" | "disabled" | "disarmed" | "paused";

export const STATUSLINE_STATUS_WORDS: Readonly<Record<StatuslineStateKey, StatusWordEntry>> =
  Object.freeze({
    clipboard_ready: Object.freeze({
      pill: "📋 copied — {shortcut} to paste",
      compactPill: "📋 {shortcut}",
      end: "Suggestion copied to clipboard. Press {shortcut} to paste.",
      tone: "positive",
    }),
    queued: Object.freeze({
      pill: "queued (tab clip copy)",
      compactPill: "queued",
      end: "Suggestion saved to your local queue. Run `tab clip copy` to copy it.",
      tone: "neutral",
    }),
    clipboard_failed: Object.freeze({
      pill: "⚠ clipboard failed (tab clip copy)",
      compactPill: "⚠ clip failed",
      end: "Could not write to the system clipboard. Run `tab clip copy` or `tab clip latest` to recover.",
      tone: "warning",
    }),
    clipboard_disabled: Object.freeze({
      pill: "queued (clipboard off · tab clip copy)",
      compactPill: "clip off",
      end: "Automatic clipboard copy is off; suggestion is queued locally.",
      tone: "neutral",
    }),
    stale: Object.freeze({
      pill: "tab: stale",
      compactPill: "tab: stale",
      end: "Previous suggestion expired after new session activity.",
      tone: "muted",
    }),
    human_required: Object.freeze({
      pill: "tab: human input needed",
      compactPill: "human needed",
      end: "Paused for your decision before crossing a sensitive boundary.",
      tone: "warning",
    }),
    abstained: Object.freeze({
      pill: "tab: idle",
      compactPill: "tab: idle",
      end: "Standing by — no high-confidence next prompt to suggest.",
      tone: "muted",
    }),
    v2_injected: Object.freeze({
      pill: "v2 auto-sent",
      compactPill: "v2 sent",
      end: "Continuation sent automatically under V2 governance caps.",
      tone: "positive",
    }),
    idle: Object.freeze({
      pill: "tab: idle",
      compactPill: "tab: idle",
      end: "Ready and waiting for your next turn.",
      tone: "muted",
    }),
  });

export const CLIPBOARD_STATUS_WORDS: Readonly<Record<ClipboardWriteStatus, StatusWordEntry>> =
  Object.freeze({
    written: Object.freeze({
      pill: "copied",
      compactPill: "copied",
      end: "Copied to your system clipboard.",
      tone: "positive",
    }),
    failed: Object.freeze({
      pill: "⚠ clipboard failed (tab clip copy)",
      compactPill: "⚠ clip failed",
      end: "Clipboard write failed; suggestion remains safe in your local queue.",
      tone: "warning",
    }),
    skipped_disabled: Object.freeze({
      pill: "queued (clipboard off · tab clip copy)",
      compactPill: "clip off",
      end: "Clipboard auto-copy is turned off; saved to your local queue.",
      tone: "neutral",
    }),
    skipped_remote_ssh: Object.freeze({
      pill: "queued (SSH · tab clip copy)",
      compactPill: "queued (SSH)",
      end: "Remote SSH session detected; saved locally instead of touching remote clipboard.",
      tone: "neutral",
    }),
    skipped_headless: Object.freeze({
      pill: "queued (headless · tab clip copy)",
      compactPill: "queued",
      end: "No desktop clipboard detected; saved to your local queue.",
      tone: "neutral",
    }),
    skipped_user_owns_clipboard: Object.freeze({
      pill: "queued (clipboard busy · tab clip copy)",
      compactPill: "queued",
      end: "Preserved your existing clipboard content; suggestion is queued locally.",
      tone: "neutral",
    }),
  });

export const DOCTOR_HEALTH_WORDS: Readonly<Record<DoctorHealthKey, StatusWordEntry>> = Object.freeze({
  ok: Object.freeze({
    pill: "ready",
    compactPill: "ready",
    end: "Installed and healthy.",
    tone: "positive",
  }),
  ready: Object.freeze({
    pill: "ready",
    compactPill: "ready",
    end: "Installed and healthy.",
    tone: "positive",
  }),
  warn: Object.freeze({
    pill: "needs attention",
    compactPill: "warn",
    end: "Detected with a caveat or optional setup remaining.",
    tone: "warning",
  }),
  degraded: Object.freeze({
    pill: "needs attention",
    compactPill: "warn",
    end: "Detected with a caveat or optional setup remaining.",
    tone: "warning",
  }),
  fail: Object.freeze({
    pill: "unavailable",
    compactPill: "missing",
    end: "Not installed or failed a required local check.",
    tone: "danger",
  }),
  unavailable: Object.freeze({
    pill: "unavailable",
    compactPill: "missing",
    end: "Not installed or failed a required local check.",
    tone: "danger",
  }),
});

export const VERIFY_STATUS_WORDS: Readonly<Record<VerifyStatusKey, StatusWordEntry>> = Object.freeze({
  passed: Object.freeze({
    pill: "passed",
    compactPill: "pass",
    end: "All isolated checks succeeded.",
    tone: "positive",
  }),
  failed: Object.freeze({
    pill: "failed",
    compactPill: "fail",
    end: "One or more checks failed; review the next action below.",
    tone: "danger",
  }),
  unverified: Object.freeze({
    pill: "needs verification",
    compactPill: "unverified",
    end: "Completed without errors, but model identity or host guard proof could not be verified.",
    tone: "warning",
  }),
  skipped_uninstalled: Object.freeze({
    pill: "not installed",
    compactPill: "not installed",
    end: "Skipped because the host CLI binary was not found on PATH.",
    tone: "muted",
  }),
  skipped_unsupported_standalone: Object.freeze({
    pill: "in-session only",
    compactPill: "in-session",
    end: "Runs inside an active host session rather than standalone probes.",
    tone: "neutral",
  }),
});

export const DECISION_STATUS_WORDS: Readonly<Record<PredictionDecision, StatusWordEntry>> =
  Object.freeze({
    SUGGEST: Object.freeze({
      pill: "suggested",
      compactPill: "suggest",
      end: "Predicted a likely next prompt.",
      tone: "positive",
    }),
    ABSTAIN: Object.freeze({
      pill: "stood by",
      compactPill: "idle",
      end: "No suggestion emitted (low confidence or task complete).",
      tone: "muted",
    }),
    HUMAN_REQUIRED: Object.freeze({
      pill: "human decision needed",
      compactPill: "human needed",
      end: "Paused at a sensitive boundary for your confirmation.",
      tone: "warning",
    }),
  });

export const CACHE_STATUS_WORDS: Readonly<Record<CacheVerificationStatus, StatusWordEntry>> =
  Object.freeze({
    verified_hit: Object.freeze({
      pill: "cache hit",
      compactPill: "hit",
      end: "Prompt prefix was served from provider KV-Cache.",
      tone: "positive",
    }),
    verified_miss: Object.freeze({
      pill: "cache miss",
      compactPill: "miss",
      end: "Prompt prefix was not cached on this turn.",
      tone: "warning",
    }),
    expired_or_compacted: Object.freeze({
      pill: "cache expired",
      compactPill: "expired",
      end: "Previous prompt cache expired or session was compacted.",
      tone: "neutral",
    }),
    unverified: Object.freeze({
      pill: "cache unverified",
      compactPill: "n/a",
      end: "Host did not report cache token counters for this turn.",
      tone: "muted",
    }),
  });

export const SOUL_STATUS_WORDS: Readonly<Record<SoulRuleStatus, StatusWordEntry>> = Object.freeze({
  hypothesis: Object.freeze({
    pill: "draft",
    compactPill: "draft",
    end: "Observed once; needs more recurring evidence before becoming active.",
    tone: "muted",
  }),
  emerging: Object.freeze({
    pill: "learning",
    compactPill: "learning",
    end: "Backed by recurring evidence and active in suggestions.",
    tone: "neutral",
  }),
  confirmed: Object.freeze({
    pill: "confirmed",
    compactPill: "confirmed",
    end: "Confirmed preference applied to predictions.",
    tone: "positive",
  }),
  deprecated: Object.freeze({
    pill: "retired",
    compactPill: "retired",
    end: "Superseded or reverted; no longer applied.",
    tone: "muted",
  }),
});

export const V2_MODE_WORDS: Readonly<Record<V2ModeKey, StatusWordEntry>> = Object.freeze({
  enabled: Object.freeze({
    pill: "V2 active",
    compactPill: "V2 on",
    end: "Opt-in auto-continuation is enabled with safety caps and kill switches.",
    tone: "positive",
  }),
  disabled: Object.freeze({
    pill: "V1 clipboard-only",
    compactPill: "V1 safe",
    end: "Safe default: suggestions stay in your clipboard and local queue.",
    tone: "neutral",
  }),
  disarmed: Object.freeze({
    pill: "disarmed",
    compactPill: "disarmed",
    end: "Auto-continuation is paused by an active disarm scope.",
    tone: "warning",
  }),
  paused: Object.freeze({
    pill: "waiting for you",
    compactPill: "paused",
    end: "Session paused for your decision before continuing.",
    tone: "warning",
  }),
});

export const STATUS_WORDS = Object.freeze({
  statusline: STATUSLINE_STATUS_WORDS,
  clipboard: CLIPBOARD_STATUS_WORDS,
  doctor: DOCTOR_HEALTH_WORDS,
  verify: VERIFY_STATUS_WORDS,
  decision: DECISION_STATUS_WORDS,
  cache: CACHE_STATUS_WORDS,
  soul: SOUL_STATUS_WORDS,
  v2: V2_MODE_WORDS,
});

function interpolateShortcut(template: string, shortcut?: string): string {
  if (!shortcut) return template;
  return template.replace(/\{shortcut\}/g, shortcut);
}

/** Resolve canonical `pill`, `compactPill`, and `end` copy for a statusline state. */
export function getStatuslineWord(
  state: StatuslineStateKey,
  options: { shortcut?: string; clipboardStatus?: ClipboardWriteStatus | null } = {},
): StatusWordEntry {
  if (state === "clipboard_ready") {
    const base = STATUSLINE_STATUS_WORDS.clipboard_ready;
    return {
      pill: interpolateShortcut(base.pill, options.shortcut ?? "Cmd+V"),
      compactPill: interpolateShortcut(base.compactPill, options.shortcut ?? "Cmd+V"),
      end: interpolateShortcut(base.end, options.shortcut ?? "Cmd+V"),
      tone: base.tone,
    };
  }
  if (
    (state === "queued" || state === "clipboard_failed" || state === "clipboard_disabled") &&
    options.clipboardStatus &&
    options.clipboardStatus !== "written"
  ) {
    return CLIPBOARD_STATUS_WORDS[options.clipboardStatus];
  }
  return STATUSLINE_STATUS_WORDS[state];
}

/** Resolve canonical status wording for any verify probe/agent status. */
export function getVerifyStatusWord(status: VerifyStatusKey): StatusWordEntry {
  return VERIFY_STATUS_WORDS[status];
}

/** Resolve canonical status wording for any doctor health status. */
export function getDoctorHealthWord(status: DoctorHealthKey): StatusWordEntry {
  return DOCTOR_HEALTH_WORDS[status];
}

/** Resolve canonical status wording for a clipboard write or manager status. */
export function getClipboardStatusWord(status: ClipboardWriteStatus | string): StatusWordEntry {
  if (Object.prototype.hasOwnProperty.call(CLIPBOARD_STATUS_WORDS, status)) {
    return CLIPBOARD_STATUS_WORDS[status as ClipboardWriteStatus];
  }
  return {
    pill: "queued (tab clip copy)",
    compactPill: "queued",
    end: "Saved safely to your local queue. Run `tab clip copy` to copy it.",
    tone: "neutral",
  };
}

/** Resolve canonical status wording for a SOUL rule status. */
export function getSoulStatusWord(status: SoulRuleStatus): StatusWordEntry {
  return SOUL_STATUS_WORDS[status];
}

/** Resolve canonical status wording for a KV-Cache verification status. */
export function getCacheStatusWord(status: CacheVerificationStatus): StatusWordEntry {
  return CACHE_STATUS_WORDS[status];
}

/** Resolve canonical status wording for a prediction decision. */
export function getDecisionStatusWord(decision: PredictionDecision): StatusWordEntry {
  return DECISION_STATUS_WORDS[decision];
}

/** Resolve canonical status wording for a V2 governance mode. */
export function getV2ModeWord(mode: V2ModeKey): StatusWordEntry {
  return V2_MODE_WORDS[mode];
}
