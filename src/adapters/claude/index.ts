/**
 * Native Claude Code adapter implementing `AgentAdapter`.
 *
 * Design highlights (grounded in `docs/research/claude-and-antigravity.md`):
 * - Uses the user's own `claude` executable (`claude -p --resume <id> --fork-session
 *   --no-session-persistence --output-format json --max-turns 1 --permission-mode dontAsk`)
 *   with `TAB_PREDICT_BRANCH=1` so active model, provider, OAuth/API/Bedrock/Vertex auth,
 *   and system-prompt binary version stay 100% aligned with the main session.
 * - NEVER passes `--bare`, `--tools ""`, bare `--disallowedTools`, `--append-system-prompt`,
 *   `--json-schema` (which injects synthetic `StructuredOutput` tool into cached tool defs),
 *   or a hardcoded `--model` override.
 * - Enforces zero tool execution via `PreToolUse` (`onFailure: "block"`, `TAB_PREDICT_BRANCH=1`)
 *   + `--permission-mode dontAsk` + `--max-turns 1`.
 * - Reads per-turn token counts strictly from `result.usage` (NOT cumulative `result.modelUsage`),
 *   audits returned active model against `session.model`, and surfaces known upstream fork
 *   cache degradation caveats (`anthropics/claude-code#77306`, `#111435`) honestly.
 */

import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { resolve } from "node:path";
import type { CacheMetrics, CacheVerificationStatus, SessionRef } from "../../core/index.ts";
import {
  execFileSyncCrossPlatform,
  resolveCommandPath,
  spawnCrossPlatform,
  terminateProcessTreeCrossPlatform,
} from "../../core/index.ts";
import {
  TAB_PREDICT_BRANCH_ENV,
  TAB_PREDICT_BRANCH_VALUE,
  isPredictionBranchProcess,
  type AdapterCapabilities,
  type AdapterDoctorReport,
  type AgentAdapter,
  type BranchPredictionRequest,
  type BranchPredictionResponse,
  type DoctorCheckItem,
  type HookInstallOptions,
  type HookInstallPlan,
  type InstallStatus,
  type StopEventContext,
  type StopHookDecision,
  type StopHookFormattedOutput,
  type TranscriptParseOptions,
} from "../types.ts";
import {
  inspectClaudeSettingsHooks,
  installClaudeHooks,
  planClaudeHookInstall,
  planClaudeHookUninstall,
  resolveClaudeLocalSettingsPath,
  resolveClaudeSettingsPath,
  uninstallClaudeHooks,
  type ClaudeInstallerOptions,
} from "./installer.ts";
import {
  discoverClaudeTranscripts,
  parseClaudeTranscript,
  snapshotClaudeSessionFingerprint,
  type ClaudeTranscriptParseResult,
} from "./transcript.ts";

export const CLAUDE_CAPABILITIES: AdapterCapabilities = {
  agent: "claude",
  displayName: "Claude Code",
  supportsNativeFork: true,
  supportsStandaloneBranchPrediction: true,
  supportsToolBlockingWithPrefixIntact: true,
  exposesCacheTokenMetrics: true,
  supportsStopHook: true,
  supportsAsyncStopHook: true,
  supportsV2ContinuationInject: true,
  knownCaveats: [
    "Upstream anthropics/claude-code#77306 & #111435: cross-process `claude -p --resume <id> --fork-session` may reuse only the system+tools prefix and rewrite conversation cache on affected builds; tab measures real `result.usage` counters per run.",
    "Never pass `--tools \"\"`, bare `--disallowedTools`, `--append-system-prompt`, `--bare`, or `--json-schema` (injects `StructuredOutput` tool into the tool prefix) on prediction forks.",
    "Stop hook `transcript_path` flushes asynchronously; prefer `last_assistant_message` for the just-completed reply.",
    "Runtime launch flags (`--mcp-config`, `--plugin-dir`, `--add-dir`) are not persisted across `--resume`.",
  ],
};

export interface ClaudeCommandRunParams {
  binary: string;
  args: string[];
  /** Optional text written to the child's stdin (Windows: prompt delivery via `claude -p` stdin pipe). */
  stdin?: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface ClaudeCommandRunResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  aborted: boolean;
  timedOut: boolean;
}

export type ClaudeCommandRunner = (
  params: ClaudeCommandRunParams,
) => Promise<ClaudeCommandRunResult>;

export interface ClaudeBinaryProbe {
  found: boolean;
  binaryPath?: string;
  version?: string;
}

export type ClaudeToolConstraintProof =
  | { enforced: true }
  | { enforced: false; reason: string };

export const MIN_CLAUDE_ON_FAILURE_BLOCK_VERSION = "2.1.295" as const;

export interface ClaudeAdapterOptions {
  /** Override path to the `claude` CLI binary (defaults to `"claude"` on `PATH`). */
  claudeBinary?: string;
  /** Override `~/.claude` directory (primarily for tests). */
  claudeConfigDir?: string;
  /** Override environment variables (defaults to `process.env`). */
  env?: NodeJS.ProcessEnv;
  /** Injectable subprocess runner for deterministic unit tests. */
  commandRunner?: ClaudeCommandRunner;
  /** Injectable binary probe for deterministic unit tests. */
  probeBinary?: () => ClaudeBinaryProbe;
  /** Injectable pre-launch tool-constraint proof verifier for deterministic unit tests. */
  verifyToolConstraint?: (cwd: string) => ClaudeToolConstraintProof;
  /** Install synchronous Stop hook (for V2 opt-in continuation); defaults to false (`async: true`). */
  syncStop?: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function asFiniteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function normalizeModelIdentifier(model: string): string {
  // Strip Claude Code's optional context-window suffix like `[1m]` when comparing base model IDs.
  return model.trim().replace(/\[[^\]]+\]$/, "").toLowerCase();
}

