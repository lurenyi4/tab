/**
 * OpenAI Codex native adapter (`CodexAdapter`) implementing `AgentAdapter`.
 *
 * Uses Codex's native `Stop` hook (`hooks.json`, `async: true`) for V1 passive
 * triggers and Codex app-server's `thread/sample` JSON-RPC over WebSocket-over-UDS
 * (`$CODEX_HOME/app-server-control/app-server-control.sock`) for Form A
 * KV-Cache-preserving, zero-tool-execution predictions.
 */

import { execFileSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { performance } from "node:perf_hooks";
import type { SessionRef } from "../../core/index.ts";
import {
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
  type TranscriptParseResult,
} from "../types.ts";
import {
  hasCodexTabHook,
  installCodexHooks,
  planCodexInstall,
  planCodexUninstall,
  resolveCodexHooksFilePath,
  uninstallCodexHooks,
} from "./installer.ts";
import {
  buildUnverifiedCodexCacheMetrics,
  CodexJsonRpcClient,
  detectCodexWriterLock,
  hasCodexControlSocket,
  isCodexTurnNotYetIdleError,
  mapCodexSampleErrorToBranchResponse,
  mapCodexSampleToBranchResponse,
  resolveCodexControlSocketPath,
  resolveCodexHome,
  UnixWebSocketJsonRpcTransport,
  type JsonRpcTransport,
} from "./protocol.ts";
import {
  discoverCodexTranscripts,
  parseCodexTranscript,
  type ZstdDecompressFn,
} from "./transcript.ts";

export interface CodexBinaryInfo {
  found: boolean;
  path?: string;
  version?: string;
}

export interface CodexAdapterOptions {
  codexHome?: string;
  socketPath?: string;
  env?: NodeJS.ProcessEnv;
  /** Optional custom transport factory (used in tests or custom stdio/UDS wiring). */
  connectTransport?: (
    socketPath: string,
    options: { timeoutMs?: number; signal?: AbortSignal },
  ) => Promise<JsonRpcTransport>;
  /** Optional binary lookup override for deterministic testing. */
  lookupBinary?: () => CodexBinaryInfo;
  /** Optional zstd decompressor override for `.jsonl.zst` tests. */
  zstdDecompress?: ZstdDecompressFn;
  /** Delay between `sample source must be idle` settlement retries in ms (default 100). */
  idleRetryDelayMs?: number;
  /** Total wait budget for Codex `turn/completed` settlement retries in ms (default 2000). */
  idleRetryTimeoutMs?: number;
  /** Maximum number of `sample source must be idle` retries before classifying stale (default 10). */
  maxIdleRetries?: number;
}

const DEFAULT_CODEX_IDLE_RETRY_DELAY_MS = 100;
const DEFAULT_CODEX_IDLE_RETRY_TIMEOUT_MS = 2_000;
const DEFAULT_CODEX_MAX_IDLE_RETRIES = 10;

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolvePromise) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolvePromise();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolvePromise();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function defaultLookupCodexBinary(): CodexBinaryInfo {
  try {
    const cmd = process.platform === "win32" ? "where" : "which";
    const binPath = execFileSync(cmd, ["codex"], {
      encoding: "utf8",
      timeout: 3_000,
      stdio: ["ignore", "pipe", "ignore"],
    })
      .split(/\r?\n/)[0]
      ?.trim();
    if (!binPath) return { found: false };
    let version: string | undefined;
    try {
      version = execFileSync(binPath, ["--version"], {
        encoding: "utf8",
        timeout: 3_000,
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
    } catch {
      // Version query is best-effort
    }
    return { found: true, path: binPath, version };
  } catch {
    return { found: false };
  }
}

function isCommandAvailable(command: string): boolean {
  try {
    const cmd = process.platform === "win32" ? "where" : "which";
    execFileSync(cmd, [command], {
      encoding: "utf8",
      timeout: 2_000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return true;
  } catch {
    return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export const CODEX_ADAPTER_CAPABILITIES: Readonly<AdapterCapabilities> = Object.freeze({
  agent: "codex",
  displayName: "OpenAI Codex",
  supportsNativeFork: true,
  supportsStandaloneBranchPrediction: false,
  supportsToolBlockingWithPrefixIntact: true,
  exposesCacheTokenMetrics: true,
  supportsStopHook: true,
  supportsAsyncStopHook: true,
  supportsV2ContinuationInject: false,
  knownCaveats: [
    "Codex runs synchronous Stop hooks BEFORE TurnComplete while thread/sample requires allowInProgressTurn: false; therefore Codex Stop hooks stay async: true and V2 continuation injection is unsupported (supportsV2ContinuationInject: false).",
    "thread/sample is an experimental Codex app-server RPC (requires capabilities.experimentalApi: true) and requires the parent thread to be loaded in the shared local daemon.",
    "Sessions launched in embedded/--no-daemon mode hold an exclusive thread writer lock under $CODEX_HOME/thread-writer-locks/; tab honestly abstains instead of switching models or executing tools via codex exec fork.",
    "Live provider KV-Cache hit rates depend on prompt length, TTL, and upstream provider support; tab reports only real returned cachedInputTokens.",
    "SampleInterceptor guarantees Stop hooks never run on thread/sample, though SessionStart/UserPromptSubmit interaction on SampleThread has not been live-tested across all releases.",
  ],
});

export class CodexAdapter implements AgentAdapter {
  readonly id = "codex" as const;
  readonly capabilities: AdapterCapabilities = {
    ...CODEX_ADAPTER_CAPABILITIES,
    knownCaveats: [...CODEX_ADAPTER_CAPABILITIES.knownCaveats],
  };

  private readonly options: CodexAdapterOptions;

  constructor(options: CodexAdapterOptions = {}) {
    this.options = options;
  }

  private getEnv(): NodeJS.ProcessEnv {
    return this.options.env ?? process.env;
  }

  private getCodexHome(): string {
    return this.options.codexHome ?? resolveCodexHome(this.getEnv());
  }

  private getSocketPath(): string {
    return (
      this.options.socketPath ??
      resolveCodexControlSocketPath(this.getCodexHome(), this.getEnv())
    );
  }

  async detect(cwd?: string): Promise<InstallStatus> {
    const bin = (this.options.lookupBinary ?? defaultLookupCodexBinary)();
    const userHooksPath = resolveCodexHooksFilePath(
      { scope: "user" },
      { codexHome: this.getCodexHome(), env: this.getEnv() },
    );
    const hookFiles: string[] = [];
    if (hasCodexTabHook(userHooksPath)) {
      hookFiles.push(userHooksPath);
    }
    if (cwd) {
      const projectHooksPath = resolveCodexHooksFilePath(
        { scope: "project", projectCwd: cwd },
        { codexHome: this.getCodexHome(), env: this.getEnv() },
      );
      if (hasCodexTabHook(projectHooksPath)) {
        hookFiles.push(projectHooksPath);
      }
    }

    const socketPath = this.getSocketPath();
    const daemonSocketPresent = hasCodexControlSocket(socketPath);

    return {
      agent: "codex",
      installed: hookFiles.length > 0,
      hookFiles,
      binaryFound: bin.found,
      binaryPath: bin.path,
      version: bin.version,
      details: daemonSocketPresent
        ? `Shared app-server daemon socket detected at ${socketPath}`
        : `Shared app-server daemon socket not currently listening at ${socketPath}`,
    };
  }

  async doctor(cwd?: string): Promise<AdapterDoctorReport> {
    const installStatus = await this.detect(cwd);
    const checks: DoctorCheckItem[] = [];

    checks.push(
      installStatus.binaryFound
        ? {
            name: "codex_binary",
            status: "ok",
            message: `Found codex binary at ${installStatus.binaryPath}${installStatus.version ? ` (${installStatus.version})` : ""}`,
          }
        : {
            name: "codex_binary",
            status: "fail",
            message: "codex binary not found on PATH",
            remediation: "Install @openai/codex (`npm i -g @openai/codex`) or ensure `codex` is on PATH.",
          },
    );

    checks.push(
      installStatus.installed
        ? {
            name: "codex_hooks",
            status: "ok",
            message: `tab-intent async Stop hook installed in: ${installStatus.hookFiles.join(", ")}`,
          }
        : {
            name: "codex_hooks",
            status: "warn",
            message: "tab-intent Stop hook is not installed in Codex hooks.json",
            remediation: "Run `tab install codex` to register the async Stop hook.",
          },
    );

    const socketPath = this.getSocketPath();
    const daemonAvailable = hasCodexControlSocket(socketPath);
    checks.push(
      daemonAvailable
        ? {
            name: "codex_daemon_socket",
            status: "ok",
            message: `Shared app-server control socket listening at ${socketPath}`,
          }
        : {
            name: "codex_daemon_socket",
            status: "warn",
            message: `Shared app-server daemon socket not found at ${socketPath}`,
            remediation:
              "Start Codex with the shared local daemon enabled (default; avoid `--no-daemon`) so `thread/sample` can attach to loaded threads.",
          },
    );

    const zstdAvailable = isCommandAvailable("zstd");
    checks.push(
      zstdAvailable
        ? {
            name: "zstd_decompression",
            status: "ok",
            message: "zstd CLI available for reading compressed cold `.jsonl.zst` Codex rollouts",
          }
        : {
            name: "zstd_decompression",
            status: "info",
            message: "zstd CLI not found; active `.jsonl` rollouts work normally, compressed `.jsonl.zst` archives will be skipped",
          },
    );

    checks.push({
      name: "statusline_integration",
      status: "info",
      message:
        "Codex `[tui] status_line` in `~/.codex/config.toml` only supports built-in item names (no external command hook); use standalone `tab statusline --agent codex`.",
      remediation:
        "Run `tab statusline --agent codex` (or `--json`), or add `set -g status-right '#(tab statusline --agent codex --width 80)'` to ~/.tmux.conf.",
    });

    const overall: AdapterDoctorReport["overall"] = !installStatus.binaryFound
      ? "unavailable"
      : installStatus.installed && daemonAvailable
        ? "ready"
        : "degraded";

    return {
      agent: "codex",
      capabilities: this.capabilities,
      installStatus,
      checks,
      overall,
    };
  }

  async planInstall(options: HookInstallOptions): Promise<HookInstallPlan> {
    const { plan } = await planCodexInstall(options, {
      codexHome: this.getCodexHome(),
      env: this.getEnv(),
    });
    return plan;
  }

  async install(options: HookInstallOptions): Promise<HookInstallPlan> {
    return installCodexHooks(options, {
      codexHome: this.getCodexHome(),
      env: this.getEnv(),
    });
  }

  async planUninstall(options: Omit<HookInstallOptions, "tabBinPath">): Promise<HookInstallPlan> {
    const { plan } = await planCodexUninstall(options, {
      codexHome: this.getCodexHome(),
      env: this.getEnv(),
    });
    return plan;
  }

  async uninstall(options: Omit<HookInstallOptions, "tabBinPath">): Promise<HookInstallPlan> {
    return uninstallCodexHooks(options, {
      codexHome: this.getCodexHome(),
      env: this.getEnv(),
    });
  }

  parseStopEvent(rawInput: unknown): StopEventContext | null {
    // Hard recursion guard: ignore Stop events if executing inside a prediction branch.
    if (isPredictionBranchProcess(this.getEnv())) {
      return null;
    }

    let payload: unknown = rawInput;
    if (typeof rawInput === "string") {
      try {
        payload = JSON.parse(rawInput);
      } catch {
        return null;
      }
    }
    if (!isRecord(payload)) return null;

    const eventName = payload.hook_event_name;
    if (eventName !== "Stop" && eventName !== "SubagentStop") {
      return null;
    }

    const sessionId =
      typeof payload.session_id === "string" && payload.session_id.trim()
        ? payload.session_id.trim()
        : null;
    const cwd =
      typeof payload.cwd === "string" && payload.cwd.trim() ? payload.cwd.trim() : null;
    if (!sessionId || !cwd) return null;

    const isSubagent =
      eventName === "SubagentStop" ||
      (typeof payload.agent_id === "string" && payload.agent_id.trim().length > 0);

    let contextWindow: StopEventContext["contextWindow"];
    const rawCw = isRecord(payload.context_window)
      ? payload.context_window
      : isRecord(payload.contextWindow)
        ? payload.contextWindow
        : null;
    const asFinite = (v: unknown): number | undefined =>
      typeof v === "number" && Number.isFinite(v) ? v : undefined;
    const usedTokens =
      (rawCw
        ? asFinite(rawCw.used_tokens) ??
          asFinite(rawCw.usedTokens) ??
          asFinite(rawCw.used)
        : undefined) ??
      asFinite(payload.used_tokens) ??
      asFinite(payload.usedTokens);
    const maxTokens =
      (rawCw
        ? asFinite(rawCw.max_tokens) ??
          asFinite(rawCw.maxTokens) ??
          asFinite(rawCw.context_window_size) ??
          asFinite(rawCw.model_context_window)
        : undefined) ??
      asFinite(payload.model_context_window) ??
      asFinite(payload.max_tokens);
    if (
      (usedTokens !== undefined && usedTokens >= 0) ||
      (maxTokens !== undefined && maxTokens > 0)
    ) {
      contextWindow = {
        ...(usedTokens !== undefined && usedTokens >= 0 ? { usedTokens } : {}),
        ...(maxTokens !== undefined && maxTokens > 0 ? { maxTokens } : {}),
      };
    }

    return {
      agent: "codex",
      sessionId,
      cwd,
      turnId: typeof payload.turn_id === "string" ? payload.turn_id : undefined,
      transcriptPath:
        typeof payload.transcript_path === "string" && payload.transcript_path.trim()
          ? payload.transcript_path.trim()
          : undefined,
      model: typeof payload.model === "string" ? payload.model : undefined,
      permissionMode:
        typeof payload.permission_mode === "string" ? payload.permission_mode : undefined,
      lastAssistantMessage:
        typeof payload.last_assistant_message === "string"
          ? payload.last_assistant_message
          : null,
      stopHookActive: payload.stop_hook_active === true,
      isSubagent,
      hasBackgroundWork: false,
      terminationReason: "completed",
      ...(contextWindow ? { contextWindow } : {}),
      rawPayload: payload,
      receivedAt: new Date().toISOString(),
    };
  }

  async parseTranscript(
    transcriptPath: string,
    options?: TranscriptParseOptions,
  ): Promise<TranscriptParseResult> {
    return parseCodexTranscript(transcriptPath, {
      ...options,
      zstdDecompress: this.options.zstdDecompress,
    });
  }

  async discoverTranscripts(options?: {
    projectRoot?: string;
    limit?: number;
  }): Promise<string[]> {
    return discoverCodexTranscripts({
      codexHome: this.getCodexHome(),
      env: this.getEnv(),
      projectRoot: options?.projectRoot,
      limit: options?.limit,
    });
  }

  async snapshotSessionFingerprint(session: SessionRef): Promise<string | null> {
    const parts: string[] = [];
    if (session.turnId) {
      parts.push(`turn:${session.turnId}`);
    }
    if (session.transcriptPath && existsSync(session.transcriptPath)) {
      try {
        const st = statSync(session.transcriptPath);
        parts.push(`size:${st.size}`);
        parts.push(`mtime:${Math.trunc(st.mtimeMs)}`);
      } catch {
        // Ignore stat race
      }
    }
    return parts.length > 0 ? parts.join("|") : null;
  }

  async runBranchPrediction(
    request: BranchPredictionRequest,
  ): Promise<BranchPredictionResponse> {
    const started = performance.now();
    const { session, prompt, timeoutMs, signal } = request;

    if (request.standalone === true) {
      return {
        rawText: null,
        toolCallBlocked: false,
        stale: false,
        model: session.model,
        provider: session.provider,
        cacheMetrics: buildUnverifiedCodexCacheMetrics(
          Math.round(performance.now() - started),
          "codex_standalone_unsupported",
        ),
        error:
          "Codex thread/sample requires an active app-server daemon thread and expectedTurnId; standalone synthetic sessions are not supported without switching models.",
      };
    }

    const expectedTurnId = request.expectedTurnId ?? session.turnId;

    if (!expectedTurnId || !expectedTurnId.trim()) {
      return {
        rawText: null,
        toolCallBlocked: false,
        stale: false,
        model: session.model,
        provider: session.provider,
        cacheMetrics: buildUnverifiedCodexCacheMetrics(
          Math.round(performance.now() - started),
          "codex_missing_expected_turn_id",
        ),
        error: "Codex thread/sample requires a non-empty expectedTurnId for mutation safety.",
      };
    }

    const socketPath = this.getSocketPath();
    const customConnect = this.options.connectTransport;

    // When using the real daemon socket, check socket availability & embedded writer locks
    // before dialing so embedded `--no-daemon` sessions abstain cleanly and honestly.
    if (!customConnect && !hasCodexControlSocket(socketPath)) {
      const lockStatus = detectCodexWriterLock(
        session.sessionId,
        this.getCodexHome(),
        this.getEnv(),
      );
      const latencyMs = Math.round(performance.now() - started);
      if (lockStatus.locked) {
        return {
          rawText: null,
          toolCallBlocked: false,
          stale: false,
          model: session.model,
          provider: session.provider,
          cacheMetrics: buildUnverifiedCodexCacheMetrics(
            latencyMs,
            "codex_embedded_writer_lock",
          ),
          error: `Codex session ${session.sessionId} holds an embedded writer lock (${lockStatus.lockPath}) without a shared app-server daemon socket; abstaining cleanly rather than falling back to codex exec fork or switching models.`,
        };
      }
      return {
        rawText: null,
        toolCallBlocked: false,
        stale: false,
        model: session.model,
        provider: session.provider,
        cacheMetrics: buildUnverifiedCodexCacheMetrics(
          latencyMs,
          "codex_daemon_unavailable",
        ),
        error: `Codex shared app-server control socket not found at ${socketPath}; abstaining cleanly without fallback model.`,
      };
    }

    let client: CodexJsonRpcClient | null = null;
    try {
      const connectFn =
        customConnect ??
        ((path: string, opts: { timeoutMs?: number; signal?: AbortSignal }) =>
          UnixWebSocketJsonRpcTransport.connect(path, opts));

      const transport = await connectFn(socketPath, {
        timeoutMs: Math.min(timeoutMs, 5_000),
        signal,
      });
      client = new CodexJsonRpcClient(transport);

      await client.initialize({
        timeoutMs: Math.min(timeoutMs, 5_000),
        signal,
      });

      const retryDelayMs = Math.max(
        0,
        Math.floor(this.options.idleRetryDelayMs ?? DEFAULT_CODEX_IDLE_RETRY_DELAY_MS),
      );
      const retryBudgetMs = Math.max(
        0,
        Math.min(
          timeoutMs,
          Math.floor(this.options.idleRetryTimeoutMs ?? DEFAULT_CODEX_IDLE_RETRY_TIMEOUT_MS),
        ),
      );
      const maxIdleRetries = Math.max(
        0,
        Math.floor(this.options.maxIdleRetries ?? DEFAULT_CODEX_MAX_IDLE_RETRIES),
      );
      const retryDeadline = started + retryBudgetMs;

      let sample: Awaited<ReturnType<CodexJsonRpcClient["threadSample"]>>;
      let attempt = 0;
      while (true) {
        const remainingTimeoutMs = Math.max(
          50,
          Math.floor(timeoutMs - (performance.now() - started)),
        );
        try {
          sample = await client.threadSample(
            {
              threadId: session.sessionId,
              expectedTurnId,
              allowInProgressTurn: false,
              prompt,
              stream: false,
              model: null,
              effort: null,
              disableMcp: false,
            },
            { timeoutMs: remainingTimeoutMs, signal },
          );
          break;
        } catch (sampleErr) {
          const remainingRetryMs = retryDeadline - performance.now();
          if (
            !isCodexTurnNotYetIdleError(sampleErr) ||
            signal?.aborted ||
            attempt >= maxIdleRetries ||
            remainingRetryMs <= 0
          ) {
            throw sampleErr;
          }
          attempt += 1;
          await sleepAbortable(Math.min(retryDelayMs, remainingRetryMs), signal);
          if (signal?.aborted) {
            throw sampleErr;
          }
        }
      }

      const latencyMs = Math.round(performance.now() - started);
      return mapCodexSampleToBranchResponse(
        sample,
        latencyMs,
        session.model,
        session.provider,
      );
    } catch (err) {
      const latencyMs = Math.round(performance.now() - started);
      return mapCodexSampleErrorToBranchResponse(
        err,
        latencyMs,
        session.model,
        session.provider,
      );
    } finally {
      if (client) {
        await client.close().catch(() => {
          // Best-effort socket shutdown
        });
      }
    }
  }

  formatStopHookOutput(decision: StopHookDecision): StopHookFormattedOutput {
    if (decision.mode === "v2_inject" && this.capabilities.supportsV2ContinuationInject) {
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

export * from "./protocol.ts";
export * from "./transcript.ts";
export * from "./installer.ts";
