/**
 * Host Coding-Agent adapter contract for `tab-intent`.
 *
 * Every adapter (Claude Code, Codex, Antigravity CLI, Pi) implements this
 * interface while strictly delegating model selection, provider routing, and
 * credentials to the host coding agent's active session.
 */

import type { AgentId, CacheMetrics, SessionRef, VisibleTurn } from "../core/types.ts";

/**
 * Environment variable exported on all spawned prediction branches so host
 * lifecycle hooks can prevent recursive triggering and activate fail-closed
 * `PreToolUse` tool-blocking guards.
 */
export const TAB_PREDICT_BRANCH_ENV = "TAB_PREDICT_BRANCH" as const;
export const TAB_PREDICT_BRANCH_VALUE = "1" as const;

/** Returns true when executing inside a `tab` ephemeral prediction branch. */
export function isPredictionBranchProcess(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[TAB_PREDICT_BRANCH_ENV] === TAB_PREDICT_BRANCH_VALUE;
}

export interface AdapterCapabilities {
  agent: AgentId;
  displayName: string;
  /** Supports Form A ephemeral branch/fork off the active session without mutating parent history. */
  supportsNativeFork: boolean;
  /**
   * Supports isolated out-of-process `standalone: true` branch predictions without an
   * active host daemon thread or in-process runtime handle (used by `tab verify` and
   * `tab eval --live`).
   */
  supportsStandaloneBranchPrediction: boolean;
  /** Can hard-block tool execution while preserving tool declarations in the KV-Cache prefix. */
  supportsToolBlockingWithPrefixIntact: boolean;
  /** Exposes real host/provider KV-Cache token counters on branch responses. */
  exposesCacheTokenMetrics: boolean;
  /** Supports a native lifecycle Stop / settled hook. */
  supportsStopHook: boolean;
  /** Host natively supports non-blocking async Stop hooks (otherwise adapter spawns detached worker). */
  supportsAsyncStopHook: boolean;
  /** Host supports synchronous V2 continuation injection when explicitly enabled. */
  supportsV2ContinuationInject: boolean;
  /** Known upstream protocol or KV-Cache caveats surfaced honestly in `tab doctor` & telemetry. */
  knownCaveats: string[];
}

/**
 * Normalized stop / turn-settled payload parsed from any host's native hook
 * stdin JSON or in-process extension event.
 */
export interface StopEventContext {
  agent: AgentId;
  sessionId: string;
  cwd: string;
  turnId?: string;
  transcriptPath?: string;
  model?: string;
  provider?: string;
  effort?: string;
  permissionMode?: string;
  /** Final assistant visible text if supplied directly by the host (avoids transcript flush lag). */
  lastAssistantMessage?: string | null;
  /** Latest user input if supplied directly by the host. */
  lastUserInput?: string | null;
  /** Stable host-native identifier for `lastUserInput` (prevents re-registering old human input across auto-continued leaves). */
  lastUserMessageId?: string | null;
  /** Stable host-native message index for `lastUserInput` when available. */
  lastUserMessageIndex?: number;
  /** Structured tool outcomes from the prior turn when exposed by the host. */
  toolOutcomes?: ReadonlyArray<{
    tool: string;
    status: "passed" | "failed" | "partial" | "timeout" | "skipped" | "unknown";
    detail?: string;
  }>;
  /** True when the host indicates this stop came from a prior Stop-hook continuation. */
  stopHookActive: boolean;
  /** True when fired inside a subagent/sidechain rather than the root conversation thread. */
  isSubagent: boolean;
  /** True when background commands, subagents, or queued follow-ups are still active. */
  hasBackgroundWork: boolean;
  /** Host-native termination reason (e.g., `"NO_TOOL_CALL"`, `"completed"`, `"aborted"`). */
  terminationReason?: string;
  /** Context window occupancy if exposed by the host (used by V2 circuit breakers). */
  contextWindow?: {
    usedTokens?: number;
    maxTokens?: number;
  };
  /** Pre-fork session state fingerprint/leaf/step for staleness detection. */
  sessionFingerprint?: string;
  /** Unmodified host payload for adapter-specific diagnostics. */
  rawPayload?: Record<string, unknown>;
  receivedAt: string;
}

