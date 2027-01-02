/**
 * Non-Blocking Host Hook Dispatcher & Fail-Closed PreToolUse Guards.
 *
 * - V1 Stop hooks ALWAYS fast-ack `{}` (exit 0) in milliseconds by writing the
 *   payload to a `0600` temp file and spawning a detached background worker
 *   (`detached: true`, `stdio: "ignore"`, `child.unref()`), preventing host
 *   CLI stalls or hook timeouts.
 * - Synchronous mode (`--sync` or `config.v2.enabled === true`) awaits
 *   `TabOrchestrator.handleStopEvent()` and emits native host continuation JSON
 *   via `adapter.formatStopHookOutput()`.
 * - `PreToolUse` guards wrap ALL logic in `try/catch`: on `TAB_PREDICT_BRANCH=1`
 *   they NEVER fail open (always emit deny JSON + exit 0); on normal main
 *   sessions they always pass through silently with exit 0.
 */

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ensureTabHome,
  loadConfig,
  redactJsonPayloadString,
  resolveTabPaths,
  writeFileAtomic,
  type AgentId,
  type TabConfig,
  type TabPaths,
} from "../core/index.ts";
import {
  isPredictionBranchProcess,
  type StopHookFormattedOutput,
} from "../adapters/types.ts";
import {
  createDefaultAdapterRegistry,
  type AdapterRegistry,
} from "../adapters/registry.ts";
import { evaluateClaudePreToolGuard } from "../adapters/claude/index.ts";
import { evaluateAntigravityPreToolGuard } from "../adapters/antigravity/index.ts";
import type { ClipboardManager } from "../clipboard/index.ts";
import type {
  OrchestratorRunResult,
  TabOrchestrator,
} from "../predictor/orchestrator.ts";

export interface SpawnHookWorkerParams {
  execPath: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  payloadFile: string;
}

export type SpawnHookWorkerFn = (params: SpawnHookWorkerParams) => void;

export interface StopHookHandlerOptions {
  agent: AgentId;
  sync?: boolean;
  stdinText?: string;
  env?: NodeJS.ProcessEnv;
  paths?: TabPaths;
  config?: TabConfig;
  registry?: AdapterRegistry;
  clipboard?: ClipboardManager;
  /** Override CLI entrypoint script path for detached worker spawn. */
  cliEntryPath?: string;
  /** Injectable worker spawner for deterministic unit/E2E testing. */
  spawnWorker?: SpawnHookWorkerFn;
  /** Optional orchestrator instance (skips opening/closing a temporary DB when injected). */
  orchestrator?: TabOrchestrator;
}

export interface StopHookDispatchResult extends StopHookFormattedOutput {
  dispatchedMode: "ignored_branch" | "ignored_invalid" | "async_worker" | "sync" | "error_fail_open";
  workerPayloadFile?: string;
  orchestratorResult?: OrchestratorRunResult;
}

export interface PreToolGuardHandlerOptions {
  agent: AgentId;
  stdinText?: string;
  env?: NodeJS.ProcessEnv;
}

export interface HookWorkerHandlerOptions {
  agent: AgentId;
  payloadFile: string;
  env?: NodeJS.ProcessEnv;
  paths?: TabPaths;
  config?: TabConfig;
  registry?: AdapterRegistry;
  clipboard?: ClipboardManager;
  orchestrator?: TabOrchestrator;
}

export interface HookWorkerResult {
  exitCode: number;
  orchestratorResult?: OrchestratorRunResult;
  skippedReason?: string;
}

function defaultCliEntryPath(): string {
  const here = fileURLToPath(import.meta.url);
  return join(here, "..", "index" + (here.endsWith(".ts") ? ".ts" : ".js"));
}

function defaultSpawnHookWorker(params: SpawnHookWorkerParams): void {
  const nodeArgs = params.args[0]?.endsWith(".ts")
    ? ["--disable-warning=ExperimentalWarning", ...params.args]
    : ["--disable-warning=ExperimentalWarning", ...params.args];

  const child = spawn(params.execPath, nodeArgs, {
    detached: true,
    stdio: "ignore",
    env: params.env,
  });
  child.unref();
}

