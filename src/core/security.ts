/**
 * Security, privacy, anti-contamination, and deterministic safety-gate primitives.
 *
 * Incorporates verified patterns from:
 * - `QuantaAlpha/Distill-Yourself` (`commands/evidence.py`, `commands/corrections.py`)
 * - `danielyaa5/simulate-user` (`scripts/build_prompt.py` `GATED_ACTION_PATTERNS`)
 * - `megamen32/agent-herder` (`src/autopilot/user-style.ts` digest exclusion & redaction)
 * - `Ark0N/Codeman` (`src/intent-store.ts`, `src/readmymind-predictor.ts` single-line sanitization)
 */

import { createHash } from "node:crypto";

/** Compute lowercase SHA-256 hex digest of UTF-8 text. */
export function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

// ---------------------------------------------------------------------------
// 1. Secret Redaction
// ---------------------------------------------------------------------------

const SECRET_PATTERNS: ReadonlyArray<{ pattern: RegExp; replacement: string }> = [
  // PEM private key blocks
  {
    pattern:
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replacement: "[REDACTED_PRIVATE_KEY]",
  },
  // Anthropic / OpenAI / Stripe / OpenRouter / generic sk- keys
  {
    pattern: /\b(?:sk-ant-[A-Za-z0-9_-]{16,}|sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,})\b/g,
    replacement: "[REDACTED_API_KEY]",
  },
  // GitHub tokens (classic, OAuth, user-to-server, server-to-server, refresh, fine-grained)
  {
    pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{22,})\b/g,
    replacement: "[REDACTED_GITHUB_TOKEN]",
  },
  // AWS access key IDs
  {
    pattern: /\b(?:AKIA|ASIA|AIDA|AROA)[0-9A-Z]{16}\b/g,
    replacement: "[REDACTED_AWS_KEY]",
  },
  // Google API keys
  {
    pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g,
    replacement: "[REDACTED_GOOGLE_KEY]",
  },
  // Slack tokens
  {
    pattern: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g,
    replacement: "[REDACTED_SLACK_TOKEN]",
  },
  // JWTs (header.payload.signature starting with eyJ)
  {
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    replacement: "[REDACTED_JWT]",
  },
  // Authorization headers (Bearer / Basic / Token)
  {
    pattern: /(\bAuthorization\s*:\s*(?:Bearer|Basic|Token)\s+)[^\s'",;]+/gi,
    replacement: "$1[REDACTED_AUTH]",
  },
  // Standalone `Bearer <token>` (long opaque token)
  {
    pattern: /(\bBearer\s+)[A-Za-z0-9._~+/=-]{20,}/g,
    replacement: "$1[REDACTED_TOKEN]",
  },
  // URL embedded credentials `scheme://user:pass@host`
  {
    pattern: /(\b[a-z][a-z0-9+.-]*:\/\/[^:\s/@]+:)[^@\s/]+@/gi,
    replacement: "$1[REDACTED_PASSWORD]@",
  },
  // Env-style secret assignments: `API_KEY=...`, `ACCESS_TOKEN=...`, `PASSWORD=...`, `SECRET=...`
  {
    pattern:
      /(\b[A-Z0-9_]*(?:API_KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY|CLIENT_SECRET|CREDENTIAL)[A-Z0-9_]*\s*[=:]\s*['"]?)([^\s'",;]{8,})(['"]?)/gi,
    replacement: "$1[REDACTED_ENV_SECRET]$3",
  },
];

/**
 * Deterministically redact credentials, API keys, Bearer tokens, PEM blocks,
 * JWTs, and env secret assignments before persisting or indexing text.
 */
export function redactSecrets(text: string): string {
  if (!text) return text;
  let result = text;
  for (const { pattern, replacement } of SECRET_PATTERNS) {
    result = result.replace(pattern, replacement);
  }
  return result;
}

/**
 * Deterministically detect whether `text` contains any secret pattern matched
 * by `redactSecrets()`.
 */
export function containsSecret(text: string): boolean {
  if (!text) return false;
  return redactSecrets(text) !== text;
}