export interface TranscriptParseOptions {
  /** Slice active conversation starting after the most recent compaction boundary (default true). */
  afterLastCompaction?: boolean;
  /** Cap the number of trailing visible turns returned. */
  maxTurns?: number;
  /**
   * Optional starting byte offset for incremental JSONL parsing.
   * When > 0 on append-only JSONL files, parsers read ONLY newly appended bytes
   * starting at this offset instead of re-reading from byte 0.
   */
  fromByteOffset?: number;
  /**
   * Inherited `cwd` from an earlier full parse (e.g. stored on `transcript_cursors.cwd`)
   * when performing an incremental read (`fromByteOffset > 0`) that skips line-0 headers.
   */
  inheritedCwd?: string;
  /**
   * Last persisted record/entry ID from `transcript_cursors.last_record_id` so
   * tree-structured transcripts (e.g. Pi JSONL) can detect branch switches on incremental reads.
   */
  lastRecordId?: string | null;
}

export interface TranscriptParseResult {
  agent: AgentId;
  sessionId: string;
  cwd?: string;
  model?: string;
  provider?: string;
  /** Deterministic visible turns (thinking blocks & raw tool_result wrappers excluded). */
  turns: VisibleTurn[];
  /** Latest assistant final visible reply text (e.g., Codex `final_answer`, Claude text blocks). */
  lastAssistantReply: string | null;
  /** Latest record UUID / entry ID / step index for staleness checks and provenance. */
  lastRecordId?: string;
  /** Total JSONL lines or session entries scanned. */
  totalRecordsParsed: number;
  /** True when a compaction boundary was encountered and active context was sliced. */
  compacted: boolean;
  /**
   * True when an incremental read encountered an operation (e.g. Pi `context_edit` or
   * branch switch) that invalidated incremental offsets and required a full-file re-sync.
   */
  requiresFullSync?: boolean;
  /** Context window usage extracted from the active post-compaction transcript, if available. */
  contextWindow?: {
    usedTokens?: number;
    maxTokens?: number;
  };
  /** Advanced byte offset after parsing complete lines (used to advance `transcript_cursors`). */
  nextByteOffset?: number;
  warnings: string[];
}

export interface BranchPredictionRequest {
  session: SessionRef;
  /** Form A trailing prompt containing prediction instructions, SOUL.md, FTS5 history, dialogue, and git state. */
  prompt: string;
  /** Expected latest turn ID for host-side mutation checks (e.g., Codex `expectedTurnId`). */
  expectedTurnId?: string;
  /** Pre-fork session fingerprint/leaf for adapter staleness validation. */
  expectedFingerprint?: string;
  /** Hard execution timeout in milliseconds; adapter must cancel and clean up children on expiry. */
  timeoutMs: number;
  /** AbortSignal for single-slot latest-wins cancellation when the user sends a new turn. */
  signal?: AbortSignal;
  /** Optional adapter-specific in-process live handle (e.g., Pi ExtensionContext snapshot). */
  runtimeHandle?: unknown;
  /**
   * When true, execute an isolated standalone single-turn prediction without
   * attempting to fork/resume an existing host session by `session.sessionId`
   * (used by `tab eval --live` and `tab verify` with synthetic session IDs).
   */
  standalone?: boolean;
}