/** Safely read all UTF-8 stdin text without hanging when stdin is already ended/TTY. */
export interface StdinReadableStream {
  isTTY?: boolean;
  on(event: "data", listener: (chunk: Buffer | string) => void): unknown;
  once(event: "end" | "error" | "close", listener: () => void): unknown;
  removeListener(event: string, listener: (...args: unknown[]) => void): unknown;
  resume(): unknown;
  pause?(): unknown;
  unref?(): unknown;
}

export async function readStdinTextSafely(
  timeoutMs = 2_000,
  stream: StdinReadableStream = process.stdin as unknown as StdinReadableStream,
): Promise<string> {
  if (stream.isTTY) return "";
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let settled = false;
    const finish = (text: string, timedOut: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stream.removeListener("data", onData as (...args: unknown[]) => void);
      stream.removeListener("end", onEnd);
      stream.removeListener("close", onClose);
      stream.removeListener("error", onError);
      if (timedOut) {
        try {
          stream.pause?.();
          stream.unref?.();
        } catch {
          // Best-effort release of stalled stdin pipe so the process exits cleanly.
        }
      }
      resolve(text);
    };

    const onData = (chunk: Buffer | string): void => {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
    };
    const onEnd = (): void => {
      finish(Buffer.concat(chunks).toString("utf8"), false);
    };
    const onClose = (): void => {
      finish(Buffer.concat(chunks).toString("utf8"), false);
    };
    const onError = (): void => {
      finish("", false);
    };

    const timer = setTimeout(() => {
      finish(Buffer.concat(chunks).toString("utf8"), true);
    }, Math.max(10, timeoutMs));

    stream.on("data", onData);
    stream.once("end", onEnd);
    stream.once("close", onClose);
    stream.once("error", onError);
    stream.resume();
  });
}

