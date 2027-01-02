/**
 * Internal-jargon scrubbing, honest 4-boundary failure attribution, and
 * plain-language diagnostics with concrete next-action guidance.
 *
 * Raw technical details (stack traces, internal enum keys, raw exit codes)
 * are scrubbed from primary human-facing output and revealed only behind
 * explicit `--verbose` / expandable diagnostic views.
 */

import { redactSecrets } from "../core/index.ts";
import { STATUS_WORDS } from "./status-words.ts";

export type DiagnosticBoundary =
  | "vendor_model"
  | "network_route"
  | "auth"
  | "local_cli_config";

export interface PlainDiagnostic {
  readonly boundary: DiagnosticBoundary;
  readonly boundaryLabel: string;
  readonly summary: string;
  readonly nextAction: string;
  readonly rawDetail?: string;
}

const BOUNDARY_LABELS: Readonly<Record<DiagnosticBoundary, string>> = Object.freeze({
  vendor_model: "Provider / Model",
  network_route: "Network / Route",
  auth: "Authentication",
  local_cli_config: "Local CLI / Config",
});

const JARGON_REPLACEMENTS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bskipped_uninstalled\b/g, STATUS_WORDS.verify.skipped_uninstalled.pill],
  [/\bskipped_unsupported_standalone\b/g, STATUS_WORDS.verify.skipped_unsupported_standalone.pill],
  [/\bskipped_user_owns_clipboard\b/g, "clipboard busy (preserved your copy)"],
  [/\bskipped_remote_ssh\b/g, "remote SSH session (saved to queue)"],
  [/\bskipped_headless\b/g, "headless environment (saved to queue)"],
  [/\bskipped_disabled\b/g, "clipboard auto-copy disabled"],
  [/\bverified_hit\b/g, STATUS_WORDS.cache.verified_hit.pill],
  [/\bverified_miss\b/g, STATUS_WORDS.cache.verified_miss.pill],
  [/\bexpired_or_compacted\b/g, STATUS_WORDS.cache.expired_or_compacted.pill],
  [/\bHUMAN_REQUIRED\b/g, STATUS_WORDS.decision.HUMAN_REQUIRED.pill],
  [/\bv1_reliability_gate_unmet\b/g, "V1 readiness gate not met yet"],
  [/\bconfirmation_required\b/g, "explicit confirmation required"],
  [/\boverride_reason_required\b/g, "override reason required"],
  [/\bdiscarded_stale\b/g, "expired after newer activity"],
  [/\bmodel_abstained\b/g, "model stood by cleanly"],
  [/\bempty_response\b/g, "model returned an empty response"],
  [/\bseat[_-]?id\s*[:=]\s*[A-Za-z0-9_.:-]+/gi, "internal worker"],
  [/\bENOENT\b/g, "file or command not found"],
  [/\bEACCES\b/g, "permission denied"],
  [/\bEPERM\b/g, "operation not permitted"],
  [/\bECONNREFUSED\b/g, "connection refused"],
  [/\bETIMEDOUT\b/g, "request timed out"],
  [/\bENOTFOUND\b/g, "host could not be resolved"],
  [/\bEPIPE\b/g, "process closed early"],
  [/\bERR_MODULE_NOT_FOUND\b/g, "missing local module"],
];

const STACK_FRAME_RE = /^\s*at\s+(?:.+?\s+\(.*:\d+:\d+\)|.*:\d+:\d+)\s*$/gm;
const NODE_INTERNAL_STACK_RE = /\s+at\s+[^\n]+(?:\(node:[^)]+\)|:\d+:\d+\)?)/g;

/**
 * Scrub secrets, stack traces, raw internal enum tokens, and cryptic OS error
 * codes from user-facing text so primary output reads in plain language.
 */
export function scrubInternalJargon(text: string): string {
  if (!text) return "";
  let cleaned = redactSecrets(text);
  cleaned = cleaned.replace(STACK_FRAME_RE, "");
  cleaned = cleaned.replace(NODE_INTERNAL_STACK_RE, "");

  for (const [pattern, replacement] of JARGON_REPLACEMENTS) {
    cleaned = cleaned.replace(pattern, replacement);
  }

  return cleaned
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join(" ")
    .replace(/\s{2,}/g, " ")
    .trim();
}

const AUTH_RE =
  /\b(?:401|403|unauthori[sz]ed|forbidden|invalid[_\s]+api[_\s]+key|auth(?:entication)?\s+(?:failed|required|error)|token\s+expired|not\s+logged\s+in|login\s+required)\b/i;

const NETWORK_RE =
  /\b(?:ECONNREFUSED|ETIMEDOUT|ENOTFOUND|ECONNRESET|EHOSTUNREACH|socket\s+hang\s+up|fetch\s+failed|network\s+error|timed?\s*out|502|503|504|bad\s+gateway|service\s+unavailable|proxy|connection\s+refused)\b/i;