function modelsMatch(expected: string, actual: string): boolean {
  return normalizeModelIdentifier(expected) === normalizeModelIdentifier(actual);
}

function providersMatch(expected: string, actual: string): boolean {
  return expected.trim().toLowerCase() === actual.trim().toLowerCase();
}

/**
 * Safely terminate a child process tree across POSIX (`-pid` process group)
 * and Windows (`taskkill /t /f`), falling back to direct `child.kill()`.
 */
function signalProcessGroupSafe(
  pid: number | undefined,
  signal: NodeJS.Signals,
  fallbackKill: (sig: NodeJS.Signals) => void,
): void {
  terminateProcessTreeCrossPlatform(pid, signal, fallbackKill);
}

/**
 * Default subprocess runner executing the user's `claude` binary with process-group
 * isolation so `AbortSignal` / timeouts clean up child trees reliably.
 */
export async function defaultClaudeCommandRunner(
  params: ClaudeCommandRunParams,
): Promise<ClaudeCommandRunResult> {
  return await new Promise<ClaudeCommandRunResult>((resolvePromise, rejectPromise) => {
    if (params.signal?.aborted) {
      resolvePromise({
        exitCode: null,
        stdout: "",
        stderr: "",
        aborted: true,
        timedOut: false,
      });
      return;
    }

    const hasStdin = params.stdin !== undefined;
    const child = spawnCrossPlatform(params.binary, params.args, {
      cwd: params.cwd,
      env: params.env,
      detached: process.platform !== "win32",
      stdio: [hasStdin ? "pipe" : "ignore", "pipe", "pipe"],
    }) as ChildProcessWithoutNullStreams;
    if (hasStdin) {
      child.stdin?.on("error", () => {
        // Ignore EPIPE / early-exit / ENOENT stdin write errors; child error/close settles the promise.
      });
      child.stdin?.write(params.stdin as string);
      child.stdin?.end();
    }

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;
    let aborted = false;
    let timedOut = false;
    let killEscalationTimer: NodeJS.Timeout | undefined;

    const terminateChild = (): void => {
      signalProcessGroupSafe(child.pid, "SIGTERM", (sig) => child.kill(sig));
      killEscalationTimer = setTimeout(() => {
        signalProcessGroupSafe(child.pid, "SIGKILL", (sig) => child.kill(sig));
      }, 1500);
      killEscalationTimer.unref();
    };

    const onAbort = (): void => {
      aborted = true;
      terminateChild();
    };

    if (params.signal) {
      params.signal.addEventListener("abort", onAbort, { once: true });
    }

    const timeoutHandle = setTimeout(() => {
      timedOut = true;
      terminateChild();
    }, Math.max(100, params.timeoutMs));
    timeoutHandle.unref();

    const cleanup = (): void => {
      clearTimeout(timeoutHandle);
      if (killEscalationTimer) clearTimeout(killEscalationTimer);
      if (params.signal) {
        params.signal.removeEventListener("abort", onAbort);
      }
    };

    child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectPromise(err);
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolvePromise({
        exitCode: code,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        aborted,
        timedOut,
      });
    });
  });
}

function defaultProbeClaudeBinary(binary: string, env: NodeJS.ProcessEnv): ClaudeBinaryProbe {
  const located = resolveCommandPath(binary, env, { timeoutMs: 3000 });
  if (!located) {
    return { found: false };
  }

  let version: string | undefined;
  try {
    const versionOut = execFileSyncCrossPlatform(located, ["--version"], {
      env,
      encoding: "utf8",
      timeout: 3000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const match = /(\d+\.\d+\.\d+)/.exec(versionOut);
    version = match?.[1] ?? (versionOut || undefined);
  } catch {
    // Binary found even if --version timed out
  }
  return {
    found: true,
    binaryPath: located,
    ...(version ? { version } : {}),
  };
}

function compareSemver(a: string, b: string): number {
  const pa = a.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const pb = b.split(".").map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/**
 * Runtime handler for Claude Code's `PreToolUse` guard hook.
 *
 * - On normal main sessions (`TAB_PREDICT_BRANCH !== "1"`): passes through silently
 *   with exit code 0 and empty stdout so user sessions are 100% unaffected.
 * - On prediction branches (`TAB_PREDICT_BRANCH === "1"`): hard-denies EVERY tool call
 *   (including read-only in-cwd `Read`/`Glob`/`Grep` and allow-listed tools) while
 *   keeping tool declarations intact in the KV-Cache prefix.
 */
export function evaluateClaudePreToolGuard(
  rawInput: unknown,
  env: NodeJS.ProcessEnv = process.env,
): StopHookFormattedOutput {
  if (!isPredictionBranchProcess(env)) {
    return { exitCode: 0, stdout: "" };
  }

  let toolName = "tool";
  try {
    const parsed = typeof rawInput === "string" ? JSON.parse(rawInput) : rawInput;
    if (isRecord(parsed) && typeof parsed.tool_name === "string" && parsed.tool_name.trim()) {
      toolName = parsed.tool_name.trim();
    }
  } catch {
    // Still deny unconditionally on prediction branches.
  }

  return {
    exitCode: 0,
    stdout: JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: `tab prediction branch is read-only; blocked ${toolName} execution.`,
      },
    }),
  };
}

/**
 * Build the KV-Cache-preserving CLI argument vector for `claude -p --resume --fork-session`.
 *
 * Explicitly omits `--bare`, `--tools`, `--disallowedTools`, `--append-system-prompt`,
 * `--system-prompt`, `--json-schema`, and `--model` so the forked process inherits
 * the main session's exact model, auth, system prompt, and tool declarations.
 */