function parseJsonSafe(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

/**
 * Handle a host coding agent's `Stop` hook command (`tab hook stop <agent>`).
 *
 * Guarantees:
 * - Never throws or exits non-zero into the host CLI.
 * - Immediately returns `{}` exit 0 when `TAB_PREDICT_BRANCH=1`.
 * - Default V1 path fast-acks `{}` exit 0 and spawns a detached background worker.
 */
export async function handleStopHookCommand(
  options: StopHookHandlerOptions,
): Promise<StopHookDispatchResult> {
  const env = options.env ?? process.env;

  try {
    // 1. Immediate recursion guard on ephemeral prediction branches
    if (isPredictionBranchProcess(env)) {
      return {
        exitCode: 0,
        stdout: "{}",
        dispatchedMode: "ignored_branch",
      };
    }

    const rawText =
      options.stdinText !== undefined ? options.stdinText : await readStdinTextSafely();
    const parsedPayload = parseJsonSafe(rawText);
    if (parsedPayload === null) {
      return {
        exitCode: 0,
        stdout: "{}",
        dispatchedMode: "ignored_invalid",
      };
    }

    const paths = options.paths ?? resolveTabPaths(undefined, env);
    const config = options.config ?? loadConfig(paths);
    if (!config.enabled) {
      return {
        exitCode: 0,
        stdout: "{}",
        dispatchedMode: "ignored_invalid",
      };
    }

    const registry = options.registry ?? createDefaultAdapterRegistry({ env, config });
    const adapter = registry.get(options.agent);
    if (!adapter) {
      return {
        exitCode: 0,
        stdout: "{}",
        dispatchedMode: "ignored_invalid",
      };
    }

    // Validate host stop event before spawning a worker or opening SQLite
    const stopEvent = adapter.parseStopEvent(parsedPayload);
    if (!stopEvent || stopEvent.isSubagent || stopEvent.hasBackgroundWork) {
      return {
        exitCode: 0,
        stdout: "{}",
        dispatchedMode: "ignored_invalid",
      };
    }

    // In V1 passive mode, continue ignoring `stopHookActive: true` to guard against foreign Stop loops.
    if (stopEvent.stopHookActive && config.v2.enabled !== true) {
      return {
        exitCode: 0,
        stdout: "{}",
        dispatchedMode: "ignored_invalid",
      };
    }

    const supportsV2Inject = adapter.capabilities.supportsV2ContinuationInject === true;
    const effectiveSyncV2 = config.v2.enabled === true && supportsV2Inject;
    const runSync = options.sync === true || effectiveSyncV2;

    // 2. Default V1 fast-ack path: write temp payload + spawn detached worker + exit 0 immediately!
    if (!runSync) {
      ensureTabHome(paths);
      const payloadFile = join(
        paths.locksDir,
        `hook-${options.agent}-${process.pid}-${randomUUID()}.json`,
      );
      writeFileAtomic(payloadFile, redactJsonPayloadString(rawText), 0o600);

      const cliEntry = options.cliEntryPath ?? defaultCliEntryPath();
      const workerArgs = [cliEntry, "hook", "worker", options.agent, "--payload-file", payloadFile];
      const spawner = options.spawnWorker ?? defaultSpawnHookWorker;
      spawner({
        execPath: process.execPath,
        args: workerArgs,
        env,
        payloadFile,
      });

      const formatted = adapter.formatStopHookOutput?.({ mode: "v1_observe" }) ?? {
        exitCode: 0,
        stdout: "{}",
      };
      return {
        ...formatted,
        dispatchedMode: "async_worker",
        workerPayloadFile: payloadFile,
      };
    }

    // 3. Synchronous path (`--sync` or V2 opt-in enabled)
    let ownDb = false;
    let orchestrator = options.orchestrator;
    if (!orchestrator) {
      ensureTabHome(paths);
      const [{ openTabDatabase }, { TabOrchestrator: OrchestratorCtor }] = await Promise.all([
        import("../storage/index.ts"),
        import("../predictor/orchestrator.ts"),
      ]);
      const db = openTabDatabase(paths.dbPath);
      ownDb = true;
      orchestrator = new OrchestratorCtor({
        registry,
        db,
        config,
        paths,
        env,
        clipboard: options.clipboard,
      });
    }

    try {
      const result = await orchestrator.handleStopEvent(stopEvent, {
        syncV2: effectiveSyncV2,
      });
      let finalStopHookDecision = result.stopHookDecision;
      if (finalStopHookDecision.mode === "v2_inject" && result.session) {
        let invalidationReason: string | null = null;
        if (existsSync(paths.configPath)) {
          try {
            const freshConfig = loadConfig(paths);
            if (!freshConfig.enabled || !freshConfig.v2.enabled) {
              invalidationReason = "v2_disabled";
            } else {
              const disarmCheck = orchestrator.v2Gate.isDisarmed(
                {
                  agent: result.session.agent,
                  sessionId: result.session.sessionId,
                  projectKey: result.session.projectKey,
                  projectRoot: result.session.projectRoot,
                },
                freshConfig.v2.disarmedScopes,
              );
              if (disarmCheck.disarmed) {
                invalidationReason = "scope_disarmed";
              }
            }
          } catch {
            invalidationReason = "config_validation_error";
          }
        } else if (!options.orchestrator || orchestrator.requiresDiskConfigForV2()) {
          invalidationReason = "v2_disabled";
        }
        const expectedFp = result.record?.baseFingerprint ?? stopEvent.sessionFingerprint ?? null;
        if (!invalidationReason && expectedFp) {
          const freshFp = await adapter
            .snapshotSessionFingerprint(result.session)
            .catch(() => null);
          if (freshFp !== null && freshFp !== expectedFp) {
            invalidationReason = "session_mutated";
          }
        }
        if (invalidationReason) {
          orchestrator.rollbackUncommittedV2Injection(result, invalidationReason);
          finalStopHookDecision = { mode: "v1_observe" };
        }
      }
      const formatted = adapter.formatStopHookOutput?.(finalStopHookDecision) ?? {
        exitCode: 0,
        stdout: "{}",
      };
      return {
        ...formatted,
        dispatchedMode: "sync",
        orchestratorResult: result,
      };
    } finally {
      if (ownDb) {
        orchestrator.db.close();
      }
    }
  } catch {
    // Fail-open for host agent: never stall or crash host CLI on hook error.
    return {
      exitCode: 0,
      stdout: "{}",
      dispatchedMode: "error_fail_open",
    };
  }
}

/**
 * Handle a host coding agent's `PreToolUse` guard hook
 * (`tab hook pre-tool-guard <agent>` / `tab hook <agent> pretool-guard`).
 *
 * Security invariant:
 * - On `TAB_PREDICT_BRANCH=1`, NEVER fails open — wraps all logic in `try/catch`
 *   and ALWAYS returns deny JSON with exit code `0`.
 * - On normal sessions (`TAB_PREDICT_BRANCH !== "1"`), always passes through
 *   transparently with exit code `0`.
 */
export async function handlePreToolGuardCommand(
  options: PreToolGuardHandlerOptions,
): Promise<StopHookFormattedOutput> {
  const env = options.env ?? process.env;
  const inPredictionBranch = (() => {
    try {
      return isPredictionBranchProcess(env);
    } catch {
      return false;
    }
  })();

  const fallbackDeny = (): StopHookFormattedOutput => {
    if (options.agent === "claude") {
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason:
              "tab prediction branch is read-only; blocked tool execution (fail-closed guard).",
          },
        }),
      };
    }
    return {
      exitCode: 0,
      stdout: JSON.stringify({
        decision: "deny",
        reason: "tab prediction branch is read-only; blocked tool execution (fail-closed guard).",
      }),
    };
  };

  try {
    const rawText =
      options.stdinText !== undefined ? options.stdinText : await readStdinTextSafely(500);

    if (options.agent === "claude") {
      return evaluateClaudePreToolGuard(rawText, env);
    }
    if (options.agent === "antigravity") {
      return evaluateAntigravityPreToolGuard(rawText, env);
    }

    if (!inPredictionBranch) {
      return { exitCode: 0, stdout: "{}" };
    }
    return fallbackDeny();
  } catch {
    if (inPredictionBranch) {
      return fallbackDeny();
    }
    return { exitCode: 0, stdout: "{}" };
  }
}

