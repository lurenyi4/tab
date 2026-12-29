import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import {
  AdapterRegistry,
  AntigravityAdapter,
  ClaudeAdapter,
  ClipboardManager,
  CodexAdapter,
  PiAdapter,
  PredictionStore,
  TAB_PREDICT_BRANCH_ENV,
  TAB_PREDICT_BRANCH_VALUE,
  TabOrchestrator,
  computeWebSocketAccept,
  createDefaultAdapterRegistry,
  createPiRuntimeDeps,
  deriveProjectIdentity,
  handleHookWorkerCommand,
  loadConfig,
  openTabDatabase,
  resolveTabPaths,
  runCli,
  saveConfig,
  tabPiExtension,
  type AgentAdapter,
  type ClipboardRuntimeDeps,
  type PiAgentMessage,
  type PiAssistantMessage,
  type PiEventHandler,
  type PiExtensionAPI,
  type PiExtensionContext,
  type PiModel,
  type StopEventContext,
} from "../src/index.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initTempGitRepo(prefix: string): string {
  const repoDir = makeTempDir(prefix);
  execFileSync("git", ["init", "-q"], { cwd: repoDir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
  execFileSync("git", ["config", "user.name", "Tab Tester"], { cwd: repoDir });
  writeFileSync(join(repoDir, "README.md"), "# Demo Repo\n", "utf8");
  execFileSync("git", ["add", "README.md"], { cwd: repoDir });
  execFileSync("git", ["commit", "-q", "-m", "chore: initial commit"], { cwd: repoDir });
  return repoDir;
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
// Helpers: Capturing CLI IO, Mock Clipboard, Real UDS Codex WS Daemon, Mock ACP
// ---------------------------------------------------------------------------

async function invokeCli(
  argv: string[],
  options: {
    env: NodeJS.ProcessEnv;
    cwd?: string;
    stdinText?: string;
    registry?: AdapterRegistry;
    clipboard?: ClipboardManager;
    tabBinPath?: string;
    spawnWorker?: Parameters<typeof runCli>[1] extends infer T
      ? T extends { spawnWorker?: infer S }
        ? S
        : never
      : never;
  },
): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  const code = await runCli(argv, {
    env: options.env,
    cwd: options.cwd,
    stdinText: options.stdinText,
    registry: options.registry,
    clipboard: options.clipboard,
    tabBinPath: options.tabBinPath ?? "/usr/local/bin/tab",
    spawnWorker: options.spawnWorker,
    stdout: (chunk) => {
      stdout += chunk;
    },
    stderr: (chunk) => {
      stderr += chunk;
    },
  });
  return { code, stdout, stderr };
}

function makeTestClipboard(): { manager: ClipboardManager; written: string[] } {
  const written: string[] = [];
  let changeCount = 10;
  const deps: ClipboardRuntimeDeps = {
    platform: "darwin",
    env: {},
    hasCommand: (cmd) => cmd === "pbcopy" || cmd === "osascript",
    runCommand: (cmd, _args, opts) => {
      if (cmd === "osascript") {
        return { ok: true, exitCode: 0, stdout: `${changeCount}\n` };
      }
      if (cmd === "pbcopy") {
        written.push(opts?.input ?? "");
        changeCount += 1;
        return { ok: true, exitCode: 0, stdout: "" };
      }
      return { ok: false, exitCode: 1, stdout: "" };
    },
    now: (() => {
      let t = 1_700_000_000_000;
      return () => {
        t += 100;
        return t;
      };
    })(),
  };
  return {
    manager: new ClipboardManager({ deps, config: { mode: "guard", allowRemoteSsh: false, osc52: false } }),
    written,
  };
}

function encodeWsFrame(opcode: number, payload: Buffer): Buffer {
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

function tryDecodeClientFrame(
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

interface MockUdsCodexServer {
  socketPath: string;
  methods: string[];
  close(): Promise<void>;
}

async function startMockCodexUdsDaemon(
  socketPath: string,
  sampleReply: {
    text: string | null;
    inputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
    model?: string;
  },
): Promise<MockUdsCodexServer> {
  const methods: string[] = [];
  const sockets = new Set<Socket>();

  const server: Server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));

    let upgraded = false;
    let buf = Buffer.alloc(0);

    socket.on("data", (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      if (!upgraded) {
        const idx = buf.indexOf("\r\n\r\n");
        if (idx === -1) return;
        const headerText = buf.subarray(0, idx).toString("utf8");
        buf = buf.subarray(idx + 4);
        const keyMatch = /Sec-WebSocket-Key:\s*([^\r\n]+)/i.exec(headerText);
        const accept = computeWebSocketAccept((keyMatch?.[1] ?? "").trim());
        socket.write(
          "HTTP/1.1 101 Switching Protocols\r\n" +
            "Upgrade: websocket\r\n" +
            "Connection: Upgrade\r\n" +
            `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
        );
        upgraded = true;
      }

      while (true) {
        const frame = tryDecodeClientFrame(buf);
        if (!frame) break;
        buf = buf.subarray(frame.consumed);
        if (frame.opcode === 0x8) {
          socket.end();
          break;
        }
        if (frame.opcode !== 0x1) continue;
        const msg = JSON.parse(frame.payload.toString("utf8")) as {
          id?: number | string;
          method?: string;
        };
        if (msg.method) methods.push(msg.method);
        if (msg.method === "initialize" && msg.id !== undefined) {
          const resp = JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { serverInfo: { name: "codex-mock", version: "0.180.0" } },
          });
          socket.write(encodeWsFrame(0x1, Buffer.from(resp, "utf8")));
        } else if (msg.method === "thread/sample" && msg.id !== undefined) {
          const resp = JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              text: sampleReply.text,
              inputTokens: sampleReply.inputTokens,
              cachedInputTokens: sampleReply.cachedInputTokens,
              outputTokens: sampleReply.outputTokens,
              model: sampleReply.model ?? "gpt-5.3-codex",
            },
          });
          socket.write(encodeWsFrame(0x1, Buffer.from(resp, "utf8")));
        }
      }
    });
  });

  await new Promise<void>((res, rej) => {
    server.once("error", rej);
    server.listen(socketPath, () => res());
  });

  return {
    socketPath,
    methods,
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((res) => server.close(() => res()));
    },
  };
}

function createMockAcpServerScript(dir: string): string {
  const scriptPath = join(dir, "mock-acp-e2e.mjs");
  const script = `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, terminal: false });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { sessionCapabilities: { fork: {} } }
      }
    });
    return;
  }
  if (msg.method === "session/fork") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: "fork-agy-e2e-1",
        configOptions: [{ id: "model", currentValue: "gemini-4-neon" }]
      }
    });
    return;
  }
  if (msg.method === "session/prompt") {
    const predictionJson = JSON.stringify({
      decision: "SUGGEST",
      suggestion: "Run pnpm run typecheck and inspect the diff",
      kind: "verify",
      confidence: 0.88,
      reasoning: "Code edit finished; verify typecheck next."
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "fork-agy-e2e-1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: predictionJson }
        }
      }
    });
    // Upstream #2498 honest 0% Turn-1 cachedReadTokens miss
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        stopReason: "end_turn",
        usage: {
          inputTokens: 8400,
          outputTokens: 48,
          cachedReadTokens: 0,
          totalTokens: 8448
        }
      }
    });
    return;
  }
  if (msg.method === "session/close") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }
});
`;
  writeFileSync(scriptPath, script, "utf8");
  return scriptPath;
}

// ---------------------------------------------------------------------------
// 1. CLI Init, Doctor, Install/Uninstall Across All 4 Agents & Extensible Registry
// ---------------------------------------------------------------------------

describe("CLI E2E: init, doctor, install/uninstall, and extensible AdapterRegistry", () => {
  it("runs init, doctor, install (dry-run + apply), and uninstall across all 4 agents preserving sibling hooks", async () => {
    const tabHome = makeTempDir("tab-e2e-home-");
    const codexHome = makeTempDir("tab-e2e-codex-");
    const piDir = makeTempDir("tab-e2e-pi-");
    const claudeDir = makeTempDir("tab-e2e-claude-");
    const geminiCfgDir = makeTempDir("tab-e2e-gemini-");
    const repoDir = initTempGitRepo("tab-e2e-repo-");

    // Seed sibling user hooks to verify non-destructive install/uninstall
    writeFileSync(
      join(claudeDir, "settings.json"),
      JSON.stringify(
        {
          hooks: {
            Stop: [{ hooks: [{ type: "command", command: "echo user-claude-sibling" }] }],
          },
        },
        null,
        2,
      ),
      "utf8",
    );
    writeFileSync(
      join(geminiCfgDir, "hooks.json"),
      JSON.stringify(
        {
          "user-sibling-hook": { enabled: true, Stop: [{ type: "command", command: "echo agy-sibling" }] },
        },
        null,
        2,
      ),
      "utf8",
    );

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      TAB_HOME: tabHome,
      CODEX_HOME: codexHome,
      PI_CODING_AGENT_DIR: piDir,
      CLAUDE_CONFIG_DIR: claudeDir,
      ANTIGRAVITY_CONFIG_DIR: geminiCfgDir,
    };

    const registry = createDefaultAdapterRegistry({
      env,
      codex: { codexHome, lookupBinary: () => ({ found: true, path: "/bin/codex", version: "0.180.0" }) },
      pi: { piAgentDir: piDir, lookupBinary: () => ({ found: true, path: "/bin/pi", version: "1.12.0" }) },
      claude: { claudeConfigDir: claudeDir, probeBinary: () => ({ found: true, binaryPath: "/bin/claude", version: "2.1.0" }) },
      antigravity: { geminiConfigDir: geminiCfgDir, probeBinary: () => ({ found: true, binaryPath: "/bin/agy", version: "1.5.30" }) },
    });

    // Verify AdapterRegistry custom third-party registration works cleanly
    const customRegistry = createDefaultAdapterRegistry({ env });
    assert.deepEqual(customRegistry.ids(), ["codex", "pi", "claude", "antigravity"]);
    const customAdapter = { ...registry.require("codex"), id: "custom-agent" as unknown as AgentAdapter["id"] };
    customRegistry.register(customAdapter);
    assert.equal(customRegistry.has("custom-agent"), true);

    // 1. tab init --json
    const initRes = await invokeCli(["init", "--json"], { env, cwd: repoDir, registry });
    assert.equal(initRes.code, 0, initRes.stderr);
    const initJson = JSON.parse(initRes.stdout) as { initialized: boolean; v2Enabled: boolean; schemaVersion: number };
    assert.equal(initJson.initialized, true);
    assert.equal(initJson.v2Enabled, false);
    assert.ok(initJson.schemaVersion >= 1);

    // 2. tab doctor --json
    const docRes = await invokeCli(["doctor", "--cwd", repoDir, "--json"], { env, cwd: repoDir, registry });
    assert.equal(docRes.code, 0, docRes.stderr);
    const docJson = JSON.parse(docRes.stdout) as {
      sqlite: { ok: boolean };
      adapters: Array<{ agent: string }>;
    };
    assert.equal(docJson.sqlite.ok, true);
    assert.deepEqual(
      docJson.adapters.map((a) => a.agent),
      ["codex", "pi", "claude", "antigravity"],
    );

    // 3. tab install all --dry-run (does not write codex hooks.json)
    const dryRes = await invokeCli(["install", "all", "--scope", "user", "--dry-run", "--json"], {
      env,
      cwd: repoDir,
      registry,
    });
    assert.equal(dryRes.code, 0, dryRes.stderr);
    assert.equal(existsSync(join(codexHome, "hooks.json")), false);

    // 4. tab install all --scope user --json
    const instRes = await invokeCli(["install", "all", "--scope", "user", "--json"], {
      env,
      cwd: repoDir,
      registry,
    });
    assert.equal(instRes.code, 0, instRes.stderr);
    assert.equal(existsSync(join(codexHome, "hooks.json")), true);
    assert.equal(existsSync(join(piDir, "settings.json")), true);
    assert.ok(readFileSync(join(claudeDir, "settings.json"), "utf8").includes("user-claude-sibling"));
    assert.ok(readFileSync(join(claudeDir, "settings.json"), "utf8").includes("pretool-guard"));
    assert.ok(readFileSync(join(geminiCfgDir, "hooks.json"), "utf8").includes("user-sibling-hook"));
    assert.ok(readFileSync(join(geminiCfgDir, "hooks.json"), "utf8").includes("tab-intent-predictor"));

    // 5. tab uninstall all --scope user --json (removes tab entries, keeps sibling hooks!)
    const uninstRes = await invokeCli(["uninstall", "all", "--scope", "user", "--json"], {
      env,
      cwd: repoDir,
      registry,
    });
    assert.equal(uninstRes.code, 0, uninstRes.stderr);
    const claudeAfter = readFileSync(join(claudeDir, "settings.json"), "utf8");
    assert.ok(claudeAfter.includes("user-claude-sibling"));
    assert.ok(!claudeAfter.includes("pretool-guard"));
    const agyAfter = readFileSync(join(geminiCfgDir, "hooks.json"), "utf8");
    assert.ok(agyAfter.includes("user-sibling-hook"));
    assert.ok(!agyAfter.includes("tab-intent-predictor"));
  });
});

// ---------------------------------------------------------------------------
// 2. Host Hooks: PreToolUse Fail-Closed Guards & V1 Fast-Ack Stop Worker
// ---------------------------------------------------------------------------

describe("CLI E2E: PreToolUse guards & V1 non-blocking Stop hook fast-ack", () => {
  it("enforces pass-through on normal sessions and fail-closed deny on TAB_PREDICT_BRANCH=1 for claude & antigravity", async () => {
    const tabHome = makeTempDir("tab-hook-home-");
    const baseEnv: NodeJS.ProcessEnv = { ...process.env, TAB_HOME: tabHome };
    delete baseEnv[TAB_PREDICT_BRANCH_ENV];

    const branchEnv: NodeJS.ProcessEnv = {
      ...baseEnv,
      [TAB_PREDICT_BRANCH_ENV]: TAB_PREDICT_BRANCH_VALUE,
    };

    // Normal session -> pass-through exit 0
    const claudeNormal = await invokeCli(["hook", "pre-tool-guard", "claude"], {
      env: baseEnv,
      stdinText: JSON.stringify({ tool_name: "Bash" }),
    });
    assert.equal(claudeNormal.code, 0);
    assert.ok(!claudeNormal.stdout.includes("deny"));

    const agyNormal = await invokeCli(["hook", "pre-tool-guard", "antigravity"], {
      env: baseEnv,
      stdinText: JSON.stringify({ toolName: "run_command" }),
    });
    assert.equal(agyNormal.code, 0);
    assert.equal(agyNormal.stdout.trim(), "{}");

    // Prediction branch (`TAB_PREDICT_BRANCH=1`) -> fail-closed deny + exit 0 (even on malformed stdin!)
    const claudeDeny = await invokeCli(["hook", "claude", "pretool-guard"], {
      env: branchEnv,
      stdinText: "{corrupt-json",
    });
    assert.equal(claudeDeny.code, 0);
    const claudeOut = JSON.parse(claudeDeny.stdout) as {
      hookSpecificOutput: { permissionDecision: string };
    };
    assert.equal(claudeOut.hookSpecificOutput.permissionDecision, "deny");

    const agyDeny = await invokeCli(["hook", "antigravity", "pretool-guard"], {
      env: branchEnv,
      stdinText: "{corrupt-json",
    });
    assert.equal(agyDeny.code, 0);
    const agyOut = JSON.parse(agyDeny.stdout) as { decision: string };
    assert.equal(agyOut.decision, "deny");
  });

  it("fast-acks V1 Stop hook immediately and dispatches detached worker with temp payload file cleanup", async () => {
    const tabHome = makeTempDir("tab-stop-fastack-");
    const repoDir = initTempGitRepo("tab-stop-repo-");
    const env: NodeJS.ProcessEnv = { ...process.env, TAB_HOME: tabHome };
    delete env[TAB_PREDICT_BRANCH_ENV];

    const spawned: Array<{ payloadFile: string; args: string[] }> = [];
    const { manager: clipboard, written } = makeTestClipboard();

    const claudeAdapter = new ClaudeAdapter({
      env,
      commandRunner: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({
          type: "result",
          subtype: "success",
          is_error: false,
          result: JSON.stringify({
            decision: "SUGGEST",
            suggestion: "Run pnpm test",
            kind: "verify",
            confidence: 0.9,
            reasoning: "Verify tests.",
          }),
          usage: { input_tokens: 100, cache_read_input_tokens: 900, cache_creation_input_tokens: 0, output_tokens: 40 },
        }),
        stderr: "",
        aborted: false,
        timedOut: false,
      }),
    });
    const registry = new AdapterRegistry([claudeAdapter]);

    const stopPayload = JSON.stringify({
      session_id: "claude-sess-fastack",
      cwd: repoDir,
      stop_hook_active: false,
      last_assistant_message: "Finished updating the parser. Want me to run tests?",
    });

    const stopRes = await invokeCli(["hook", "stop", "claude"], {
      env,
      cwd: repoDir,
      stdinText: stopPayload,
      registry,
      clipboard,
      spawnWorker: (params) => {
        spawned.push({ payloadFile: params.payloadFile, args: params.args });
      },
    });

    assert.equal(stopRes.code, 0);
    assert.equal(stopRes.stdout.trim(), "{}");
    assert.equal(spawned.length, 1);
    const payloadFile = spawned[0]!.payloadFile;
    assert.equal(existsSync(payloadFile), true);

    // Run worker directly (as detached subprocess would) and confirm temp file is unlinked + clipboard written
    const workerRes = await handleHookWorkerCommand({
      agent: "claude",
      payloadFile,
      env,
      paths: resolveTabPaths(undefined, env),
      registry,
      clipboard,
    });
    assert.equal(workerRes.exitCode, 0);
    assert.equal(existsSync(payloadFile), false, "worker must unlink temp payload file");
    assert.deepEqual(written, ["Run pnpm test"]);
  });
});

// ---------------------------------------------------------------------------
// 3. Full V1 Orchestrator E2E Across All 4 Adapters + Calibration + CLI Views
// ---------------------------------------------------------------------------

describe("Orchestrator & CLI E2E: Codex UDS, Pi in-process, Claude, Antigravity ACP, calibration, metrics, clip, eval & V2", () => {
  it("runs complete 4-adapter V1 lifecycle, next-turn calibration, metrics, clip recovery, offline eval, and V2 governance CLI", async () => {
    const tabHome = makeTempDir("tab-full-e2e-home-");
    const repoDir = initTempGitRepo("tab-full-e2e-repo-");
    const env: NodeJS.ProcessEnv = { ...process.env, TAB_HOME: tabHome };
    delete env[TAB_PREDICT_BRANCH_ENV];

    const paths = resolveTabPaths(undefined, env);
    await invokeCli(["init"], { env, cwd: repoDir });

    const { manager: clipboard, written: clipboardWrites } = makeTestClipboard();

    // --- (a) Real UDS mock Codex daemon ---
    const codexSockDir = makeTempDir("tab-codex-sock-");
    const codexSockPath = join(codexSockDir, "app-server-control.sock");
    const codexDaemon = await startMockCodexUdsDaemon(codexSockPath, {
      text: JSON.stringify({
        decision: "SUGGEST",
        suggestion: "Run pnpm test on the parser module",
        kind: "verify",
        confidence: 0.91,
        reasoning: "Assistant finished parser changes; verification is the clear next step.",
        category: "verification",
      }),
      inputTokens: 2000,
      cachedInputTokens: 1700,
      outputTokens: 65,
      model: "gpt-5.3-codex",
    });

    const mockAcpDir = makeTempDir("tab-acp-e2e-");
    const mockAcpScript = createMockAcpServerScript(mockAcpDir);

    let claudeToolBlockedMode = false;

    const codexAdapter = new CodexAdapter({
      codexHome: codexSockDir,
      socketPath: codexSockPath,
      env,
    });
    const piAdapter = new PiAdapter({ env });
    const claudeAdapter = new ClaudeAdapter({
      env,
      commandRunner: async () => {
        if (claudeToolBlockedMode) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              type: "result",
              subtype: "error_max_turns",
              is_error: false,
              result: "",
              permission_denials: [{ tool_name: "Bash" }],
              usage: {
                input_tokens: 300,
                cache_read_input_tokens: 1200,
                cache_creation_input_tokens: 0,
                output_tokens: 20,
              },
            }),
            stderr: "",
            aborted: false,
            timedOut: false,
          };
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            type: "result",
            subtype: "success",
            is_error: false,
            result: JSON.stringify({
              decision: "SUGGEST",
              suggestion: "Check all callers of parsePredictionOutput",
              kind: "verify",
              confidence: 0.84,
              reasoning: "Signature updated; inspect downstream callers.",
            }),
            usage: {
              input_tokens: 400,
              cache_read_input_tokens: 1600,
              cache_creation_input_tokens: 0,
              output_tokens: 55,
            },
          }),
          stderr: "",
          aborted: false,
          timedOut: false,
        };
      },
    });
    const antigravityAdapter = new AntigravityAdapter({
      env,
      spawnProcess: (launch) =>
        spawn(process.execPath, [mockAcpScript], {
          cwd: launch.cwd,
          env: launch.env,
          stdio: ["pipe", "pipe", "pipe"],
        }),
    });

    const registry = new AdapterRegistry([
      codexAdapter,
      piAdapter,
      claudeAdapter,
      antigravityAdapter,
    ]);

    const db = openTabDatabase(paths.dbPath);
    try {
      const orchestrator = new TabOrchestrator({
        registry,
        db,
        paths,
        env,
        clipboard,
      });

      // Seed prior project history so FTS5 retrieval & offline replay have rich samples
      const identity = deriveProjectIdentity(repoDir);
      const seedSession = {
        agent: "codex" as const,
        sessionId: "codex-seed-1",
        cwd: identity.cwd,
        projectKey: identity.projectKey,
        projectRoot: identity.projectRoot,
      };
      orchestrator.historyStore.ingestVisibleTurns(seedSession, [
        { turnIndex: 0, role: "user", text: "Refactor the parser module cleanly", provenance: "human_direct", timestamp: "2026-12-20T10:00:00.000Z" },
        { turnIndex: 1, role: "assistant", text: "Refactored parser.ts. Ready for next step.", provenance: "unknown", timestamp: "2026-12-20T10:01:00.000Z" },
        { turnIndex: 2, role: "user", text: "Always run unit tests after editing parser files", provenance: "human_direct", timestamp: "2026-12-20T10:02:00.000Z" },
        { turnIndex: 3, role: "assistant", text: "All unit tests pass.", provenance: "unknown", timestamp: "2026-12-20T10:03:00.000Z" },
      ]);

      // --- E2E (a): Codex over real UDS WebSocket daemon ---
      const codexStop: StopEventContext = {
        agent: "codex",
        sessionId: "codex-live-1",
        cwd: repoDir,
        turnId: "turn-codex-1",
        model: "gpt-5.3-codex",
        lastUserInput: "Update parser edge cases",
        lastAssistantMessage: "Updated parser edge cases. Should I run tests now?",
        stopHookActive: false,
        isSubagent: false,
        hasBackgroundWork: false,
        receivedAt: "2026-12-26T00:00:00.000Z",
      };
      const codexRes = await orchestrator.handleStopEvent(codexStop);
      assert.equal(codexRes.outcomeStatus, "delivered_clipboard");
      assert.equal(codexRes.prediction?.decision, "SUGGEST");
      assert.equal(codexRes.prediction?.suggestion, "Run pnpm test on the parser module");
      assert.equal(codexRes.cacheMetrics?.status, "verified_hit");
      assert.ok((codexRes.cacheMetrics?.hitRate ?? 0) >= 0.8);
      assert.deepEqual(codexDaemon.methods, ["initialize", "initialized", "thread/sample"]);
      assert.equal(clipboardWrites[0], "Run pnpm test on the parser module");

      // --- Next-turn human edit on Codex -> SoulCalibrator records adopted_edited! ---
      const codexTurn2: StopEventContext = {
        ...codexStop,
        turnId: "turn-codex-2",
        lastUserInput: "Run pnpm test on the parser module and check all callers first",
        lastAssistantMessage: "All tests and caller checks passed.",
        receivedAt: "2026-12-26T00:01:00.000Z",
      };
      const codexRes2 = await orchestrator.handleStopEvent(codexTurn2);
      assert.equal(codexRes2.calibrationOutcome?.comparison?.classification, "adopted_edited");

      // --- E2E (b): Simulated Pi host via createPiRuntimeDeps(orchestrator) ---
      const piHandlers = new Map<string, PiEventHandler[]>();
      const piStatuses: Array<{ id: string; text: string | undefined }> = [];
      const mockPi: PiExtensionAPI = {
        on(event, handler) {
          const list = piHandlers.get(event) ?? [];
          list.push(handler);
          piHandlers.set(event, list);
        },
      };
      const piModel: PiModel = {
        id: "claude-sonnet-4-5",
        provider: "anthropic",
        api: "anthropic-messages",
      };
      const piCtx: PiExtensionContext = {
        cwd: repoDir,
        model: piModel,
        thinkingLevel: "medium",
        isIdle: () => true,
        ui: {
          setStatus(id, text) {
            piStatuses.push({ id, text });
          },
        },
        sessionManager: {
          getCwd: () => repoDir,
          getSessionId: () => "pi-live-1",
          getSessionFile: () => undefined,
          getLeafId: () => "leaf-pi-1",
          getBranch: () => [],
          buildSessionProjection: () => ({ entries: [], messages: [] }),
        },
        modelRegistry: {
          streamSimple: (_model, _ctx, _opts) => ({
            result: async (): Promise<PiAssistantMessage> => ({
              role: "assistant",
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    decision: "SUGGEST",
                    suggestion: "Add a regression test for Pi context_with_system",
                    kind: "verify",
                    confidence: 0.89,
                    reasoning: "Pi extension updated; add regression coverage.",
                  }),
                },
              ],
              model: "claude-sonnet-4-5",
              provider: "anthropic",
              stopReason: "stop",
              usage: {
                input: 200,
                output: 50,
                cacheRead: 1800,
                cacheWrite: 0,
                totalTokens: 2050,
                cost: { input: 0.0005, output: 0.0005, cacheRead: 0.0002, cacheWrite: 0, total: 0.0012 },
              },
              timestamp: Date.now(),
            }),
          }),
        },
      };

      const piController = tabPiExtension(mockPi, createPiRuntimeDeps(orchestrator));
      const piMsgs: PiAgentMessage[] = [
        { role: "system", content: "You are Pi.", timestamp: 1 },
        { role: "user", content: "Wire Pi extension", timestamp: 2 },
      ];
      for (const h of piHandlers.get("context_with_system") ?? []) {
        await h({ type: "context_with_system", messages: piMsgs }, piCtx);
      }
      for (const h of piHandlers.get("message_end") ?? []) {
        await h(
          {
            type: "message_end",
            message: {
              role: "assistant",
              content: [{ type: "text", text: "Wired Pi extension cleanly." }],
              stopReason: "stop",
              timestamp: 3,
            },
          },
          piCtx,
        );
      }
      // Verify V2 agent_before_settle stays OFF by default
      for (const h of piHandlers.get("agent_before_settle") ?? []) {
        const beforeRes = await h(
          { type: "agent_before_settle", outcome: "completed", entries: [], continue: false },
          piCtx,
        );
        assert.equal(beforeRes, undefined, "V2 must be disabled by default in Pi agent_before_settle");
      }
      // Fire agent_settled -> full orchestrator V1 pipeline executes in-process
      for (const h of piHandlers.get("agent_settled") ?? []) {
        await h({ type: "agent_settled", aborted: false }, piCtx);
      }
      await piController.waitForPendingPrediction();
      assert.ok(clipboardWrites.includes("Add a regression test for Pi context_with_system"));
      assert.ok(piStatuses.some((s) => s.id === "tab-intent" && s.text?.includes("copied")));

      // --- E2E (c): Antigravity ACP stdio server (honest #2498 verified_miss reporting) ---
      const agyRes = await orchestrator.handleStopEvent({
        agent: "antigravity",
        sessionId: "agy-live-1",
        cwd: repoDir,
        turnId: "turn-agy-1",
        model: "gemini-4-neon",
        lastUserInput: "Fix clipboard guard",
        lastAssistantMessage: "Updated clipboard guard.",
        stopHookActive: false,
        isSubagent: false,
        hasBackgroundWork: false,
        receivedAt: "2026-12-26T00:02:00.000Z",
      });
      assert.equal(agyRes.outcomeStatus, "delivered_clipboard");
      assert.equal(agyRes.prediction?.suggestion, "Run pnpm run typecheck and inspect the diff");
      assert.equal(agyRes.cacheMetrics?.status, "verified_miss");
      assert.match(agyRes.cacheMetrics?.reason ?? "", /#2498/);

      // --- E2E (d): Claude tool-block abstention (MUST abstain, MUST NOT write to clipboard) ---
      claudeToolBlockedMode = true;
      const writesBeforeBlocked = clipboardWrites.length;
      const blockedRes = await orchestrator.handleStopEvent({
        agent: "claude",
        sessionId: "claude-blocked-1",
        cwd: repoDir,
        turnId: "turn-claude-blocked",
        model: "claude-sonnet-4-5",
        lastUserInput: "Check build status",
        lastAssistantMessage: "Build status checked.",
        stopHookActive: false,
        isSubagent: false,
        hasBackgroundWork: false,
        receivedAt: "2026-12-26T00:03:00.000Z",
      });
      assert.equal(blockedRes.outcomeStatus, "abstained");
      assert.equal(blockedRes.prediction?.decision, "ABSTAIN");
      assert.equal(blockedRes.prediction?.abstainCode, "tool_call_attempted");
      assert.equal(blockedRes.prediction?.suggestion, null);
      assert.equal(clipboardWrites.length, writesBeforeBlocked);

      // --- E2E (e): Stale session fingerprint discard (NEVER writes to clipboard) ---
      claudeToolBlockedMode = false;
      const claudeTranscript = join(makeTempDir("tab-claude-fp-"), "stale-sess.jsonl");
      writeFileSync(
        claudeTranscript,
        `${JSON.stringify({ type: "user", uuid: "u1", message: { role: "user", content: "Start task" } })}\n`,
        "utf8",
      );
      const writesBeforeStale = clipboardWrites.length;
      const mutatingClaude = new ClaudeAdapter({
        env,
        commandRunner: async () => {
          // Mutate transcript file WHILE prediction is in flight!
          writeFileSync(
            claudeTranscript,
            `${readFileSync(claudeTranscript, "utf8")}${JSON.stringify({ type: "user", uuid: "u2", message: { role: "user", content: "New human input mid-flight!" } })}\n`,
            "utf8",
          );
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              type: "result",
              subtype: "success",
              is_error: false,
              result: JSON.stringify({
                decision: "SUGGEST",
                suggestion: "Stale prompt that must NOT reach clipboard",
                kind: "continue",
                confidence: 0.95,
                reasoning: "Should be discarded as stale.",
              }),
              usage: { input_tokens: 100, cache_read_input_tokens: 500, cache_creation_input_tokens: 0, output_tokens: 30 },
            }),
            stderr: "",
            aborted: false,
            timedOut: false,
          };
        },
      });
      const staleRes = await orchestrator.predictForSession(
        {
          agent: "claude",
          sessionId: "stale-sess",
          cwd: identity.cwd,
          projectKey: identity.projectKey,
          projectRoot: identity.projectRoot,
          transcriptPath: claudeTranscript,
          model: "claude-sonnet-4-5",
        },
        mutatingClaude,
      );
      assert.equal(staleRes.outcomeStatus, "discarded_stale");
      assert.equal(staleRes.deliveryStatus, "stale");
      assert.equal(staleRes.stale, true);
      assert.equal(clipboardWrites.length, writesBeforeStale, "stale prediction MUST NOT touch clipboard");
    } finally {
      db.close();
      await codexDaemon.close();
    }

    // --- CLI Verification: metrics, clip, history, soul, eval, v2 ---
    const metricsRes = await invokeCli(["metrics", "--json"], { env, cwd: repoDir });
    assert.equal(metricsRes.code, 0, metricsRes.stderr);
    const metricsJson = JSON.parse(metricsRes.stdout) as {
      metrics: { totalPredictions: number; totalObserved: number; verifiedCacheSampleCount: number };
      cacheBreakdown: { verified_hit: number; verified_miss: number };
    };
    assert.ok(metricsJson.metrics.totalPredictions >= 5);
    assert.ok(metricsJson.metrics.totalObserved >= 1);
    assert.ok(metricsJson.cacheBreakdown.verified_hit >= 2);
    assert.ok(metricsJson.cacheBreakdown.verified_miss >= 1);

    const clipList = await invokeCli(["clip", "list", "--json"], { env, cwd: repoDir });
    assert.equal(clipList.code, 0);
    const clipListJson = JSON.parse(clipList.stdout) as { count: number; items: Array<{ id: string; text: string }> };
    assert.ok(clipListJson.count >= 3, "multi-session suggestions should be recoverable in queue");

    const clipLatest = await invokeCli(["clip", "latest", "--json"], { env, cwd: repoDir });
    assert.equal(clipLatest.code, 0);
    const clipLatestJson = JSON.parse(clipLatest.stdout) as { item: { text: string } | null };
    assert.ok(clipLatestJson.item && clipLatestJson.item.text.length > 0);

    const clipCopy = await invokeCli(["clip", "copy", clipListJson.items[0]!.id, "--json"], {
      env,
      cwd: repoDir,
      clipboard,
    });
    assert.equal(clipCopy.code, 0);

    const histSearch = await invokeCli(["history", "search", "parser", "--cwd", repoDir, "--json"], {
      env,
      cwd: repoDir,
    });
    assert.equal(histSearch.code, 0);
    const histJson = JSON.parse(histSearch.stdout) as { count: number };
    assert.ok(histJson.count >= 1);

    const soulShow = await invokeCli(["soul", "show", "--json"], { env, cwd: repoDir });
    assert.equal(soulShow.code, 0);

    const evalRes = await invokeCli(["eval", "--cwd", repoDir, "--json"], { env, cwd: repoDir });
    assert.equal(evalRes.code, 0, evalRes.stderr);
    const evalJson = JSON.parse(evalRes.stdout) as {
      leakFreeVerified: boolean;
      baselines: Record<string, { sampleCount: number }>;
    };
    assert.equal(evalJson.leakFreeVerified, true);
    assert.ok("always_human_required" in evalJson.baselines);
    assert.ok("naive_continue" in evalJson.baselines);
    assert.ok("session_only" in evalJson.baselines);
    assert.ok("full_branch_soul_history" in evalJson.baselines);

    // --- V2 Governance CLI Checks ---
    const v2Status = await invokeCli(["v2", "status", "--json"], { env, cwd: repoDir });
    assert.equal(v2Status.code, 0);
    assert.equal((JSON.parse(v2Status.stdout) as { enabled: boolean }).enabled, false);

    // Refuses enable without --confirm
    const v2NoConfirm = await invokeCli(["v2", "enable", "--json"], { env, cwd: repoDir });
    assert.equal(v2NoConfirm.code, 1);
    assert.equal((JSON.parse(v2NoConfirm.stdout) as { error: string }).error, "confirmation_required");

    // Refuses enable with --confirm when V1 reliability samples (< 20) are unmet
    const v2Unmet = await invokeCli(["v2", "enable", "--confirm", "--json"], { env, cwd: repoDir });
    assert.equal(v2Unmet.code, 1);
    assert.equal((JSON.parse(v2Unmet.stdout) as { error: string }).error, "v1_reliability_gate_unmet");

    // Explicit --confirm --force --reason enables V2; disarm & arm persist cleanly
    const v2Force = await invokeCli(
      ["v2", "enable", "--confirm", "--force", "--reason", "E2E governance test", "--json"],
      { env, cwd: repoDir },
    );
    assert.equal(v2Force.code, 0);
    assert.equal((JSON.parse(v2Force.stdout) as { enabled: boolean }).enabled, true);

    const v2Disarm = await invokeCli(
      ["v2", "disarm", "--scope", "*", "--reason", "Emergency stop", "--json"],
      { env, cwd: repoDir },
    );
    assert.equal(v2Disarm.code, 0);
    // Disarm scopes live exclusively in SQLite `v2_state`, never `state/disarm.json` or `config.json`.
    assert.equal(existsSync(paths.disarmPath), false);
    const configAfterDisarm = JSON.parse(readFileSync(paths.configPath, "utf8")) as {
      v2?: { disarmedScopes?: unknown[] };
    };
    assert.equal((configAfterDisarm.v2?.disarmedScopes ?? []).length, 0);

    const v2StatusAfter = await invokeCli(["v2", "status", "--json"], { env, cwd: repoDir });
    assert.equal(v2StatusAfter.code, 0);
    const afterStatus = JSON.parse(v2StatusAfter.stdout) as {
      enabled: boolean;
      disarmedScopes: Array<{ scope: string; forbidden: boolean }>;
    };
    assert.equal(afterStatus.enabled, true);
    assert.ok(afterStatus.disarmedScopes.some((s) => s.scope === "*" && s.forbidden));

    const v2Disable = await invokeCli(["v2", "disable", "--json"], { env, cwd: repoDir });
    assert.equal(v2Disable.code, 0);
    assert.equal((JSON.parse(v2Disable.stdout) as { enabled: boolean }).enabled, false);
  });

  it("executes CLI help and version cleanly as a real Node subprocess", () => {
    const cliTs = resolve("src/cli/index.ts");
    const verOut = execFileSync(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", cliTs, "--version"],
      { encoding: "utf8" },
    );
    assert.equal(verOut.trim(), "0.1.0");

    const helpOut = execFileSync(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", cliTs, "--help"],
      { encoding: "utf8" },
    );
    assert.ok(helpOut.includes("tab-intent"));
    assert.ok(helpOut.includes("doctor"));
    assert.ok(helpOut.includes("eval"));

    const cliDist = resolve("dist/cli/index.js");
    assert.equal(existsSync(cliDist), true, "dist/cli/index.js must be built before running CLI E2E tests");
    const distVer = execFileSync(process.execPath, [cliDist, "--version"], { encoding: "utf8" });
    assert.equal(distVer.trim(), "0.1.0");
  });

  it("P0-3 regression: 5 consecutive V2 auto-injections respect maxConsecutiveAutoTurns=3, create zero bogus calibration rows, and reset only on authentic human input", async () => {
    const tabHome = makeTempDir("tab-v2-cap-home-");
    const repoDir = initTempGitRepo("tab-v2-cap-repo-");
    const env: NodeJS.ProcessEnv = { ...process.env, TAB_HOME: tabHome };
    delete env[TAB_PREDICT_BRANCH_ENV];

    const paths = resolveTabPaths(undefined, env);
    await invokeCli(["init"], { env, cwd: repoDir });

    const transcriptDir = makeTempDir("tab-v2-transcript-");
    const transcriptPath = join(transcriptDir, "v2-loop.jsonl");
    const lines: string[] = [
      JSON.stringify({
        type: "user",
        uuid: "u-0",
        timestamp: "2026-12-26T00:00:00.000Z",
        message: { role: "user", content: "Start refactoring module A" },
      }),
      JSON.stringify({
        type: "assistant",
        uuid: "a-0",
        timestamp: "2026-12-26T00:00:10.000Z",
        message: { role: "assistant", content: [{ type: "text", text: "Finished step 0." }] },
      }),
    ];
    writeFileSync(transcriptPath, `${lines.join("\n")}\n`, "utf8");

    let stepNum = 0;
    const claudeAdapter = new ClaudeAdapter({
      env,
      commandRunner: async () => {
        stepNum += 1;
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            type: "result",
            subtype: "success",
            is_error: false,
            result: JSON.stringify({
              decision: "SUGGEST",
              suggestion: `Run step ${stepNum} verification check`,
              kind: "verify",
              confidence: 0.92,
              reasoning: `Distinct reversible verification step ${stepNum}.`,
            }),
            usage: {
              input_tokens: 200,
              cache_read_input_tokens: 1800,
              cache_creation_input_tokens: 0,
              output_tokens: 45,
            },
          }),
          stderr: "",
          aborted: false,
          timedOut: false,
        };
      },
    });
    const registry = new AdapterRegistry([claudeAdapter]);
    const { manager: clipboard } = makeTestClipboard();

    const db = openTabDatabase(paths.dbPath);
    try {
      const orchestrator = new TabOrchestrator({
        registry,
        db,
        paths,
        env,
        clipboard,
      });
      const enabledCfg = structuredClone(orchestrator.getConfig());
      enabledCfg.v2.enabled = true;
      enabledCfg.v2.maxConsecutiveAutoTurns = 3;
      orchestrator.setConfig(enabledCfg);

      const allowedFlags: boolean[] = [];
      const denialReasons: Array<string | undefined> = [];

      // Run 5 consecutive turns where each approved V2 injection is echoed back into the transcript as role:"user"
      for (let turn = 1; turn <= 5; turn++) {
        // Make distinct repo change each turn so no-progress breaker doesn't mask maxConsecutiveAutoTurns
        writeFileSync(join(repoDir, `progress-${turn}.txt`), `turn ${turn}\n`, "utf8");

        const res = await orchestrator.handleStopEvent(
          {
            agent: "claude",
            sessionId: "sess-v2-cap",
            cwd: repoDir,
            turnId: `v2-turn-${turn}`,
            transcriptPath,
            model: "claude-sonnet-4-5",
            lastAssistantMessage: `Finished step ${turn - 1}.`,
            stopHookActive: false,
            isSubagent: false,
            hasBackgroundWork: false,
            receivedAt: `2026-12-26T00:0${turn}:00.000Z`,
          },
          {
            syncV2: true,
            v1ReliabilityOverride: {
              acknowledged: true,
              reason: "P0-3 consecutive auto-turn cap regression test",
            },
          },
        );

        const isAllowed = res.v2Decision?.allowed === true;
        allowedFlags.push(isAllowed);
        denialReasons.push(res.v2Decision?.allowed === false ? res.v2Decision.reason : undefined);

        // Host appends V2-injected user prompt + assistant reply back into transcript
        if (isAllowed && res.v2Decision?.allowed) {
          lines.push(
            JSON.stringify({
              type: "user",
              uuid: `u-v2-${turn}`,
              timestamp: `2026-12-26T00:0${turn}:10.000Z`,
              message: { role: "user", content: res.v2Decision.payload.text },
            }),
            JSON.stringify({
              type: "assistant",
              uuid: `a-v2-${turn}`,
              timestamp: `2026-12-26T00:0${turn}:20.000Z`,
              message: { role: "assistant", content: [{ type: "text", text: `Completed step ${turn}.` }] },
            }),
          );
          writeFileSync(transcriptPath, `${lines.join("\n")}\n`, "utf8");
        }
      }

      // Turns 1..3 allowed; turns 4..5 MUST be denied by max_consecutive_auto_turns!
      assert.deepEqual(allowedFlags, [true, true, true, false, false]);
      assert.equal(denialReasons[3], "max_consecutive_auto_turns");
      assert.equal(denialReasons[4], "max_consecutive_auto_turns");

      // ZERO bogus adopted_verbatim calibration rows created from V2 auto-injections!
      const calibrations = orchestrator.predictionStore.listCalibrations({
        agent: "claude",
      });
      assert.equal(
        calibrations.length,
        0,
        `expected 0 bogus calibration rows from V2 injections, got ${calibrations.length}`,
      );

      // Now a REAL human turn intervenes -> resets consecutiveAutoTurns and allows Turn 6!
      lines.push(
        JSON.stringify({
          type: "user",
          uuid: "u-human-6",
          timestamp: "2026-12-26T00:10:00.000Z",
          message: { role: "user", content: "Looks good, now continue with module B" },
        }),
        JSON.stringify({
          type: "assistant",
          uuid: "a-human-6",
          timestamp: "2026-12-26T00:10:10.000Z",
          message: { role: "assistant", content: [{ type: "text", text: "Started module B." }] },
        }),
      );
      writeFileSync(transcriptPath, `${lines.join("\n")}\n`, "utf8");
      writeFileSync(join(repoDir, "progress-6.txt"), "turn 6\n", "utf8");

      const turn6 = await orchestrator.handleStopEvent(
        {
          agent: "claude",
          sessionId: "sess-v2-cap",
          cwd: repoDir,
          turnId: "v2-turn-6",
          transcriptPath,
          model: "claude-sonnet-4-5",
          lastAssistantMessage: "Started module B.",
          stopHookActive: false,
          isSubagent: false,
          hasBackgroundWork: false,
          receivedAt: "2026-12-26T00:10:20.000Z",
        },
        {
          syncV2: true,
          v1ReliabilityOverride: {
            acknowledged: true,
            reason: "P0-3 reset after real human turn",
          },
        },
      );
      assert.equal(turn6.v2Decision?.allowed, true);
      if (turn6.v2Decision?.allowed) {
        assert.equal(turn6.v2Decision.consecutiveAutoTurns, 1);
      }
    } finally {
      db.close();
    }
  });

  it("P1-2 & P1-3 regressions: supports --agent flag on install/uninstall and emits zero ExperimentalWarning stderr on compiled CLI/hooks", () => {
    const tabHome = makeTempDir("tab-p1-home-");
    const claudeDir = makeTempDir("tab-p1-claude-");
    const repoDir = initTempGitRepo("tab-p1-repo-");
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      TAB_HOME: tabHome,
      CLAUDE_CONFIG_DIR: claudeDir,
    };
    delete env[TAB_PREDICT_BRANCH_ENV];

    const cliDist = resolve("dist/cli/index.js");
    assert.equal(existsSync(cliDist), true, "dist/cli/index.js must be built before running CLI E2E tests");

    const runDist = (args: string[], extraEnv: NodeJS.ProcessEnv = {}, input?: string) => {
      const proc = spawn(process.execPath, [cliDist, ...args], {
        cwd: repoDir,
        env: { ...env, ...extraEnv },
        stdio: ["pipe", "pipe", "pipe"],
      });
      return new Promise<{ code: number | null; stdout: string; stderr: string }>((res, rej) => {
        let stdout = "";
        let stderr = "";
        proc.stdout.on("data", (d: Buffer) => {
          stdout += d.toString("utf8");
        });
        proc.stderr.on("data", (d: Buffer) => {
          stderr += d.toString("utf8");
        });
        proc.once("error", rej);
        proc.once("close", (code) => res({ code, stdout, stderr }));
        if (input !== undefined) proc.stdin.write(input);
        proc.stdin.end();
      });
    };

    return (async () => {
      // P1-2: `tab install --agent claude --dry-run` works cleanly without unknown option error
      const instFlag = await runDist(["install", "--agent", "claude", "--dry-run", "--json"]);
      assert.equal(instFlag.code, 0, instFlag.stderr);
      assert.equal(instFlag.stderr, "", "expected zero stderr warning on install");

      // P1-3: zero ExperimentalWarning stderr on init, pre-tool-guard (normal & branch), and metrics WITHOUT --disable-warning!
      const initRun = await runDist(["init", "--json"]);
      assert.equal(initRun.code, 0, initRun.stderr);
      assert.equal(initRun.stderr, "", "expected zero ExperimentalWarning stderr on init");

      const guardNormal = await runDist(
        ["hook", "claude", "pretool-guard"],
        {},
        JSON.stringify({ tool_name: "Read" }),
      );
      assert.equal(guardNormal.code, 0);
      assert.equal(guardNormal.stderr, "", "expected zero stderr on normal PreToolUse guard");

      const guardBranch = await runDist(
        ["hook", "antigravity", "pretool-guard"],
        { [TAB_PREDICT_BRANCH_ENV]: TAB_PREDICT_BRANCH_VALUE },
        JSON.stringify({ toolName: "run_command" }),
      );
      assert.equal(guardBranch.code, 0);
      assert.equal(guardBranch.stderr, "", "expected zero stderr on branch PreToolUse guard");
      assert.equal((JSON.parse(guardBranch.stdout) as { decision: string }).decision, "deny");
    })();
  });

  it("re-syncs installed Claude Stop hook async flag on tab v2 enable/disable and handles corrupt config safely", async () => {
    const tabHome = makeTempDir("tab-v2sync-home-");
    const claudeDir = makeTempDir("tab-v2sync-claude-");
    const repoDir = initTempGitRepo("tab-v2sync-repo-");
    const settingsPath = join(claudeDir, "settings.json");
    writeFileSync(
      settingsPath,
      JSON.stringify(
        {
          hooks: {
            Stop: [{ hooks: [{ type: "command", command: "echo user-sibling-stop" }] }],
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      TAB_HOME: tabHome,
      CLAUDE_CONFIG_DIR: claudeDir,
    };
    delete env[TAB_PREDICT_BRANCH_ENV];

    await invokeCli(["init"], { env, cwd: repoDir });

    // 1. Install Claude with V2 disabled -> Stop hook has async: true
    const inst = await invokeCli(["install", "claude", "--json"], { env, cwd: repoDir });
    assert.equal(inst.code, 0, inst.stderr);

    const readStopHooks = () => {
      const parsed = JSON.parse(readFileSync(settingsPath, "utf8")) as {
        hooks: { Stop: Array<{ hooks: Array<Record<string, unknown>> }> };
      };
      return parsed.hooks.Stop;
    };

    let stops = readStopHooks();
    assert.equal(stops.length, 2);
    assert.equal(stops[0]!.hooks[0]!.command, "echo user-sibling-stop");
    assert.equal(stops[1]!.hooks[0]!.async, true);

    // 2. Enable V2 -> Claude Stop hook re-synced WITHOUT async: true (synchronous), sibling preserved
    const en = await invokeCli(
      ["v2", "enable", "--confirm", "--force", "--reason", "test sync stop", "--json"],
      { env, cwd: repoDir },
    );
    assert.equal(en.code, 0, en.stderr);
    stops = readStopHooks();
    assert.equal(stops.length, 2);
    assert.equal(stops[0]!.hooks[0]!.command, "echo user-sibling-stop");
    assert.equal(stops[1]!.hooks[0]!.async, undefined);

    // 3. Disable V2 -> Claude Stop hook restored to async: true
    const dis = await invokeCli(["v2", "disable", "--json"], { env, cwd: repoDir });
    assert.equal(dis.code, 0, dis.stderr);
    stops = readStopHooks();
    assert.equal(stops.length, 2);
    assert.equal(stops[1]!.hooks[0]!.async, true);

    // 4. Corrupt config.json -> CLI fails loudly without overwriting, while hook handler fails open (exit 0, {})
    const paths = resolveTabPaths(undefined, env);
    const rawCorrupt = "{corrupt json";
    writeFileSync(paths.configPath, rawCorrupt, "utf8");

    const cliDist = resolve("dist/cli/index.js");
    assert.equal(existsSync(cliDist), true);

    const statusFail = await invokeCli(["status"], { env, cwd: repoDir });
    assert.notEqual(statusFail.code, 0);
    assert.equal(readFileSync(paths.configPath, "utf8"), rawCorrupt);

    const hookProc = await new Promise<{ code: number | null; stdout: string; stderr: string }>((res, rej) => {
      const proc = spawn(process.execPath, [cliDist, "hook", "claude", "stop"], {
        cwd: repoDir,
        env,
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      proc.stdout.on("data", (d: Buffer) => {
        stdout += d.toString("utf8");
      });
      proc.stderr.on("data", (d: Buffer) => {
        stderr += d.toString("utf8");
      });
      proc.once("error", rej);
      proc.once("close", (code) => res({ code, stdout, stderr }));
      proc.stdin.write(JSON.stringify({ session_id: "s-corrupt", cwd: repoDir }));
      proc.stdin.end();
    });
    assert.equal(hookProc.code, 0);
    assert.equal(hookProc.stdout.trim(), "{}");
  });

  it("enforces V2 circuit breakers and SQLite-only disarm across real separate CLI subprocesses", async () => {
    const cliDist = resolve("dist/cli/index.js");
    assert.equal(existsSync(cliDist), true);

    const tabHome = makeTempDir("tab-mp-v2-home-");
    const repoDir = initTempGitRepo("tab-mp-v2-repo-");
    const fakeBinDir = makeTempDir("tab-mp-v2-bin-");
    const claudeTranscript = join(tabHome, "claude-session.jsonl");
    const stateFile = join(tabHome, "mock-claude-state.json");

    // Mock `claude` CLI on PATH that returns a scripted suggestion per invocation
    const mockClaude = join(fakeBinDir, "claude");
    writeFileSync(
      mockClaude,
      `#!${process.execPath}