export function buildClaudeForkArgs(request: BranchPredictionRequest): string[] {
  const args: string[] = ["-p"];
  if (!request.standalone) {
    args.push("--resume", request.session.sessionId, "--fork-session");
  }
  args.push(
    "--no-session-persistence",
    "--output-format",
    "json",
    "--max-turns",
    "1",
    "--permission-mode",
    "dontAsk",
  );

  if (request.session.effort?.trim()) {
    args.push("--effort", request.session.effort.trim());
  }

  args.push(request.prompt);
  return args;
}

export interface ParsedClaudeHeadlessOutput {
  rawText: string | null;
  toolCallBlocked: boolean;
  model?: string;
  provider?: string;
  responseId?: string;
  cacheMetrics: CacheMetrics;
  error?: string;
}

function extractResultObjectFromStdout(stdout: string): Record<string, unknown> | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;

  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (isRecord(parsed)) return parsed;
  } catch {
    // Fall back to NDJSON scanning (e.g., if extra diagnostic lines appeared before JSON).
  }

  const lines = trimmed.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]?.trim();
    if (!line || !line.startsWith("{")) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (isRecord(parsed) && (parsed.type === "result" || "result" in parsed || "usage" in parsed)) {
        return parsed;
      }
    } catch {
      continue;
    }
  }
  return null;
}

function makeUnverifiedCacheMetrics(latencyMs: number, reason: string): CacheMetrics {
  return {
    status: "unverified",
    prefixConsistent: true,
    inputTokens: null,
    cachedInputTokens: null,
    cacheCreationInputTokens: null,
    outputTokens: null,
    hitRate: null,
    latencyMs,
    extraCostUsd: null,
    reason,
  };
}

/**
 * Parse `claude -p --output-format json` stdout into a normalized branch prediction
 * payload with honest per-turn `CacheMetrics` and model-fidelity verification.
 */
