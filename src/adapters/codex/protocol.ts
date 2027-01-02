/**
 * Zero-dependency RFC-6455 WebSocket-over-Unix-Domain-Socket + JSON-RPC 2.0
 * client for OpenAI Codex `app-server` (`thread/sample`, `thread/sample/cancel`).
 *
 * Implements verified findings from `openai/codex` (`v0.180.0`):
 * - Shared managed daemon listens via WebSocket over Unix domain socket at
 *   `$CODEX_HOME/app-server-control/app-server-control.sock`.
 * - `thread/sample` is behind `capabilities: { experimentalApi: true }`.
 * - Passing `model: null` and `effort: null` inherits the loaded parent
 *   thread's exact active model, provider, auth, tools, and `prompt_cache_key`.
 * - `SampleInterceptor` intercepts the raw `ModelResponseStream` before Core
 *   acts: zero tools execute, `Stop` hooks never fire, and any tool call
 *   returns `text: null`.
 * - Embedded (`--no-daemon`) TUI sessions hold an exclusive per-thread writer
 *   lock under `$CODEX_HOME/thread-writer-locks/`; we detect this honestly and
 *   abstain rather than mutating parent state or switching models.
 */

import { createHash, randomBytes } from "node:crypto";
import { existsSync, readdirSync, statSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { Readable, Writable } from "node:stream";
import type { CacheMetrics } from "../../core/index.ts";
import type { BranchPredictionResponse } from "../types.ts";

const WS_MAGIC_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const DEFAULT_CONNECT_TIMEOUT_MS = 5_000;
const DEFAULT_SAMPLE_TIMEOUT_MS = 30_000;
const CODEX_CLIENT_NAME = "tab-intent";
const CODEX_CLIENT_VERSION = "0.1.0";

export interface CodexThreadSampleParams {
  threadId: string;
  expectedTurnId: string;
  allowInProgressTurn?: boolean;
  prompt: string;
  stream?: boolean;
  /** Always pass `null` in `tab` to inherit the source thread's exact active model. */
  model?: string | null;
  effort?: string | null;
  turnTrigger?: string | null;
  disableMcp?: boolean;
  interruptOnCancel?: boolean | null;
}

export interface CodexThreadSampleResponse {
  sourceTurnId: string;
  responseId: string;
  /** Assistant text, or `null` when a tool call was intercepted or output was empty. */
  text: string | null;
  inputTokens: number | null;
  cachedInputTokens: number | null;
  outputTokens: number | null;
  model?: string;
  provider?: string;
}

export interface CodexWriterLockStatus {
  locked: boolean;
  lockPath?: string;
}

export interface JsonRpcTransport {
  send(message: string): void;
  onMessage(listener: (message: string) => void): void;
  onClose(listener: () => void): void;
  onError(listener: (error: Error) => void): void;
  close(): Promise<void>;
}

export class CodexRpcError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = "CodexRpcError";
    this.code = code;
    this.data = data;
  }
}

function resolveHomeDir(env: NodeJS.ProcessEnv): string {
  return env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
}

/** Resolve `$CODEX_HOME` (default `~/.codex`, respecting injected `env.HOME`/`env.USERPROFILE`). */
export function resolveCodexHome(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.CODEX_HOME?.trim();
  if (override) {
    return resolve(override);
  }
  return join(resolveHomeDir(env), ".codex");
}

/** Resolve Codex managed app-server Unix domain control socket path. */
export function resolveCodexControlSocketPath(
  codexHome?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const home = codexHome ? resolve(codexHome) : resolveCodexHome(env);
  return join(home, "app-server-control", "app-server-control.sock");
}

/**
 * Inspect `$CODEX_HOME/thread-writer-locks/` (read-only) to determine whether
 * an embedded / `--no-daemon` Codex process currently holds a writer lock for
 * `threadId`.
 */
