/**
 * Zero-dependency JSON-RPC 2.0 over stdio client for Antigravity CLI (`agy acp`).
 *
 * Implements ACP v1 Form A ephemeral branching:
 *   initialize -> session/fork -> model audit -> session/prompt -> session/close
 *
 * Security & KV-Cache invariants:
 * - Layer 1 tool blocking: spawns `agy acp` with `TAB_PREDICT_BRANCH=1` so the
 *   fail-safe `PreToolUse` hook blocks all tools (including auto-allowed workspace
 *   reads/writes and sandboxed commands).
 * - Layer 2 tool blocking: answers every server->client `session/request_permission`
 *   with `reject_once` / `reject_always` (or `cancelled`) and sends `session/cancel`.
 * - Layer 3 tool blocking: immediately sends `session/cancel` and discards output
 *   upon any `session/update` announcing `tool_call` or `tool_call_update`.
 * - Model fidelity: audits `ForkSessionResponse.configOptions` (`id: "model"`)
 *   against the parent session's active model and aborts on mismatch.
 * - Honest cache telemetry: reads `PromptResponse.usage` (agy 1.5.8+) and ACP v1
 *   draft `token_usage` / `usage_update` notifications; strictly marks `"unverified"`
 *   whenever `cachedReadTokens` is absent, and annotates upstream `#2498` when 0.
 */

import type { ChildProcess } from "node:child_process";
import {
  spawnCrossPlatform,
  terminateProcessTreeCrossPlatform,
  type CacheMetrics,
  type CacheVerificationStatus,
} from "../../core/index.ts";
import {
  TAB_PREDICT_BRANCH_ENV,
  TAB_PREDICT_BRANCH_VALUE,
  type BranchPredictionResponse,
} from "../types.ts";

export interface AcpProcessLaunchParams {
  binary: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}

export type AcpProcessSpawner = (params: AcpProcessLaunchParams) => ChildProcess;

export interface AgyAcpForkPredictionParams {
  binary: string;
  acpArgs?: string[];
  sessionId: string;
  cwd: string;
  prompt: string;
  expectedModel?: string;
  timeoutMs: number;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  /** Optional guardrail: abort before `session/prompt` if `usage_update.used` exceeds limit. */
  maxUnverifiedForkContextTokens?: number;
  allowLargeUncachedFork?: boolean;
  /** Optional callback invoked after `session/close` to clean up persisted fork `.db`. */
  onCleanupFork?: (forkedSessionId: string) => Promise<void> | void;
  /** When true, open a fresh isolated ACP session via `session/new` instead of `session/fork`. */
  standalone?: boolean;
  /** Injectable process spawner for deterministic unit/integration tests. */
  spawnProcess?: AcpProcessSpawner;
}

interface PendingRpcRequest {
  method: string;
  resolve: (result: unknown) => void;
  reject: (err: AcpRpcError) => void;
  timer: NodeJS.Timeout;
}

export class AcpRpcError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = "AcpRpcError";
    this.code = code;
    this.data = data;
  }
}

interface ExtractedUsage {
  inputTokens: number | null;
  outputTokens: number | null;
  cachedReadTokens: number | null;
  cachedWriteTokens: number | null;
  thoughtTokens: number | null;
  totalTokens: number | null;
  model?: string;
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

function defaultSpawnAcp(params: AcpProcessLaunchParams): ChildProcess {
  return spawnCrossPlatform(params.binary, params.args, {
    cwd: params.cwd,
    env: params.env,
    detached: process.platform !== "win32",
    stdio: ["pipe", "pipe", "pipe"],
  });
}

function terminateChildProcessTree(child: ChildProcess): void {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  const pid = child.pid;
  if (process.platform === "win32") {
    terminateProcessTreeCrossPlatform(pid, "SIGTERM", (sig) => child.kill(sig));
    return;
  }
  if (typeof pid === "number" && pid > 1) {
    try {
      process.kill(-pid, "SIGTERM");
    } catch {
      try {
        child.kill("SIGTERM");
      } catch {
        // Already gone
      }
    }
    const timer = setTimeout(() => {
      if (child.exitCode !== null || child.signalCode !== null) {
        return;
      }
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        // Already gone
      }
    }, 1000);
    timer.unref();
    const cancelKillTimer = (): void => {
      clearTimeout(timer);
    };
    child.once("exit", cancelKillTimer);
    child.once("close", cancelKillTimer);
    return;
  }
  try {
    child.kill("SIGTERM");
  } catch {
    // Already gone
  }
}