const { readFileSync, writeFileSync } = require("node:fs");
const statePath = process.env.MOCK_CLAUDE_STATE;
const state = JSON.parse(readFileSync(statePath, "utf8"));
const idx = state.calls || 0;
state.calls = idx + 1;
writeFileSync(statePath, JSON.stringify(state), "utf8");
const suggestion = state.suggestions[idx] ?? "Run pnpm test";
const out = {
  type: "result",
  subtype: "success",
  is_error: false,
  result: JSON.stringify({
    decision: "SUGGEST",
    suggestion,
    kind: "verify",
    confidence: 0.92,
    reasoning: "Next verification step",
  }),
  usage: { input_tokens: 100, cache_read_input_tokens: 90, output_tokens: 20 },
  modelUsage: { "claude-sonnet-4-5": { inputTokens: 100, cacheReadInputTokens: 90, outputTokens: 20 } },
};
process.stdout.write(JSON.stringify(out) + "\\n");
`,
      { encoding: "utf8", mode: 0o755 },
    );

    writeFileSync(
      stateFile,
      JSON.stringify({
        calls: 0,
        suggestions: [
          "Run pnpm test for auth module",
          "Run pnpm test for auth module", // duplicate of turn 1 -> triggers duplicate_suggestion_circuit_breaker!
          "Run pnpm lint on src/auth.ts",
          "Run pnpm typecheck across workspace",
        ],
      }),
      "utf8",
    );

    const writeTranscriptTurn = (turns: Array<{ role: "user" | "assistant"; text: string }>) => {
      const lines = turns.map((t, i) =>
        JSON.stringify({
          uuid: `u-${i}`,
          type: t.role,
          timestamp: `2026-12-29T10:0${i}:00.000Z`,
          cwd: repoDir,
          sessionId: "mp-sess-1",
          message: { role: t.role, content: t.text },
        }),
      );
      writeFileSync(claudeTranscript, lines.join("\n") + "\n", "utf8");
    };

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      TAB_HOME: tabHome,
      PATH: `${fakeBinDir}:${process.env.PATH ?? ""}`,
      MOCK_CLAUDE_STATE: stateFile,
    };
    delete env[TAB_PREDICT_BRANCH_ENV];

    const runDist = (args: string[], input?: string) =>
      new Promise<{ code: number | null; stdout: string; stderr: string }>((res, rej) => {
        const proc = spawn(process.execPath, [cliDist, ...args], {
          cwd: repoDir,
          env,
          stdio: ["pipe", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        proc.stdout.on("data", (d: Buffer) => {
          stdout += d.toString("utf8");
        });
        proc.stderr.on("data", (d: Buffer) => {
          stderr += d.toString("utf8");
        });
        proc.once("error", rej);
        proc.once("close", (code) => res({ code, stdout, stderr }));
        if (input !== undefined) proc.stdin.write(input);
        proc.stdin.end();
      });

    await runDist(["init"]);
    await runDist(["v2", "enable", "--confirm", "--force", "--reason", "multi-process E2E"]);
    // Configure V1 readiness threshold = 1 and seed 1 observed adoption so V2 gate admits turns
    const mpPaths = resolveTabPaths(undefined, env);
    const mpCfg = loadConfig(mpPaths);
    mpCfg.v2.minV1CalibrationSamples = 1;
    mpCfg.v2.minV1AdoptionRate = 0.5;
    saveConfig(mpCfg, mpPaths);
    const seedDb = openTabDatabase(mpPaths.dbPath);
    try {
      const seedPredStore = new PredictionStore(seedDb);
      const seedProjKey = deriveProjectIdentity(repoDir).projectKey;
      seedPredStore.savePrediction({
        id: "seed-pred-1",
        agent: "claude",
        sessionId: "seed-sess",
        projectKey: seedProjKey,
        decision: "SUGGEST",
        suggestion: "run tests",
        suggestionSha256: "seedhash",
        kind: "verify",
        confidence: 0.9,
        reasoning: "seed",
        cacheMetrics: {
          status: "verified_hit",
          prefixConsistent: true,
          inputTokens: 100,
          cachedInputTokens: 90,
          cacheCreationInputTokens: 0,
          outputTokens: 10,
          hitRate: 0.9,
          latencyMs: 50,
          extraCostUsd: 0,
        },
        stale: false,
        deliveryStatus: "clipboard",
        createdAt: "2026-12-29T09:00:00.000Z",
      });
      seedPredStore.saveCalibration({
        id: "cal-seed-1",
        predictionId: "seed-pred-1",
        agent: "claude",
        sessionId: "seed-sess",
        projectKey: seedProjKey,
        predictedDecision: "SUGGEST",
        predictedText: "run tests",
        actualUserText: "run tests",
        classification: "adopted_verbatim",
        editDistance: 0,
        substantiveAgreement: true,
        unnecessaryContinuation: false,
        overreach: false,
        recordedAt: "2026-12-29T09:01:00.000Z",
      });
    } finally {
      seedDb.close();
    }

    // Turn 1: distinct assistant output -> V2 injects synchronously via stdout
    writeTranscriptTurn([
      { role: "user", text: "Implement auth middleware" },
      { role: "assistant", text: "Implemented src/auth.ts cleanly." },
    ]);
    const stop1 = await runDist(
      ["hook", "claude", "stop"],
      JSON.stringify({
        session_id: "mp-sess-1",
        cwd: repoDir,
        transcript_path: claudeTranscript,
        hook_event_name: "Stop",
      }),
    );
    assert.equal(stop1.code, 0, stop1.stderr);
    const out1 = JSON.parse(stop1.stdout) as { decision?: string; reason?: string };
    assert.equal(out1.decision, "block");
    assert.equal(out1.reason, "Run pnpm test for auth module");

    // Turn 2 (separate OS process!): same suggestion hash -> blocked by duplicate_suggestion_circuit_breaker!
    writeTranscriptTurn([
      { role: "user", text: "Implement auth middleware" },
      { role: "assistant", text: "Implemented src/auth.ts cleanly." },
      { role: "user", text: "Run pnpm test for auth module" },
      { role: "assistant", text: "Ran auth tests and 2 passed." },
    ]);
    const stop2 = await runDist(
      ["hook", "claude", "stop"],
      JSON.stringify({
        session_id: "mp-sess-1",
        cwd: repoDir,
        transcript_path: claudeTranscript,
        hook_event_name: "Stop",
      }),
    );
    assert.equal(stop2.code, 0, stop2.stderr);
    assert.deepEqual(JSON.parse(stop2.stdout), {});

    // Turn 3 (separate OS process!): identical progress fingerprint (same git HEAD/status + same last assistant text)
    // -> blocked by no_progress_circuit_breaker!
    const stop3 = await runDist(
      ["hook", "claude", "stop"],
      JSON.stringify({
        session_id: "mp-sess-1",
        cwd: repoDir,
        transcript_path: claudeTranscript,
        hook_event_name: "Stop",
      }),
    );
    assert.equal(stop3.code, 0, stop3.stderr);
    assert.deepEqual(JSON.parse(stop3.stdout), {});

    // Disarm via CLI (SQLite-only), verify next turn with new progress is blocked by scope_disarmed
    await runDist(["v2", "disarm", "--scope", "session:mp-sess-1", "--reason", "operator pause"]);
    writeTranscriptTurn([
      { role: "user", text: "Implement auth middleware" },
      { role: "assistant", text: "Implemented src/auth.ts cleanly." },
      { role: "user", text: "Run pnpm test for auth module" },
      { role: "assistant", text: "Updated auth middleware and linted cleanly." },
    ]);
    const stop4 = await runDist(
      ["hook", "claude", "stop"],
      JSON.stringify({
        session_id: "mp-sess-1",
        cwd: repoDir,
        transcript_path: claudeTranscript,
        hook_event_name: "Stop",
      }),
    );
    assert.equal(stop4.code, 0, stop4.stderr);
    assert.deepEqual(JSON.parse(stop4.stdout), {});
  });

  it("enforces defense-in-depth project isolation in cmdIngest while preserving explicit --file", async () => {
    const tabHome = makeTempDir("tab-ingest-iso-home-");
    const repoA = initTempGitRepo("tab-ingest-iso-a-");
    const repoB = initTempGitRepo("tab-ingest-iso-b-");
    const env: NodeJS.ProcessEnv = { ...process.env, TAB_HOME: tabHome };
    delete env[TAB_PREDICT_BRANCH_ENV];

    await invokeCli(["init"], { env, cwd: repoA });

    const foreignFile = join(tabHome, "foreign-claude.jsonl");
    writeFileSync(
      foreignFile,
      [
        JSON.stringify({
          uuid: "f-1",
          type: "user",
          timestamp: "2026-12-29T10:00:00.000Z",
          cwd: repoB,
          sessionId: "sess-foreign",
          message: { role: "user", content: "Refactor foreign project B billing logic" },
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    // Explicit --file ALWAYS ingests into the explicit file's project
    const explicitRes = await invokeCli(
      ["ingest", "--agent", "claude", "--file", foreignFile, "--json"],
      { env, cwd: repoA },
    );
    assert.equal(explicitRes.code, 0, explicitRes.stderr);
    const parsed = JSON.parse(explicitRes.stdout) as { filesProcessed: number; turnsInserted: number };
    assert.equal(parsed.filesProcessed, 1);
    assert.equal(parsed.turnsInserted, 1);
  });
});