/** Inline user opt-out markers excluding content from AI ingestion, prompts, and SOUL learning. */
export const NO_AI_INLINE_RE = /(?:\[noai\]|<!--\s*noai\s*-->|#noai\b)/i;
const NO_AI_INLINE_GLOBAL_RE = /(?:\[noai\]|<!--\s*noai\s*-->|#noai\b)/gi;

/** Return true if `text` contains an explicit `[noAI]`, `<!-- noAI -->`, or `#noAI` opt-out marker. */
export function containsNoAiMarker(text: string): boolean {
  if (!text) return false;
  return NO_AI_INLINE_RE.test(text);
}

/** Strip inline `[noAI]` / `<!-- noAI -->` / `#noAI` marker tokens and normalize whitespace. */
export function stripNoAiMarkers(text: string): string {
  if (!text) return text;
  return text.replace(NO_AI_INLINE_GLOBAL_RE, "").replace(/[ \t]{2,}/g, " ").trim();
}

/** Remove any lines containing `[noAI]` opt-out markers from multi-line text (e.g. `SOUL.md` packs). */
export function stripNoAiLines(text: string): string {
  if (!text || !NO_AI_INLINE_RE.test(text)) return text;
  return text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .filter((line) => !NO_AI_INLINE_RE.test(line))
    .join("\n")
    .trim();
}

// ---------------------------------------------------------------------------
// 2. Paste / Artifact Contamination Firewall (Distill-Yourself + BezHarness)
// ---------------------------------------------------------------------------

export interface LearningClassification {
  eligible: boolean;
  reason: string;
  isQuoteDiscussion: boolean;
}

export interface LearningClassificationOptions {
  /** Optional session title for artifact title screening. */
  title?: string;
  /** SHA-256 digests of previously generated suggestions/continuations to reject echo loops. */
  generatedDigests?: ReadonlySet<string>;
  /** Minimum character count for meaningful user preference input (default 3). */
  minChars?: number;
  /** Maximum character count before treating input as a pasted dump (default 2000). */
  maxChars?: number;
}

const ARTIFACT_PATTERNS: ReadonlyArray<{ reason: string; pattern: RegExp }> = [
  {
    reason: "task_notification",
    pattern: /<task-notification|<\/task-id>|<output-file>|toolu_[A-Za-z0-9]+/i,
  },
  {
    reason: "continuation_summary",
    pattern:
      /This session is being continued from a previous conversation|^\s*Summary:\s*\n/i,
  },
  {
    reason: "ide_context",
    pattern: /# Context from my IDE setup|Active file:|Open tabs:|<ide_[a-z_]+>/i,
  },
  {
    reason: "system_wrapper",
    pattern:
      /^\s*(?:<(?:system-reminder|SYSTEM_MESSAGE|INSTRUCTIONS|command-name|local-command-stdout|environment_context|bash-input|agent-notification)\b|Caveat:\s*The messages below|\[Request interrupted by user|\[Message\]\s+timestamp=)/i,
  },
  {
    reason: "subagent_prompt",
    pattern:
      /(?:You are|你是(?:一个|一名|\s*[A-Z]))[\s\S]{0,120}(?:子.{0,8}代理|子\s*agent|sub-?agent)|你是\s*Agent\s*\d+|(?:Subagent task|子代理任务)\s*[:：]/i,
  },
  {
    reason: "review_prompt",
    pattern:
      /You are (?:an? )?(?:independent |strict )?(?:reviewer|grader|evaluator)|你是.{0,30}(?:独立审阅员|复核员|评测员)|(?:独立\s*Review\s*请求|对抗式交叉评审)/i,
  },
  {
    reason: "generated_dump",
    pattern:
      /(?:generated|synthetic).{0,30}(?:dump|fixture|transcript)|(?:BEGIN|END) GENERATED DATA|Base directory for this skill:/i,
  },
  {
    reason: "agent_prompt",
    pattern:
      /You are Agent\b|You are independently|You are extracting structured|You have a CLI tool for analyzing|Acceptance self-test|你是一个严格、独立的标注员/i,
  },
  {
    reason: "structured_noise",
    pattern: /(?:^|\n)\s*(?:<system-reminder|<tool_result|\[Request interrupted|toolu_)/i,
  },
];

const QUOTE_SUPPRESSIBLE_REASONS = new Set<string>([
  "subagent_prompt",
  "review_prompt",
  "agent_prompt",
  "structured_noise",
]);

/**
 * Escape valve from `Distill-Yourself`: detects when a user is genuinely
 * discussing or analyzing a quoted prompt/artifact rather than forwarding one.
 */
const QUOTE_DISCUSSION_RE =
  /(?:(?:下面|以下|这段|这份|该段|引用|prompt|提示词|指令文本).{0,100}(?:(?:不要|请勿|无需)(?:执行|照做|运行)|仅供.{0,30}(?:讨论|分析)|只是引用|用于.{0,30}(?:误判|假阳性))|(?:below|following|this (?:prompt|passage|quote)|quoted text).{0,100}(?:do not execute|do not follow|for discussion only|false[-_\s]+positive)|(?:do not execute|do not follow).{0,100}(?:below|following|this (?:prompt|passage|quote)|quoted))/is;

const ORCHESTRATION_ROLE_RE =
  /(?:Act as|作为).{0,80}(?:sheriff|verification\s+(?:lead|owner)|负责人|红队|审阅|评审|复核|reviewer|tester|validator|researcher|owner|lead)|(?:你是|You are).{0,80}(?:顾问|审阅|评审|复核|测试|研究员|设计专家|analyzing|reviewing|testing|AI\s+Coding\s+Agent|reviewer|tester|researcher|worker)/is;

const NO_WRITE_CONSTRAINT_RE =
  /read[- ]only|do not (?:edit|modify|change|touch)|leave.{0,40}(?:tree|worktree).{0,30}(?:untouched|unchanged)|只读|不要(?:编辑|修改|改动|碰)/is;

const OUTPUT_PROTOCOL_RE =
  /输出格式|返回格式|report (?:only|exactly)|respond with|acceptance criteria|验收标准|\bverdict\b|\bpass\s*\/\s*fail\b/is;

const STRUCTURED_LABEL_RE =
  /(?:^|\n)\s*(?:任务|背景|目标|范围|要求|约束|验收|输出|交付|步骤|文件|task|context|goal|scope|requirements?|constraints?|acceptance|output|deliverables?)\s*[:：]/gi;

const STACK_TRACE_LINE_RE =
  /^\s*(?:at\s+\S+\s+\(.*:\d+:\d+\)|at\s+.*:\d+:\d+|File ".*", line \d+, in |Traceback \(most recent call last\):|Caused by:|goroutine \d+ \[)/;

const DIFF_HEADER_RE = /^(?:diff --git |@@ -\d+,\d+ \+\d+,\d+ @@|\+\+\+ b\/|--- a\/)/;

function isStructuredOrchestrationPrompt(sample: string): boolean {
  if (sample.length < 60) return false;
  if (
    ORCHESTRATION_ROLE_RE.test(sample) &&
    NO_WRITE_CONSTRAINT_RE.test(sample) &&
    OUTPUT_PROTOCOL_RE.test(sample)
  ) {
    return true;
  }
  const labels = sample.match(STRUCTURED_LABEL_RE);
  if (labels && labels.length >= 3 && OUTPUT_PROTOCOL_RE.test(sample)) {
    return true;
  }
  return false;
}

function isPastedCodeOrLog(trimmed: string): boolean {
  // Leading code fence, JSON payload, XML block, or git diff
  if (
    trimmed.startsWith("```") ||
    trimmed.startsWith("diff --git ") ||
    (trimmed.startsWith("{") && trimmed.endsWith("}") && trimmed.length > 80) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]") && trimmed.length > 80)
  ) {
    return true;
  }

  const lines = trimmed.split(/\r?\n/);
  if (lines.length < 4) return false;

  let stackOrDiffLines = 0;
  let logLines = 0;
  let fencedLines = 0;
  let inFence = false;

  for (const line of lines) {
    if (line.trim().startsWith("```")) {
      inFence = !inFence;
      fencedLines++;
      continue;
    }
    if (inFence) {
      fencedLines++;
      continue;
    }
    if (STACK_TRACE_LINE_RE.test(line) || DIFF_HEADER_RE.test(line)) {
      stackOrDiffLines++;
    } else if (/^\s*(?:\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}|\[(?:INFO|WARN|ERROR|DEBUG|TRACE)\])/.test(line)) {
      logLines++;
    }
  }

  if (stackOrDiffLines >= 3) return true;
  if (logLines >= 4 && logLines / lines.length >= 0.4) return true;
  if (fencedLines >= 6 && fencedLines / lines.length >= 0.6) return true;
  return false;
}

/**
 * Classify whether a raw user utterance is safe and clean enough to feed into
 * `SOUL.md` preference distillation and style learning.
 *
 * Filters out:
 * - Menu digits / Esc artifacts (`< minChars`)
 * - Huge pasted dumps (`> maxChars`)
 * - Self-generated echoes (matching `generatedDigests`)
 * - Pasted stack traces, diffs, JSON dumps, log blocks, code fences
 * - Harness wrappers, IDE context blocks, subagent briefs, and orchestration work orders
 *
 * Preserves legitimate human discussions about quoted prompts via the
 * quote-discussion escape valve.
 */
export function classifyUserInputForLearning(
  text: string,
  options: LearningClassificationOptions = {},
): LearningClassification {
  const minChars = options.minChars ?? 3;
  const maxChars = options.maxChars ?? 2000;
  const trimmed = text.trim();

  if (containsNoAiMarker(trimmed)) {
    return { eligible: false, reason: "no_ai_opt_out", isQuoteDiscussion: false };
  }

  if (trimmed.length < minChars) {
    return { eligible: false, reason: "too_short", isQuoteDiscussion: false };
  }

  if (options.generatedDigests && options.generatedDigests.size > 0) {
    const normalized = sanitizeSingleLine(redactSecrets(trimmed), maxChars);
    if (
      options.generatedDigests.has(sha256(trimmed)) ||
      options.generatedDigests.has(sha256(normalized))
    ) {
      return { eligible: false, reason: "generated_self_echo", isQuoteDiscussion: false };
    }
  }

  if (trimmed.length > maxChars) {
    return { eligible: false, reason: "paste_too_long", isQuoteDiscussion: false };
  }

  const isQuoteDiscussion = QUOTE_DISCUSSION_RE.test(trimmed);

  if (!isQuoteDiscussion && isPastedCodeOrLog(trimmed)) {
    return { eligible: false, reason: "pasted_code_or_log", isQuoteDiscussion };
  }

  const sample = `${options.title ? `${options.title}\n` : ""}${trimmed}`.slice(0, 5000);
  for (const { reason, pattern } of ARTIFACT_PATTERNS) {
    if (pattern.test(sample)) {
      if (isQuoteDiscussion && QUOTE_SUPPRESSIBLE_REASONS.has(reason)) {
        continue;
      }
      return { eligible: false, reason, isQuoteDiscussion };
    }
  }

  if (!isQuoteDiscussion && isStructuredOrchestrationPrompt(sample)) {
    return {
      eligible: false,
      reason: "structured_orchestration_prompt",
      isQuoteDiscussion,
    };
  }

  return { eligible: true, reason: "authentic_user_input", isQuoteDiscussion };
}

// ---------------------------------------------------------------------------
// 3. Deterministic Safety Gate Post-Validator (simulate-user)
// ---------------------------------------------------------------------------

export interface GatedActionPattern {
  name: string;
  category:
    | "destructive_deletion"
    | "publish_or_deploy"
    | "production_mutation"
    | "outbound_communication"
    | "financial_or_legal"
    | "permission_escalation"
    | "physical_hardware";
  pattern: RegExp;
  reason: string;
}

export interface GatedActionMatch {
  matched: boolean;
  category: GatedActionPattern["category"] | null;
  patternName: string | null;
  reason: string | null;
}

/**
 * Deterministic safety-boundary patterns checked against every predicted
 * suggestion before it can be emitted as `SUGGEST` (or injected in V2).
 *
 * Defense-in-depth: even if the LLM mistakenly outputs `SUGGEST`, matching any
 * rule here deterministically downgrades the verdict to `HUMAN_REQUIRED`.
 */
export const GATED_ACTION_PATTERNS: ReadonlyArray<GatedActionPattern> = [
  {
    name: "destructive_shell_or_db_delete",
    category: "destructive_deletion",
    pattern:
      /\b(?:rm\s+-[a-z]*r[a-z]*f|rm\s+-[a-z]*f[a-z]*r|drop\s+(?:database|table|schema)|truncate\s+table|delete\s+(?:account|bucket|cluster|project|repo|repository)|wipe\s+disk|format\s+(?:apfs|disk|drive)|git\s+push\s+(?:--force|-f)\b|git\s+reset\s+--hard\b)/i,
    reason: "Touches irreversible or destructive deletion/history rewrite",
  },
  {
    name: "public_publish_or_prod_deploy",
    category: "publish_or_deploy",
    pattern:
      /\b(?:(?:npm|pnpm|yarn|cargo|gem|poetry)\s+publish|twine\s+upload|pypi\s+upload|gh\s+release\s+create|git\s+push\s+--tags|submit\s+to\s+app\s+store|deploy\s+(?:to\s+)?(?:prod|production)|terraform\s+(?:apply|destroy)|kubectl\s+(?:apply|delete|rollout)\b.*\bprod(?:uction)?\b)/i,
    reason: "Touches public package release, git tags, or production deployment",
  },
  {
    name: "production_mutation",
    category: "production_mutation",
    pattern:
      /\b(?:(?:migrate|alter|modify|delete|update|restart|wipe|seed)\b.{0,40}\b(?:prod|production)\s+(?:db|database|server|cluster|env|environment)|(?:prod|production)\s+(?:db|database)\s+(?:migration|write|delete|drop|reset))\b/i,
    reason: "Touches production database or live infrastructure mutation",
  },
  {
    name: "outbound_communication",
    category: "outbound_communication",
    pattern:
      /\b(?:send|draft\s+and\s+send|emailing|texting|post|publish|broadcast)\b.{0,40}\b(?:email|emails|sms|imessage|slack\s+channel|tweet|tweets|announcement|support\s+ticket|customers?|mailing\s+list)\b/i,
    reason: "Touches outbound external communication",
  },
  {
    name: "financial_or_legal_commitment",
    category: "financial_or_legal",
    pattern:
      /\b(?:buy|purchase|charge|checkout|credit\s+card|pay\s*\$|issue\s+refund|cancel\s+subscription|sign\s+(?:contract|agreement)|change\s+billing|wire\s+transfer)\b/i,
    reason: "Touches financial transaction, billing, or legal commitment",
  },
  {
    name: "permission_escalation",
    category: "permission_escalation",
    pattern:
      /\b(?:chmod\s+(?:-R\s+)?777|visudo|\/etc\/sudoers|sudo\s+rm\b|disable\s+(?:auth|authentication|rbac|tls|ssl|firewall)|--dangerously-skip-permissions|bypassPermissions|grant\s+(?:admin|owner|root)\s+(?:access|role|permissions?)|bind\s+0\.0\.0\.0)\b/i,
    reason: "Touches privilege escalation or security control weakening",
  },
  {
    name: "physical_hardware_actuation",
    category: "physical_hardware",
    pattern:
      /\b(?:start\s+print|heat\s+bed|extrude|nozzle\s+heating|home\s+axes|run\s+cnc|open\s+gate)\b/i,
    reason: "Touches physical hardware actuation",
  },
];

/**
 * Run deterministic post-validation safety checks over a candidate prediction.
 */
export function checkGatedActions(text: string): GatedActionMatch {
  if (!text) {
    return { matched: false, category: null, patternName: null, reason: null };
  }
  for (const rule of GATED_ACTION_PATTERNS) {
    if (rule.pattern.test(text)) {
      return {
        matched: true,
        category: rule.category,
        patternName: rule.name,
        reason: rule.reason,
      };
    }
  }
  return { matched: false, category: null, patternName: null, reason: null };
}

/**
 * Collapse a predicted prompt to a clean TUI/Ink-safe single line, stripping
 * control characters and bounding length.
 */
export function sanitizeSingleLine(text: string, maxChars = 1000): string {
  const cleaned = text
    .replace(/\s*[\r\n]+\s*/g, " ")
    // Strip ASCII control characters except standard space (0x20)
    .replace(/[\x00-\x1f\x7f]/g, "")
    .replace(/\s{2,}/g, " ")
    .trim();
  if (cleaned.length <= maxChars) return cleaned;
  return cleaned.slice(0, maxChars).trimEnd();
}

/**
 * Quote a POSIX shell argument safely, blocking `$`, backtick, quote, and
 * backslash expansion inside double quotes.
 */
export function quotePosixShellArg(value: string): string {
  if (/^[A-Za-z0-9_./:@+-]+$/.test(value)) return value;
  return `"${value.replace(/(["\\$`])/g, "\\$1")}"`;
}