export function parseClaudeHeadlessJsonOutput(
  stdout: string,
  expectedModel: string | undefined,
  latencyMs: number,
  expectedProvider?: string,
): ParsedClaudeHeadlessOutput {
  const obj = extractResultObjectFromStdout(stdout);
  if (!obj) {
    return {
      rawText: null,
      toolCallBlocked: false,
      cacheMetrics: makeUnverifiedCacheMetrics(
        latencyMs,
        "Claude CLI output did not contain a valid JSON result envelope.",
      ),
      error: "Failed to parse JSON result from Claude CLI.",
    };
  }

  const responseId = asNonEmptyString(obj.session_id);
  const subtype = asNonEmptyString(obj.subtype);
  const isError = obj.is_error === true;

  // Identify actually executed model(s) from `modelUsage` keys (and optional provider).
  let reportedModel: string | undefined;
  let reportedProvider: string | undefined;
  if (isRecord(obj.modelUsage)) {
    const entries = Object.entries(obj.modelUsage);
    if (entries.length > 0) {
      const [firstModelKey, firstModelVal] = entries[0]!;
      reportedModel = firstModelKey;
      if (isRecord(firstModelVal)) {
        reportedProvider = asNonEmptyString(firstModelVal.provider);
        // If multiple models appear, prefer one matching expectedModel (and expectedProvider if given).
        if (expectedModel && entries.length > 1) {
          const matched = entries.find(([k, v]) => {
            if (!modelsMatch(expectedModel, k)) return false;
            if (!expectedProvider || !isRecord(v)) return true;
            const p = asNonEmptyString(v.provider);
            return !p || providersMatch(expectedProvider, p);
          });
          if (matched) {
            reportedModel = matched[0];
            if (isRecord(matched[1])) {
              reportedProvider = asNonEmptyString(matched[1].provider);
            }
          }
        }
      }
    }
  }

  // Strictly read per-turn token counters from `result.usage` (NOT cumulative `modelUsage`!).
  let cacheMetrics: CacheMetrics;
  if (isRecord(obj.usage)) {
    const inputTokens = asFiniteNumber(obj.usage.input_tokens);
    const cachedInputTokens = asFiniteNumber(obj.usage.cache_read_input_tokens);
    const cacheCreationInputTokens = asFiniteNumber(obj.usage.cache_creation_input_tokens);
    const outputTokens = asFiniteNumber(obj.usage.output_tokens);

    if (inputTokens !== null && cachedInputTokens !== null) {
      const creation = cacheCreationInputTokens ?? 0;
      const totalInput = inputTokens + cachedInputTokens + creation;
      const hitRate = totalInput > 0 ? cachedInputTokens / totalInput : null;

      let status: CacheVerificationStatus;
      let reason: string | undefined;
      if (hitRate === null) {
        status = "unverified";
        reason = "Zero total input tokens reported in Claude result.usage.";
      } else if (cachedInputTokens > 0 && hitRate >= 0.2) {
        status = "verified_hit";
        if (hitRate < 0.8 && creation > cachedInputTokens) {
          reason =
            "Partial prefix cache hit (possible upstream anthropics/claude-code#77306/#111435 conversation-layer cache rewrite).";
        }
      } else {
        status = "verified_miss";
        reason =
          "Fork cache miss on conversation prefix (known upstream anthropics/claude-code#77306/#111435 or expired TTL).";
      }

      cacheMetrics = {
        status,
        prefixConsistent: true,
        inputTokens,
        cachedInputTokens,
        cacheCreationInputTokens,
        outputTokens,
        hitRate,
        latencyMs,
        // Note: `total_cost_usd` includes restored parent session spend since v2.1.277,
        // so we intentionally leave incremental `extraCostUsd` null rather than misreporting.
        extraCostUsd: null,
        ...(reason ? { reason } : {}),
      };
    } else {
      cacheMetrics = makeUnverifiedCacheMetrics(
        latencyMs,
        "Claude result.usage omitted input_tokens or cache_read_input_tokens.",
      );
    }
  } else {
    cacheMetrics = makeUnverifiedCacheMetrics(
      latencyMs,
      "Claude result envelope omitted per-turn usage object.",
    );
  }

  // Active-model & active-provider fidelity check: NEVER silently accept a switched model or provider.
  const modelMismatch = Boolean(
    expectedModel && reportedModel && !modelsMatch(expectedModel, reportedModel),
  );
  const providerMismatch = Boolean(
    expectedProvider && reportedProvider && !providersMatch(expectedProvider, reportedProvider),
  );
  if (modelMismatch || providerMismatch) {
    const mismatchParts: string[] = [];
    if (modelMismatch) {
      mismatchParts.push(`expected model ${expectedModel}, branch ran ${reportedModel}`);
    }
    if (providerMismatch) {
      mismatchParts.push(`expected provider ${expectedProvider}, branch ran ${reportedProvider}`);
    }
    const detail = mismatchParts.join("; ");
    const errorPrefix =
      modelMismatch && providerMismatch
        ? "Active model/provider mismatch"
        : modelMismatch
          ? "Active model mismatch"
          : "Active provider mismatch";
    return {
      rawText: null,
      toolCallBlocked: false,
      ...(reportedModel ? { model: reportedModel } : {}),
      ...(reportedProvider ? { provider: reportedProvider } : {}),
      ...(responseId ? { responseId } : {}),
      cacheMetrics: {
        ...cacheMetrics,
        prefixConsistent: false,
        reason: `${errorPrefix}: ${detail}.`,
      },
      error: `${errorPrefix}: ${detail}.`,
    };
  }

  // Detect blocked tool calls via `permission_denials` or max-turns exhaustion after denial.
  const permissionDenials = Array.isArray(obj.permission_denials) ? obj.permission_denials : [];
  if (permissionDenials.length > 0) {
    return {
      rawText: null,
      toolCallBlocked: true,
      ...(reportedModel ? { model: reportedModel } : {}),
      ...(reportedProvider ? { provider: reportedProvider } : {}),
      ...(responseId ? { responseId } : {}),
      cacheMetrics,
      error: `Blocked ${permissionDenials.length} tool call attempt(s) during prediction branch.`,
    };
  }

  if (subtype === "error_max_turns") {
    return {
      rawText: null,
      toolCallBlocked: true,
      ...(reportedModel ? { model: reportedModel } : {}),
      ...(reportedProvider ? { provider: reportedProvider } : {}),
      ...(responseId ? { responseId } : {}),
      cacheMetrics,
      error: "Prediction branch hit max-turns limit (likely attempted tool call).",
    };
  }

  // Always check `is_error` BEFORE reading `result` (Claude Code may set subtype: "success" with is_error: true).
  if (isError) {
    const errText =
      asNonEmptyString(obj.result) ??
      (Array.isArray(obj.errors) ? obj.errors.filter((e): e is string => typeof e === "string").join("; ") : undefined) ??
      `Claude CLI returned is_error=true (subtype=${subtype ?? "unknown"}).`;
    return {
      rawText: null,
      toolCallBlocked: false,
      ...(reportedModel ? { model: reportedModel } : {}),
      ...(reportedProvider ? { provider: reportedProvider } : {}),
      ...(responseId ? { responseId } : {}),
      cacheMetrics,
      error: errText,
    };
  }

  const rawText = typeof obj.result === "string" && obj.result.trim().length > 0 ? obj.result : null;
  return {
    rawText,
    toolCallBlocked: false,
    ...(reportedModel ? { model: reportedModel } : {}),
    ...(reportedProvider ? { provider: reportedProvider } : {}),
    ...(responseId ? { responseId } : {}),
    cacheMetrics,
    ...(rawText === null ? { error: "Claude prediction branch returned empty result text." } : {}),
  };
}

/**
 * Parse raw Claude Code `Stop` hook stdin JSON without filtering out subagents / active
 * continuations (useful for diagnostics and tests).
 */