export function detectCodexWriterLock(
  threadId: string,
  codexHome?: string,
  env: NodeJS.ProcessEnv = process.env,
): CodexWriterLockStatus {
  const home = codexHome ? resolve(codexHome) : resolveCodexHome(env);
  const locksDir = join(home, "thread-writer-locks");
  if (!existsSync(locksDir)) {
    return { locked: false };
  }

  const directCandidates = [
    join(locksDir, threadId),
    join(locksDir, `${threadId}.lock`),
  ];
  for (const candidate of directCandidates) {
    if (existsSync(candidate)) {
      return { locked: true, lockPath: candidate };
    }
  }

  try {
    const entries = readdirSync(locksDir);
    for (const entry of entries) {
      if (entry === ".coordination.lock") continue;
      if (entry.includes(threadId)) {
        return { locked: true, lockPath: join(locksDir, entry) };
      }
    }
  } catch {
    // Ignore unreadable lock directory; fail open into normal socket check.
  }

  return { locked: false };
}

/** Return true when `socketPath` is a Windows named pipe (`\\.\pipe\...` or `\\?\pipe\...`). */
export function isWindowsNamedPipePath(socketPath: string): boolean {
  return /^\\\\[.?]\\pipe\\/i.test(socketPath);
}

/** Check whether the managed daemon socket file exists on disk. */
export function hasCodexControlSocket(
  socketPath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  try {
    const st = statSync(socketPath);
    // POSIX reports UDS via isSocket(); on Windows, stat of an existing
    // named pipe reports as a regular file/FIFO, so gate that fallback
    // strictly on Windows named pipe paths (`\\.\pipe\...` or `\\?\pipe\...`).
    if (st.isSocket()) return true;
    return (
      platform === "win32" &&
      isWindowsNamedPipePath(socketPath) &&
      (st.isFile() || st.isFIFO())
    );
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// RFC-6455 WebSocket Framing Helpers (zero dependencies)
// ---------------------------------------------------------------------------

/** Encode a client-to-server masked WebSocket frame (RFC-6455 §5.2). */
export function encodeMaskedWsFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  let headerLen = 2;
  if (len >= 126 && len <= 0xffff) {
    headerLen += 2;
  } else if (len > 0xffff) {
    headerLen += 8;
  }

  const maskKey = randomBytes(4);
  const frame = Buffer.allocUnsafe(headerLen + 4 + len);
  frame[0] = 0x80 | (opcode & 0x0f); // FIN=1

  let offset = 2;
  if (len < 126) {
    frame[1] = 0x80 | len; // MASK=1
  } else if (len <= 0xffff) {
    frame[1] = 0x80 | 126;
    frame.writeUInt16BE(len, 2);
    offset = 4;
  } else {
    frame[1] = 0x80 | 127;
    frame.writeBigUInt64BE(BigInt(len), 2);
    offset = 10;
  }

  maskKey.copy(frame, offset);
  offset += 4;

  for (let i = 0; i < len; i++) {
    const byte = payload[i] ?? 0;
    const maskByte = maskKey[i & 3] ?? 0;
    frame[offset + i] = byte ^ maskByte;
  }

  return frame;
}

/** Compute expected `Sec-WebSocket-Accept` header value for a client key. */
export function computeWebSocketAccept(secWebSocketKey: string): string {
  return createHash("sha1")
    .update(secWebSocketKey + WS_MAGIC_GUID, "ascii")
    .digest("base64");
}

interface ParsedWsFrame {
  fin: boolean;
  opcode: number;
  payload: Buffer;
  bytesConsumed: number;
}

function tryDecodeWsFrame(buffer: Buffer): ParsedWsFrame | null {
  if (buffer.length < 2) return null;
  const first = buffer[0] ?? 0;
  const second = buffer[1] ?? 0;
  const fin = (first & 0x80) !== 0;
  const opcode = first & 0x0f;
  const masked = (second & 0x80) !== 0;
  let payloadLen = second & 0x7f;
  let offset = 2;

  if (payloadLen === 126) {
    if (buffer.length < offset + 2) return null;
    payloadLen = buffer.readUInt16BE(offset);
    offset += 2;
  } else if (payloadLen === 127) {
    if (buffer.length < offset + 8) return null;
    const bigLen = buffer.readBigUInt64BE(offset);
    if (bigLen > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error("WebSocket frame exceeds maximum safe payload size");
    }
    payloadLen = Number(bigLen);
    offset += 8;
  }

  const maskBytes = masked ? 4 : 0;
  if (buffer.length < offset + maskBytes + payloadLen) {
    return null;
  }

  let payload: Buffer;
  if (masked) {
    const maskKey = buffer.subarray(offset, offset + 4);
    offset += 4;
    payload = Buffer.allocUnsafe(payloadLen);
    for (let i = 0; i < payloadLen; i++) {
      payload[i] = (buffer[offset + i] ?? 0) ^ (maskKey[i & 3] ?? 0);
    }
  } else {
    payload = Buffer.from(buffer.subarray(offset, offset + payloadLen));
  }

  return {
    fin,
    opcode,
    payload,
    bytesConsumed: offset + payloadLen,
  };
}

/**
 * RFC-6455 WebSocket transport over a Unix domain socket, matching Codex's
 * `tokio_tungstenite` control socket listener (`unix_socket.rs`).
 */
export class UnixWebSocketJsonRpcTransport implements JsonRpcTransport {
  private readonly socket: Socket;
  private messageListeners: Array<(message: string) => void> = [];
  private closeListeners: Array<() => void> = [];
  private errorListeners: Array<(error: Error) => void> = [];
  private readBuffer: Buffer = Buffer.alloc(0);
  private fragmentOpcode: number | null = null;
  private fragmentChunks: Buffer[] = [];
  private closed = false;

  private constructor(socket: Socket, initialLeftover: Buffer) {
    this.socket = socket;
    this.socket.on("data", (chunk: Buffer) => this.handleData(chunk));
    this.socket.on("close", () => this.emitClose());
    this.socket.on("error", (err: Error) => this.emitError(err));
    if (initialLeftover.length > 0) {
      this.handleData(initialLeftover);
    }
  }

  static connect(
    socketPath: string,
    options: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<UnixWebSocketJsonRpcTransport> {
    const timeoutMs = options.timeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    return new Promise<UnixWebSocketJsonRpcTransport>((resolvePromise, rejectPromise) => {
      if (options.signal?.aborted) {
        rejectPromise(new Error("WebSocket connect aborted"));
        return;
      }

      const key = randomBytes(16).toString("base64");
      const expectedAccept = computeWebSocketAccept(key);
      const socket = createConnection({ path: socketPath });
      let settled = false;
      let handshakeBuffer = Buffer.alloc(0);

      const cleanupListeners = (): void => {
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
        socket.removeListener("connect", onConnect);
        socket.removeListener("data", onHandshakeData);
        socket.removeListener("error", onHandshakeError);
        socket.removeListener("close", onHandshakeClose);
      };

      const fail = (err: Error): void => {
        if (settled) return;
        settled = true;
        cleanupListeners();
        socket.destroy();
        rejectPromise(err);
      };

      const onAbort = (): void => {
        fail(new Error("WebSocket connect aborted"));
      };

      const timer = setTimeout(() => {
        fail(new Error(`Timed out connecting to Codex daemon socket after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();

      const onConnect = (): void => {
        const req = [
          "GET / HTTP/1.1",
          "Host: localhost",
          "Upgrade: websocket",
          "Connection: Upgrade",
          `Sec-WebSocket-Key: ${key}`,
          "Sec-WebSocket-Version: 13",
          "",
          "",
        ].join("\r\n");
        socket.write(req, "ascii");
      };

      const onHandshakeData = (chunk: Buffer): void => {
        handshakeBuffer = Buffer.concat([handshakeBuffer, chunk]);
        const headerEnd = handshakeBuffer.indexOf("\r\n\r\n");
        if (headerEnd === -1) {
          if (handshakeBuffer.length > 16 * 1024) {
            fail(new Error("Codex WebSocket handshake header exceeded 16 KiB"));
          }
          return;
        }

        const headerText = handshakeBuffer.subarray(0, headerEnd).toString("ascii");
        const leftover = handshakeBuffer.subarray(headerEnd + 4);
        const lines = headerText.split("\r\n");
        const statusLine = lines[0] ?? "";
        if (!/^HTTP\/1\.1\s+101\b/i.test(statusLine)) {
          fail(new Error(`Unexpected WebSocket upgrade status: ${statusLine}`));
          return;
        }

        let acceptHeader: string | null = null;
        for (let i = 1; i < lines.length; i++) {
          const line = lines[i] ?? "";
          const colonIdx = line.indexOf(":");
          if (colonIdx <= 0) continue;
          const name = line.slice(0, colonIdx).trim().toLowerCase();
          if (name === "sec-websocket-accept") {
            acceptHeader = line.slice(colonIdx + 1).trim();
          }
        }

        if (acceptHeader !== expectedAccept) {
          fail(new Error("Invalid Sec-WebSocket-Accept in Codex WebSocket handshake"));
          return;
        }

        settled = true;
        cleanupListeners();
        resolvePromise(new UnixWebSocketJsonRpcTransport(socket, leftover));
      };

      const onHandshakeError = (err: Error): void => fail(err);
      const onHandshakeClose = (): void => {
        fail(new Error("Codex daemon socket closed during WebSocket handshake"));
      };

      options.signal?.addEventListener("abort", onAbort, { once: true });
      socket.once("connect", onConnect);
      socket.on("data", onHandshakeData);
      socket.once("error", onHandshakeError);
      socket.once("close", onHandshakeClose);
    });
  }

  send(message: string): void {
    if (this.closed) {
      throw new Error("Codex WebSocket transport is closed");
    }
    const frame = encodeMaskedWsFrame(0x1, Buffer.from(message, "utf8"));
    this.socket.write(frame);
  }

  onMessage(listener: (message: string) => void): void {
    this.messageListeners.push(listener);
  }

  onClose(listener: () => void): void {
    this.closeListeners.push(listener);
  }

  onError(listener: (error: Error) => void): void {
    this.errorListeners.push(listener);
  }

  close(): Promise<void> {
    if (this.closed) return Promise.resolve();
    this.closed = true;
    return new Promise<void>((resolvePromise) => {
      if (this.socket.destroyed) {
        this.emitClose();
        resolvePromise();
        return;
      }

      let finished = false;
      const done = (): void => {
        if (finished) return;
        finished = true;
        clearTimeout(forceTimer);
        this.socket.destroy();
        this.emitClose();
        resolvePromise();
      };

      const forceTimer = setTimeout(done, 50);
      forceTimer.unref?.();

      this.socket.once("close", done);
      this.socket.once("error", done);

      try {
        if (this.socket.writable) {
          this.socket.end(encodeMaskedWsFrame(0x8, Buffer.alloc(0)));
        } else {
          done();
        }
      } catch {
        done();
      }
    });
  }

  private handleData(chunk: Buffer): void {
    if (this.closed) return;
    this.readBuffer = Buffer.concat([this.readBuffer, chunk]);

    while (this.readBuffer.length > 0) {
      let frame: ParsedWsFrame | null;
      try {
        frame = tryDecodeWsFrame(this.readBuffer);
      } catch (err) {
        this.emitError(err instanceof Error ? err : new Error(String(err)));
        void this.close();
        return;
      }
      if (!frame) break;
      this.readBuffer = this.readBuffer.subarray(frame.bytesConsumed);

      // Control frames (0x8 close, 0x9 ping, 0xA pong)
      if (frame.opcode === 0x8) {
        try {
          if (!this.socket.destroyed) {
            this.socket.write(encodeMaskedWsFrame(0x8, Buffer.alloc(0)));
          }
        } catch {
          // ignore
        }
        void this.close();
        return;
      }
      if (frame.opcode === 0x9) {
        try {
          if (!this.socket.destroyed) {
            this.socket.write(encodeMaskedWsFrame(0xa, frame.payload));
          }
        } catch {
          // ignore
        }
        continue;
      }
      if (frame.opcode === 0xa) {
        continue;
      }

      // Data frames (0x1 text, 0x2 binary, 0x0 continuation)
      if (frame.opcode === 0x1 || frame.opcode === 0x2) {
        if (frame.fin) {
          if (frame.opcode === 0x1) {
            this.emitMessage(frame.payload.toString("utf8"));
          }
        } else {
          this.fragmentOpcode = frame.opcode;
          this.fragmentChunks = [frame.payload];
        }
      } else if (frame.opcode === 0x0 && this.fragmentOpcode !== null) {
        this.fragmentChunks.push(frame.payload);
        if (frame.fin) {
          const assembled = Buffer.concat(this.fragmentChunks);
          const opcode = this.fragmentOpcode;
          this.fragmentOpcode = null;
          this.fragmentChunks = [];
          if (opcode === 0x1) {
            this.emitMessage(assembled.toString("utf8"));
          }
        }
      }
    }
  }

  private emitMessage(text: string): void {
    for (const listener of this.messageListeners) {
      listener(text);
    }
  }

  private emitClose(): void {
    if (!this.closed) {
      this.closed = true;
    }
    const listeners = this.closeListeners.splice(0);
    for (const listener of listeners) {
      listener();
    }
  }

  private emitError(err: Error): void {
    for (const listener of this.errorListeners) {
      listener(err);
    }
  }
}

/**
 * Newline-delimited JSON-RPC transport over Readable/Writable streams
 * (compatible with `codex app-server --listen stdio://` and in-memory tests).
 */
export class StdioJsonRpcTransport implements JsonRpcTransport {
  private readonly input: Readable;
  private readonly output: Writable;
  private messageListeners: Array<(message: string) => void> = [];
  private closeListeners: Array<() => void> = [];
  private errorListeners: Array<(error: Error) => void> = [];
  private lineBuffer = "";
  private closed = false;

  constructor(input: Readable, output: Writable) {
    this.input = input;
    this.output = output;
    this.input.setEncoding("utf8");
    this.input.on("data", (chunk: string) => {
      if (this.closed) return;
      this.lineBuffer += chunk;
      let newlineIdx = this.lineBuffer.indexOf("\n");
      while (newlineIdx !== -1) {
        const line = this.lineBuffer.slice(0, newlineIdx).trim();
        this.lineBuffer = this.lineBuffer.slice(newlineIdx + 1);
        if (line.length > 0) {
          for (const listener of this.messageListeners) {
            listener(line);
          }
        }
        newlineIdx = this.lineBuffer.indexOf("\n");
      }
    });
    this.input.on("end", () => this.emitClose());
    this.input.on("close", () => this.emitClose());
    this.input.on("error", (err: Error) => {
      for (const listener of this.errorListeners) listener(err);
    });
    this.output.on("error", (err: Error) => {
      for (const listener of this.errorListeners) listener(err);
    });
  }

  send(message: string): void {
    if (this.closed) {
      throw new Error("Codex stdio transport is closed");
    }
    this.output.write(`${message}\n`, "utf8");
  }

  onMessage(listener: (message: string) => void): void {
    this.messageListeners.push(listener);
  }

  onClose(listener: () => void): void {
    this.closeListeners.push(listener);
  }

  onError(listener: (error: Error) => void): void {
    this.errorListeners.push(listener);
  }

  close(): Promise<void> {
    if (this.closed) return Promise.resolve();
    this.closed = true;
    this.output.end();
    this.emitClose();
    return Promise.resolve();
  }

  private emitClose(): void {
    this.closed = true;
    const listeners = this.closeListeners.splice(0);
    for (const listener of listeners) listener();
  }
}

// ---------------------------------------------------------------------------
// JSON-RPC 2.0 Client for Codex App-Server
// ---------------------------------------------------------------------------

interface PendingRpcRequest {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
}

export class CodexJsonRpcClient {
  private readonly transport: JsonRpcTransport;
  private nextId = 1;
  private pending = new Map<number, PendingRpcRequest>();
  private notificationListeners = new Set<(method: string, params: unknown) => void>();
  private initialized = false;
  private closed = false;

  constructor(transport: JsonRpcTransport) {
    this.transport = transport;
    this.transport.onMessage((raw) => this.handleRawMessage(raw));
    this.transport.onClose(() => this.rejectAllPending(new Error("Codex app-server connection closed")));
    this.transport.onError((err) => this.rejectAllPending(err));
  }

  async initialize(options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<unknown> {
    if (this.initialized) return undefined;
    const result = await this.request(
      "initialize",
      {
        clientInfo: {
          name: CODEX_CLIENT_NAME,
          title: CODEX_CLIENT_NAME,
          version: CODEX_CLIENT_VERSION,
        },
        capabilities: {
          experimentalApi: true,
        },
      },
      options,
    );
    this.notify("initialized", {});
    this.initialized = true;
    return result;
  }

  request<T = unknown>(
    method: string,
    params?: unknown,
    options: { timeoutMs?: number; signal?: AbortSignal; onRequestId?: (id: number) => void } = {},
  ): Promise<T> {
    if (this.closed) {
      return Promise.reject(new Error("Codex JSON-RPC client is closed"));
    }
    if (options.signal?.aborted) {
      return Promise.reject(new Error(`Codex RPC ${method} aborted`));
    }

    const id = this.nextId++;
    options.onRequestId?.(id);

    return new Promise<T>((resolvePromise, rejectPromise) => {
      const cleanupAbort = (): void => {
        options.signal?.removeEventListener("abort", onAbort);
      };

      const entry: PendingRpcRequest = {
        resolve: (value) => {
          if (entry.timer) clearTimeout(entry.timer);
          cleanupAbort();
          resolvePromise(value as T);
        },
        reject: (err) => {
          if (entry.timer) clearTimeout(entry.timer);
          cleanupAbort();
          rejectPromise(err);
        },
      };

      const onAbort = (): void => {
        if (!this.pending.delete(id)) return;
        entry.reject(new Error(`Codex RPC ${method} aborted`));
      };

      if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          if (!this.pending.delete(id)) return;
          entry.reject(new Error(`Codex RPC ${method} timed out after ${options.timeoutMs}ms`));
        }, options.timeoutMs);
        entry.timer.unref?.();
      }

      options.signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, entry);

      try {
        const payload: Record<string, unknown> = {
          jsonrpc: "2.0",
          id,
          method,
        };
        if (params !== undefined) {
          payload.params = params;
        }
        this.transport.send(JSON.stringify(payload));
      } catch (err) {
        this.pending.delete(id);
        entry.reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  notify(method: string, params?: unknown): void {
    if (this.closed) return;
    const payload: Record<string, unknown> = {
      jsonrpc: "2.0",
      method,
    };
    if (params !== undefined) {
      payload.params = params;
    }
    this.transport.send(JSON.stringify(payload));
  }

  onNotification(listener: (method: string, params: unknown) => void): () => void {
    this.notificationListeners.add(listener);
    return () => {
      this.notificationListeners.delete(listener);
    };
  }

  async threadSample(
    params: CodexThreadSampleParams,
    options: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<CodexThreadSampleResponse> {
    const timeoutMs = Math.min(options.timeoutMs ?? DEFAULT_SAMPLE_TIMEOUT_MS, 60_000);
    let activeRequestId: number | null = null;
    let cancelPromise: Promise<unknown> | null = null;

    const sendCancel = (): Promise<unknown> | null => {
      if (cancelPromise || activeRequestId === null || this.closed) return cancelPromise;
      cancelPromise = this.request(
        "thread/sample/cancel",
        { requestId: activeRequestId },
        { timeoutMs: 250 },
      ).catch(() => {
        // Best-effort cancellation on abort/timeout
      });
      return cancelPromise;
    };

    const onAbort = (): void => {
      sendCancel();
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });

    try {
      // Explicitly pass `model: null` and `effort: null`, guaranteeing Codex
      // inherits the active parent thread's model, provider, and auth.
      const wireParams: Record<string, unknown> = {
        threadId: params.threadId,
        expectedTurnId: params.expectedTurnId,
        allowInProgressTurn: params.allowInProgressTurn === true,
        prompt: params.prompt,
        stream: params.stream === true,
        model: null,
        effort: null,
        disableMcp: params.disableMcp === true,
      };
      if (params.turnTrigger !== undefined) {
        wireParams.turnTrigger = params.turnTrigger;
      }
      if (params.interruptOnCancel !== undefined) {
        wireParams.interruptOnCancel = params.interruptOnCancel;
      }

      const raw = await this.request<Record<string, unknown>>("thread/sample", wireParams, {
        timeoutMs,
        signal: options.signal,
        onRequestId: (id) => {
          activeRequestId = id;
        },
      });
      return normalizeThreadSampleResponse(raw);
    } catch (err) {
      if (
        options.signal?.aborted ||
        (err instanceof Error && /timed out|aborted/i.test(err.message))
      ) {
        const p = sendCancel();
        if (p) {
          await p;
        }
      }
      throw err;
    } finally {
      options.signal?.removeEventListener("abort", onAbort);
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.transport.close();
  }

  private handleRawMessage(raw: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return;
    }
    const msg = parsed as Record<string, unknown>;

    // Response matching a pending request
    if ("id" in msg && (typeof msg.id === "number" || typeof msg.id === "string")) {
      const id = typeof msg.id === "number" ? msg.id : Number(msg.id);
      const pending = this.pending.get(id);
      if (!pending) return;
      this.pending.delete(id);

      if (msg.error && typeof msg.error === "object") {
        const errObj = msg.error as Record<string, unknown>;
        const code = typeof errObj.code === "number" ? errObj.code : -32603;
        const message =
          typeof errObj.message === "string" ? errObj.message : "Codex JSON-RPC error";
        pending.reject(new CodexRpcError(code, message, errObj.data));
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    // Server notification
    if (typeof msg.method === "string") {
      for (const listener of this.notificationListeners) {
        listener(msg.method, msg.params);
      }
    }
  }

  private rejectAllPending(err: Error): void {
    for (const [, entry] of this.pending) {
      entry.reject(err);
    }
    this.pending.clear();
  }
}

function asNullableInt(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : null;
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeThreadSampleResponse(raw: Record<string, unknown>): CodexThreadSampleResponse {
  const model = asNonEmptyString(raw.model);
  const provider = asNonEmptyString(raw.provider);
  return {
    sourceTurnId: typeof raw.sourceTurnId === "string" ? raw.sourceTurnId : "",
    responseId: typeof raw.responseId === "string" ? raw.responseId : "",
    text: typeof raw.text === "string" ? raw.text : null,
    inputTokens: asNullableInt(raw.inputTokens),
    cachedInputTokens: asNullableInt(raw.cachedInputTokens),
    outputTokens: asNullableInt(raw.outputTokens),
    ...(model ? { model } : {}),
    ...(provider ? { provider } : {}),
  };
}

/**
 * Build honest `CacheMetrics` strictly from Codex `ThreadSampleResponse` token
 * counters. OpenAI Responses API `inputTokens` is total prompt tokens (including
 * `cachedInputTokens`), so uncached input tokens is `inputTokens - cachedInputTokens`
 * and `hitRate` is `cachedInputTokens / inputTokens`.
 */
export function buildCodexCacheMetrics(
  sample: Pick<CodexThreadSampleResponse, "inputTokens" | "cachedInputTokens" | "outputTokens">,
  latencyMs: number,
  reason?: string,
): CacheMetrics {
  const totalInput = sample.inputTokens;
  const cachedInput = sample.cachedInputTokens;
  const outputTokens = sample.outputTokens;

  if (totalInput === null || cachedInput === null || totalInput <= 0) {
    return {
      status: "unverified",
      prefixConsistent: true,
      inputTokens: totalInput,
      cachedInputTokens: cachedInput,
      cacheCreationInputTokens: null,
      outputTokens,
      hitRate: null,
      latencyMs,
      extraCostUsd: null,
      reason: reason ?? "Provider omitted inputTokens or cachedInputTokens",
    };
  }

  const clampedCached = Math.min(totalInput, Math.max(0, cachedInput));
  const uncachedInput = Math.max(0, totalInput - clampedCached);
  const hitRate = clampedCached / totalInput;
  const status = clampedCached > 0 && hitRate >= 0.2 ? "verified_hit" : "verified_miss";

  return {
    status,
    prefixConsistent: true,
    inputTokens: uncachedInput,
    cachedInputTokens: clampedCached,
    cacheCreationInputTokens: null,
    outputTokens,
    hitRate,
    latencyMs,
    extraCostUsd: null,
    ...(reason ? { reason } : {}),
  };
}

/** Build an unverified `CacheMetrics` record for error/abstain paths. */
export function buildUnverifiedCodexCacheMetrics(
  latencyMs: number,
  reason: string,
  prefixConsistent = false,
): CacheMetrics {
  return {
    status: "unverified",
    prefixConsistent,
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

const TURN_NOT_YET_IDLE_PATTERN = /sample source must be idle/i;

const MUTATION_ERROR_PATTERNS = [
  /sample source changed/i,
  /sample source turn must be the latest finished turn/i,
  /sample source turn must be the latest turn/i,
  TURN_NOT_YET_IDLE_PATTERN,
  /sample canceled/i,
  /aborted/i,
];

/**
 * Returns `true` when Codex rejected `thread/sample` solely because the parent
 * turn has not finished settling (`turn/completed`) yet.
 */
export function isCodexTurnNotYetIdleError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return TURN_NOT_YET_IDLE_PATTERN.test(message);
}

function normalizeCodexIdentity(value: string): string {
  return value.trim().toLowerCase();
}

function codexIdentitiesMatch(expected: string, actual: string): boolean {
  return normalizeCodexIdentity(expected) === normalizeCodexIdentity(actual);
}

/**
 * Convert a `thread/sample` call (or thrown RPC error) into the canonical
 * `BranchPredictionResponse`.
 */
export function mapCodexSampleToBranchResponse(
  sample: CodexThreadSampleResponse,
  latencyMs: number,
  sessionModel?: string,
  sessionProvider?: string,
): BranchPredictionResponse {
  // Active-model & active-provider fidelity check: fail closed on mismatch.
  const modelMismatch =
    Boolean(sessionModel && sample.model && !codexIdentitiesMatch(sessionModel, sample.model));
  const providerMismatch =
    Boolean(
      sessionProvider &&
        sample.provider &&
        !codexIdentitiesMatch(sessionProvider, sample.provider),
    );
  if (modelMismatch || providerMismatch) {
    const mismatchParts: string[] = [];
    if (modelMismatch) {
      mismatchParts.push(`expected model ${sessionModel}, got ${sample.model}`);
    }
    if (providerMismatch) {
      mismatchParts.push(`expected provider ${sessionProvider}, got ${sample.provider}`);
    }
    const reason = `Active model/provider mismatch: ${mismatchParts.join("; ")}.`;
    return {
      rawText: null,
      toolCallBlocked: false,
      stale: false,
      ...(sample.model ? { model: sample.model } : {}),
      ...(sample.provider ? { provider: sample.provider } : {}),
      ...(sessionModel ? { configuredModel: sessionModel } : {}),
      ...(sessionProvider ? { configuredProvider: sessionProvider } : {}),
      responseId: sample.responseId || undefined,
      cacheMetrics: {
        ...buildCodexCacheMetrics(sample, latencyMs, reason),
        prefixConsistent: false,
      },
      error: reason,
    };
  }

  // In `codex-rs/app-server/src/thread_sample.rs`, `SampleInterceptor` returns
  // `text: null` whenever the model emitted a tool call (`FunctionCall`,
  // `CustomToolCall`, `LocalShellCall`, `ToolSearchCall`) or empty non-text output.
  if (sample.text === null) {
    return {
      rawText: null,
      toolCallBlocked: true,
      stale: false,
      ...(sample.model ? { model: sample.model } : {}),
      ...(sample.provider ? { provider: sample.provider } : {}),
      ...(sessionModel ? { configuredModel: sessionModel } : {}),
      ...(sessionProvider ? { configuredProvider: sessionProvider } : {}),
      responseId: sample.responseId || undefined,
      cacheMetrics: buildCodexCacheMetrics(
        sample,
        latencyMs,
        "SampleInterceptor returned text: null (tool call intercepted or empty output)",
      ),
    };
  }

  return {
    rawText: sample.text,
    toolCallBlocked: false,
    stale: false,
    ...(sample.model ? { model: sample.model } : {}),
    ...(sample.provider ? { provider: sample.provider } : {}),
    ...(sessionModel ? { configuredModel: sessionModel } : {}),
    ...(sessionProvider ? { configuredProvider: sessionProvider } : {}),
    responseId: sample.responseId || undefined,
    cacheMetrics: buildCodexCacheMetrics(sample, latencyMs),
  };
}

export function mapCodexSampleErrorToBranchResponse(
  error: unknown,
  latencyMs: number,
  sessionModel?: string,
  sessionProvider?: string,
): BranchPredictionResponse {
  const message = error instanceof Error ? error.message : String(error);
  const isStale = MUTATION_ERROR_PATTERNS.some((pattern) => pattern.test(message));
  return {
    rawText: null,
    toolCallBlocked: false,
    stale: isStale,
    ...(sessionModel ? { configuredModel: sessionModel } : {}),
    ...(sessionProvider ? { configuredProvider: sessionProvider } : {}),
    cacheMetrics: buildUnverifiedCodexCacheMetrics(
      latencyMs,
      isStale ? `codex_sample_stale: ${message}` : `codex_sample_error: ${message}`,
      isStale,
    ),
    error: message,
  };
}
