import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { zstdCompressSync } from "node:zlib";
import {
  CODEX_ADAPTER_CAPABILITIES,
  CodexAdapter,
  buildCodexHookCommand,
  computeWebSocketAccept,
  detectCodexWriterLock,
  discoverCodexTranscripts,
  parseCodexTranscript,
  resolveCodexControlSocketPath,
  resolveCodexHome,
} from "../src/adapters/codex/index.ts";
import {
  PiAdapter,
  tabPiExtension,
  buildPiSideStreamOptions,
  discoverPiTranscripts,
  encodePiSessionDirName,
  parsePiTranscript,
  resolvePiAgentDir,
  resolvePiSessionsDir,
  resolvePiSettingsPath,
  type PiAgentMessage,
  type PiAssistantMessage,
  type PiEventHandler,
  type PiExtensionAPI,
  type PiExtensionContext,
  type PiLivePredictionHandle,
  type PiModel,
  type PiSimpleStreamOptions,
  type PiStreamContext,
  type PiUsageRecordInput,
} from "../src/adapters/pi/index.ts";
import { TAB_PREDICT_BRANCH_ENV, type BranchPredictionResponse } from "../src/adapters/types.ts";
import { resolveTabPaths } from "../src/core/index.ts";
import { openTabDatabase, PredictionStore } from "../src/storage/index.ts";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/**
 * UDS socket path for mock daemons: a file path on POSIX, but a named pipe
 * (`\\?\pipe\...`) on Windows where file-path `listen()` fails with EACCES.
 */
function mockUdsSocketPath(prefix: string): string {
  if (process.platform === "win32") {
    return join("\\\\?\\pipe", `${prefix}-${process.pid}-${Date.now()}`);
  }
  const baseDir = process.platform === "darwin" ? "/tmp" : tmpdir();
  return join(baseDir, `${prefix}-${process.pid}-${Date.now()}.sock`);
}

after(() => {
  for (const dir of tempDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup
    }
  }
});

// ---------------------------------------------------------------------------
// Minimal RFC-6455 WebSocket-over-Unix-Domain-Socket Mock Server for Codex
// ---------------------------------------------------------------------------

function encodeServerWsFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len <= 0xffff) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function tryDecodeClientMaskedFrame(
  buf: Buffer,
): { opcode: number; payload: Buffer; consumed: number } | null {
  if (buf.length < 2) return null;
  const opcode = (buf[0] ?? 0) & 0x0f;
  const masked = ((buf[1] ?? 0) & 0x80) !== 0;
  let len = (buf[1] ?? 0) & 0x7f;
  let offset = 2;

  if (len === 126) {
    if (buf.length < offset + 2) return null;
    len = buf.readUInt16BE(offset);
    offset += 2;
  } else if (len === 127) {
    if (buf.length < offset + 8) return null;
    len = Number(buf.readBigUInt64BE(offset));
    offset += 8;
  }

  const maskBytes = masked ? 4 : 0;
  if (buf.length < offset + maskBytes + len) return null;

  let payload: Buffer;
  if (masked) {
    const mask = buf.subarray(offset, offset + 4);
    offset += 4;
    payload = Buffer.alloc(len);
    for (let i = 0; i < len; i++) {
      payload[i] = (buf[offset + i] ?? 0) ^ (mask[i & 3] ?? 0);
    }
  } else {
    payload = Buffer.from(buf.subarray(offset, offset + len));
  }

  return { opcode, payload, consumed: offset + len };
}

interface MockRpcCall {
  id?: number | string;
  method: string;
  params?: Record<string, unknown>;
}

interface MockCodexDaemon {
  socketPath: string;
  calls: MockRpcCall[];
  close(): Promise<void>;
}

async function startMockCodexDaemon(
  socketPath: string,
  handler: (
    call: MockRpcCall,
    reply: (result: unknown) => void,
    replyError: (code: number, message: string) => void,
  ) => void,
): Promise<MockCodexDaemon> {
  const calls: MockRpcCall[] = [];
  const sockets = new Set<Socket>();

  const server: Server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {
      // Ignore expected EPIPE/ECONNRESET on client disconnect
    });

    let upgraded = false;
    let buffer = Buffer.alloc(0);

    socket.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);

      if (!upgraded) {
        const idx = buffer.indexOf("\r\n\r\n");
        if (idx === -1) return;
        const headersText = buffer.subarray(0, idx).toString("ascii");
        buffer = buffer.subarray(idx + 4);
        const keyMatch = /Sec-WebSocket-Key:\s*([^\r\n]+)/i.exec(headersText);
        const key = keyMatch?.[1]?.trim() ?? "";
        const accept = computeWebSocketAccept(key);
        socket.write(
          [
            "HTTP/1.1 101 Switching Protocols",
            "Upgrade: websocket",
            "Connection: Upgrade",
            `Sec-WebSocket-Accept: ${accept}`,
            "",
            "",
          ].join("\r\n"),
          "ascii",
        );
        upgraded = true;
      }

      while (buffer.length > 0) {
        const frame = tryDecodeClientMaskedFrame(buffer);
        if (!frame) break;
        buffer = buffer.subarray(frame.consumed);

        if (frame.opcode === 0x8) {
          if (socket.writable && !socket.destroyed) {
            socket.end(encodeServerWsFrame(0x8, Buffer.alloc(0)));
          }
          return;
        }
        if (frame.opcode === 0x9) {
          socket.write(encodeServerWsFrame(0xa, frame.payload));
          continue;
        }
        if (frame.opcode !== 0x1) continue;

        const msg = JSON.parse(frame.payload.toString("utf8")) as MockRpcCall;
        calls.push(msg);

        const reply = (result: unknown): void => {
          if (msg.id === undefined || socket.destroyed) return;
          const out = JSON.stringify({ jsonrpc: "2.0", id: msg.id, result });
          socket.write(encodeServerWsFrame(0x1, Buffer.from(out, "utf8")));
        };
        const replyError = (code: number, message: string): void => {
          if (msg.id === undefined || socket.destroyed) return;
          const out = JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            error: { code, message },
          });
          socket.write(encodeServerWsFrame(0x1, Buffer.from(out, "utf8")));
        };

        if (msg.method === "initialize") {
          reply({ serverInfo: { name: "mock-codex-app-server", version: "0.180.0" } });
          continue;
        }
        if (msg.method === "initialized") {
          continue;
        }
        handler(msg, reply, replyError);
      }
    });
  });

  await new Promise<void>((resolvePromise, rejectPromise) => {
    server.once("error", rejectPromise);
    server.listen(socketPath, () => resolvePromise());
  });

  return {
    socketPath,
    calls,
    close: async () => {
      for (const s of sockets) {
        s.destroy();
      }
      await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()));
    },
  };
}

// ---------------------------------------------------------------------------
// 1. Codex Adapter Tests
// ---------------------------------------------------------------------------