export function parseClaudeStopEventRaw(rawInput: unknown): StopEventContext | null {
  let obj: unknown = rawInput;
  if (typeof rawInput === "string") {
    const trimmed = rawInput.trim();
    if (!trimmed) return null;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  if (!isRecord(obj)) return null;

  const eventName = asNonEmptyString(obj.hook_event_name);
  if (eventName && eventName !== "Stop") return null;

  const sessionId = asNonEmptyString(obj.session_id);
  const cwd = asNonEmptyString(obj.cwd);
  if (!sessionId || !cwd) return null;

  const transcriptPath = asNonEmptyString(obj.transcript_path);
  const turnId = asNonEmptyString(obj.prompt_id);
  const model = asNonEmptyString(obj.model);
  const permissionMode = asNonEmptyString(obj.permission_mode);
  const agentId = asNonEmptyString(obj.agent_id);
  const effort = isRecord(obj.effort) ? asNonEmptyString(obj.effort.level) : undefined;
  const lastAssistantMessage =
    typeof obj.last_assistant_message === "string" ? obj.last_assistant_message : null;
  const stopHookActive = obj.stop_hook_active === true;

  const backgroundTasks = Array.isArray(obj.background_tasks) ? obj.background_tasks : [];
  const hasBackgroundWork = backgroundTasks.length > 0;

  let contextWindow: StopEventContext["contextWindow"];
  if (isRecord(obj.context_window)) {
    const cw = obj.context_window;
    const maxTokens = asFiniteNumber(cw.context_window_size);
    let usedTokens: number | undefined;

    if (isRecord(cw.current_usage)) {
      const cu = cw.current_usage;
      const directUsed =
        asFiniteNumber(cu.used_tokens) ?? asFiniteNumber(cu.total_tokens);
      if (directUsed !== null && directUsed >= 0) {
        usedTokens = directUsed;
      } else {
        const input = asFiniteNumber(cu.input_tokens);
        const cacheRead = asFiniteNumber(cu.cache_read_input_tokens) ?? 0;
        const cacheCreate = asFiniteNumber(cu.cache_creation_input_tokens) ?? 0;
        if (input !== null && input >= 0) {
          usedTokens = input + Math.max(0, cacheRead) + Math.max(0, cacheCreate);
        }
      }
    }

    if (usedTokens === undefined && maxTokens !== null && maxTokens > 0) {
      const usedPct = asFiniteNumber(cw.used_percentage);
      const remainingPct = asFiniteNumber(cw.remaining_percentage);
      if (usedPct !== null && usedPct >= 0 && usedPct <= 100) {
        usedTokens = Math.round(maxTokens * (usedPct / 100));
      } else if (remainingPct !== null && remainingPct >= 0 && remainingPct <= 100) {
        usedTokens = Math.round(maxTokens * (1 - remainingPct / 100));
      }
    }

    if (usedTokens !== undefined || maxTokens !== null) {
      contextWindow = {
        ...(usedTokens !== undefined ? { usedTokens } : {}),
        ...(maxTokens !== null && maxTokens > 0 ? { maxTokens } : {}),
      };
    }
  }

  return {
    agent: "claude",
    sessionId,
    cwd: resolve(cwd),
    ...(turnId ? { turnId } : {}),
    ...(transcriptPath ? { transcriptPath: resolve(transcriptPath) } : {}),
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(permissionMode ? { permissionMode } : {}),
    lastAssistantMessage,
    stopHookActive,
    isSubagent: Boolean(agentId),
    hasBackgroundWork,
    ...(contextWindow ? { contextWindow } : {}),
    rawPayload: obj,
    receivedAt: new Date().toISOString(),
  };
}

export class ClaudeAdapter implements AgentAdapter {
  readonly id = "claude" as const;
  readonly capabilities: AdapterCapabilities = CLAUDE_CAPABILITIES;

  private readonly claudeBinary: string;
  private readonly claudeConfigDir: string | undefined;
  private readonly env: NodeJS.ProcessEnv;
  private readonly commandRunner: ClaudeCommandRunner;
  private readonly probeBinaryFn: () => ClaudeBinaryProbe;
  private readonly verifyToolConstraintFn: ((cwd: string) => ClaudeToolConstraintProof) | undefined;
  private readonly syncStop: boolean;

  constructor(options: ClaudeAdapterOptions = {}) {
    this.claudeBinary = options.claudeBinary ?? "claude";
    this.claudeConfigDir = options.claudeConfigDir;
    this.env = options.env ?? process.env;
    this.commandRunner = options.commandRunner ?? defaultClaudeCommandRunner;
    this.probeBinaryFn =
      options.probeBinary ?? (() => defaultProbeClaudeBinary(this.claudeBinary, this.env));
    this.verifyToolConstraintFn = options.verifyToolConstraint;
    this.syncStop = options.syncStop ?? false;
  }

  /**
   * Mandatory pre-launch proof that Claude Code's fail-closed `PreToolUse` guard
   * (`hook claude pretool-guard` with `onFailure: "block"`) is installed and
   * supported by the host `claude` binary (`>= 2.1.295`).
   */
  assertToolConstraintEnforced(cwd: string): ClaudeToolConstraintProof {
    if (this.verifyToolConstraintFn) {
      return this.verifyToolConstraintFn(cwd);
    }

    const userSettingsPath = resolveClaudeSettingsPath("user", undefined, this.installerOptions);
    const userInspect = inspectClaudeSettingsHooks(userSettingsPath);
    let projInspect: ReturnType<typeof inspectClaudeSettingsHooks> | null = null;
    let projLocalInspect: ReturnType<typeof inspectClaudeSettingsHooks> | null = null;
    if (cwd) {
      const projectSettingsPath = resolveClaudeSettingsPath("project", cwd, this.installerOptions);
      if (projectSettingsPath !== userSettingsPath) {
        projInspect = inspectClaudeSettingsHooks(projectSettingsPath);
      }
      const projectLocalSettingsPath = resolveClaudeLocalSettingsPath(cwd);
      if (projectLocalSettingsPath !== userSettingsPath) {
        projLocalInspect = inspectClaudeSettingsHooks(projectLocalSettingsPath);
      }
    }

    const parseError =
      projLocalInspect?.parseError ?? projInspect?.parseError ?? userInspect.parseError;
    if (parseError) {
      return {
        enforced: false,
        reason: `Pre-launch tool-constraint proof failed: cannot verify Claude hook settings due to malformed JSON (${parseError}). Fix the JSON syntax before running predictions.`,
      };
    }

    if (userInspect.disableAllHooks || projInspect?.disableAllHooks || projLocalInspect?.disableAllHooks) {
      const disabledSource = projLocalInspect?.disableAllHooks
        ? "`.claude/settings.local.json`"
        : "`settings.json`";
      return {
        enforced: false,
        reason:
          `Pre-launch tool-constraint proof failed: Claude ${disabledSource} has \`disableAllHooks: true\`, which disables the mandatory PreToolUse guard. Remove \`disableAllHooks: true\` before running predictions.`,
      };
    }

    let hasGuardBlock = userInspect.hasPreToolGuardOnFailureBlock;
    let hasGuardWithoutBlock = userInspect.hasPreToolGuard && !hasGuardBlock;

    for (const extraInspect of [projInspect, projLocalInspect]) {
      if (!hasGuardBlock && extraInspect) {
        if (extraInspect.hasPreToolGuardOnFailureBlock) {
          hasGuardBlock = true;
        } else if (extraInspect.hasPreToolGuard) {
          hasGuardWithoutBlock = true;
        }
      }
    }

    if (!hasGuardBlock) {
      return {
        enforced: false,
        reason: hasGuardWithoutBlock
          ? `Pre-launch tool-constraint proof failed: Claude PreToolUse guard must use a catch-all matcher ("*"/""/omitted), type: "command", and onFailure: "block". Re-run \`tab install claude\`.`
          : `Pre-launch tool-constraint proof failed: mandatory Claude PreToolUse guard (\`hook claude pretool-guard\` with \`onFailure: "block"\`) is not installed. Run \`tab install claude\`.`,
      };
    }

    const probe = this.probeBinaryFn();
    if (!probe.found) {
      return {
        enforced: false,
        reason: `Pre-launch tool-constraint proof failed: Claude CLI binary "${this.claudeBinary}" was not found.`,
      };
    }

    const semverMatch = probe.version ? /(\d+\.\d+\.\d+)/.exec(probe.version) : null;
    if (!semverMatch) {
      return {
        enforced: false,
        reason: `Pre-launch tool-constraint proof failed: unable to verify Claude Code version (requires >= ${MIN_CLAUDE_ON_FAILURE_BLOCK_VERSION} for PreToolUse onFailure: "block").`,
      };
    }

    if (compareSemver(semverMatch[1]!, MIN_CLAUDE_ON_FAILURE_BLOCK_VERSION) < 0) {
      return {
        enforced: false,
        reason: `Pre-launch tool-constraint proof failed: Claude Code v${semverMatch[1]} predates v${MIN_CLAUDE_ON_FAILURE_BLOCK_VERSION} required for fail-closed PreToolUse onFailure: "block". Upgrade via \`claude update\`.`,
      };
    }

    return { enforced: true };
  }

  private get installerOptions(): ClaudeInstallerOptions {
    return {
      ...(this.claudeConfigDir ? { claudeConfigDir: this.claudeConfigDir } : {}),
      env: this.env,
      syncStop: this.syncStop,
    };
  }

  async detect(cwd?: string): Promise<InstallStatus> {
    const probe = this.probeBinaryFn();
    const userSettingsPath = resolveClaudeSettingsPath("user", undefined, this.installerOptions);
    const userInspect = inspectClaudeSettingsHooks(userSettingsPath);

    const hookFiles: string[] = [];
    let hasStop = userInspect.hasStopHook;
    let hasGuard = userInspect.hasPreToolGuard;
    if (userInspect.hasStopHook || userInspect.hasPreToolGuard) {
      hookFiles.push(userSettingsPath);
    }

    if (cwd) {
      const projectSettingsPath = resolveClaudeSettingsPath("project", cwd, this.installerOptions);
      const projectLocalSettingsPath = resolveClaudeLocalSettingsPath(cwd);
      for (const candidatePath of [projectSettingsPath, projectLocalSettingsPath]) {
        if (candidatePath !== userSettingsPath) {
          const extraInspect = inspectClaudeSettingsHooks(candidatePath);
          if (extraInspect.hasStopHook || extraInspect.hasPreToolGuard) {
            hookFiles.push(candidatePath);
            hasStop = hasStop || extraInspect.hasStopHook;
            hasGuard = hasGuard || extraInspect.hasPreToolGuard;
          }
        }
      }
    }

    const installed = hasStop && hasGuard;
    let details: string | undefined;
    if (hasStop && !hasGuard) {
      details = "Stop hook found, but mandatory PreToolUse prediction guard is missing.";
    } else if (!hasStop && hasGuard) {
      details = "PreToolUse guard found, but Stop hook is missing.";
    } else if (userInspect.parseError) {
      details = userInspect.parseError;
    }

    return {
      agent: "claude",
      installed,
      hookFiles,
      binaryFound: probe.found,
      ...(probe.binaryPath ? { binaryPath: probe.binaryPath } : {}),
      ...(probe.version ? { version: probe.version } : {}),
      ...(details ? { details } : {}),
    };
  }

  async doctor(cwd?: string): Promise<AdapterDoctorReport> {
    const installStatus = await this.detect(cwd);
    const checks: DoctorCheckItem[] = [];

    if (installStatus.binaryFound) {
      checks.push({
        name: "claude_binary",
        status: "ok",
        message: `Found Claude Code binary${installStatus.version ? ` v${installStatus.version}` : ""} at ${installStatus.binaryPath ?? this.claudeBinary}.`,
      });
      if (installStatus.version && compareSemver(installStatus.version, "2.1.295") < 0) {
        checks.push({
          name: "on_failure_block_support",
          status: "warn",
          message: `Claude Code v${installStatus.version} predates v2.1.295; PreToolUse \`onFailure: "block"\` requires >= 2.1.295.`,
          remediation: "Upgrade Claude Code via `claude update` for fail-closed hook error handling.",
        });
      }
    } else {
      checks.push({
        name: "claude_binary",
        status: "fail",
        message: `Claude Code binary "${this.claudeBinary}" was not found on PATH.`,
        remediation: "Install Claude Code (`npm install -g @anthropic-ai/claude-code`) and authenticate with `claude`.",
      });
    }

    if (installStatus.installed) {
      checks.push({
        name: "hooks_installed",
        status: "ok",
        message: `Stop hook and mandatory PreToolUse guard installed in ${installStatus.hookFiles.join(", ")}.`,
      });
    } else {
      checks.push({
        name: "hooks_installed",
        status: "warn",
        message: installStatus.details ?? "Claude Code hooks are not fully installed.",
        remediation: "Run `tab install claude` to install Stop and PreToolUse guard hooks.",
      });
    }

    const userSettingsPath = resolveClaudeSettingsPath("user", cwd, this.installerOptions);
    const userInspect = inspectClaudeSettingsHooks(userSettingsPath);
    const projectSettingsPath = cwd
      ? resolveClaudeSettingsPath("project", cwd, this.installerOptions)
      : null;
    const projInspect =
      projectSettingsPath && projectSettingsPath !== userSettingsPath
        ? inspectClaudeSettingsHooks(projectSettingsPath)
        : null;
    const projectLocalSettingsPath = cwd ? resolveClaudeLocalSettingsPath(cwd) : null;
    const projLocalInspect =
      projectLocalSettingsPath && projectLocalSettingsPath !== userSettingsPath
        ? inspectClaudeSettingsHooks(projectLocalSettingsPath)
        : null;
    const hasStatusLine =
      userInspect.hasStatusLine ||
      Boolean(projInspect?.hasStatusLine) ||
      Boolean(projLocalInspect?.hasStatusLine);
    const hasCustomStatusLine =
      !hasStatusLine &&
      (userInspect.hasCustomStatusLine ||
        Boolean(projInspect?.hasCustomStatusLine) ||
        Boolean(projLocalInspect?.hasCustomStatusLine));

    if (hasStatusLine) {
      checks.push({
        name: "statusline_installed",
        status: "ok",
        message: "Claude Code `statusLine` is wired to `tab statusline` (shows KV cache hit rate, next-input preview & clipboard paste hint).",
      });
    } else if (hasCustomStatusLine) {
      checks.push({
        name: "statusline_installed",
        status: "info",
        message: "Custom user `statusLine` detected in settings.json and preserved.",
        remediation:
          "Run `tab install claude --force-statusline` to replace it with `tab statusline`, or call `tab statusline` from your existing statusLine script.",
      });
    } else {
      checks.push({
        name: "statusline_installed",
        status: "info",
        message: "Claude Code `statusLine` is not wired to `tab statusline`.",
        remediation: "Run `tab install claude` to enable the statusline with KV cache hit rate and clipboard paste hint.",
      });
    }

    let toolConstraintEnforced = true;
    if (installStatus.binaryFound && installStatus.installed) {
      const proof = this.assertToolConstraintEnforced(cwd ?? "");
      toolConstraintEnforced = proof.enforced;
      if (proof.enforced) {
        checks.push({
          name: "tool_constraint_enforced",
          status: "ok",
          message: "Mandatory Claude PreToolUse fail-closed tool-constraint guard is enforced.",
        });
      } else {
        checks.push({
          name: "tool_constraint_enforced",
          status: "fail",
          message:
            proof.reason ??
            "Mandatory Claude PreToolUse tool-constraint guard is not enforced.",
          remediation:
            "Ensure `disableAllHooks` is not true in Claude settings (including `.claude/settings.local.json`), PreToolUse guard uses `onFailure: \"block\"`, and Claude Code is >= 2.1.295.",
        });
      }
    }

    checks.push({
      name: "kv_cache_caveat",
      status: "info",
      message:
        "Upstream anthropics/claude-code#77306 & #111435 may limit cross-process `--fork-session` cache reuse to the system+tools prefix on affected builds; tab tracks real `result.usage` cache hit rates per run.",
    });

    const overall = !installStatus.binaryFound
      ? "unavailable"
      : installStatus.installed && toolConstraintEnforced
        ? "ready"
        : "degraded";

    return {
      agent: "claude",
      capabilities: this.capabilities,
      installStatus,
      checks,
      overall,
    };
  }

  async planInstall(options: HookInstallOptions): Promise<HookInstallPlan> {
    return planClaudeHookInstall(options, this.installerOptions);
  }

  async install(options: HookInstallOptions): Promise<HookInstallPlan> {
    return installClaudeHooks(options, this.installerOptions);
  }

  async planUninstall(options: Omit<HookInstallOptions, "tabBinPath">): Promise<HookInstallPlan> {
    return planClaudeHookUninstall(options, this.installerOptions);
  }

  async uninstall(options: Omit<HookInstallOptions, "tabBinPath">): Promise<HookInstallPlan> {
    return uninstallClaudeHooks(options, this.installerOptions);
  }

  /**
   * Parse and guard Claude Code `Stop` hook stdin JSON.
   *
   * Returns `null` (skipping prediction) when:
   * - executing inside a `tab` prediction branch (`TAB_PREDICT_BRANCH=1`),
   * - fired inside a subagent (`agent_id` present), or
   * - background tasks are still in flight (`background_tasks.length > 0`).
   *
   * Preserves `stopHookActive: true` so downstream V1/V2 policy checks
   * (`handleStopHookCommand` and `V2GovernanceGate`) can govern multi-turn
   * V2 continuations while keeping V1 passive observation guarded.
   */
  parseStopEvent(rawInput: unknown): StopEventContext | null {
    if (isPredictionBranchProcess(this.env)) {
      return null;
    }
    const parsed = parseClaudeStopEventRaw(rawInput);
    if (!parsed) return null;
    if (parsed.isSubagent) return null;
    if (parsed.hasBackgroundWork) return null;
    return parsed;
  }

  async parseTranscript(
    transcriptPath: string,
    options?: TranscriptParseOptions,
  ): Promise<ClaudeTranscriptParseResult> {
    return await parseClaudeTranscript(transcriptPath, options);
  }

  async discoverTranscripts(options?: { projectRoot?: string; limit?: number }): Promise<string[]> {
    return await discoverClaudeTranscripts({
      ...(options?.projectRoot ? { projectRoot: options.projectRoot } : {}),
      ...(options?.limit !== undefined ? { limit: options.limit } : {}),
      ...(this.claudeConfigDir ? { claudeConfigDir: this.claudeConfigDir } : {}),
      env: this.env,
    });
  }

  async snapshotSessionFingerprint(session: SessionRef): Promise<string | null> {
    if (!session.transcriptPath) return null;
    return await snapshotClaudeSessionFingerprint(session.transcriptPath);
  }

  async runBranchPrediction(request: BranchPredictionRequest): Promise<BranchPredictionResponse> {
    const startedAt = Date.now();

    if (request.signal?.aborted) {
      return {
        rawText: null,
        toolCallBlocked: false,
        stale: true,
        cacheMetrics: makeUnverifiedCacheMetrics(0, "Prediction aborted before launch."),
      };
    }

    // Pre-flight staleness check against expected fingerprint
    if (!request.standalone && request.expectedFingerprint && request.session.transcriptPath) {
      const preFp = await snapshotClaudeSessionFingerprint(request.session.transcriptPath);
      if (preFp && preFp !== request.expectedFingerprint) {
        return {
          rawText: null,
          toolCallBlocked: false,
          stale: true,
          cacheMetrics: makeUnverifiedCacheMetrics(
            Date.now() - startedAt,
            "Main session transcript mutated before fork launch.",
          ),
        };
      }
    }

    // Mandatory pre-launch fail-closed tool-constraint proof before spawning `claude`
    const constraintProof = this.assertToolConstraintEnforced(request.session.cwd);
    if (!constraintProof.enforced) {
      return {
        rawText: null,
        toolCallBlocked: false,
        stale: false,
        ...(request.session.model ? { configuredModel: request.session.model } : {}),
        ...(request.session.provider ? { configuredProvider: request.session.provider } : {}),
        cacheMetrics: makeUnverifiedCacheMetrics(
          Date.now() - startedAt,
          constraintProof.reason,
        ),
        error: constraintProof.reason,
      };
    }

    const args = buildClaudeForkArgs(request);
    const childEnv: NodeJS.ProcessEnv = {
      ...this.env,
      [TAB_PREDICT_BRANCH_ENV]: TAB_PREDICT_BRANCH_VALUE,
    };
    const runParams: ClaudeCommandRunParams = {
      binary: this.claudeBinary,
      args,
      cwd: request.session.cwd,
      env: childEnv,
      timeoutMs: request.timeoutMs,
      ...(request.signal ? { signal: request.signal } : {}),
    };
    // On Windows the `claude` CLI is a `.cmd` shim: the `/c` command line is
    // parsed once by cmd and the batch `%*` expansion is parsed a second time,
    // which corrupts prompts containing embedded double quotes or pipes.
    // Pipe the prompt via stdin instead (`claude -p` reads stdin when no
    // prompt argument is given).
    if (process.platform === "win32" && runParams.args.length > 0) {
      runParams.stdin = runParams.args.pop() as string;
    }

    let runResult: ClaudeCommandRunResult;
    try {
      runResult = await this.commandRunner(runParams);
    } catch (err) {
      return {
        rawText: null,
        toolCallBlocked: false,
        stale: false,
        cacheMetrics: makeUnverifiedCacheMetrics(
          Date.now() - startedAt,
          "Failed to spawn Claude CLI process.",
        ),
        error: `Failed to spawn Claude CLI: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    const latencyMs = Date.now() - startedAt;

    if (runResult.aborted) {
      return {
        rawText: null,
        toolCallBlocked: false,
        stale: true,
        cacheMetrics: makeUnverifiedCacheMetrics(latencyMs, "Prediction branch aborted by signal."),
      };
    }

    if (runResult.timedOut) {
      return {
        rawText: null,
        toolCallBlocked: false,
        stale: false,
        cacheMetrics: makeUnverifiedCacheMetrics(
          latencyMs,
          `Claude prediction branch timed out after ${request.timeoutMs}ms.`,
        ),
        error: `Claude prediction branch timed out after ${request.timeoutMs}ms.`,
      };
    }

    // Post-flight staleness check before returning prediction
    if (!request.standalone && request.expectedFingerprint && request.session.transcriptPath) {
      const postFp = await snapshotClaudeSessionFingerprint(request.session.transcriptPath);
      if (postFp && postFp !== request.expectedFingerprint) {
        return {
          rawText: null,
          toolCallBlocked: false,
          stale: true,
          cacheMetrics: makeUnverifiedCacheMetrics(
            latencyMs,
            "Main session transcript mutated while prediction branch was running.",
          ),
        };
      }
    }

    const parsed = parseClaudeHeadlessJsonOutput(
      runResult.stdout,
      request.session.model,
      latencyMs,
      request.session.provider,
    );

    // If CLI exited non-zero and we didn't get a structured error message, include stderr.
    if (runResult.exitCode !== 0 && !parsed.rawText) {
      const stderrNote = runResult.stderr.trim();
      const errorMsg = parsed.error
        ? stderrNote && !parsed.error.includes(stderrNote)
          ? `${parsed.error} (exit ${runResult.exitCode}: ${stderrNote})`
          : parsed.error
        : `Claude CLI exited with code ${runResult.exitCode}${stderrNote ? `: ${stderrNote}` : ""}`;
      return {
        ...parsed,
        stale: false,
        error: errorMsg,
      };
    }

    return {
      ...parsed,
      stale: false,
    };
  }

  formatStopHookOutput(decision: StopHookDecision): StopHookFormattedOutput {
    if (decision.mode === "v2_inject") {
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          decision: "block",
          reason: decision.prompt,
        }),
      };
    }
    return {
      exitCode: 0,
      stdout: "{}",
    };
  }
}

export * from "./transcript.ts";
export * from "./installer.ts";