/**
 * Detached background worker entrypoint (`tab hook worker <agent> --payload-file <path>`).
 * Reads and unlinks the temporary payload file, executes the V1 orchestrator
 * pipeline, and exits cleanly.
 */
export async function handleHookWorkerCommand(
  options: HookWorkerHandlerOptions,
): Promise<HookWorkerResult> {
  const env = options.env ?? process.env;
  let rawText = "";

  try {
    rawText = readFileSync(options.payloadFile, "utf8");
  } catch {
    return { exitCode: 0, skippedReason: "payload_file_unreadable" };
  } finally {
    try {
      unlinkSync(options.payloadFile);
    } catch {
      // Best-effort temp file cleanup
    }
  }

  try {
    if (isPredictionBranchProcess(env)) {
      return { exitCode: 0, skippedReason: "prediction_branch_recursion_guard" };
    }

    const parsedPayload = parseJsonSafe(rawText);
    if (parsedPayload === null) {
      return { exitCode: 0, skippedReason: "invalid_payload_json" };
    }

    const paths = options.paths ?? resolveTabPaths(undefined, env);
    const config = options.config ?? loadConfig(paths);
    const registry = options.registry ?? createDefaultAdapterRegistry({ env, config });
    const adapter = registry.get(options.agent);
    if (!adapter) {
      return { exitCode: 0, skippedReason: `unknown_adapter:${options.agent}` };
    }

    const stopEvent = adapter.parseStopEvent(parsedPayload);
    if (!stopEvent || stopEvent.isSubagent || stopEvent.hasBackgroundWork) {
      return { exitCode: 0, skippedReason: "stop_event_filtered" };
    }

    let ownDb = false;
    let orchestrator = options.orchestrator;
    if (!orchestrator) {
      ensureTabHome(paths);
      const [{ openTabDatabase }, { TabOrchestrator: OrchestratorCtor }] = await Promise.all([
        import("../storage/index.ts"),
        import("../predictor/orchestrator.ts"),
      ]);
      const db = openTabDatabase(paths.dbPath);
      ownDb = true;
      orchestrator = new OrchestratorCtor({
        registry,
        db,
        config,
        paths,
        env,
        clipboard: options.clipboard,
      });
    }

    try {
      const result = await orchestrator.handleStopEvent(stopEvent, { syncV2: false });
      return { exitCode: 0, orchestratorResult: result };
    } finally {
      if (ownDb) {
        orchestrator.db.close();
      }
    }
  } catch {
    return { exitCode: 0, skippedReason: "worker_error_suppressed" };
  }
}