describe("CodexAdapter — RFC-6455 WS-over-UDS thread/sample & safety invariants", () => {
  it("completes initialize (experimentalApi: true) -> thread/sample (model: null) and reports verified cache hit & miss", async () => {
    const codexHome = createTempDir("tab-codex-home-");
    const controlDir = join(codexHome, "app-server-control");
    mkdirSync(controlDir, { recursive: true });
    const socketPath =
      process.platform === "win32" || process.platform === "darwin"
        ? mockUdsSocketPath("tab-codex-home")
        : join(controlDir, "app-server-control.sock");

    let mode: "hit" | "miss" | "unverified" = "hit";
    const daemon = await startMockCodexDaemon(socketPath, (call, reply) => {
      if (call.method === "thread/sample") {
        if (mode === "hit") {
          reply({
            sourceTurnId: call.params?.expectedTurnId,
            responseId: "resp_hit_1",
            text: JSON.stringify({
              decision: "SUGGEST",
              suggestion: "Run pnpm test to verify the adapter changes",
              confidence: 0.91,
            }),
            inputTokens: 10_000,
            cachedInputTokens: 8_500,
            outputTokens: 120,
          });
        } else if (mode === "miss") {
          reply({
            sourceTurnId: call.params?.expectedTurnId,
            responseId: "resp_miss_1",
            text: "{\"decision\":\"SUGGEST\",\"suggestion\":\"Check git diff\"}",
            inputTokens: 4_000,
            cachedInputTokens: 0,
            outputTokens: 60,
          });
        } else {
          reply({
            sourceTurnId: call.params?.expectedTurnId,
            responseId: "resp_unv_1",
            text: "{\"decision\":\"ABSTAIN\",\"suggestion\":null}",
            inputTokens: null,
            cachedInputTokens: null,
            outputTokens: 25,
          });
        }
      }
    });

    try {
      const adapter = new CodexAdapter({ codexHome, socketPath });
      const baseSession = {
        agent: "codex" as const,
        sessionId: "019c1111-2222-7333-8444-555566667777",
        cwd: "/tmp/project",
        projectKey: "proj1234567890ab",
        projectRoot: "/tmp/project",
        turnId: "turn-42",
        model: "gpt-6.3-astra",
        provider: "openai",
      };

      // Case 1: Verified KV-Cache hit (with >126 byte prompt to exercise 16-bit WS framing too)
      const longPrompt = `Predict next user prompt:\n${"x".repeat(300)}`;
      const hitRes = await adapter.runBranchPrediction({
        session: baseSession,
        prompt: longPrompt,
        expectedTurnId: "turn-42",
        timeoutMs: 10_000,
      });

      assert.equal(hitRes.stale, false);
      assert.equal(hitRes.toolCallBlocked, false);
      assert.equal(hitRes.responseId, "resp_hit_1");
      assert.equal(hitRes.model, undefined);
      assert.equal(hitRes.configuredModel, "gpt-6.3-astra");
      assert.ok(hitRes.rawText?.includes("Run pnpm test"));
      assert.equal(hitRes.cacheMetrics.status, "verified_hit");
      assert.equal(hitRes.cacheMetrics.cachedInputTokens, 8_500);
      assert.equal(hitRes.cacheMetrics.inputTokens, 1_500);
      assert.equal(hitRes.cacheMetrics.outputTokens, 120);
      assert.equal(hitRes.cacheMetrics.hitRate, 0.85);

      const initCall = daemon.calls.find((c) => c.method === "initialize");
      assert.ok(initCall);
      assert.deepEqual(
        (initCall.params as Record<string, unknown>)?.capabilities,
        { experimentalApi: true },
      );

      const sampleCall = daemon.calls.find((c) => c.method === "thread/sample");
      assert.ok(sampleCall);
      // MUST inherit exact parent model & effort (never inject fallback model)
      assert.equal(sampleCall.params?.model, null);
      assert.equal(sampleCall.params?.effort, null);
      assert.equal(sampleCall.params?.threadId, baseSession.sessionId);
      assert.equal(sampleCall.params?.expectedTurnId, "turn-42");
      assert.equal(sampleCall.params?.allowInProgressTurn, false);
      assert.equal(sampleCall.params?.prompt, longPrompt);

      // Case 2: Verified KV-Cache miss
      mode = "miss";
      const missRes = await adapter.runBranchPrediction({
        session: baseSession,
        prompt: "Predict next",
        expectedTurnId: "turn-42",
        timeoutMs: 10_000,
      });
      assert.equal(missRes.cacheMetrics.status, "verified_miss");
      assert.equal(missRes.cacheMetrics.hitRate, 0);
      assert.equal(missRes.cacheMetrics.cachedInputTokens, 0);
      assert.equal(missRes.cacheMetrics.inputTokens, 4_000);

      // Case 3: Provider omitted cache metrics -> honest unverified
      mode = "unverified";
      const unvRes = await adapter.runBranchPrediction({
        session: baseSession,
        prompt: "Predict next",
        expectedTurnId: "turn-42",
        timeoutMs: 10_000,
      });
      assert.equal(unvRes.cacheMetrics.status, "unverified");
      assert.equal(unvRes.cacheMetrics.hitRate, null);
    } finally {
      await daemon.close();
    }
  });

  it("handles SampleInterceptor text: null (tool call intercepted), mutation error, and AbortSignal thread/sample/cancel", async () => {
    const codexHome = createTempDir("tab-codex-edge-");
    const controlDir = join(codexHome, "app-server-control");
    mkdirSync(controlDir, { recursive: true });
    const socketPath =
      process.platform === "win32" || process.platform === "darwin"
        ? mockUdsSocketPath("tab-codex-edge")
        : join(controlDir, "app-server-control.sock");

    let scenario: "tool_null" | "mutated" | "hang_cancel" = "tool_null";
    let cancelReceivedForId: number | string | null = null;
    let pendingSampleReply: ((result: unknown) => void) | null = null;
    let resolveSampleReceived: (() => void) | null = null;
    const sampleReceived = new Promise<void>((resolve) => {
      resolveSampleReceived = resolve;
    });
    let resolveCancelReceived: (() => void) | null = null;
    const cancelReceived = new Promise<void>((resolve) => {
      resolveCancelReceived = resolve;
    });

    const daemon = await startMockCodexDaemon(socketPath, (call, reply, replyError) => {
      if (call.method === "thread/sample") {
        if (scenario === "tool_null") {
          reply({
            sourceTurnId: "turn-7",
            responseId: "resp_tool_blocked",
            text: null,
            inputTokens: 5_000,
            cachedInputTokens: 4_500,
            outputTokens: 35,
          });
        } else if (scenario === "mutated") {
          replyError(-32600, "sample source changed");
        } else if (scenario === "hang_cancel") {
          pendingSampleReply = reply;
          resolveSampleReceived?.();
        }
      } else if (call.method === "thread/sample/cancel") {
        cancelReceivedForId = (call.params?.requestId as number | string) ?? null;
        resolveCancelReceived?.();
        reply({});
        if (pendingSampleReply) {
          pendingSampleReply = null;
        }
      }
    });

    try {
      const adapter = new CodexAdapter({ codexHome, socketPath });
      const session = {
        agent: "codex" as const,
        sessionId: "019c9999-2222-7333-8444-555566667777",
        cwd: "/tmp/project",
        projectKey: "proj1234567890ab",
        projectRoot: "/tmp/project",
        turnId: "turn-7",
      };

      // 1. text: null -> toolCallBlocked: true
      const toolRes = await adapter.runBranchPrediction({
        session,
        prompt: "Predict next",
        expectedTurnId: "turn-7",
        timeoutMs: 5_000,
      });
      assert.equal(toolRes.rawText, null);
      assert.equal(toolRes.toolCallBlocked, true);
      assert.equal(toolRes.stale, false);
      assert.equal(toolRes.cacheMetrics.status, "verified_hit");
      assert.equal(toolRes.cacheMetrics.hitRate, 0.9);

      // 2. "sample source changed" -> stale: true
      scenario = "mutated";
      const staleRes = await adapter.runBranchPrediction({
        session,
        prompt: "Predict next",
        expectedTurnId: "turn-7",
        timeoutMs: 5_000,
      });
      assert.equal(staleRes.rawText, null);
      assert.equal(staleRes.stale, true);
      assert.equal(staleRes.toolCallBlocked, false);

      // 3. AbortSignal -> sends thread/sample/cancel and returns stale: true
      scenario = "hang_cancel";
      const controller = new AbortController();
      const promise = adapter.runBranchPrediction({
        session,
        prompt: "Predict next",
        expectedTurnId: "turn-7",
        timeoutMs: 10_000,
        signal: controller.signal,
      });
      await Promise.race([sampleReceived, new Promise((r) => setTimeout(r, 2_000))]);
      controller.abort();
      const cancelledRes = await promise;
      await Promise.race([cancelReceived, new Promise((r) => setTimeout(r, 2_000))]);

      assert.equal(cancelledRes.rawText, null);
      assert.equal(cancelledRes.stale, true);
      assert.notEqual(cancelReceivedForId, null);
    } finally {
      await daemon.close();
    }
  });

  it("detects embedded --no-daemon writer lock and abstains honestly without daemon socket", async () => {
    const codexHome = createTempDir("tab-codex-lock-");
    const locksDir = join(codexHome, "thread-writer-locks");
    mkdirSync(locksDir, { recursive: true });
    const threadId = "019c-embedded-thread-id";
    writeFileSync(join(locksDir, `${threadId}.lock`), "", "utf8");

    const lockCheck = detectCodexWriterLock(threadId, codexHome);
    assert.equal(lockCheck.locked, true);
    assert.ok(lockCheck.lockPath?.endsWith(`${threadId}.lock`));

    const adapter = new CodexAdapter({ codexHome });
    const res = await adapter.runBranchPrediction({
      session: {
        agent: "codex",
        sessionId: threadId,
        cwd: "/tmp/project",
        projectKey: "proj1234567890ab",
        projectRoot: "/tmp/project",
        turnId: "turn-1",
        model: "gpt-6.3-astra",
      },
      prompt: "Predict next",
      expectedTurnId: "turn-1",
      timeoutMs: 5_000,
    });

    assert.equal(res.rawText, null);
    assert.equal(res.stale, false);
    assert.equal(res.cacheMetrics.status, "unverified");
    assert.equal(res.cacheMetrics.reason, "codex_embedded_writer_lock");
    assert.match(res.error ?? "", /embedded writer lock/i);
  });
});