export interface BranchPredictionResponse {
  /** Raw assistant text output from the ephemeral branch, or null if tool-blocked / empty / failed. */
  rawText: string | null;
  /** True if the host/guard blocked a tool call attempt during the prediction branch. */
  toolCallBlocked: boolean;
  /** True if the main session mutated mid-flight (stale prediction must be discarded). */
  stale: boolean;
  /** Concrete active model reported by the provider/branch response (undefined if unreported). */
  model?: string;
  /** Concrete active provider reported by the provider/branch response (undefined if unreported). */
  provider?: string;
  /** Host-configured/session model identity (kept separate from provider-reported `model`). */
  configuredModel?: string;
  /** Host-configured/session provider identity (kept separate from provider-reported `provider`). */
  configuredProvider?: string;
  /** Host-native response ID or ephemeral fork session ID for audit logs. */
  responseId?: string;
  cacheMetrics: CacheMetrics;
  /** Optional real context window telemetry surfaced by the branch protocol (e.g. ACP `usage_update`). */
  contextWindow?: {
    usedTokens?: number;
    maxTokens?: number;
  };
  /** Non-fatal error description when branching could not run (e.g., embedded writer lock, missing binary). */
  error?: string;
}

export interface HookFileChange {
  filePath: string;
  action: "create" | "update" | "unchanged" | "remove";
  description: string;
  /** Optional preview of planned file content or patch for dry-run inspection. */
  preview?: string;
}

export interface HookInstallPlan {
  agent: AgentId;
  changes: HookFileChange[];
  manualSteps?: string[];
  warnings?: string[];
}

export interface InstallStatus {
  agent: AgentId;
  installed: boolean;
  hookFiles: string[];
  binaryFound: boolean;
  binaryPath?: string;
  version?: string;
  details?: string;
}

export interface DoctorCheckItem {
  name: string;
  status: "ok" | "warn" | "fail" | "info";
  message: string;
  remediation?: string;
}

export interface AdapterDoctorReport {
  agent: AgentId;
  capabilities: AdapterCapabilities;
  installStatus: InstallStatus;
  checks: DoctorCheckItem[];
  overall: "ready" | "degraded" | "unavailable";
}

export interface HookInstallOptions {
  /** Absolute path or command to invoke `tab` from host hook configs. */
  tabBinPath: string;
  /** Target workspace directory when `scope === "project"`. */
  projectCwd?: string;
  scope: "user" | "project";
  /** Install synchronous Stop hook (for V2 opt-in continuation); defaults to false (`async: true`). */
  syncStop?: boolean;
  /** Optional Stop hook timeout in seconds when `syncStop` is true (e.g. `Math.ceil(timeoutMs / 1000) + 10`). */
  stopTimeoutSeconds?: number;
  /**
   * Control Claude Code `statusLine` installation:
   * - `true` / omitted (default): install `tab statusline` if absent or already `tab`-owned; preserve custom user `statusLine` safely.
   * - `false`: do not touch `statusLine`.
   * - `"force"`: overwrite even a custom user `statusLine`.
   */
  installStatusline?: boolean | "force";
}

export type StopHookDecision =
  | { mode: "v1_observe" }
  | { mode: "v2_inject"; prompt: string };

export interface StopHookFormattedOutput {
  exitCode: number;
  stdout: string;
  stderr?: string;
}

export interface AgentAdapter {
  readonly id: AgentId;
  readonly capabilities: AdapterCapabilities;

  /** Detect host binary installation and whether `tab` hooks/extension are currently installed. */
  detect(cwd?: string): Promise<InstallStatus>;

  /** Run full adapter health checks (binary, version, hooks, daemon/ACP, known KV-Cache caveats). */
  doctor(cwd?: string): Promise<AdapterDoctorReport>;

  /** Compute an idempotent dry-run hook/extension installation plan without writing files. */
  planInstall(options: HookInstallOptions): Promise<HookInstallPlan>;

  /** Install `tab` hooks/extension idempotently while preserving all sibling user hooks. */
  install(options: HookInstallOptions): Promise<HookInstallPlan>;

  /** Compute an idempotent dry-run hook/extension removal plan without mutating files. */
  planUninstall(options: Omit<HookInstallOptions, "tabBinPath">): Promise<HookInstallPlan>;