const VENDOR_MODEL_RE =
  /\b(?:429|rate\s+limit|overloaded|model\s+(?:not\s+found|mismatch|identity|error)|provider\s+(?:error|mismatch|unavailable)|(?:anthropic|openai|gemini)\s+(?:api|provider|model|error|rate\s+limit|overloaded|quota|service|endpoint)|context\s+(?:length|window)|json\s+contract|empty_response|abstain|quota\s+exceeded)\b/i;

const LOCAL_CLIPBOARD_RE = /\b(?:clipboard|pbcopy|xclip|wl-copy|xsel)\b/i;
const LOCAL_TAB_CONFIG_RE = /\bconfig\.json\b|\.tab\//i;
const LOCAL_HOST_HOOK_RE = /\b(?:settings\.json|hooks\.json|statusLine|not-installed)\b|\bhook\b/i;
const LOCAL_BINARY_MISSING_RE = /\bbinary\s+(?:not\s+found|missing)\b|\bnot\s+installed\b/i;
const LOCAL_FS_ERROR_RE = /\b(?:ENOENT|EACCES|EPERM)\b/;

function classifyDiagnosticText(
  text: string,
): { boundary: DiagnosticBoundary; nextAction: string } | null {
  if (!text.trim()) return null;

  if (AUTH_RE.test(text)) {
    return {
      boundary: "auth",
      nextAction:
        "Check your host coding-agent login or API credentials, then re-run `tab doctor`.",
    };
  }
  if (NETWORK_RE.test(text)) {
    return {
      boundary: "network_route",
      nextAction:
        "Check your network/proxy connection or local host daemon socket, then retry.",
    };
  }
  if (LOCAL_CLIPBOARD_RE.test(text)) {
    return {
      boundary: "local_cli_config",
      nextAction:
        "Use `tab clip latest` or `tab clip copy` to recover the queued suggestion locally.",
    };
  }
  if (LOCAL_TAB_CONFIG_RE.test(text)) {
    return {
      boundary: "local_cli_config",
      nextAction:
        "Check your local CLI installation and `~/.tab/config.json`, or run `tab doctor --verbose` for technical details.",
    };
  }
  if (LOCAL_HOST_HOOK_RE.test(text)) {
    return {
      boundary: "local_cli_config",
      nextAction:
        "Run `tab install <agent> --dry-run` to preview hook setup, then `tab install <agent>`.",
    };
  }
  if (LOCAL_BINARY_MISSING_RE.test(text)) {
    return {
      boundary: "local_cli_config",
      nextAction:
        "Install the host CLI on PATH or target an installed agent with `--agent <id>`.",
    };
  }
  if (LOCAL_FS_ERROR_RE.test(text)) {
    return {
      boundary: "local_cli_config",
      nextAction:
        "Check local file paths and permissions, or run `tab doctor --verbose` for technical details.",
    };
  }
  if (VENDOR_MODEL_RE.test(text)) {
    return {
      boundary: "vendor_model",
      nextAction:
        "Wait briefly or check your active host model/provider settings, then re-run `tab verify`.",
    };
  }

  return null;
}

/**
 * Deterministically attribute an error or diagnostic message to one of the
 * 4 honest failure boundaries with a plain-language summary and next action.
 *
 * Evaluates `rawText` first so a caller's `contextHint` (e.g. `"hook"`) never
 * overrides an explicit `vendor_model`, `auth`, or `network_route` error in
 * the actual error message; `contextHint` only disambiguates ambiguous errors.
 */
export function diagnoseFailure(rawError: unknown, contextHint?: string): PlainDiagnostic {
  const rawText =
    rawError instanceof Error
      ? rawError.stack || rawError.message
      : typeof rawError === "string"
        ? rawError
        : String(rawError);
  const redactedRaw = redactSecrets(rawText).trim();
  const scrubbed = scrubInternalJargon(
    rawError instanceof Error ? rawError.message : rawText,
  );

  const matched =
    classifyDiagnosticText(rawText) ??
    (contextHint ? classifyDiagnosticText(contextHint) : null);

  const boundary: DiagnosticBoundary = matched?.boundary ?? "local_cli_config";
  const nextAction =
    matched?.nextAction ??
    "Check your local CLI installation and `~/.tab/config.json`, or run `tab doctor --verbose` for technical details.";

  return {
    boundary,
    boundaryLabel: BOUNDARY_LABELS[boundary],
    summary: scrubbed || "An unexpected issue occurred.",
    nextAction,
    ...(redactedRaw && redactedRaw !== scrubbed ? { rawDetail: redactedRaw } : {}),
  };
}

/**
 * Format a `PlainDiagnostic` for CLI human output.
 * Keeps primary output concise and jargon-free; reveals redacted raw details
 * only when `options.verbose === true`.
 */
export function formatPlainDiagnostic(
  diag: PlainDiagnostic,
  options: { verbose?: boolean } = {},
): string {
  const lines = [
    `[${diag.boundaryLabel}] ${diag.summary}`,
    `  Next action: ${diag.nextAction}`,
  ];
  if (options.verbose && diag.rawDetail) {
    lines.push(`  Technical detail: ${diag.rawDetail}`);
  }
  return lines.join("\n");
}