function normalizeModelName(name: string): string {
  return name.trim().toLowerCase().replace(/[\s_]+/g, "-");
}

/**
 * Check whether the model reported in `ForkSessionResponse.configOptions` matches
 * `expectedModel` (comparing both `currentValue` and any option label/name matching it).
 */
function checkAcpModelMatch(
  configOptions: unknown,
  expectedModel: string | undefined,
): { reportedModel?: string; mismatched: boolean } {
  if (!Array.isArray(configOptions)) {
    return { mismatched: false };
  }
  const modelOption = configOptions.find(
    (opt): opt is Record<string, unknown> => isRecord(opt) && opt.id === "model",
  );
  if (!modelOption) {
    return { mismatched: false };
  }

  const currentValue = asNonEmptyString(modelOption.currentValue);
  if (!currentValue) {
    return { mismatched: false };
  }
  if (!expectedModel) {
    return { reportedModel: currentValue, mismatched: false };
  }

  const expectedNorm = normalizeModelName(expectedModel);
  if (normalizeModelName(currentValue) === expectedNorm) {
    return { reportedModel: currentValue, mismatched: false };
  }

  // Also check option display names/values if `options` metadata is attached.
  if (Array.isArray(modelOption.options)) {
    for (const entry of modelOption.options) {
      if (!isRecord(entry)) continue;
      const val = asNonEmptyString(entry.value);
      const name = asNonEmptyString(entry.name);
      if (val && normalizeModelName(val) === normalizeModelName(currentValue)) {
        if (name && normalizeModelName(name) === expectedNorm) {
          return { reportedModel: currentValue, mismatched: false };
        }
      }
    }
  }

  return { reportedModel: currentValue, mismatched: true };
}

function parseUsageObject(raw: unknown): ExtractedUsage | null {
  if (!isRecord(raw)) return null;
  const inputTokens =
    asFiniteNumber(raw.inputTokens) ?? asFiniteNumber(raw.input_tokens);
  const outputTokens =
    asFiniteNumber(raw.outputTokens) ?? asFiniteNumber(raw.output_tokens);
  const cachedReadTokens =
    asFiniteNumber(raw.cachedReadTokens) ?? asFiniteNumber(raw.cache_read_tokens);
  const cachedWriteTokens =
    asFiniteNumber(raw.cachedWriteTokens) ?? asFiniteNumber(raw.cache_write_tokens);
  const thoughtTokens =
    asFiniteNumber(raw.thoughtTokens) ?? asFiniteNumber(raw.thinking_tokens);
  const totalTokens =
    asFiniteNumber(raw.totalTokens) ?? asFiniteNumber(raw.total_tokens);
  const model = asNonEmptyString(raw.model);

  if (
    inputTokens === null &&
    outputTokens === null &&
    cachedReadTokens === null &&
    totalTokens === null &&
    !model
  ) {
    return null;
  }

  return {
    inputTokens,
    outputTokens,
    cachedReadTokens,
    cachedWriteTokens,
    thoughtTokens,
    totalTokens,
    ...(model ? { model } : {}),
  };
}

/**
 * Convert ACP / Antigravity usage counters into honest `CacheMetrics`.
 *
 * In both ACP v1 `Usage` and Antigravity's `usage` payload, `cachedReadTokens` is
 * a subset of `inputTokens` (e.g., `inputTokens: 10415`, `cachedReadTokens: 8113`).
 * When `cachedReadTokens` is absent/null, strictly report `status: "unverified"`.
 */