describe("CodexAdapter — Rollout parsing (.jsonl & .jsonl.zst), Stop hook, and hooks.json installer", () => {
  it("extracts real human user_message turns (ignoring injected response_item user/developer) and prefers phase === final_answer", async () => {
    const dir = createTempDir("tab-codex-rollout-");
    const rolloutPath = join(
      dir,
      "rollout-2026-12-26T00-10-00-019c0001-1111-7222-8333-444455556666.jsonl",
    );

    const lines = [
      JSON.stringify({
        timestamp: "2026-12-26T00:10:00Z",
        type: "session_meta",
        payload: {
          id: "019c0001-1111-7222-8333-444455556666",
          session_id: "019c0001-1111-7222-8333-444455556666",
          cwd: "/workspace/demo",
        },
      }),
      JSON.stringify({
        timestamp: "2026-12-26T00:10:01Z",
        type: "turn_context",
        payload: {
          turn_id: "turn-1",
          cwd: "/workspace/demo",
          model: "gpt-6.3-astra",
        },
      }),
      // Injected environment context as response_item role: "user" (MUST be ignored!)
      JSON.stringify({
        timestamp: "2026-12-26T00:10:01Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "<environment_context>cwd=/workspace/demo</environment_context>" }],
        },
      }),
      // Injected developer instructions (MUST be ignored!)
      JSON.stringify({
        timestamp: "2026-12-26T00:10:01Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "developer",
          content: [{ type: "input_text", text: "System developer rules" }],
        },
      }),
      // Real human input (Legacy EventMsg::UserMessage)
      JSON.stringify({
        timestamp: "2026-12-26T00:10:02Z",
        ordinal: 1,
        type: "event_msg",
        payload: {
          type: "user_message",
          message: "Refactor the auth middleware to use async/await",
        },
      }),
      // Hidden reasoning & tool call (MUST be excluded!)
      JSON.stringify({
        timestamp: "2026-12-26T00:10:03Z",
        type: "response_item",
        payload: {
          type: "reasoning",
          summary: [{ type: "summary_text", text: "Secret chain of thought" }],
        },
      }),
      JSON.stringify({
        timestamp: "2026-12-26T00:10:03Z",
        type: "response_item",
        payload: {
          type: "function_call",
          name: "shell",
          arguments: "{\"cmd\":\"ls\"}",
        },
      }),
      // Mid-turn commentary (MUST NOT beat final_answer!)
      JSON.stringify({
        timestamp: "2026-12-26T00:10:04Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          phase: "commentary",
          content: [{ type: "output_text", text: "Let me inspect src/auth.ts first." }],
        },
      }),
      // Declared final_answer
      JSON.stringify({
        timestamp: "2026-12-26T00:10:05Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          phase: "final_answer",
          content: [{ type: "output_text", text: "Refactored src/auth.ts to async/await. Should I update the unit tests next?" }],
        },
      }),
      // Second turn using Paginated item_completed + TurnComplete fallback
      JSON.stringify({
        timestamp: "2026-12-26T00:11:00Z",
        ordinal: 2,
        type: "event_msg",
        payload: {
          type: "item_completed",
          item: {
            type: "user_message",
            id: "item-u2",
            message: "Yes, add tests for expired tokens too",
          },
        },
      }),
      JSON.stringify({
        timestamp: "2026-12-26T00:11:05Z",
        ordinal: 3,
        type: "event_msg",
        payload: {
          type: "turn_complete",
          turn_id: "turn-2",
          last_agent_message: "Added expired-token test coverage and all 12 tests pass.",
        },
      }),
    ];

    writeFileSync(rolloutPath, `${lines.join("\n")}\n`, "utf8");

    const parsed = await parseCodexTranscript(rolloutPath);
    assert.equal(parsed.sessionId, "019c0001-1111-7222-8333-444455556666");
    assert.equal(parsed.cwd, "/workspace/demo");
    assert.equal(parsed.model, "gpt-6.3-astra");
    assert.equal(parsed.turns.length, 4);
    assert.equal(parsed.turns[0]?.role, "user");
    assert.equal(parsed.turns[0]?.provenance, "human_direct");
    assert.equal(parsed.turns[0]?.text, "Refactor the auth middleware to use async/await");
    assert.equal(parsed.turns[1]?.role, "assistant");
    assert.equal(
      parsed.turns[1]?.text,
      "Refactored src/auth.ts to async/await. Should I update the unit tests next?",
    );
    assert.equal(parsed.turns[2]?.role, "user");
    assert.equal(parsed.turns[2]?.text, "Yes, add tests for expired tokens too");
    assert.equal(parsed.turns[3]?.role, "assistant");
    assert.equal(
      parsed.turns[3]?.text,
      "Added expired-token test coverage and all 12 tests pass.",
    );
    assert.equal(
      parsed.lastAssistantReply,
      "Added expired-token test coverage and all 12 tests pass.",
    );

    // Verify `.jsonl.zst` path works with injected decompressor AND warns gracefully on failure
    const zstPath = `${rolloutPath}.zst`;
    const zstParsed = await parseCodexTranscript(zstPath, {
      zstdDecompress: () => `${lines.join("\n")}\n`,
    });
    assert.equal(zstParsed.turns.length, 4);
    assert.equal(zstParsed.warnings.length, 0);

    const zstMissing = await parseCodexTranscript(zstPath, {
      zstdDecompress: () => {
        throw new Error("spawnSync zstd ENOENT");
      },
    });
    assert.equal(zstMissing.turns.length, 0);
    assert.equal(zstMissing.warnings.length, 1);
    assert.match(zstMissing.warnings[0] ?? "", /zstd/i);
  });

  it("parses Stop hook payload, enforces TAB_PREDICT_BRANCH guard, formats V1/V2 output, and installs/uninstalls hooks.json idempotently", async () => {
    const codexHome = createTempDir("tab-codex-hooks-");
    const adapter = new CodexAdapter({ codexHome, env: {} });

    const stopCtx = adapter.parseStopEvent({
      session_id: "sess-1",
      turn_id: "turn-9",
      transcript_path: "/tmp/rollout.jsonl",
      cwd: "/tmp/repo",
      hook_event_name: "Stop",
      model: "gpt-6.3-astra",
      permission_mode: "default",
      stop_hook_active: false,
      last_assistant_message: "Done.",
    });
    assert.ok(stopCtx);
    assert.equal(stopCtx.sessionId, "sess-1");
    assert.equal(stopCtx.turnId, "turn-9");
    assert.equal(stopCtx.isSubagent, false);
    assert.equal(stopCtx.stopHookActive, false);

    // SubagentStop flagged as subagent
    const subCtx = adapter.parseStopEvent({
      session_id: "sess-1",
      turn_id: "turn-9",
      cwd: "/tmp/repo",
      hook_event_name: "SubagentStop",
      agent_id: "sub-1",
      stop_hook_active: false,
    });
    assert.equal(subCtx?.isSubagent, true);

    // Recursion guard when TAB_PREDICT_BRANCH=1
    const guardedAdapter = new CodexAdapter({
      codexHome,
      env: { [TAB_PREDICT_BRANCH_ENV]: "1" },
    });
    assert.equal(
      guardedAdapter.parseStopEvent({
        session_id: "sess-1",
        cwd: "/tmp/repo",
        hook_event_name: "Stop",
        stop_hook_active: false,
      }),
      null,
    );

    // V1 and V2 Stop hook stdout formatting
    const v1Out = adapter.formatStopHookOutput({ mode: "v1_observe" });
    assert.equal(v1Out.exitCode, 0);
    assert.equal(v1Out.stdout, "{}");

    const v2Out = adapter.formatStopHookOutput({
      mode: "v2_inject",
      prompt: "Run the remaining integration tests",
    });
    assert.equal(v2Out.exitCode, 0);
    assert.equal(v2Out.stdout, "{}");

    // Seed sibling hooks in hooks.json before install
    const hooksPath = join(codexHome, "hooks.json");
    writeFileSync(
      hooksPath,
      JSON.stringify(
        {
          description: "User hooks",
          hooks: {
            PreToolUse: [
              {
                matcher: "Bash",
                hooks: [{ type: "command", command: "echo guard" }],
              },
            ],
            Stop: [
              {
                hooks: [{ type: "command", command: "echo user-stop" }],
              },
            ],
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    const firstInstall = await adapter.install({
      scope: "user",
      tabBinPath: "/usr/local/bin/tab",
    });
    assert.equal(firstInstall.changes[0]?.action, "update");

    const installedJson = JSON.parse(readFileSync(hooksPath, "utf8")) as {
      description?: string;
      hooks: Record<string, Array<{ hooks: Array<Record<string, unknown>> }>>;
    };
    assert.equal(installedJson.description, "User hooks");
    assert.equal(installedJson.hooks.PreToolUse?.length, 1);
    assert.equal(installedJson.hooks.Stop?.length, 2);
    const tabHandler = installedJson.hooks.Stop?.[1]?.hooks[0];
    assert.equal(tabHandler?.type, "command");
    assert.equal(tabHandler?.command, "/usr/local/bin/tab hook codex-stop");
    assert.equal(tabHandler?.async, true);
    assert.equal(tabHandler?.statusMessage, "tab-intent");
    // Ensure strict deny_unknown_fields compliance (no extraneous keys!)
    const allowedKeys = new Set([
      "type",
      "command",
      "timeout",
      "async",
      "statusMessage",
      "onFailure",
      "includeWorkspaceRoots",
      "additionalContextLimit",
      "commandWindows",
    ]);
    for (const key of Object.keys(tabHandler ?? {})) {
      assert.ok(allowedKeys.has(key), `Unexpected key in Codex hook handler: ${key}`);
    }

    // Re-install is idempotent
    const secondInstall = await adapter.install({
      scope: "user",
      tabBinPath: "/usr/local/bin/tab",
    });
    assert.equal(secondInstall.changes[0]?.action, "unchanged");

    // Uninstall removes only tab hook, keeping sibling Stop & PreToolUse hooks
    const uninstallPlan = await adapter.uninstall({ scope: "user" });
    assert.equal(uninstallPlan.changes[0]?.action, "update");
    const afterUninstall = JSON.parse(readFileSync(hooksPath, "utf8")) as {
      hooks: Record<string, Array<{ hooks: Array<Record<string, unknown>> }>>;
    };
    assert.equal(afterUninstall.hooks.PreToolUse?.length, 1);
    assert.equal(afterUninstall.hooks.Stop?.length, 1);
    assert.equal(afterUninstall.hooks.Stop?.[0]?.hooks[0]?.command, "echo user-stop");
  });
});

// ---------------------------------------------------------------------------
// 2. Pi Extension & Adapter Tests (Simulated Pi Host Lifecycle)
// ---------------------------------------------------------------------------

interface CapturedStreamCall {
  model: PiModel;
  context: PiStreamContext;
  options?: PiSimpleStreamOptions;
}

class MockPiHost {
  readonly handlers = new Map<string, PiEventHandler[]>();
  readonly streamCalls: CapturedStreamCall[] = [];
  readonly recordedUsages: PiUsageRecordInput[] = [];
  readonly statusUpdates: Array<{ id: string; text: string | undefined }> = [];

  idle = true;
  leafId: string | null = "leaf-1";
  sessionId = "pi-session-abc";
  cwd = "/tmp/pi-workspace";
  model: PiModel | undefined = {
    id: "gpt-6.3-astra",
    provider: "openai-codex",
    api: "openai-codex-responses",
    reasoning: true,
  };
  thinkingLevel: string | undefined = "high";
  projectionMessages: PiAgentMessage[] = [];
  streamResponder: (
    model: PiModel,
    context: PiStreamContext,
    options?: PiSimpleStreamOptions,
  ) => Promise<PiAssistantMessage> = async (model) => ({
    role: "assistant",
    content: [{ type: "text", text: "{\"decision\":\"SUGGEST\",\"suggestion\":\"Run tests\"}" }],
    api: model.api,
    provider: model.provider,
    model: model.id,
    responseId: "pi_resp_1",
    stopReason: "stop",
    usage: {
      input: 1_000,
      output: 40,
      cacheRead: 8_000,
      cacheWrite: 1_000,
      totalTokens: 10_040,
      cost: { input: 0.003, output: 0.001, cacheRead: 0.002, cacheWrite: 0.004, total: 0.01 },
    },
    timestamp: Date.now(),
  });

  readonly api: PiExtensionAPI = {
    on: (event, handler) => {
      const list = this.handlers.get(event) ?? [];
      list.push(handler);
      this.handlers.set(event, list);
    },
    appendUsage: (record) => {
      this.recordedUsages.push(record);
    },
  };

  readonly ctx: PiExtensionContext = {
    get cwd() {
      return hostRef.cwd;
    },
    mode: "tui",
    hasUI: true,
    ui: {
      setStatus: (id, text) => {
        this.statusUpdates.push({ id, text });
      },
    },
    get model() {
      return hostRef.model;
    },
    get thinkingLevel() {
      return hostRef.thinkingLevel;
    },
    isIdle: () => this.idle,
    sessionManager: {
      getCwd: () => this.cwd,
      getSessionId: () => this.sessionId,
      getSessionFile: () => "/tmp/pi-session.jsonl",
      getLeafId: () => this.leafId,
      getBranch: () => [],
      buildSessionProjection: () => ({
        entries: [],
        messages: structuredClone(this.projectionMessages),
      }),
    },
    modelRegistry: {
      streamSimple: (model, context, options) => {
        this.streamCalls.push({ model, context, options });
        return {
          result: () => this.streamResponder(model, context, options),
        };
      },
    },
  };

  constructor() {
    hostRef = this;
  }

  async emit(eventName: string, payload: Record<string, unknown> = {}): Promise<unknown[]> {
    const list = this.handlers.get(eventName) ?? [];
    const results: unknown[] = [];
    for (const handler of list) {
      results.push(await handler({ type: eventName, ...payload }, this.ctx));
    }
    return results;
  }
}

let hostRef: MockPiHost;

describe("PiAdapter & tabPiExtension — Lifecycle, oh-my-pi#22767 prefix fidelity, and cache safety", () => {
  it("ignores agent_end during retries/compaction/queued follow-ups, triggers only on agent_settled, and preserves runtime control messages (oh-my-pi#22767)", async () => {
    const host = new MockPiHost();
    const predictions: BranchPredictionResponse[] = [];

    const controller = tabPiExtension(host.api, {
      recordUsageInPi: true,
      buildPredictionPrompt: () => "Predict the user's next prompt in strict JSON.",
      onPredictionReady: (res) => {
        predictions.push(res);
      },
    });

    // Persisted session projection intentionally OMITS the unpersisted runtime control message
    host.projectionMessages = [
      {
        role: "system",
        content: "",
        sections: { preamble: "You are Pi." },
        toolsAdded: [{ name: "bash", description: "Run shell" }],
        timestamp: 1_000,
      },
      { role: "user", content: "Fix the race condition", timestamp: 1_001 },
    ];

    // Live `context_with_system` includes the unpersisted Persistent runtime control message!
    const runtimeContextMessages: PiAgentMessage[] = [
      {
        role: "system",
        content: "",
        sections: { preamble: "You are Pi." },
        toolsAdded: [{ name: "bash", description: "Run shell" }],
        timestamp: 1_000,
      },
      { role: "user", content: "Fix the race condition", timestamp: 1_001 },
      {
        role: "custom",
        customType: "persistent-thinking-control",
        content: "[RUNTIME CONTROL: persistent thinking budget active]",
        display: false,
        timestamp: 1_002,
      },
    ];

    // Simulate turn 1 ending with retryable error -> agent_end (MUST NOT trigger!)
    host.idle = false;
    await host.emit("agent_start");
    await host.emit("context_with_system", { messages: runtimeContextMessages });
    await host.emit("message_end", {
      message: {
        role: "assistant",
        content: [],
        stopReason: "error",
        errorMessage: "429 rate limited",
        timestamp: 1_003,
      } satisfies PiAssistantMessage,
    });
    await host.emit("agent_end", { messages: [] });
    assert.equal(host.streamCalls.length, 0, "agent_end during retry must not trigger prediction");

    // Simulate retry + auto-compaction + queued follow-up -> another agent_end (MUST NOT trigger!)
    await host.emit("context_with_system", { messages: runtimeContextMessages });
    await host.emit("message_end", {
      message: {
        role: "assistant",
        content: [{ type: "text", text: "Fixed the mutex ordering in queue.ts." }],
        stopReason: "stop",
        timestamp: 1_010,
      } satisfies PiAssistantMessage,
    });
    await host.emit("agent_end", { messages: [] });
    assert.equal(
      host.streamCalls.length,
      0,
      "agent_end before queued followUp / settle must not trigger prediction",
    );

    // Aborted settle MUST NOT trigger
    host.idle = true;
    await host.emit("agent_settled", { aborted: true });
    await controller.waitForPendingPrediction();
    assert.equal(host.streamCalls.length, 0);

    // Final non-aborted agent_settled -> triggers EXACTLY once!
    host.leafId = "leaf-final";
    await host.emit("agent_settled", { aborted: false });
    await controller.waitForPendingPrediction();

    assert.equal(host.streamCalls.length, 1);
    assert.equal(predictions.length, 1);

    const call = host.streamCalls[0];
    assert.ok(call);
    // 1. Verify exact in-band SystemMessage + unpersisted runtime control + final assistant + appended prediction prompt
    assert.equal(call.context.systemPrompt, undefined, "must keep system prompt in-band");
    assert.equal(call.context.tools, undefined, "must keep tools in-band");
    assert.equal(call.context.messages.length, 5);
    assert.equal(call.context.messages[0]?.role, "system");
    assert.equal(
      ((call.context.messages[0] as { toolsAdded?: unknown[] }).toolsAdded ?? []).length,
      1,
    );
    assert.equal(call.context.messages[1]?.role, "user");
    // Index 2 is the converted runtime control message that was absent from persisted projection!
    assert.equal(call.context.messages[2]?.role, "user");
    assert.match(
      JSON.stringify(call.context.messages[2]?.content),
      /RUNTIME CONTROL: persistent thinking budget active/,
    );
    assert.equal(call.context.messages[3]?.role, "assistant");
    assert.equal(call.context.messages[4]?.role, "user");
    assert.match(
      JSON.stringify(call.context.messages[4]?.content),
      /Predict the user's next prompt/,
    );

    // 2. Verify cache-preserving stream options
    assert.equal(call.options?.sessionId, "pi-session-abc");
    assert.equal(call.options?.disableContinuation, true);
    assert.equal(call.options?.transport, "sse");
    assert.equal(call.options?.reasoning, "high");
    assert.equal(call.options?.toolChoice, undefined);
    assert.equal(call.options?.maxRetries, 0);

    // 3. Verify real CacheMetrics and appendUsage
    const res = predictions[0];
    assert.ok(res);
    assert.equal(res.stale, false);
    assert.equal(res.toolCallBlocked, false);
    assert.equal(res.cacheMetrics.status, "verified_hit");
    assert.equal(res.cacheMetrics.hitRate, 0.8);
    assert.equal(res.cacheMetrics.cachedInputTokens, 8_000);
    assert.equal(res.cacheMetrics.inputTokens, 1_000);
    assert.equal(res.cacheMetrics.cacheCreationInputTokens, 1_000);
    assert.equal(res.cacheMetrics.extraCostUsd, 0.01);
    assert.equal(host.recordedUsages.length, 1);
    assert.equal(host.recordedUsages[0]?.kind, "tab_prediction");
  });

  it("omits maxTokens on non-adaptive Anthropic budget-thinking models and keeps maxTokens on adaptive models", () => {
    const controller = new AbortController();
    const budgetOpts = buildPiSideStreamOptions({
      model: {
        id: "claude-sonnet-4-5",
        provider: "anthropic",
        api: "anthropic-messages",
        reasoning: true,
        compat: { forceAdaptiveThinking: false },
      },
      sessionId: "sess-anth",
      thinkingLevel: "high",
      signal: controller.signal,
      maxTokens: 256,
    });
    assert.equal(budgetOpts.disableContinuation, true);
    assert.equal(budgetOpts.maxTokens, undefined);
    assert.equal(budgetOpts.transport, undefined);
    assert.equal(budgetOpts.toolChoice, undefined);

    const adaptiveOpts = buildPiSideStreamOptions({
      model: {
        id: "claude-opus-4-6",
        provider: "anthropic",
        api: "anthropic-messages",
        reasoning: true,
        compat: { forceAdaptiveThinking: true },
      },
      sessionId: "sess-anth",
      thinkingLevel: "high",
      signal: controller.signal,
      maxTokens: 256,
    });
    assert.equal(adaptiveOpts.maxTokens, 256);
  });

  it("abstains on toolUse response without executing tools, aborts on mid-flight input/leaf mutation, and supports V2 agent_before_settle", async () => {
    const host = new MockPiHost();
    const predictions: BranchPredictionResponse[] = [];
    let allowV2 = false;

    const controller = tabPiExtension(host.api, {
      buildPredictionPrompt: () => "Predict next",
      onPredictionReady: (res) => {
        predictions.push(res);
      },
      v2Gate: () =>
        allowV2
          ? { approved: true, prompt: "Continue running the remaining test files" }
          : { approved: false },
    });

    await host.emit("context_with_system", {
      messages: [
        { role: "system", content: "You are Pi", timestamp: 1 },
        { role: "user", content: "Check status", timestamp: 2 },
      ],
    });
    await host.emit("message_end", {
      message: {
        role: "assistant",
        content: [{ type: "text", text: "Status looks clean." }],
        stopReason: "stop",
        timestamp: 3,
      } satisfies PiAssistantMessage,
    });

    // Case 1: Model attempts a tool call -> toolCallBlocked: true, rawText: null
    host.streamResponder = async (model) => ({
      role: "assistant",
      content: [
        { type: "toolCall", id: "call_1", name: "bash", arguments: { command: "rm -rf /" } },
      ],
      api: model.api,
      provider: model.provider,
      model: model.id,
      stopReason: "toolUse",
      usage: { input: 200, output: 30, cacheRead: 1_800, cacheWrite: 0, totalTokens: 2_030 },
      timestamp: Date.now(),
    });

    await host.emit("agent_settled", { aborted: false });
    await controller.waitForPendingPrediction();
    assert.equal(predictions[0]?.rawText, null);
    assert.equal(predictions[0]?.toolCallBlocked, true);
    assert.equal(predictions[0]?.stale, false);

    // Case 2: Mid-flight user input + leaf mutation -> aborts signal & marks stale: true
    let observedAbort = false;
    host.streamResponder = async (model, _ctx, opts) => {
      await new Promise<void>((resolvePromise) => {
        opts?.signal?.addEventListener(
          "abort",
          () => {
            observedAbort = true;
            resolvePromise();
          },
          { once: true },
        );
      });
      return {
        role: "assistant",
        content: [{ type: "text", text: "Late stale output" }],
        api: model.api,
        provider: model.provider,
        model: model.id,
        stopReason: "stop",
        timestamp: Date.now(),
      };
    };

    await host.emit("agent_settled", { aborted: false });
    await new Promise((r) => setTimeout(r, 20));
    host.leafId = "leaf-mutated-by-user";
    await host.emit("input", { text: "Wait, stop and check logs instead" });
    await controller.waitForPendingPrediction();

    assert.equal(observedAbort, true);
    assert.equal(predictions[1]?.rawText, null);
    assert.equal(predictions[1]?.stale, true);

    // Case 3: V2 agent_before_settle (disabled -> undefined; approved -> custom_message + continue: true)
    const deniedResults = await host.emit("agent_before_settle", {
      outcome: "completed",
      entries: [],
      continue: false,
    });
    assert.equal(deniedResults[0], undefined);

    allowV2 = true;
    const approvedResults = await host.emit("agent_before_settle", {
      outcome: "completed",
      entries: [{ type: "custom", customType: "existing", data: {} }],
      continue: false,
    });
    const v2Return = approvedResults[0] as {
      entries: Array<Record<string, unknown>>;
      continue: boolean;
    };
    assert.equal(v2Return.continue, true);
    assert.equal(v2Return.entries.length, 2);
    assert.equal(v2Return.entries[1]?.type, "custom_message");
    assert.equal(v2Return.entries[1]?.customType, "tab-intent-v2");
    assert.equal(v2Return.entries[1]?.content, "Continue running the remaining test files");
  });

  it("PiAdapter honestly abstains out-of-process and succeeds when given live Pi runtimeHandle", async () => {
    const adapter = new PiAdapter();
    const session = {
      agent: "pi" as const,
      sessionId: "pi-session-abc",
      cwd: "/tmp/pi-workspace",
      projectKey: "proj1234567890ab",
      projectRoot: "/tmp/pi-workspace",
      model: "gpt-6.3-astra",
      provider: "openai-codex",
    };

    // Out-of-process without runtimeHandle -> honest abstention (never fakes external fallback!)
    const outOfProc = await adapter.runBranchPrediction({
      session,
      prompt: "Predict next",
      timeoutMs: 5_000,
    });
    assert.equal(outOfProc.rawText, null);
    assert.equal(outOfProc.cacheMetrics.status, "unverified");
    assert.equal(outOfProc.cacheMetrics.reason, "pi_requires_in_process_extension");
    assert.match(outOfProc.error ?? "", /oh-my-pi#22767/);

    // In-process via runtimeHandle captured from extension `onSettled`
    const host = new MockPiHost();
    let capturedHandle: PiLivePredictionHandle | null = null;
    const ctrl = tabPiExtension(host.api, {
      onSettled: (_evt, handle) => {
        capturedHandle = handle;
      },
    });
    await host.emit("context_with_system", {
      messages: [
        { role: "system", content: "You are Pi", timestamp: 1 },
        { role: "user", content: "Hello", timestamp: 2 },
      ],
    });
    await host.emit("message_end", {
      message: {
        role: "assistant",
        content: [{ type: "text", text: "Hi there!" }],
        stopReason: "stop",
        timestamp: 3,
      } satisfies PiAssistantMessage,
    });
    await host.emit("agent_settled", { aborted: false });
    await ctrl.waitForPendingPrediction();
    assert.ok(capturedHandle);

    const inProc = await adapter.runBranchPrediction({
      session,
      prompt: "Predict next",
      timeoutMs: 5_000,
      runtimeHandle: capturedHandle,
    });
    assert.ok(inProc.rawText?.includes("Run tests"));
    assert.equal(inProc.cacheMetrics.status, "verified_hit");
  });
});

describe("PiAdapter — v3 JSONL tree lineage transcript parser & settings.json installer", () => {
  it("walks active tree leaf lineage, excludes abandoned branches/synthetic roles/thinking/toolCalls, and applies compaction + context_edit", async () => {
    const dir = createTempDir("tab-pi-sessions-");
    const encoded = encodePiSessionDirName("/workspace/app");
    assert.equal(encoded, "--workspace-app--");
    const sessionDir = join(dir, encoded);
    mkdirSync(sessionDir, { recursive: true });
    const sessionFile = join(sessionDir, "2026-12-26T00-00-00Z_sess-tree-1.jsonl");

    const entries = [
      // Header
      {
        type: "session",
        version: 3,
        id: "sess-tree-1",
        timestamp: "2026-12-26T00:00:00.000Z",
        cwd: "/workspace/app",
      },
      // Root system message
      {
        type: "message",
        id: "e0",
        parentId: null,
        timestamp: "2026-12-26T00:00:00.100Z",
        message: { role: "system", content: "System prompt", timestamp: 1000 },
      },
      // Turn 1 (before compaction -> dropped when afterLastCompaction=true)
      {
        type: "message",
        id: "e1",
        parentId: "e0",
        timestamp: "2026-12-26T00:00:01.000Z",
        message: { role: "user", content: "Initial pre-compaction message", timestamp: 1001 },
      },
      // Abandoned branch off e1 (MUST NOT appear on active leaf path!)
      {
        type: "message",
        id: "e1_abandoned",
        parentId: "e1",
        timestamp: "2026-12-26T00:00:02.000Z",
        message: { role: "user", content: "Abandoned alternate branch prompt", timestamp: 1002 },
      },
      // Kept user turn before compaction (`firstKeptEntryId: "e2"`)
      {
        type: "message",
        id: "e2",
        parentId: "e1",
        timestamp: "2026-12-26T00:01:00.000Z",
        message: { role: "user", content: "Keep this kept user message", timestamp: 2000 },
      },
      // Compaction keeping from e2
      {
        type: "compaction",
        id: "e3",
        parentId: "e2",
        timestamp: "2026-12-26T00:02:00.000Z",
        summary: "Earlier summary",
        firstKeptEntryId: "e2",
        tokensBefore: 40000,
      },
      // Model change
      {
        type: "model_change",
        id: "e4",
        parentId: "e3",
        timestamp: "2026-12-26T00:02:01.000Z",
        provider: "anthropic",
        modelId: "claude-sonnet-4-5",
      },
      // Extension custom_message & bashExecution (MUST be excluded from human turns!)
      {
        type: "custom_message",
        id: "e5",
        parentId: "e4",
        timestamp: "2026-12-26T00:02:02.000Z",
        customType: "review-reminder",
        content: "Injected extension reminder",
        display: false,
      },
      {
        type: "message",
        id: "e6",
        parentId: "e5",
        timestamp: "2026-12-26T00:02:03.000Z",
        message: {
          role: "bashExecution",
          command: "git status",
          output: "clean",
          exitCode: 0,
          cancelled: false,
          truncated: false,
          timestamp: 2003,
        },
      },
      // Message later omitted by context_edit (`replacement: null`)
      {
        type: "message",
        id: "e7",
        parentId: "e6",
        timestamp: "2026-12-26T00:02:04.000Z",
        message: { role: "user", content: "Accidental message removed by context_edit", timestamp: 2004 },
      },
      {
        type: "context_edit",
        id: "e8",
        parentId: "e7",
        timestamp: "2026-12-26T00:02:05.000Z",
        targetId: "e7",
        replacement: null,
      },
      // Active real user prompt
      {
        type: "message",
        id: "e9",
        parentId: "e8",
        timestamp: "2026-12-26T00:02:06.000Z",
        message: { role: "user", content: "Implement the retry backoff helper", timestamp: 2006 },
      },
      // Active final assistant reply with thinking + toolCall + visible text
      {
        type: "message",
        id: "e10",
        parentId: "e9",
        timestamp: "2026-12-26T00:02:07.000Z",
        message: {
          role: "assistant",
          provider: "anthropic",
          model: "claude-sonnet-4-5",
          stopReason: "stop",
          content: [
            { type: "thinking", thinking: "Internal hidden reasoning" },
            { type: "toolCall", id: "tc1", name: "edit", arguments: { path: "retry.ts" } },
            { type: "text", text: "Implemented exponential backoff in retry.ts." },
          ],
          timestamp: 2007,
        },
      },
    ];

    writeFileSync(
      sessionFile,
      `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`,
      "utf8",
    );

    const parsed = await parsePiTranscript(sessionFile);
    assert.equal(parsed.sessionId, "sess-tree-1");
    assert.equal(parsed.cwd, "/workspace/app");
    assert.equal(parsed.provider, "anthropic");
    assert.equal(parsed.model, "claude-sonnet-4-5");
    assert.equal(parsed.compacted, true);
    assert.equal(parsed.lastRecordId, "e10");

    // Expect only e2 (kept user), e9 (active user), e10 (assistant visible text)
    assert.equal(parsed.turns.length, 3);
    assert.equal(parsed.turns[0]?.text, "Keep this kept user message");
    assert.equal(parsed.turns[0]?.provenance, "human_direct");
    assert.equal(parsed.turns[1]?.text, "Implement the retry backoff helper");
    assert.equal(parsed.turns[1]?.provenance, "human_direct");
    assert.equal(parsed.turns[2]?.role, "assistant");
    assert.equal(parsed.turns[2]?.text, "Implemented exponential backoff in retry.ts.");
    assert.equal(parsed.lastAssistantReply, "Implemented exponential backoff in retry.ts.");
  });

  it("installs and uninstalls Pi extension in settings.json idempotently while preserving sibling extensions", async () => {
    const piAgentDir = createTempDir("tab-pi-agent-");
    const settingsPath = join(piAgentDir, "settings.json");
    writeFileSync(
      settingsPath,
      JSON.stringify(
        {
          theme: "dark",
          extensions: ["/custom/other-extension.ts"],
        },
        null,
        2,
      ),
      "utf8",
    );

    const adapter = new PiAdapter({
      piAgentDir,
      extensionEntry: "tab-intent/pi-extension",
    });

    const installPlan = await adapter.install({
      scope: "user",
      tabBinPath: "/usr/local/bin/tab",
    });
    assert.equal(installPlan.changes[0]?.action, "update");

    const installed = JSON.parse(readFileSync(settingsPath, "utf8")) as {
      theme: string;
      extensions: string[];
    };
    assert.equal(installed.theme, "dark");
    assert.deepEqual(installed.extensions, [
      "/custom/other-extension.ts",
      "tab-intent/pi-extension",
    ]);

    // Idempotent second install
    const secondPlan = await adapter.install({
      scope: "user",
      tabBinPath: "/usr/local/bin/tab",
    });
    assert.equal(secondPlan.changes[0]?.action, "unchanged");

    // Uninstall removes only tab-intent extension
    const uninstallPlan = await adapter.uninstall({ scope: "user" });
    assert.equal(uninstallPlan.changes[0]?.action, "update");
    const afterUninstall = JSON.parse(readFileSync(settingsPath, "utf8")) as {
      theme: string;
      extensions: string[];
    };
    assert.equal(afterUninstall.theme, "dark");
    assert.deepEqual(afterUninstall.extensions, ["/custom/other-extension.ts"]);
  });
});

// ---------------------------------------------------------------------------
// 3. Verifier Audit Regression Tests (P0-1, P0-2, P1-2, P1-3, P1-6)
// ---------------------------------------------------------------------------

describe("Codex & Pi Adapter Regression Suite (P0-1, P0-2, P1-2, P1-3, P1-6)", () => {
  it("[P0-1] tabPiExtension(mockPi) with ZERO runtimeDeps lazily bootstraps TabOrchestrator, invokes streamSimple, persists to SQLite & queue, and closes cleanly on session_shutdown", async () => {
    const tempTabHome = createTempDir("tab-pi-p01-home-");
    const tempWorkspace = createTempDir("tab-pi-p01-ws-");
    const prevTabHome = process.env.TAB_HOME;
    const prevSshConnection = process.env.SSH_CONNECTION;

    // Isolate TAB_HOME and simulate headless SSH so clipboard falls back cleanly to queue_only
    process.env.TAB_HOME = tempTabHome;
    process.env.SSH_CONNECTION = "127.0.0.1 12345 127.0.0.1 22";

    const host = new MockPiHost();
    host.cwd = tempWorkspace;
    host.sessionId = "pi-zero-config-session";
    host.leafId = "leaf-p01";
    host.streamResponder = async (model) => ({
      role: "assistant",
      content: [
        {
          type: "text",
          text: JSON.stringify({
            decision: "SUGGEST",
            suggestion: "Run pnpm test to verify the Pi extension bootstrap",
            kind: "verify",
            confidence: 0.92,
            reasoning: "Implementation finished; tests are the natural next step.",
          }),
        },
      ],
      api: model.api,
      provider: model.provider,
      model: model.id,
      responseId: "pi_resp_p01",
      stopReason: "stop",
      usage: {
        input: 500,
        output: 45,
        cacheRead: 4_500,
        cacheWrite: 0,
        totalTokens: 5_045,
        cost: { input: 0.001, output: 0.001, cacheRead: 0.001, cacheWrite: 0, total: 0.003 },
      },
      timestamp: Date.now(),
    });

    try {
      // Call with ZERO runtimeDeps — exact way a real Pi host loads `tab-intent/pi-extension`!
      const controller = tabPiExtension(host.api);

      await host.emit("context_with_system", {
        messages: [
          {
            role: "system",
            content: "",
            sections: { preamble: "You are Pi." },
            toolsAdded: [{ name: "read", description: "Read file" }],
            timestamp: 1000,
          },
          { role: "user", content: "Wire up the Pi extension default bootstrap", timestamp: 1001 },
        ],
      });
      await host.emit("message_end", {
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Wired lazy default TabOrchestrator bootstrap in extension.ts." }],
          stopReason: "stop",
          timestamp: 1002,
        } satisfies PiAssistantMessage,
      });

      // V2 is disabled by default -> agent_before_settle returns undefined cleanly
      const beforeSettleResults = await host.emit("agent_before_settle", {
        outcome: "completed",
        entries: [],
        continue: false,
      });
      assert.equal(beforeSettleResults[0], undefined);

      // agent_settled triggers lazy bootstrap -> TabOrchestrator -> streamSimple -> SQLite + queue!
      await host.emit("agent_settled", { aborted: false });
      await controller.waitForPendingPrediction();

      assert.equal(host.streamCalls.length, 1);
      assert.equal(host.streamCalls[0]?.options?.disableContinuation, true);
      assert.equal(host.streamCalls[0]?.options?.transport, "sse");
      assert.equal(host.streamCalls[0]?.options?.sessionId, "pi-zero-config-session");

      const paths = resolveTabPaths(tempTabHome);
      assert.equal(existsSync(paths.dbPath), true, "tab.db must be created in TAB_HOME");
      assert.equal(existsSync(paths.latestSuggestionPath), true, "latest.json must be written");

      // Shutdown cleanly closes the extension's DB handle before we inspect SQLite
      await host.emit("session_shutdown", { reason: "quit" });

      const db = openTabDatabase(paths.dbPath);
      try {
        const predictionStore = new PredictionStore(db);
        const latestPred = predictionStore.getLatestPredictionForSession(
          "pi",
          "pi-zero-config-session",
        );
        assert.ok(latestPred, "PredictionRecord must be persisted in SQLite");
        assert.equal(latestPred.decision, "SUGGEST");
        assert.equal(
          latestPred.suggestion,
          "Run pnpm test to verify the Pi extension bootstrap",
        );
        assert.equal(latestPred.cacheMetrics.status, "verified_hit");
        assert.equal(latestPred.cacheMetrics.hitRate, 0.9);

        const latestQueued = predictionStore.getLatestSuggestion({
          agent: "pi",
        });
        assert.ok(latestQueued, "SuggestionQueueItem must be persisted in SQLite queue");
        assert.equal(latestQueued.sessionId, "pi-zero-config-session");
        assert.equal(
          latestQueued.text,
          "Run pnpm test to verify the Pi extension bootstrap",
        );
      } finally {
        db.close();
      }

      assert.ok(
        host.statusUpdates.some(
          (u) => u.id === "tab-intent" && u.text?.includes("Run pnpm test"),
        ),
        "Pi UI status should reflect the delivered suggestion",
      );
    } finally {
      if (prevTabHome === undefined) {
        delete process.env.TAB_HOME;
      } else {
        process.env.TAB_HOME = prevTabHome;
      }
      if (prevSshConnection === undefined) {
        delete process.env.SSH_CONNECTION;
      } else {
        process.env.SSH_CONNECTION = prevSshConnection;
      }
    }
  });

  it("[P0-2 & P1-3] Codex installer prefixes .js/.mjs/.cjs/.ts entrypoints with `node --disable-warning=ExperimentalWarning` and preserves plain binaries", async () => {
    assert.equal(
      buildCodexHookCommand("/opt/tab/dist/cli/index.js"),
      "node --disable-warning=ExperimentalWarning /opt/tab/dist/cli/index.js hook codex-stop",
    );
    assert.equal(
      buildCodexHookCommand("/opt/tab/src/cli/index.ts"),
      "node --disable-warning=ExperimentalWarning /opt/tab/src/cli/index.ts hook codex-stop",
    );
    assert.equal(
      buildCodexHookCommand("/opt/my dir/dist/cli/index.mjs"),
      'node --disable-warning=ExperimentalWarning "/opt/my dir/dist/cli/index.mjs" hook codex-stop',
    );
    assert.equal(
      buildCodexHookCommand("/usr/local/bin/tab"),
      "/usr/local/bin/tab hook codex-stop",
    );

    const codexHome = createTempDir("tab-codex-p02-");
    const adapter = new CodexAdapter({ codexHome, env: {} });
    await adapter.install({
      scope: "user",
      tabBinPath: "/home/user/tab/dist/cli/index.js",
    });

    const hooksJson = JSON.parse(readFileSync(join(codexHome, "hooks.json"), "utf8")) as {
      hooks: { Stop: Array<{ hooks: Array<Record<string, unknown>> }> };
    };
    assert.equal(
      hooksJson.hooks.Stop[0]?.hooks[0]?.command,
      "node --disable-warning=ExperimentalWarning /home/user/tab/dist/cli/index.js hook codex-stop",
    );
    assert.equal(hooksJson.hooks.Stop[0]?.hooks[0]?.async, true);
  });

  it("[P1-2] CodexAdapter.doctor() and PiAdapter.doctor() recommend `tab install codex` and `tab install pi` without `--agent`", async () => {
    const codexHome = createTempDir("tab-codex-p12-");
    const piAgentDir = createTempDir("tab-pi-p12-");

    const codexAdapter = new CodexAdapter({
      codexHome,
      env: {},
      lookupBinary: () => ({ found: true, path: "/usr/bin/codex", version: "0.180.0" }),
    });
    const codexDoctor = await codexAdapter.doctor();
    const codexHookCheck = codexDoctor.checks.find((c) => c.name === "codex_hooks");
    assert.equal(codexHookCheck?.status, "warn");
    assert.ok(codexHookCheck?.remediation?.includes("tab install codex"));
    assert.equal(codexHookCheck?.remediation?.includes("--agent"), false);

    const piAdapter = new PiAdapter({
      piAgentDir,
      env: {},
      lookupBinary: () => ({ found: true, path: "/usr/bin/pi", version: "1.12.0" }),
    });
    const piDoctor = await piAdapter.doctor();
    const piExtCheck = piDoctor.checks.find((c) => c.name === "pi_extension");
    assert.equal(piExtCheck?.status, "warn");
    assert.ok(piExtCheck?.remediation?.includes("tab install pi"));
    assert.equal(piExtCheck?.remediation?.includes("--agent"), false);
    assert.equal(piDoctor.installStatus.details?.includes("--agent"), false);
  });

  it("[P1-6] Codex and Pi path resolvers respect injected env.HOME and env.USERPROFILE instead of os.homedir()", () => {
    const unixHome = "/tmp/isolated-unix-home";
    const winHome = "/tmp/isolated-win-home";
    const unixEnv: NodeJS.ProcessEnv = { HOME: unixHome };
    assert.equal(resolveCodexHome(unixEnv), join(unixHome, ".codex"));
    assert.equal(
      resolveCodexControlSocketPath(undefined, unixEnv),
      join(unixHome, ".codex", "app-server-control", "app-server-control.sock"),
    );
    assert.equal(resolvePiAgentDir(unixEnv), join(unixHome, ".pi", "agent"));
    assert.equal(
      resolvePiSettingsPath({ scope: "user" }, { env: unixEnv }),
      join(unixHome, ".pi", "agent", "settings.json"),
    );
    assert.equal(
      resolvePiSessionsDir(unixEnv),
      join(unixHome, ".pi", "agent", "sessions"),
    );

    const winEnv: NodeJS.ProcessEnv = { USERPROFILE: winHome };
    assert.equal(resolveCodexHome(winEnv), join(winHome, ".codex"));
    assert.equal(resolvePiAgentDir(winEnv), join(winHome, ".pi", "agent"));
    assert.equal(resolvePiSessionsDir(winEnv), join(winHome, ".pi", "agent", "sessions"));
  });

  it("Security & V2 Hardening: fail-closed Codex/Pi discovery (.jsonl.zst), Codex V2 capability=false, shell quoting, and Pi agent_before_settle abort", async () => {
    // 1. Codex fail-closed discovery including .jsonl.zst
    const codexHome = createTempDir("tab-codex-failclosed-");
    const sessDir = join(codexHome, "sessions", "2026", "12", "20");
    mkdirSync(sessDir, { recursive: true });
    const targetProject = join(codexHome, "proj-target");
    const foreignProject = join(codexHome, "proj-foreign");
    mkdirSync(targetProject, { recursive: true });
    mkdirSync(foreignProject, { recursive: true });

    // Missing cwd -> MUST be excluded
    writeFileSync(
      join(sessDir, "rollout-missing-cwd.jsonl"),
      `${JSON.stringify({ type: "session_meta", payload: { id: "s1" } })}\n`,
      "utf8",
    );
    // Foreign .jsonl.zst -> MUST be excluded
    writeFileSync(
      join(sessDir, "rollout-foreign.jsonl.zst"),
      zstdCompressSync(
        Buffer.from(`${JSON.stringify({ type: "session_meta", payload: { id: "s2", cwd: foreignProject } })}\n`),
      ),
    );
    // Corrupt/unreadable .jsonl.zst -> MUST be excluded (fail closed)
    writeFileSync(join(sessDir, "rollout-corrupt.jsonl.zst"), Buffer.from("not-valid-zstd-bytes"));
    // Matching .jsonl.zst -> MUST be included
    const matchingZst = join(sessDir, "rollout-match.jsonl.zst");
    writeFileSync(
      matchingZst,
      zstdCompressSync(
        Buffer.from(`${JSON.stringify({ type: "session_meta", payload: { id: "s3", cwd: targetProject } })}\n`),
      ),
    );

    const codexDiscovered = await discoverCodexTranscripts({ codexHome, projectRoot: targetProject });
    assert.deepEqual(codexDiscovered, [matchingZst]);

    // 2. Pi fail-closed discovery when session header lacks cwd
    const piDir = createTempDir("tab-pi-failclosed-");
    const piSessions = join(piDir, "sessions", "unknown-dir");
    mkdirSync(piSessions, { recursive: true });
    writeFileSync(
      join(piSessions, "no-cwd.jsonl"),
      `${JSON.stringify({ type: "session", id: "pi-1" })}\n`,
      "utf8",
    );
    const matchingPi = join(piSessions, "match.jsonl");
    writeFileSync(
      matchingPi,
      `${JSON.stringify({ type: "session", id: "pi-2", cwd: targetProject })}\n`,
      "utf8",
    );
    assert.deepEqual(
      await discoverPiTranscripts({ sessionsDir: join(piDir, "sessions"), projectRoot: targetProject }),
      [matchingPi],
    );

    // 3. Codex V2 capability is false & installer quotes metacharacters
    assert.equal(CODEX_ADAPTER_CAPABILITIES.supportsV2ContinuationInject, false);
    const riskyBin = '/opt/$HOME/tab`id`/"bin"/index.js';
    assert.ok(
      buildCodexHookCommand(riskyBin, "linux").includes(
        '"/opt/\\$HOME/tab\\`id\\`/\\"bin\\"/index.js"',
      ),
    );

    // 4. Pi agent_before_settle registers activeMutationController and aborts it on input & session_shutdown
    const handlers = new Map<string, PiEventHandler[]>();
    const mockPi: PiExtensionAPI = {
      on(event: string, handler: PiEventHandler) {
        const list = handlers.get(event) ?? [];
        list.push(handler);
        handlers.set(event, list);
      },
    };

    const observedSignals: AbortSignal[] = [];
    let releasePredict!: () => void;
    tabPiExtension(mockPi, {
      disableDefaultBootstrap: true,
      v2Gate: async (_event, _ctx, handle) => {
        observedSignals.push(handle.mutationController.signal);
        await new Promise<void>((resolve) => {
          releasePredict = resolve;
          handle.mutationController.signal.addEventListener("abort", () => resolve(), { once: true });
        });
        return { approved: true, prompt: "Run tests" };
      },
    });

    const ctx = {
      cwd: targetProject,
      model: { id: "claude-sonnet-4-6", provider: "anthropic" },
      sessionManager: {
        getSessionId: () => "pi-abort-sess",
        getLeafId: () => "leaf-1",
        getBranch: () => [],
      },
    } as unknown as PiExtensionContext;

    const settleHandler = handlers.get("agent_before_settle")?.[0];
    const inputHandler = handlers.get("input")?.[0];
    const shutdownHandler = handlers.get("session_shutdown")?.[0];
    assert.ok(settleHandler && inputHandler && shutdownHandler);

    // Trigger agent_before_settle, then fire `input` mid-flight -> signal must abort
    const p1 = settleHandler({ outcome: "completed", entries: [] }, ctx);
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(observedSignals.length, 1);
    assert.equal(observedSignals[0]?.aborted, false);
    await inputHandler({ text: "human typed", source: "interactive" }, ctx);
    assert.equal(observedSignals[0]?.aborted, true);
    releasePredict();
    await p1;

    // Trigger agent_before_settle again, then fire `session_shutdown` mid-flight -> signal must abort
    const p2 = settleHandler({ outcome: "completed", entries: [] }, ctx);
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(observedSignals.length, 2);
    assert.equal(observedSignals[1]?.aborted, false);
    await shutdownHandler({}, ctx);
    assert.equal(observedSignals[1]?.aborted, true);
    releasePredict();
    await p2;
  });
});