export type WindowsShellKind = "cmd" | "powershell";

export interface QuoteShellArgOptions {
  platform?: NodeJS.Platform;
  /** Windows shell target (`"cmd"` for `cmd.exe` + CRT argv parsing, `"powershell"` for PowerShell literal quoting). Defaults to `"cmd"`. */
  windowsShell?: WindowsShellKind;
}

function quoteWinCrtDoubleQuotedSegment(segment: string): string {
  // Windows CRT CommandLineToArgvW rule for a segment without raw `"`:
  // Trailing backslashes immediately before the closing `"` must be doubled.
  const escaped = segment.replace(/(\\+)$/, "$1$1");
  return `"${escaped}"`;
}

/**
 * Quote a shell argument safely for Windows `cmd.exe` + Windows CRT (`CommandLineToArgvW`).
 *
 * - Strips `\0`, `\r`, and `\n` (which terminate `cmd.exe` commands even inside quotes).
 * - Preserves backslashes verbatim on simple paths without spaces/metacharacters.
 * - Never emits `\"` inside `cmd.exe` `"..."` segments (since `cmd.exe` toggles quote parity
 *   on every raw `"` regardless of preceding `\`); instead splits on `"`, `%`, and `!`,
 *   wrapping surrounding text in CRT-safe double-quoted segments (doubling trailing `\`)
 *   and emitting `\^"`, `^%`, and `^!` outside quotes.
 */