export function buildAntigravityCacheMetrics(
  usage: ExtractedUsage | null,
  latencyMs: number,
  prefixConsistent = true,
  overrideReason?: string,
): CacheMetrics {
  if (
    !usage ||
    usage.cachedReadTokens === null ||
    !Number.isFinite(usage.cachedReadTokens) ||
    usage.cachedReadTokens < 0
  ) {
    return {
      status: "unverified",
      prefixConsistent,
      inputTokens:
        usage?.inputTokens !== null &&
        usage?.inputTokens !== undefined &&
        Number.isFinite(usage.inputTokens) &&
        usage.inputTokens >= 0
          ? usage.inputTokens
          : null,
      cachedInputTokens: null,
      cacheCreationInputTokens: usage?.cachedWriteTokens ?? null,
      outputTokens: usage?.outputTokens ?? null,
      hitRate: null,
      latencyMs,
      extraCostUsd: null,
      reason:
        overrideReason ??
        "ACP server did not report cachedReadTokens; KV-Cache reuse is unverified.",
    };
  }

  const cached = usage.cachedReadTokens;
  const rawInput = usage.inputTokens;
  if (rawInput === null || !Number.isFinite(rawInput) || rawInput < 0) {
    return {
      status: "unverified",
      prefixConsistent,
      inputTokens: null,
      cachedInputTokens: cached,
      cacheCreationInputTokens: usage.cachedWriteTokens,
      outputTokens: usage.outputTokens,
      hitRate: null,
      latencyMs,
      extraCostUsd: null,
      reason:
        overrideReason ??
        "ACP server omitted inputTokens; cannot verify KV-Cache hit rate without total input tokens.",
    };
  }

  const totalInput = rawInput >= cached ? rawInput : rawInput + cached;
  const uncachedInput = Math.max(0, totalInput - cached);
  const hitRate = totalInput > 0 ? Math.min(1, cached / totalInput) : null;

  let status: CacheVerificationStatus;
  let reason = overrideReason;
  if (hitRate === null) {
    status = "unverified";
    reason = reason ?? "Zero total input tokens reported by ACP server.";
  } else if (cached > 0 && hitRate >= 0.2) {
    status = "verified_hit";
  } else {
    status = "verified_miss";
    reason =
      reason ??
      (cached === 0
        ? "Turn-1 ACP fork returned cachedReadTokens=0 (known upstream google-antigravity/antigravity-cli#2498)."
        : `Low ACP fork cache hit rate (${(hitRate * 100).toFixed(1)}%).`);
  }

  return {
    status,
    prefixConsistent,
    inputTokens: uncachedInput,
    cachedInputTokens: cached,
    cacheCreationInputTokens: usage.cachedWriteTokens,
    outputTokens: usage.outputTokens,
    hitRate,
    latencyMs,
    extraCostUsd: null,
    ...(reason ? { reason } : {}),
  };
}

function pickRejectPermissionOutcome(options: unknown): Record<string, unknown> {
  if (Array.isArray(options)) {
    const rejectOnce = options.find(
      (opt): opt is Record<string, unknown> =>
        isRecord(opt) && opt.kind === "reject_once" && typeof opt.optionId === "string",
    );
    if (rejectOnce) {
      return {
        outcome: "selected",
        optionId: rejectOnce.optionId,
      };
    }
    const rejectAlways = options.find(
      (opt): opt is Record<string, unknown> =>
        isRecord(opt) && opt.kind === "reject_always" && typeof opt.optionId === "string",
    );
    if (rejectAlways) {
      return {
        outcome: "selected",
        optionId: rejectAlways.optionId,
      };
    }
  }
  return { outcome: "cancelled" };
}

/**
 * Low-level stdio JSON-RPC 2.0 session driver for `agy acp`.
 *
 * Supports both newline-delimited JSON (default ACP stdio framing) and
 * `Content-Length` framing defensively on input.
 */
class StdioJsonRpcClient {
  private readonly child: ChildProcess;
  private readonly pending = new Map<number, PendingRpcRequest>();
  private nextId = 1;
  private buffer = Buffer.alloc(0);
  private closed = false;
  private readonly stderrChunks: string[] = [];

  private readonly onServerRequest: (id: unknown, method: string, params: unknown) => void;
  private readonly onNotification: (method: string, params: unknown) => void;