  /** Remove only `tab`-owned hook/extension entries without disturbing sibling user hooks. */
  uninstall(options: Omit<HookInstallOptions, "tabBinPath">): Promise<HookInstallPlan>;

  /** Parse raw host Stop hook stdin JSON or lifecycle event into normalized `StopEventContext`. */
  parseStopEvent(rawInput: unknown): StopEventContext | null;

  /** Parse a local native session transcript into deterministic visible turns. */
  parseTranscript(
    transcriptPath: string,
    options?: TranscriptParseOptions,
  ): Promise<TranscriptParseResult>;

  /** Optional local transcript discovery for indexing and `SOUL.md` distillation. */
  discoverTranscripts?(options?: { projectRoot?: string; limit?: number }): Promise<string[]>;

  /** Capture a lightweight pre-fork session fingerprint for staleness detection. */
  snapshotSessionFingerprint(session: SessionRef): Promise<string | null>;

  /** Execute a Form A ephemeral branch prediction using the session's active model, provider, and auth. */
  runBranchPrediction(request: BranchPredictionRequest): Promise<BranchPredictionResponse>;

  /** Format native Stop hook stdout/exit code for V1 passive observation or V2 opt-in injection. */
  formatStopHookOutput?(decision: StopHookDecision): StopHookFormattedOutput;
}

/**
 * Split a simple shell command into tokens supporting single/double quotes.
 * Returns `null` if quotes are unclosed.
 */
function splitSimpleShellTokens(input: string): string[] | null {
  const tokens: string[] = [];
  let current = "";
  let inToken = false;
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current);
        current = "";
        inToken = false;
      }
      continue;
    }
    current += ch;
    inToken = true;
  }

  if (quote !== null) return null;
  if (inToken) tokens.push(current);
  return tokens;
}

/**
 * Strictly detect whether a host `statusLine.command` is owned solely by `tab`:
 * - Rejects shell chaining/piping/subshell/newline metacharacters (`&&`, `||`, `;`, `|`, `` ` ``, `$(`, `\n`, `\r`).
 * - Anchors the sole executable to `[<dir>/]tab[.cmd|.exe]` or
 *   `[<dir>/]node[.cmd|.exe] [flags...] <path>/(dist/cli/index.js|src/cli/index.ts)`
 *   followed directly by `statusline` and only flags/flag-values.
 */
export function isTabOwnedStatusLineCommand(command: unknown): boolean {
  if (typeof command !== "string") return false;
  const trimmed = command.trim();
  if (!trimmed) return false;
  if (/(?:[\r\n;|`]|&&|\$\()/.test(trimmed)) return false;

  const tokens = splitSimpleShellTokens(trimmed);
  if (!tokens || tokens.length < 2) return false;

  const executable = tokens[0]!;
  let subcommandIdx = -1;

  if (/(?:^|[/\\])tab(?:\.(?:cmd|exe))?$/i.test(executable)) {
    subcommandIdx = 1;
  } else if (/(?:^|[/\\])node(?:\.(?:cmd|exe))?$/i.test(executable)) {
    let idx = 1;
    while (idx < tokens.length && tokens[idx]!.startsWith("-")) {
      idx += 1;
    }
    const scriptToken = tokens[idx];
    if (
      scriptToken &&
      /(?:^|[/\\])(?:dist[/\\]cli[/\\]index\.js|src[/\\]cli[/\\]index\.ts)$/i.test(scriptToken)
    ) {
      subcommandIdx = idx + 1;
    }
  }

  if (subcommandIdx < 0 || tokens[subcommandIdx] !== "statusline") {
    return false;
  }

  for (let i = subcommandIdx + 1; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (tok.startsWith("-")) continue;
    const prev = tokens[i - 1]!;
    if (prev.startsWith("-") && !prev.includes("=")) continue;
    return false;
  }

  return true;
}