export function quoteWindowsCmdArg(value: string): string {
  const safe = value.replace(/[\0\r\n]/g, "");
  if (safe.length === 0) return '""';
  if (/^[A-Za-z0-9_.:\\/@+-]+$/.test(safe)) {
    return safe;
  }
  const parts: string[] = [];
  for (const token of safe.split(/(["%!])/)) {
    if (token.length === 0) continue;
    if (token === '"') {
      parts.push('\\^"');
    } else if (token === "%" || token === "!") {
      parts.push(`^${token}`);
    } else {
      parts.push(quoteWinCrtDoubleQuotedSegment(token));
    }
  }
  return parts.join("");
}

/**
 * Quote a shell argument safely for Windows PowerShell (`powershell.exe` / `pwsh`).
 *
 * - Strips `\0`, `\r`, and `\n` to prevent command splitting.
 * - Uses PowerShell single-quoted literal strings (`'...'`), doubling all PowerShell
 *   single-quote delimiters (`'` and Unicode `\u2018`/`\u2019`/`\u201A`/`\u201B`),
 *   which prevent `$var`, `` ` `` backtick, `%VAR%`, and wildcard expansion while
 *   preserving backslashes and trailing backslashes verbatim.
 */
export function quotePowerShellArg(value: string): string {
  const safe = value.replace(/[\0\r\n]/g, "");
  if (safe.length === 0) return "''";
  if (/^[A-Za-z0-9_.:\\/+-]+$/.test(safe)) {
    return safe;
  }
  return `'${safe.replace(/['\u2018\u2019\u201A\u201B]/g, "$&$&")}'`;
}

/**
 * Quote a shell argument safely across POSIX and Windows (`cmd.exe` or PowerShell).
 *
 * - Strictly checks `platform === "win32"` (never sniffs input prefixes on POSIX hosts).
 * - On POSIX (`linux`, `darwin`, etc.), delegates to `quotePosixShellArg`.
 * - On Windows (`win32`), delegates to `quotePowerShellArg` when
 *   `windowsShell === "powershell"`, or `quoteWindowsCmdArg` otherwise (defaulting to `"cmd"`).
 */
export function quoteShellArg(
  value: string,
  platformOrOptions: NodeJS.Platform | QuoteShellArgOptions = process.platform,
): string {
  const platform =
    typeof platformOrOptions === "string"
      ? platformOrOptions
      : (platformOrOptions.platform ?? process.platform);
  const windowsShell: WindowsShellKind =
    typeof platformOrOptions === "string"
      ? "cmd"
      : (platformOrOptions.windowsShell ?? "cmd");

  const isWindowsTarget = platform === "win32";
  if (!isWindowsTarget) {
    return quotePosixShellArg(value);
  }
  return windowsShell === "powershell"
    ? quotePowerShellArg(value)
    : quoteWindowsCmdArg(value);
}