  constructor(
    child: ChildProcess,
    handlers: {
      onServerRequest: (id: unknown, method: string, params: unknown) => void;
      onNotification: (method: string, params: unknown) => void;
    },
  ) {
    this.child = child;
    this.onServerRequest = handlers.onServerRequest;
    this.onNotification = handlers.onNotification;

    child.stdin?.on("error", () => {
      // Ignore EPIPE / write-after-end during teardown or abort
    });

    child.stdout?.on("data", (chunk: Buffer) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      this.drainBuffer();
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      this.stderrChunks.push(chunk.toString("utf8"));
    });

    child.on("error", (err) => {
      this.failAllPending(new AcpRpcError(-32099, `ACP process error: ${err.message}`));
    });

    child.on("close", (code, signal) => {
      this.closed = true;
      const stderrText = this.getStderrSummary();
      const suffix = stderrText ? ` (${stderrText})` : "";
      this.failAllPending(
        new AcpRpcError(
          -32098,
          `ACP process exited unexpectedly (code=${String(code)}, signal=${String(signal)})${suffix}`,
        ),
      );
    });
  }

  isClosed(): boolean {
    return this.closed;
  }

  getStderrSummary(): string {
    return this.stderrChunks.join("").trim().slice(0, 500);
  }

  private failAllPending(err: AcpRpcError): void {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.reject(err);
    }
  }

  private drainBuffer(): void {
    while (this.buffer.length > 0) {
      // Check for optional LSP-style `Content-Length:` header framing first
      const headAscii = this.buffer.subarray(0, Math.min(32, this.buffer.length)).toString("ascii");
      if (/^content-length\s*:/i.test(headAscii)) {
        const headerEnd = this.buffer.indexOf("\r\n\r\n");
        if (headerEnd === -1) return;
        const headerStr = this.buffer.subarray(0, headerEnd).toString("ascii");
        const match = /content-length\s*:\s*(\d+)/i.exec(headerStr);
        if (!match?.[1]) {
          // Malformed header; discard through separator
          this.buffer = this.buffer.subarray(headerEnd + 4);
          continue;
        }
        const bodyLen = Number.parseInt(match[1], 10);
        const totalNeeded = headerEnd + 4 + bodyLen;
        if (this.buffer.length < totalNeeded) return;
        const bodyStr = this.buffer.subarray(headerEnd + 4, totalNeeded).toString("utf8");
        this.buffer = this.buffer.subarray(totalNeeded);
        this.handleRawMessage(bodyStr);
        continue;
      }

      // Standard ACP stdio newline-delimited JSON
      const nlIdx = this.buffer.indexOf(0x0a);
      if (nlIdx === -1) return;
      const lineStr = this.buffer.subarray(0, nlIdx).toString("utf8").trim();
      this.buffer = this.buffer.subarray(nlIdx + 1);
      if (!lineStr) continue;
      this.handleRawMessage(lineStr);
    }
  }

  private handleRawMessage(raw: string): void {
    let msg: unknown;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (!isRecord(msg)) return;

    const hasId = "id" in msg && msg.id !== undefined && msg.id !== null;
    const method = typeof msg.method === "string" ? msg.method : undefined;

    if (hasId && !method) {
      // Response to one of our requests
      const id = typeof msg.id === "number" ? msg.id : Number(msg.id);
      const pending = this.pending.get(id);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pending.delete(id);

      if (isRecord(msg.error)) {
        const code = typeof msg.error.code === "number" ? msg.error.code : -32000;
        const errMsg =
          typeof msg.error.message === "string" ? msg.error.message : "Unknown ACP RPC error";
        pending.reject(new AcpRpcError(code, errMsg, msg.error.data));
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    if (hasId && method) {
      // Server -> Client RPC request (e.g., `session/request_permission`)
      this.onServerRequest(msg.id, method, msg.params);
      return;
    }

    if (!hasId && method) {
      // Server -> Client notification (e.g., `session/update`)
      this.onNotification(method, msg.params);
    }
  }

  sendRaw(payload: Record<string, unknown>): void {
    const stdin = this.child.stdin;
    if (this.closed || !stdin || stdin.destroyed || stdin.writableEnded || !stdin.writable) return;
    try {
      stdin.write(`${JSON.stringify(payload)}\n`, "utf8");
    } catch {
      // Pipe already closed
    }
  }

  sendNotification(method: string, params: Record<string, unknown>): void {
    this.sendRaw({ jsonrpc: "2.0", method, params });
  }

  sendResult(id: unknown, result: Record<string, unknown>): void {
    this.sendRaw({ jsonrpc: "2.0", id, result });
  }

  sendError(id: unknown, code: number, message: string): void {
    this.sendRaw({ jsonrpc: "2.0", id, error: { code, message } });
  }

  request(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
    if (this.closed) {
      return Promise.reject(new AcpRpcError(-32098, `ACP client already closed before ${method}`));
    }
    const id = this.nextId++;
    return new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectPromise(new AcpRpcError(-32001, `ACP request ${method} timed out after ${timeoutMs}ms`));
      }, Math.max(100, timeoutMs));
      timer.unref();

      this.pending.set(id, {
        method,
        resolve: resolvePromise,
        reject: rejectPromise,
        timer,
      });
      this.sendRaw({ jsonrpc: "2.0", id, method, params });
    });
  }

  async shutdown(): Promise<void> {
    if (!this.closed) {
      this.closed = true;
      try {
        this.child.stdin?.end();
      } catch {
        // Ignore
      }
      terminateChildProcessTree(this.child);
    }
    this.failAllPending(new AcpRpcError(-32098, "ACP client shut down"));
  }
}

/**
 * Run a single ephemeral Form A prediction turn over `agy acp` (`session/fork` -> `session/prompt` -> `session/close`).
 */
export async function runAgyAcpForkPrediction(
  params: AgyAcpForkPredictionParams,
): Promise<BranchPredictionResponse> {
  const startedAt = Date.now();

  if (params.signal?.aborted) {
    return {
      rawText: null,
      toolCallBlocked: false,
      stale: true,
      cacheMetrics: buildAntigravityCacheMetrics(null, 0, true, "Aborted before launching agy acp."),
    };
  }

  const spawnFn = params.spawnProcess ?? defaultSpawnAcp;
  const acpArgs = params.acpArgs ?? ["acp", "--process-per-session"];
  const childEnv: NodeJS.ProcessEnv = {
    ...(params.env ?? process.env),
    [TAB_PREDICT_BRANCH_ENV]: TAB_PREDICT_BRANCH_VALUE,
  };

  let child: ChildProcess;
  try {
    child = spawnFn({
      binary: params.binary,
      args: acpArgs,
      cwd: params.cwd,
      env: childEnv,
    });
  } catch (err) {
    return {
      rawText: null,
      toolCallBlocked: false,
      stale: false,
      cacheMetrics: buildAntigravityCacheMetrics(
        null,
        Date.now() - startedAt,
        true,
        "Failed to spawn agy acp process.",
      ),
      error: `Failed to spawn agy acp: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  let forkedSessionId: string | undefined;
  let toolCallBlocked = false;
  let toolBlockReason: string | undefined;
  let aborted = false;
  let cancelSent = false;
  let observedUsageUpdateUsedTokens: number | null = null;
  let observedUsageUpdateSizeTokens: number | null = null;
  let latestTokenUsage: ExtractedUsage | null = null;
  const textChunks: string[] = [];

  let rpcRef: StdioJsonRpcClient | undefined;

  const sendCancelOnce = (): void => {
    if (cancelSent || !forkedSessionId || !rpcRef) return;
    cancelSent = true;
    rpcRef.sendNotification("session/cancel", { sessionId: forkedSessionId });
  };

  const rpc = new StdioJsonRpcClient(child, {
    onServerRequest: (id, method, reqParams) => {
      if (method === "session/request_permission") {
        toolCallBlocked = true;
        toolBlockReason = "ACP server requested tool permission on read-only prediction branch.";
        const outcome = isRecord(reqParams)
          ? pickRejectPermissionOutcome(reqParams.options)
          : { outcome: "cancelled" };
        rpc.sendResult(id, { outcome });
        sendCancelOnce();
        return;
      }

      // Deny any other client-side callback (fs/*, terminal/*, elicitation/*) fail-closed.
      toolCallBlocked = true;
      toolBlockReason = `Blocked unexpected ACP server->client request: ${method}`;
      rpc.sendError(id, -32601, `Method ${method} is disabled on tab prediction branch.`);
      sendCancelOnce();
    },
    onNotification: (method, notifParams) => {
      if (method !== "session/update" || !isRecord(notifParams)) return;
      const updateSessionId = asNonEmptyString(notifParams.sessionId);
      if (forkedSessionId && updateSessionId && updateSessionId !== forkedSessionId) return;

      const update = notifParams.update;
      if (!isRecord(update)) return;
      const kind = asNonEmptyString(update.sessionUpdate);

      if (kind === "tool_call" || kind === "tool_call_update") {
        toolCallBlocked = true;
        toolBlockReason = `Detected ${kind} update on read-only prediction branch; sent session/cancel.`;
        textChunks.length = 0;
        sendCancelOnce();
        return;
      }

      if (kind === "agent_message_chunk") {
        if (toolCallBlocked) return;
        const content = update.content;
        if (isRecord(content) && content.type === "text" && typeof content.text === "string") {
          textChunks.push(content.text);
        }
        return;
      }

      if (kind === "token_usage") {
        const parsedUsage = parseUsageObject(update.usage);
        if (parsedUsage) {
          const model = asNonEmptyString(update.model);
          latestTokenUsage = model ? { ...parsedUsage, model } : parsedUsage;
        }
        return;
      }

      if (kind === "usage_update") {
        const used = asFiniteNumber(update.used);
        if (used !== null && used >= 0) observedUsageUpdateUsedTokens = used;
        const size =
          asFiniteNumber(update.size) ??
          asFiniteNumber(update.limit) ??
          asFiniteNumber(update.maxTokens);
        if (size !== null && size > 0) observedUsageUpdateSizeTokens = size;
        // Do NOT fall back to `update.cumulativeUsage` as per-turn `latestTokenUsage`:
        // cumulative session usage is not same-turn cache telemetry.
      }
    },
  });
  rpcRef = rpc;

  const onAbort = (): void => {
    aborted = true;
    sendCancelOnce();
    void rpc.shutdown();
  };

  if (params.signal) {
    params.signal.addEventListener("abort", onAbort, { once: true });
  }

  const remainingTimeMs = (): number => {
    const elapsed = Date.now() - startedAt;
    return Math.max(500, params.timeoutMs - elapsed);
  };

  try {
    // 1. Initialize & check `agentCapabilities.sessionCapabilities.fork`
    const initRaw = await rpc.request(
      "initialize",
      {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
          session: { tokenUsage: {} },
        },
        clientInfo: { name: "tab-intent", version: "0.1.0" },
      },
      Math.min(10_000, remainingTimeMs()),
    );

    const agentCaps = isRecord(initRaw) && isRecord(initRaw.agentCapabilities)
      ? initRaw.agentCapabilities
      : null;
    const sessionCaps = agentCaps && isRecord(agentCaps.sessionCapabilities)
      ? agentCaps.sessionCapabilities
      : null;

    if (!params.standalone && (!sessionCaps || sessionCaps.fork === undefined || sessionCaps.fork === null)) {
      return {
        rawText: null,
        toolCallBlocked: false,
        stale: false,
        cacheMetrics: buildAntigravityCacheMetrics(
          null,
          Date.now() - startedAt,
          false,
          "agy acp does not advertise sessionCapabilities.fork.",
        ),
        error: "Antigravity ACP server does not support session/fork (upgrade agy CLI).",
      };
    }

    // 2. Open an isolated session (`session/new` for standalone synthetic probes;
    //    `session/fork` for live parent sessions without mutating parent history)
    const sessionMethod = params.standalone ? "session/new" : "session/fork";
    const sessionParams = params.standalone
      ? { cwd: params.cwd, mcpServers: [] }
      : { sessionId: params.sessionId, cwd: params.cwd, mcpServers: [] };
    const forkRaw = await rpc.request(
      sessionMethod,
      sessionParams,
      Math.min(10_000, remainingTimeMs()),
    );

    if (!isRecord(forkRaw) || !asNonEmptyString(forkRaw.sessionId)) {
      return {
        rawText: null,
        toolCallBlocked: false,
        stale: false,
        cacheMetrics: buildAntigravityCacheMetrics(
          null,
          Date.now() - startedAt,
          false,
          `${sessionMethod} response did not contain a sessionId.`,
        ),
        error: `Invalid ${sessionMethod} response from agy acp (missing sessionId).`,
      };
    }

    forkedSessionId = asNonEmptyString(forkRaw.sessionId)!;

    // 3. Active model fidelity audit (NEVER silently accept a switched model)
    const modelCheck = checkAcpModelMatch(forkRaw.configOptions, params.expectedModel);
    if (modelCheck.mismatched) {
      return {
        rawText: null,
        toolCallBlocked: false,
        stale: false,
        ...(modelCheck.reportedModel ? { model: modelCheck.reportedModel } : {}),
        responseId: forkedSessionId,
        cacheMetrics: buildAntigravityCacheMetrics(
          null,
          Date.now() - startedAt,
          false,
          `Model mismatch: expected ${params.expectedModel}, forked ACP session uses ${modelCheck.reportedModel}.`,
        ),
        error: `Active model mismatch: parent session uses ${params.expectedModel}, but ACP fork resolved ${modelCheck.reportedModel}.`,
      };
    }

    // 4. Mid-fork context-size guardrail if `usage_update` already reported oversized context
    if (
      !params.allowLargeUncachedFork &&
      params.maxUnverifiedForkContextTokens !== undefined &&
      observedUsageUpdateUsedTokens !== null &&
      observedUsageUpdateUsedTokens > params.maxUnverifiedForkContextTokens
    ) {
      return {
        rawText: null,
        toolCallBlocked: false,
        stale: false,
        ...(modelCheck.reportedModel ? { model: modelCheck.reportedModel } : {}),
        responseId: forkedSessionId,
        cacheMetrics: buildAntigravityCacheMetrics(
          null,
          Date.now() - startedAt,
          true,
          `Skipped prompt: context (${observedUsageUpdateUsedTokens} tokens) exceeds guardrail (${params.maxUnverifiedForkContextTokens}) while upstream agy#2498 yields 0% Turn-1 fork cache hit.`,
        ),
        error: `Abstained before prompt: context (${observedUsageUpdateUsedTokens} tokens) exceeds uncached fork guardrail (${params.maxUnverifiedForkContextTokens}).`,
      };
    }

    // 5. Execute Form A prediction prompt on forked session
    const promptRaw = await rpc.request(
      "session/prompt",
      {
        sessionId: forkedSessionId,
        prompt: [{ type: "text", text: params.prompt }],
      },
      remainingTimeMs(),
    );

    const latencyMs = Date.now() - startedAt;

    if (aborted) {
      return {
        rawText: null,
        toolCallBlocked,
        stale: true,
        ...(modelCheck.reportedModel ? { model: modelCheck.reportedModel } : {}),
        responseId: forkedSessionId,
        cacheMetrics: buildAntigravityCacheMetrics(
          latestTokenUsage,
          latencyMs,
          true,
          "Prediction aborted by signal.",
        ),
      };
    }

    const promptUsage = isRecord(promptRaw) ? parseUsageObject(promptRaw.usage) : null;
    const tokenUsage = latestTokenUsage as ReturnType<typeof parseUsageObject>;
    const baseUsage = promptUsage ?? tokenUsage;
    const resolvedUsageModel = promptUsage?.model ?? tokenUsage?.model;
    const effectiveUsage = baseUsage
      ? {
          ...baseUsage,
          ...(resolvedUsageModel ? { model: resolvedUsageModel } : {}),
        }
      : null;
    const effectiveModel = resolvedUsageModel ?? modelCheck.reportedModel;

    // Re-audit BOTH `latestTokenUsage.model` and `promptUsage.model` against `expectedModel`
    // so a `PromptResponse.usage` without `model` can never mask a `token_usage` model mismatch.
    if (params.expectedModel) {
      const expectedNorm = normalizeModelName(params.expectedModel);
      const mismatchedModel = [tokenUsage?.model, promptUsage?.model].find(
        (m): m is string => Boolean(m && normalizeModelName(m) !== expectedNorm),
      );
      if (mismatchedModel) {
        return {
          rawText: null,
          toolCallBlocked,
          stale: false,
          model: mismatchedModel,
          responseId: forkedSessionId,
          cacheMetrics: buildAntigravityCacheMetrics(
            effectiveUsage,
            latencyMs,
            false,
            `Model mismatch during prompt: expected ${params.expectedModel}, ran ${mismatchedModel}.`,
          ),
          error: `Active model mismatch: parent session uses ${params.expectedModel}, but ACP prompt ran ${mismatchedModel}.`,
        };
      }
    }

    const cacheMetrics = buildAntigravityCacheMetrics(effectiveUsage, latencyMs, true);

    if (toolCallBlocked) {
      return {
        rawText: null,
        toolCallBlocked: true,
        stale: false,
        ...(effectiveModel ? { model: effectiveModel } : {}),
        responseId: forkedSessionId,
        cacheMetrics,
        error: toolBlockReason ?? "Tool call attempt blocked during ACP prediction branch.",
      };
    }

    const stopReason = isRecord(promptRaw) ? asNonEmptyString(promptRaw.stopReason) : undefined;
    if (stopReason === "cancelled") {
      return {
        rawText: null,
        toolCallBlocked: false,
        stale: true,
        ...(effectiveModel ? { model: effectiveModel } : {}),
        responseId: forkedSessionId,
        cacheMetrics,
      };
    }

    const observedContextWindow =
      observedUsageUpdateUsedTokens !== null || observedUsageUpdateSizeTokens !== null
        ? {
            ...(observedUsageUpdateUsedTokens !== null
              ? { usedTokens: observedUsageUpdateUsedTokens }
              : {}),
            ...(observedUsageUpdateSizeTokens !== null
              ? { maxTokens: observedUsageUpdateSizeTokens }
              : {}),
          }
        : undefined;

    const assembled = textChunks.join("").trim();
    const rawText = assembled.length > 0 ? assembled : null;

    return {
      rawText,
      toolCallBlocked: false,
      stale: false,
      ...(effectiveModel ? { model: effectiveModel } : {}),
      ...(params.expectedModel ? { configuredModel: params.expectedModel } : {}),
      responseId: forkedSessionId,
      cacheMetrics,
      ...(observedContextWindow ? { contextWindow: observedContextWindow } : {}),
      ...(rawText === null
        ? { error: `ACP prediction returned empty text (stopReason=${stopReason ?? "unknown"}).` }
        : {}),
    };
  } catch (err) {
    const latencyMs = Date.now() - startedAt;
    if (aborted) {
      return {
        rawText: null,
        toolCallBlocked,
        stale: true,
        ...(forkedSessionId ? { responseId: forkedSessionId } : {}),
        cacheMetrics: buildAntigravityCacheMetrics(
          latestTokenUsage,
          latencyMs,
          true,
          "Prediction aborted by signal.",
        ),
      };
    }

    let message: string;
    if (err instanceof AcpRpcError) {
      if (err.code === -32002) {
        message =
          `Antigravity session not found in CLI store (-32002: ${err.message}). ` +
          "Note: agy acp can only fork Antigravity CLI sessions, not Antigravity App or IDE conversations.";
      } else if (err.code === -32000) {
        message = `Antigravity CLI authentication required (-32000: ${err.message}). Sign in via \`agy login\` first.`;
      } else {
        message = `ACP RPC error (${err.code}): ${err.message}`;
      }
    } else {
      message = err instanceof Error ? err.message : String(err);
    }

    return {
      rawText: null,
      toolCallBlocked,
      stale: false,
      ...(forkedSessionId ? { responseId: forkedSessionId } : {}),
      cacheMetrics: buildAntigravityCacheMetrics(latestTokenUsage, latencyMs, true, message),
      error: message,
    };
  } finally {
    if (params.signal) {
      params.signal.removeEventListener("abort", onAbort);
    }
    // Always attempt `session/close` before tearing down child process (when transport is still open).
    if (forkedSessionId && !rpc.isClosed()) {
      try {
        await rpc.request("session/close", { sessionId: forkedSessionId }, 1500);
      } catch {
        // Best-effort close on teardown
      }
    }
    await rpc.shutdown();
    if (forkedSessionId && params.onCleanupFork) {
      try {
        await params.onCleanupFork(forkedSessionId);
      } catch {
        // Non-fatal fork cleanup error
      }
    }
  }
}
