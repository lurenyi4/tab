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
  TAB_PREDICT_BRANCH_ENV,
  TAB_PREDICT_BRANCH_VALUE,
  TabOrchestrator,
  computeWebSocketAccept,
  createDefaultAdapterRegistry,
  createDefaultConfig,
  createPiRuntimeDeps,
  deriveProjectIdentity,
  handleHookWorkerCommand,
  handleStopHookCommand,
  loadConfig,
  openTabDatabase,
  parseClaudeTranscript,
  PredictionStore,
  resolveTabPaths,
  runCli,
  saveConfig,
  tabPiExtension,
  V2GovernanceGate,
  type AgentAdapter,
  type ClipboardRuntimeDeps,
  type PiAgentMessage,
  type PiAssistantMessage,
  type PiEventHandler,
  type PiExtensionAPI,
  type PiExtensionContext,
  type PiModel,
  type StopEventContext,
  type TabDatabase,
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
    manager: new ClipboardManager({ deps, config: { mode: "always", allowRemoteSsh: false, osc52: false } }),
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
      verifyToolConstraint: () => ({ enforced: true }),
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
    const codexSockPath =
      process.platform === "win32"
        ? join("\\\\?\\pipe", `tab-codex-sock-${Date.now()}`)
        : join(codexSockDir, "app-server-control.sock");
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
      verifyToolConstraint: () => ({ enforced: true }),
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
      verifyToolConstraint: () => ({ enforced: true }),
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
        verifyToolConstraint: () => ({ enforced: true }),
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
    // Single source of truth: SQLite v2_state only, never writes state/disarm.json sidecar
    assert.equal(existsSync(join(paths.stateDir, "disarm.json")), false);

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
    assert.ok(existsSync(cliDist), `Expected compiled CLI at ${cliDist} — run npm run build first`);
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
      verifyToolConstraint: () => ({ enforced: true }),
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
    assert.ok(existsSync(cliDist), `Expected compiled CLI at ${cliDist} — run npm run build first`);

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

  it("V2 Stop hook sync/async re-sync, SQLite-only disarm/arm, and corrupt config.json fail-open hook safety (multi-process CLI E2E)", async () => {
    const tabHome = makeTempDir("tab-v2-e2e-home-");
    const claudeDir = makeTempDir("tab-v2-e2e-claude-");
    const repoDir = initTempGitRepo("tab-v2-e2e-repo-");
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      TAB_HOME: tabHome,
      CLAUDE_CONFIG_DIR: claudeDir,
    };
    delete env[TAB_PREDICT_BRANCH_ENV];

    const cliDist = resolve("dist/cli/index.js");
    assert.ok(existsSync(cliDist), `Expected compiled CLI at ${cliDist} — run npm run build first`);

    const runDist = (args: string[], input?: string) => {
      const proc = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", cliDist, ...args], {
        cwd: repoDir,
        env,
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

    // Pre-populate a sibling Stop hook in Claude settings.json
    const claudeSettingsPath = join(claudeDir, "settings.json");
    writeFileSync(
      claudeSettingsPath,
      JSON.stringify(
        {
          hooks: {
            Stop: [{ hooks: [{ type: "command", command: "echo sibling-stop-hook" }] }],
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    // 1. `tab init` + `tab install claude` with default v2.enabled=false -> Stop hook has async: true
    assert.equal((await runDist(["init", "--json"])).code, 0);
    assert.equal((await runDist(["install", "claude", "--json"])).code, 0);

    const readStopHooks = () => {
      const parsed = JSON.parse(readFileSync(claudeSettingsPath, "utf8")) as {
        hooks: { Stop: Array<{ hooks: Array<{ command: string; async?: boolean }> }> };
      };
      return parsed.hooks.Stop.flatMap((g) => g.hooks);
    };

    let stopHooks = readStopHooks();
    assert.ok(stopHooks.some((h) => h.command === "echo sibling-stop-hook"), "Sibling hook must be preserved");
    const installedTabStop = stopHooks.find((h) => h.command.includes("hook claude stop"));
    assert.ok(installedTabStop);
    assert.equal(installedTabStop.async, true, "V1 default install must keep Claude Stop hook async: true");

    // 2. `tab v2 enable --confirm --force --reason ...` re-syncs Claude Stop hook to synchronous (no async: true)
    const enableRes = await runDist([
      "v2",
      "enable",
      "--confirm",
      "--force",
      "--reason",
      "E2E V2 sync Stop hook test",
      "--json",
    ]);
    assert.equal(enableRes.code, 0, enableRes.stderr);
    stopHooks = readStopHooks();
    assert.ok(stopHooks.some((h) => h.command === "echo sibling-stop-hook"), "Sibling hook preserved after v2 enable");
    const syncedTabStop = stopHooks.find((h) => h.command.includes("hook claude stop"));
    assert.ok(syncedTabStop);
    assert.equal(syncedTabStop.async, undefined, "v2 enable must rewrite Claude Stop hook without async: true");

    // 3. `tab v2 disarm` & `tab v2 arm` write ONLY to SQLite v2_state (no state/disarm.json, no config.json mutation)
    const configPath = join(tabHome, "config.json");
    const configBeforeDisarm = readFileSync(configPath, "utf8");
    const disarmRes = await runDist(["v2", "disarm", repoDir, "--reason", "pause project", "--json"]);
    assert.equal(disarmRes.code, 0, disarmRes.stderr);
    assert.equal(existsSync(join(tabHome, "state", "disarm.json")), false, "state/disarm.json must not be created");
    assert.equal(readFileSync(configPath, "utf8"), configBeforeDisarm, "config.json must not be mutated by disarm");

    const armRes = await runDist(["v2", "arm", repoDir, "--json"]);
    assert.equal(armRes.code, 0, armRes.stderr);
    assert.equal(readFileSync(configPath, "utf8"), configBeforeDisarm, "config.json must not be mutated by arm");

    // 4. `tab v2 disable` re-syncs Claude Stop hook back to async: true
    const disableRes = await runDist(["v2", "disable", "--json"]);
    assert.equal(disableRes.code, 0, disableRes.stderr);
    stopHooks = readStopHooks();
    assert.ok(stopHooks.some((h) => h.command === "echo sibling-stop-hook"), "Sibling hook preserved after v2 disable");
    const revertedTabStop = stopHooks.find((h) => h.command.includes("hook claude stop"));
    assert.ok(revertedTabStop);
    assert.equal(revertedTabStop.async, true, "v2 disable must restore Claude Stop hook async: true");

    // 5. Corrupt config.json -> compiled `hook claude stop` fails open (exit 0, `{}` stdout, no config overwrite)
    const corruptJson = '{"v2": {"enabled": true, BROKEN';
    writeFileSync(configPath, corruptJson, "utf8");
    const hookRes = await runDist(
      ["hook", "claude", "stop"],
      JSON.stringify({
        session_id: "sess-corrupt",
        cwd: repoDir,
        last_assistant_message: "Done.",
      }),
    );
    assert.equal(hookRes.code, 0, "Hook must fail open with exit 0 on corrupt config.json");
    assert.equal(hookRes.stdout.trim(), "{}", "Hook must emit {} on corrupt config.json");
    assert.equal(readFileSync(configPath, "utf8"), corruptJson, "Hook must never overwrite corrupt config.json");
  });

  it("Cross-process SQLite V2 circuit breakers, session_leases superseding, native-fork compact budget, and cmdIngest project isolation", async () => {
    const tabHome = makeTempDir("tab-multi-home-");
    const repoDir = initTempGitRepo("tab-multi-repo-");
    const foreignRepoDir = initTempGitRepo("tab-multi-foreign-");
    const env: NodeJS.ProcessEnv = { ...process.env, TAB_HOME: tabHome };
    const paths = resolveTabPaths(tabHome);

    const cfg = createDefaultConfig();
    cfg.v2.enabled = true;
    cfg.v2.maxConsecutiveAutoTurns = 3;
    cfg.clipboard.mode = "off";
    saveConfig(cfg, paths);

    const transcriptPath = join(tabHome, "sess-cb.jsonl");
    const longAssistantReply = `${"Verbose step output ".repeat(500)} FINAL_CHECK: Ready for next step?`;
    writeFileSync(
      transcriptPath,
      [
        JSON.stringify({
          type: "user",
          uuid: "u-0",
          timestamp: "2026-12-27T00:00:00.000Z",
          message: { role: "user", content: "Run module A verification" },
        }),
        JSON.stringify({
          type: "assistant",
          uuid: "a-0",
          timestamp: "2026-12-27T00:00:05.000Z",
          message: { role: "assistant", content: [{ type: "text", text: longAssistantReply }] },
        }),
    ].join("\n") + "\n",
      "utf8",
    );

    const capturedPrompts: string[] = [];
    let suggestionText = "Run pnpm test for module A";

    const makeFreshOrchestrator = (db: TabDatabase, delayMs = 0) => {
      const mockAdapter: AgentAdapter = {
        id: "claude",
        capabilities: {
          agent: "claude",
          displayName: "Claude Mock",
          supportsNativeFork: true,
          supportsStandaloneBranchPrediction: true,
          supportsToolBlockingWithPrefixIntact: true,
          exposesCacheTokenMetrics: true,
          supportsStopHook: true,
          supportsAsyncStopHook: true,
          supportsV2ContinuationInject: true,
          knownCaveats: [],
        },
        detect: async () => ({ agent: "claude", installed: true, hookFiles: [], binaryFound: true }),
        doctor: async () => ({
          agent: "claude",
          capabilities: mockAdapter.capabilities,
          installStatus: { agent: "claude", installed: true, hookFiles: [], binaryFound: true },
          checks: [],
          overall: "ready",
        }),
        planInstall: async () => ({ agent: "claude", changes: [] }),
        install: async () => ({ agent: "claude", changes: [] }),
        planUninstall: async () => ({ agent: "claude", changes: [] }),
        uninstall: async () => ({ agent: "claude", changes: [] }),
        parseStopEvent: () => null,
        parseTranscript: async (p) => parseClaudeTranscript(p),
        snapshotSessionFingerprint: async () => "fp-stable",
        runBranchPrediction: async (req) => {
          capturedPrompts.push(req.prompt);
          if (delayMs > 0) {
            await new Promise((r) => setTimeout(r, delayMs));
          }
          return {
            rawText: JSON.stringify({
              decision: "SUGGEST",
              suggestion: suggestionText,
              kind: "verify",
              confidence: 0.92,
              reasoning: "Verify module A.",
            }),
            toolCallBlocked: false,
            stale: false,
            model: "claude-sonnet-4-5",
            cacheMetrics: {
              status: "verified_hit",
              cachedInputTokens: 4000,
              cacheCreationInputTokens: 0,
              inputTokens: 500,
              outputTokens: 30,
              hitRate: 0.88,
              prefixConsistent: true,
              latencyMs: 80,
              extraCostUsd: 0,
            },
          };
        },
      };
      const registry = new AdapterRegistry();
      registry.register(mockAdapter);
      return new TabOrchestrator({
        db,
        registry,
        config: cfg,
        paths,
        env,
        clipboard: new ClipboardManager({ config: { mode: "off" }, db }),
      });
    };

    // 1. Turn 1 in Process/Instance A -> allowed + verify compact native-fork dialogue budget
    const db1 = openTabDatabase(paths.dbPath);
    try {
      const orch1 = makeFreshOrchestrator(db1);
      const t1 = await orch1.handleStopEvent(
        {
          agent: "claude",
          sessionId: "sess-cb",
          cwd: repoDir,
          turnId: "turn-1",
          transcriptPath,
          model: "claude-sonnet-4-5",
          lastAssistantMessage: longAssistantReply,
          stopHookActive: false,
          isSubagent: false,
          hasBackgroundWork: false,
          receivedAt: "2026-12-27T00:01:00.000Z",
        },
        {
          syncV2: true,
          v1ReliabilityOverride: { acknowledged: true, reason: "test" },
        },
      );
      assert.equal(t1.v2Decision?.allowed, true);
      // Native-fork prompt must enforce compact dialogue budget (much smaller than raw 10k-char assistant reply)
      assert.ok(capturedPrompts[0] && capturedPrompts[0].length < 8000);
    } finally {
      db1.close();
    }

    // 2. Turn 2 in FRESH Process/Instance B with SAME suggestion & progress -> duplicate_suggestion_circuit_breaker
    writeFileSync(join(repoDir, "step2.txt"), "progress\n", "utf8");
    const db2 = openTabDatabase(paths.dbPath);
    try {
      const orch2 = makeFreshOrchestrator(db2);
      const t2 = await orch2.handleStopEvent(
        {
          agent: "claude",
          sessionId: "sess-cb",
          cwd: repoDir,
          turnId: "turn-2",
          transcriptPath,
          model: "claude-sonnet-4-5",
          lastAssistantMessage: "Done.",
          stopHookActive: false,
          isSubagent: false,
          hasBackgroundWork: false,
          receivedAt: "2026-12-27T00:02:00.000Z",
        },
        {
          syncV2: true,
          v1ReliabilityOverride: { acknowledged: true, reason: "test" },
        },
      );
      assert.equal(t2.v2Decision?.allowed, false);
      if (t2.v2Decision && !t2.v2Decision.allowed) {
        assert.equal(t2.v2Decision.reason, "duplicate_suggestion_circuit_breaker");
      }
    } finally {
      db2.close();
    }

    // 3. Turn 3 in FRESH Process/Instance C with NEW suggestion but SAME workspace progress -> no_progress_circuit_breaker
    suggestionText = "Run pnpm run typecheck now";
    const db3 = openTabDatabase(paths.dbPath);
    try {
      const orch3 = makeFreshOrchestrator(db3);
      // First allow one turn with current progress fingerprint
      const t3a = await orch3.handleStopEvent(
        {
          agent: "claude",
          sessionId: "sess-cb",
          cwd: repoDir,
          turnId: "turn-3a",
          transcriptPath,
          model: "claude-sonnet-4-5",
          lastAssistantMessage: "Done 3a.",
          stopHookActive: false,
          isSubagent: false,
          hasBackgroundWork: false,
          receivedAt: "2026-12-27T00:03:00.000Z",
        },
        {
          syncV2: true,
          v1ReliabilityOverride: { acknowledged: true, reason: "test" },
        },
      );
      assert.equal(t3a.v2Decision?.allowed, true);
    } finally {
      db3.close();
    }

    suggestionText = "Inspect lint warnings";
    const db4 = openTabDatabase(paths.dbPath);
    try {
      const orch4 = makeFreshOrchestrator(db4);
      const t3b = await orch4.handleStopEvent(
        {
          agent: "claude",
          sessionId: "sess-cb",
          cwd: repoDir,
          turnId: "turn-3b",
          transcriptPath,
          model: "claude-sonnet-4-5",
          lastAssistantMessage: "Done 3b.",
          stopHookActive: false,
          isSubagent: false,
          hasBackgroundWork: false,
          receivedAt: "2026-12-27T00:04:00.000Z",
        },
        {
          syncV2: true,
          v1ReliabilityOverride: { acknowledged: true, reason: "test" },
        },
      );
      assert.equal(t3b.v2Decision?.allowed, false);
      if (t3b.v2Decision && !t3b.v2Decision.allowed) {
        assert.equal(t3b.v2Decision.reason, "no_progress_circuit_breaker");
      }
    } finally {
      db4.close();
    }

    // 4. Overlapping worker SQLite session_leases superseding: slow older worker is superseded by newer worker
    const dbSlow = openTabDatabase(paths.dbPath);
    const dbFast = openTabDatabase(paths.dbPath);
    try {
      const orchSlow = makeFreshOrchestrator(dbSlow, 80);
      const orchFast = makeFreshOrchestrator(dbFast, 0);

      const slowPromise = orchSlow.handleStopEvent({
        agent: "claude",
        sessionId: "sess-overlap",
        cwd: repoDir,
        turnId: "overlap-1",
        transcriptPath,
        model: "claude-sonnet-4-5",
        lastAssistantMessage: "Turn 1",
        stopHookActive: false,
        isSubagent: false,
        hasBackgroundWork: false,
        receivedAt: "2026-12-27T00:05:00.000Z",
      });
      await new Promise((r) => setTimeout(r, 15));
      const fastRes = await orchFast.handleStopEvent({
        agent: "claude",
        sessionId: "sess-overlap",
        cwd: repoDir,
        turnId: "overlap-2",
        transcriptPath,
        model: "claude-sonnet-4-5",
        lastAssistantMessage: "Turn 2",
        stopHookActive: false,
        isSubagent: false,
        hasBackgroundWork: false,
        receivedAt: "2026-12-27T00:05:01.000Z",
      });
      const slowRes = await slowPromise;

      assert.equal(fastRes.stale, false);
      assert.equal(slowRes.outcomeStatus, "discarded_stale");
      assert.equal(slowRes.stale, true);
    } finally {
      dbSlow.close();
      dbFast.close();
    }

    // 5. `tab ingest --file` explicit file import still works even for a foreign-project transcript
    const foreignTranscript = join(tabHome, "foreign-explicit.jsonl");
    writeFileSync(
      foreignTranscript,
      [
        JSON.stringify({
          type: "user",
          uuid: "fu-1",
          cwd: foreignRepoDir,
          timestamp: "2026-12-27T01:00:00.000Z",
          message: { role: "user", content: "Explicitly ingested foreign prompt for testing" },
        }),
      ].join("\n") + "\n",
      "utf8",
    );
    const cliDist = resolve("dist/cli/index.js");
    const ingestProc = spawn(
      process.execPath,
      [
        "--disable-warning=ExperimentalWarning",
        cliDist,
        "ingest",
        "--agent",
        "claude",
        "--file",
        foreignTranscript,
        "--json",
      ],
      { cwd: repoDir, env, stdio: ["pipe", "pipe", "pipe"] },
    );
    const ingestOut = await new Promise<{ code: number | null; stdout: string; stderr: string }>((res, rej) => {
      let stdout = "";
      let stderr = "";
      ingestProc.stdout.on("data", (d: Buffer) => {
        stdout += d.toString("utf8");
      });
      ingestProc.stderr.on("data", (d: Buffer) => {
        stderr += d.toString("utf8");
      });
      ingestProc.once("error", rej);
      ingestProc.once("close", (code) => res({ code, stdout, stderr }));
    });
    assert.equal(ingestOut.code, 0, ingestOut.stderr);
    const ingestJson = JSON.parse(ingestOut.stdout) as { filesProcessed: number; turnsInserted: number };
    assert.equal(ingestJson.filesProcessed, 1);
    assert.equal(ingestJson.turnsInserted, 1);
  });

  it("P0/P1/P2 CLI E2E: multi-turn detached tab hook worker V1 clipboard delivery (Turns 1-3), fail-closed pre-tool-guard, cmdIngest missing-cwd skip, and v2 enable --force override", async () => {
    const tabHome = makeTempDir("tab-v1-multiturn-home-");
    const repoDir = initTempGitRepo("tab-v1-multiturn-repo-");
    const fakeBinDir = makeTempDir("tab-fake-bin-");
    const clipLogPath = join(tabHome, "clipboard-writes.log");
    const turnCounterPath = join(tabHome, "turn-counter.txt");
    writeFileSync(turnCounterPath, "0", "utf8");

    // Fake `claude` CLI emitting a fresh SUGGEST JSON per turn (and reporting >= 2.1.295 for --version)
    const fakeClaudeScript = [
        "#!/usr/bin/env node",
        'import { readFileSync, writeFileSync } from "node:fs";',
        'if (process.argv.includes("--version")) {',
        '  process.stdout.write("2.1.295 (Claude Code)\\n");',
        "  process.exit(0);",
        "}",
        `const counterPath = ${JSON.stringify(turnCounterPath)};`,
        'const n = Number(readFileSync(counterPath, "utf8").trim()) + 1;',
        'writeFileSync(counterPath, String(n), "utf8");',
        "process.stdout.write(JSON.stringify({",
        '  type: "result",',
        '  subtype: "success",',
        "  is_error: false,",
        "  result: JSON.stringify({",
        '    decision: "SUGGEST",',
        '    suggestion: `Run multi-turn verification step ${n}`,',
        '    kind: "verify",',
        "    confidence: 0.91,",
        '    reasoning: `Turn ${n} deterministic prediction`,',
        "  }),",
        "  usage: { input_tokens: 100, cache_read_input_tokens: 900, cache_creation_input_tokens: 0, output_tokens: 25 },",
        "}));",
    ].join("\n") + "\n";
    if (process.platform === "win32") {
      // Node resolves extensionless commands via PATHEXT on Windows:
      // provide claude.mjs plus a claude.cmd shim (shebang scripts are not executable)
      writeFileSync(join(fakeBinDir, "claude.mjs"), fakeClaudeScript, "utf8");
      writeFileSync(
        join(fakeBinDir, "claude.cmd"),
        "@echo off\r\nnode \"%~dp0claude.mjs\" %*\r\n",
        "utf8",
      );
    } else {
      const fakeClaudePath = join(fakeBinDir, "claude");
      writeFileSync(fakeClaudePath, fakeClaudeScript, { mode: 0o755 });
    }

    // Fake clipboard binary (`pbcopy` + `osascript` on macOS, `xclip` on Linux) that records stdin to clipLogPath and exits 0 cleanly
    if (process.platform === "darwin") {
      const macChangeCountPath = join(tabHome, "mac-change-count.txt");
      writeFileSync(macChangeCountPath, "10\n", "utf8");
      const fakePbcopy = join(fakeBinDir, "pbcopy");
      writeFileSync(
        fakePbcopy,
        [
          "#!/bin/sh",
          `cat >> ${JSON.stringify(clipLogPath)}`,
          `printf '\\n' >> ${JSON.stringify(clipLogPath)}`,
          `count=$(cat ${JSON.stringify(macChangeCountPath)} 2>/dev/null || echo 10)`,
          `printf '%s\\n' "$((count + 1))" > ${JSON.stringify(macChangeCountPath)}`,
          "exit 0",
          "",
        ].join("\n"),
        { mode: 0o755 },
      );
      const fakeOsascript = join(fakeBinDir, "osascript");
      writeFileSync(
        fakeOsascript,
        `#!/bin/sh\ncat ${JSON.stringify(macChangeCountPath)}\nexit 0\n`,
        { mode: 0o755 },
      );
    } else if (process.platform !== "win32") {
      const fakeClipBin = join(fakeBinDir, "xclip");
      writeFileSync(
        fakeClipBin,
        `#!/bin/sh\ncat >> ${JSON.stringify(clipLogPath)}\nprintf '\\n' >> ${JSON.stringify(clipLogPath)}\nexit 0\n`,
        { mode: 0o755 },
      );
    }

    const pathSep = process.platform === "win32" ? ";" : ":";
    const env: NodeJS.ProcessEnv = {};
    let basePath = "";
    for (const [k, v] of Object.entries(process.env)) {
      if (k.toLowerCase() === "path") {
        if (v) basePath = v;
        continue;
      }
      env[k] = v;
    }
    const fakeClaudeConfigDir = makeTempDir("tab-v1-multiturn-claude-cfg-");
    writeFileSync(
      join(fakeClaudeConfigDir, "settings.json"),
      JSON.stringify(
        {
          hooks: {
            PreToolUse: [
              {
                matcher: "",
                hooks: [
                  {
                    type: "command",
                    command: "tab hook claude pretool-guard",
                    onFailure: "block",
                  },
                ],
              },
            ],
          },
        },
        null,
        2,
      ),
      "utf8",
    );
    env.TAB_HOME = tabHome;
    env.CLAUDE_CONFIG_DIR = fakeClaudeConfigDir;
    env.DISPLAY = ":0";
    env.PATH = basePath ? `${fakeBinDir}${pathSep}${basePath}` : fakeBinDir;
    delete env[TAB_PREDICT_BRANCH_ENV];
    delete env.SSH_CONNECTION;
    delete env.SSH_CLIENT;
    delete env.SSH_TTY;
    delete env.WAYLAND_DISPLAY;

    await invokeCli(["init"], { env, cwd: repoDir });
    const paths = resolveTabPaths(undefined, env);
    // Use mode="always" so fake short-lived xclip doesn't need to stay resident as a daemon
    const cfg = loadConfig(paths);
    cfg.clipboard.mode = "always";
    saveConfig(cfg, paths);

    const cliDist = resolve("dist/cli/index.js");
    const runDist = (args: string[], extraEnv?: NodeJS.ProcessEnv) =>
      new Promise<{ code: number | null; stdout: string; stderr: string }>((res, rej) => {
        const child = spawn(
          process.execPath,
          ["--disable-warning=ExperimentalWarning", cliDist, ...args],
          { cwd: repoDir, env: { ...env, ...extraEnv }, stdio: ["pipe", "pipe", "pipe"] },
        );
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (d: Buffer) => {
          stdout += d.toString("utf8");
        });
        child.stderr.on("data", (d: Buffer) => {
          stderr += d.toString("utf8");
        });
        child.once("error", rej);
        child.once("close", (code) => res({ code, stdout, stderr }));
      });

    // 1. Multi-turn detached `tab hook worker` (Turn 1 -> Turn 2 -> Turn 3)
    const sequences: number[] = [];
    for (let turn = 1; turn <= 3; turn++) {
      const payloadFile = join(paths.locksDir, `worker-turn-${turn}.json`);
      writeFileSync(
        payloadFile,
        JSON.stringify({
          hook_event_name: "Stop",
          session_id: "sess-v1-multi",
          cwd: repoDir,
          stop_hook_active: false,
          last_assistant_message: `Completed step ${turn}.`,
        }),
        "utf8",
      );
      const out = await runDist(["hook", "worker", "claude", "--payload-file", payloadFile]);
      assert.equal(out.code, 0, out.stderr);

      const dbCheck = openTabDatabase(paths.dbPath);
      try {
        const ownerRow = dbCheck.get<{ state_json: string }>(
          "SELECT state_json FROM clipboard_owner WHERE id = 1",
        );
        assert.ok(ownerRow, `Turn ${turn}: clipboard_owner must be persisted`);
        const parsedOwner = JSON.parse(ownerRow.state_json) as { predictionSequence: number | null };
        sequences.push(parsedOwner.predictionSequence ?? -1);
      } finally {
        dbCheck.close();
      }
    }

    assert.deepEqual(sequences, [1, 2, 3], "Detached hook workers must strictly advance predictionSequence 1 -> 2 -> 3");
    if (process.platform === "win32") {
      // Windows uses the real clipboard (powershell backend): verify the final delivery content
      const clipContent = execFileSync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", "[Console]::Out.Write((Get-Clipboard))"],
        { encoding: "utf8", env },
      ).replace(/\r?\n$/, "");
      assert.equal(clipContent, "Run multi-turn verification step 3");
    } else {
      const clipLines = readFileSync(clipLogPath, "utf8").trim().split("\n");
      assert.deepEqual(clipLines, [
        "Run multi-turn verification step 1",
        "Run multi-turn verification step 2",
        "Run multi-turn verification step 3",
      ]);
    }

    const dbVerify = openTabDatabase(paths.dbPath);
    try {
      const rows = dbVerify.all<{ delivery_status: string }>(
        "SELECT delivery_status FROM predictions WHERE session_id = 'sess-v1-multi' ORDER BY created_at ASC",
      );
      assert.equal(rows.length, 3);
      assert.deepEqual(
        rows.map((r) => r.delivery_status),
        ["clipboard", "clipboard", "clipboard"],
      );
    } finally {
      dbVerify.close();
    }

    // 2. Fail-closed `cmdHook` pre-tool-guard on invalid flags & unknown agent under TAB_PREDICT_BRANCH=1
    const badFlagAgy = await invokeCli(
      ["hook", "pre-tool-guard", "antigravity", "--bogus-flag"],
      { env: { ...env, TAB_PREDICT_BRANCH: "1" }, cwd: repoDir },
    );
    assert.equal(badFlagAgy.code, 0);
    assert.equal((JSON.parse(badFlagAgy.stdout) as { decision?: string }).decision, "deny");

    const badFlagClaude = await invokeCli(
      ["hook", "claude", "pretool-guard", "--unknown-flag"],
      { env: { ...env, TAB_PREDICT_BRANCH: "1" }, cwd: repoDir },
    );
    assert.equal(badFlagClaude.code, 0);
    assert.equal(
      (JSON.parse(badFlagClaude.stdout) as { hookSpecificOutput?: { permissionDecision?: string } })
        .hookSpecificOutput?.permissionDecision,
      "deny",
    );

    const unknownAgentGuard = await invokeCli(
      ["hook", "pre-tool-guard", "unknown-agent"],
      { env: { ...env, TAB_PREDICT_BRANCH: "1" }, cwd: repoDir },
    );
    assert.equal(unknownAgentGuard.code, 0);
    assert.equal((JSON.parse(unknownAgentGuard.stdout) as { decision?: string }).decision, "deny");

    // 3. `cmdIngest` skips discovered transcripts with missing `cwd` (fail closed)
    const fakeNoCwdFile = join(tabHome, "discovered-no-cwd.jsonl");
    writeFileSync(fakeNoCwdFile, "{}\n", "utf8");
    const baseClaude = new ClaudeAdapter({ env });
    const noCwdAdapter: AgentAdapter = Object.assign(Object.create(Object.getPrototypeOf(baseClaude)), baseClaude, {
      discoverTranscripts: async () => [fakeNoCwdFile],
      parseTranscript: async () => ({
        agent: "claude" as const,
        sessionId: "sess-no-cwd",
        turns: [{ turnIndex: 0, role: "user" as const, text: "Should not be ingested", provenance: "human_direct" as const }],
        lastAssistantReply: null,
        totalRecordsParsed: 1,
        compacted: false,
        warnings: [],
      }),
    });
    const ingestNoCwd = await invokeCli(["ingest", "--agent", "claude", "--json"], {
      env,
      cwd: repoDir,
      registry: new AdapterRegistry([noCwdAdapter]),
    });
    assert.equal(ingestNoCwd.code, 0, ingestNoCwd.stderr);
    const ingestNoCwdJson = JSON.parse(ingestNoCwd.stdout) as {
      filesProcessed: number;
      warnings: string[];
    };
    assert.equal(ingestNoCwdJson.filesProcessed, 0);
    assert.ok(ingestNoCwdJson.warnings.some((w) => w.includes("missing cwd")));

    // 4. `tab v2 enable --confirm --force --reason` persists v1ReliabilityOverride in config.json
    const forceEnable = await invokeCli(
      ["v2", "enable", "--confirm", "--force", "--reason", "pilot override", "--json"],
      { env, cwd: repoDir },
    );
    assert.equal(forceEnable.code, 0, forceEnable.stderr);
    const reloadedCfg = loadConfig(paths);
    assert.equal(reloadedCfg.v2.enabled, true);
    assert.deepEqual(reloadedCfg.v2.v1ReliabilityOverride, {
      acknowledged: true,
      reason: "pilot override",
    });
  });

  it("Pass 3 regression: Antigravity cmdIngest cwd resolution, Codex runtime V2 enforcement, v2 status/arm config unification, and dead disarmPath removal", async () => {
    const tabHome = makeTempDir("tab-p3-home-");
    const repoDir = initTempGitRepo("tab-p3-repo-");
    const foreignRepoDir = initTempGitRepo("tab-p3-foreign-");
    const agyDataDir = makeTempDir("tab-p3-agy-");
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      TAB_HOME: tabHome,
      ANTIGRAVITY_CLI_DATA_DIR: agyDataDir,
    };
    const paths = resolveTabPaths(undefined, env);

    // 0. Dead TabPaths.disarmPath is removed
    assert.equal("disarmPath" in paths, false, "TabPaths.disarmPath must be removed");

    // 1. Antigravity `cmdIngest` resolves `cwd` from `history.jsonl` (including `file://` URIs)
    const convCurrent = "agy-conv-current";
    const convForeign = "agy-conv-foreign";
    const convNoHistory = "agy-conv-no-history";
    const makeAgyTranscript = (convId: string, userText: string): string => {
      const logsDir = join(agyDataDir, "brain", convId, ".system_generated", "logs");
      mkdirSync(logsDir, { recursive: true });
      const filePath = join(logsDir, "transcript.jsonl");
      writeFileSync(
        filePath,
        [
          JSON.stringify({ type: "USER_INPUT", step_index: 1, content: userText, created_at: "2026-12-28T10:00:00.000Z" }),
          JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 2, content: "Completed step.", model: "gemini-2.5-pro", created_at: "2026-12-28T10:00:05.000Z" }),
        ].join("\n") + "\n",
        "utf8",
      );
      return filePath;
    };
    makeAgyTranscript(convCurrent, "Run the Antigravity ingest verification tests");
    makeAgyTranscript(convForeign, "Foreign Antigravity project turn");
    makeAgyTranscript(convNoHistory, "Unmapped Antigravity turn without history");

    writeFileSync(
      join(agyDataDir, "history.jsonl"),
      [
        JSON.stringify({
          display: "Run the Antigravity ingest verification tests",
          workspace: `file://${resolve(repoDir)}`,
          conversationId: convCurrent,
          timestamp: Date.now(),
        }),
        JSON.stringify({
          display: "Foreign Antigravity project turn",
          workspace: `file://${resolve(foreignRepoDir)}`,
          conversationId: convForeign,
          timestamp: Date.now(),
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    const agyAdapter = new AntigravityAdapter({ dataDir: agyDataDir, env });
    const parsedAgy = await agyAdapter.parseTranscript(
      join(agyDataDir, "brain", convCurrent, ".system_generated", "logs", "transcript.jsonl"),
    );
    assert.equal(parsedAgy.cwd, deriveProjectIdentity(repoDir).cwd);

    const agyIngestRes = await invokeCli(["ingest", "--agent", "antigravity", "--json"], {
      env,
      cwd: repoDir,
      registry: new AdapterRegistry([agyAdapter]),
    });
    assert.equal(agyIngestRes.code, 0, agyIngestRes.stderr);
    const agyIngestJson = JSON.parse(agyIngestRes.stdout) as {
      filesProcessed: number;
      turnsInserted: number;
      warnings: string[];
    };
    assert.equal(agyIngestJson.filesProcessed, 1, "Valid Antigravity transcript must be ingested");
    assert.equal(agyIngestJson.turnsInserted, 2);

    // 2. Codex runtime enforcement of `supportsV2ContinuationInject === false`
    const cfg = createDefaultConfig();
    cfg.v2.enabled = true;
    cfg.v2.v1ReliabilityOverride = { acknowledged: true, reason: "test override" };
    saveConfig(cfg, paths);

    let spawnedCount = 0;
    const baseCodex = new CodexAdapter({ env });
    const fakeCodex: AgentAdapter = Object.assign(
      Object.create(Object.getPrototypeOf(baseCodex)),
      baseCodex,
      {
        runBranchPrediction: async () => ({
          rawText: JSON.stringify({
            decision: "SUGGEST",
            suggestion: "Run the remaining unit tests",
            kind: "continue",
            confidence: 0.95,
            reasoning: "Tests are next",
          }),
          toolCallBlocked: false,
          stale: false,
          cacheMetrics: {
            status: "verified_hit" as const,
            prefixConsistent: true,
            inputTokens: 1000,
            cachedInputTokens: 900,
            cacheCreationInputTokens: 0,
            outputTokens: 40,
            hitRate: 0.9,
            latencyMs: 50,
            extraCostUsd: 0,
          },
        }),
      },
    );
    const codexRegistry = new AdapterRegistry([fakeCodex]);
    const codexStopPayload = JSON.stringify({
      session_id: "codex-v2-test-sess",
      cwd: repoDir,
      hook_event_name: "Stop",
      stop_hook_active: false,
      last_assistant_message: "Implemented changes.",
    });

    // 2a. Without --sync, `handleStopHookCommand` MUST stay async_worker even when config.v2.enabled === true
    const asyncDispatch = await handleStopHookCommand({
      agent: "codex",
      stdinText: codexStopPayload,
      env,
      paths,
      config: cfg,
      registry: codexRegistry,
      spawnWorker: () => {
        spawnedCount++;
      },
    });
    assert.equal(asyncDispatch.dispatchedMode, "async_worker");
    assert.equal(asyncDispatch.stdout, "{}");
    assert.equal(spawnedCount, 1);

    // 2b. Even with sync: true, TabOrchestrator & Codex MUST fall back to V1 queue/clipboard
    //     and NEVER emit {"decision":"block"} or record phantom v2_injected digests
    const dbCodex = openTabDatabase(paths.dbPath);
    try {
      const orch = new TabOrchestrator({
        registry: codexRegistry,
        db: dbCodex,
        config: cfg,
        paths,
        env,
        clipboard: new ClipboardManager({ config: { mode: "off" }, db: dbCodex }),
      });
      const syncDispatch = await handleStopHookCommand({
        agent: "codex",
        sync: true,
        stdinText: codexStopPayload,
        env,
        paths,
        config: cfg,
        registry: codexRegistry,
        orchestrator: orch,
      });
      assert.equal(syncDispatch.dispatchedMode, "sync");
      assert.equal(syncDispatch.stdout, "{}");
      assert.equal(syncDispatch.orchestratorResult?.stopHookDecision.mode, "v1_observe");
      assert.equal(syncDispatch.orchestratorResult?.v2Decision, null);
      assert.equal(syncDispatch.orchestratorResult?.deliveryStatus, "queue_only");
      assert.ok(syncDispatch.orchestratorResult?.queueItem);
      const v2Digests = dbCodex.all<{ kind: string }>(
        "SELECT kind FROM generated_digests WHERE kind = 'v2_injected'",
      );
      assert.equal(v2Digests.length, 0, "Codex must never record phantom v2_injected digests");
    } finally {
      dbCodex.close();
    }

    // 3. `tab v2 status` & `tab v2 arm` unify SQLite v2_state and `config.v2.disarmedScopes`
    const cfgWithDisarms = loadConfig(paths);
    cfgWithDisarms.v2.disarmedScopes = [
      {
        scope: "project:proj_cfg_1",
        forbidden: true,
        reason: "Pinned in config.json",
        createdAt: "2026-12-28T10:00:00.000Z",
      },
      {
        scope: "*",
        forbidden: true,
        reason: "Global config kill switch",
        createdAt: "2026-12-28T10:00:00.000Z",
      },
    ];
    saveConfig(cfgWithDisarms, paths);

    const disarmSqlite = await invokeCli(
      ["v2", "disarm", "--scope", "session:sess_sql_1", "--reason", "SQLite disarm", "--json"],
      { env, cwd: repoDir },
    );
    assert.equal(disarmSqlite.code, 0, disarmSqlite.stderr);

    // 3a. `tab v2 status` reports effective union + config-pinned breakdown
    const statusJsonRes = await invokeCli(["v2", "status", "--json"], { env, cwd: repoDir });
    assert.equal(statusJsonRes.code, 0, statusJsonRes.stderr);
    const statusPayload = JSON.parse(statusJsonRes.stdout) as {
      disarmedScopes: Array<{ scope: string }>;
      persistedDisarmedScopes: Array<{ scope: string }>;
      configDisarmedScopes: Array<{ scope: string }>;
    };
    assert.equal(statusPayload.disarmedScopes.length, 3);
    assert.equal(statusPayload.persistedDisarmedScopes.length, 1);
    assert.equal(statusPayload.configDisarmedScopes.length, 2);

    const statusHumanRes = await invokeCli(["v2", "status"], { env, cwd: repoDir });
    assert.equal(statusHumanRes.code, 0);
    assert.match(statusHumanRes.stdout, /Active disarm scopes: 3/);
    assert.match(statusHumanRes.stdout, /2 config-pinned in config\.json/);

    // 3b. `tab v2 arm --scope project:proj_cfg_1` removes project:proj_cfg_1 from config.json,
    //     but MUST report armed: false + stillDisarmedByConfig: true because "*" remains in config.json
    const armProjRes = await invokeCli(
      ["v2", "arm", "--scope", "project:proj_cfg_1", "--json"],
      { env, cwd: repoDir },
    );
    assert.equal(armProjRes.code, 0, armProjRes.stderr);
    const armProjJson = JSON.parse(armProjRes.stdout) as {
      armed: boolean;
      removedFromConfig: boolean;
      stillDisarmedByConfig?: boolean;
      blockingConfigScopes?: Array<{ scope: string }>;
    };
    assert.equal(armProjJson.armed, false);
    assert.equal(armProjJson.removedFromConfig, true);
    assert.equal(armProjJson.stillDisarmedByConfig, true);
    assert.ok(armProjJson.blockingConfigScopes?.some((s) => s.scope === "*"));

    // 3c. `tab v2 arm --scope "*"` clears "*" from config.json; isDisarmed() is now false for proj_cfg_1
    const armWildcardRes = await invokeCli(["v2", "arm", "--scope", "*", "--json"], {
      env,
      cwd: repoDir,
    });
    assert.equal(armWildcardRes.code, 0, armWildcardRes.stderr);
    const armWildcardJson = JSON.parse(armWildcardRes.stdout) as {
      armed: boolean;
      removedFromConfig: boolean;
    };
    assert.equal(armWildcardJson.armed, true);
    assert.equal(armWildcardJson.removedFromConfig, true);

    const dbGateCheck = openTabDatabase(paths.dbPath);
    try {
      const predStoreCheck = new PredictionStore(dbGateCheck);
      const gate = new V2GovernanceGate({
        persistence: {
          loadDisarmedScopes: () => predStoreCheck.listDisarmedScopes(),
        },
      });
      const reloadedAfterArm = loadConfig(paths);
      assert.equal(
        gate.isDisarmed(
          { agent: "claude", sessionId: "sess_other", projectKey: "proj_cfg_1" },
          reloadedAfterArm.v2.disarmedScopes,
        ).disarmed,
        false,
      );
    } finally {
      dbGateCheck.close();
    }

    // 3d. `tab v2 arm --all` clears both SQLite and config.v2.disarmedScopes
    const cfgAgain = loadConfig(paths);
    cfgAgain.v2.disarmedScopes = [
      { scope: "project:proj_cfg_2", forbidden: true, reason: "pin", createdAt: "2026-12-28T10:00:00.000Z" },
    ];
    saveConfig(cfgAgain, paths);

    const armAllRes = await invokeCli(["v2", "arm", "--all", "--json"], { env, cwd: repoDir });
    assert.equal(armAllRes.code, 0, armAllRes.stderr);
    const armAllJson = JSON.parse(armAllRes.stdout) as {
      armed: boolean;
      all: boolean;
      removedFromConfig: boolean;
    };
    assert.equal(armAllJson.armed, true);
    assert.equal(armAllJson.all, true);
    assert.equal(armAllJson.removedFromConfig, true);

    const statusEmptyRes = await invokeCli(["v2", "status", "--json"], { env, cwd: repoDir });
    const statusEmpty = JSON.parse(statusEmptyRes.stdout) as {
      disarmedScopes: unknown[];
      configDisarmedScopes: unknown[];
      persistedDisarmedScopes: unknown[];
    };
    assert.equal(statusEmpty.disarmedScopes.length, 0);
    assert.equal(statusEmpty.configDisarmedScopes.length, 0);
    assert.equal(statusEmpty.persistedDisarmedScopes.length, 0);
  });
});

// ---------------------------------------------------------------------------
// 7. CLI E2E: `tab clip` 8-Char Prefix Lookup & Alternate Suggestions
// ---------------------------------------------------------------------------

describe("CLI E2E: tab clip 8-char prefix ID lookup and alternate suggestions", () => {
  it("lists alternates, resolves 8-char prefixes and full UUIDs, handles ambiguity/not-found, and copies --alt <n>", async () => {
    const tabHome = makeTempDir("tab-clip-prefix-home-");
    const repoDir = initTempGitRepo("tab-clip-prefix-repo-");
    const env: NodeJS.ProcessEnv = { ...process.env, TAB_HOME: tabHome };
    const paths = resolveTabPaths(undefined, env);
    const identity = deriveProjectIdentity(repoDir);

    const initRes = await invokeCli(["init", "--json"], { env, cwd: repoDir });
    assert.equal(initRes.code, 0, initRes.stderr);

    const uuidWithAlts = "11223344-5566-4777-8888-999900001111";
    const uuidSharedA = "abcdef12-aaaa-4000-8000-000000000001";
    const uuidSharedB = "abcdef12-bbbb-4000-8000-000000000002";

    const db = openTabDatabase(paths.dbPath);
    try {
      const store = new PredictionStore(db);
      store.enqueueSuggestion({
        id: uuidSharedA,
        predictionId: "pred_shared_a",
        agent: "claude",
        sessionId: "sess_clip_1",
        projectKey: identity.projectKey,
        projectRoot: identity.projectRoot,
        text: "Check git status first",
        kind: "verify",
        confidence: 0.81,
        reasoning: "shared prefix A",
        cacheStatus: "verified_hit",
        clipboardStatus: "skipped_remote_ssh",
        consumed: false,
        createdAt: "2026-12-29T10:00:00.000Z",
      });
      store.enqueueSuggestion({
        id: uuidSharedB,
        predictionId: "pred_shared_b",
        agent: "codex",
        sessionId: "sess_clip_2",
        projectKey: identity.projectKey,
        projectRoot: identity.projectRoot,
        text: "Review the diff before committing",
        kind: "redirect",
        confidence: 0.83,
        reasoning: "shared prefix B",
        cacheStatus: "verified_hit",
        clipboardStatus: "skipped_remote_ssh",
        consumed: false,
        createdAt: "2026-12-29T10:01:00.000Z",
      });
      store.enqueueSuggestion({
        id: uuidWithAlts,
        predictionId: "pred_with_alts",
        agent: "claude",
        sessionId: "sess_clip_3",
        projectKey: identity.projectKey,
        projectRoot: identity.projectRoot,
        text: "Run pnpm test to verify the parser",
        alternates: [
          {
            text: "Inspect git diff src/cli/index.ts first",
            kind: "redirect",
            rationale: "User sometimes reviews diffs before running tests",
          },
          {
            text: "Run pnpm run typecheck && pnpm run build",
            kind: "verify",
            rationale: "Verify TypeScript build before tests",
          },
        ],
        kind: "verify",
        confidence: 0.92,
        reasoning: "Primary suggestion with two alternates",
        cacheStatus: "verified_hit",
        clipboardStatus: "skipped_remote_ssh",
        consumed: false,
        createdAt: "2026-12-29T10:02:00.000Z",
      });
    } finally {
      db.close();
    }

    // 1. Help documents `--alt`
    const rootHelp = await invokeCli(["--help"], { env, cwd: repoDir });
    assert.equal(rootHelp.code, 0);
    assert.ok(rootHelp.stdout.includes("--alt <n>"), "root --help should document --alt <n>");

    const clipHelp = await invokeCli(["clip", "--help"], { env, cwd: repoDir });
    assert.equal(clipHelp.code, 0);
    assert.ok(clipHelp.stdout.includes("--alt <n>"), "clip --help should document --alt <n>");

    // 2. `tab clip list` prints 8-char prefixes and clearly numbered alternates
    const listText = await invokeCli(["clip", "list"], { env, cwd: repoDir });
    assert.equal(listText.code, 0, listText.stderr);
    assert.ok(listText.stdout.includes("[11223344]"));
    assert.ok(listText.stdout.includes("Run pnpm test to verify the parser"));
    assert.ok(listText.stdout.includes("alt 1 (redirect): Inspect git diff src/cli/index.ts first"));
    assert.ok(listText.stdout.includes("alt 2 (verify): Run pnpm run typecheck && pnpm run build"));

    // 3. `tab clip copy <8-char-prefix>` copies primary suggestion
    const { manager: clipboard, written } = makeTestClipboard();
    const copyPrefix = await invokeCli(["clip", "copy", "11223344"], { env, cwd: repoDir, clipboard });
    assert.equal(copyPrefix.code, 0, copyPrefix.stderr);
    assert.ok(copyPrefix.stdout.includes("Copied suggestion [11223344]"));
    assert.equal(written.at(-1), "Run pnpm test to verify the parser");

    // 4. `tab clip copy <full-uuid>` copies primary suggestion
    const copyFull = await invokeCli(["clip", "copy", uuidSharedA, "--json"], { env, cwd: repoDir, clipboard });
    assert.equal(copyFull.code, 0, copyFull.stderr);
    const copyFullJson = JSON.parse(copyFull.stdout) as {
      copied: boolean;
      copiedText: string;
      altIndex: number | null;
    };
    assert.equal(copyFullJson.copied, true);
    assert.equal(copyFullJson.copiedText, "Check git status first");
    assert.equal(copyFullJson.altIndex, null);
    assert.equal(written.at(-1), "Check git status first");

    // 5. `tab clip copy <8-char-prefix> --alt 1` and `--alt 2` copy exact alternate suggestions
    const copyAlt1 = await invokeCli(["clip", "copy", "11223344", "--alt", "1"], {
      env,
      cwd: repoDir,
      clipboard,
    });
    assert.equal(copyAlt1.code, 0, copyAlt1.stderr);
    assert.ok(copyAlt1.stdout.includes("Copied suggestion [11223344] alt #1"));
    assert.equal(written.at(-1), "Inspect git diff src/cli/index.ts first");

    const copyAlt2JsonRes = await invokeCli(["clip", "copy", "11223344", "--alt", "2", "--json"], {
      env,
      cwd: repoDir,
      clipboard,
    });
    assert.equal(copyAlt2JsonRes.code, 0, copyAlt2JsonRes.stderr);
    const copyAlt2Json = JSON.parse(copyAlt2JsonRes.stdout) as {
      copied: boolean;
      copiedText: string;
      altIndex: number;
      selectedAlternate: { text: string; kind: string };
    };
    assert.equal(copyAlt2Json.copied, true);
    assert.equal(copyAlt2Json.altIndex, 2);
    assert.equal(copyAlt2Json.copiedText, "Run pnpm run typecheck && pnpm run build");
    assert.equal(copyAlt2Json.selectedAlternate.kind, "verify");
    assert.equal(written.at(-1), "Run pnpm run typecheck && pnpm run build");

    // 6. `tab clip copy --alt 1` (no ID) copies alternate #1 of latest suggestion
    const copyLatestAlt = await invokeCli(["clip", "copy", "--alt", "1"], { env, cwd: repoDir, clipboard });
    assert.equal(copyLatestAlt.code, 0, copyLatestAlt.stderr);
    assert.equal(written.at(-1), "Inspect git diff src/cli/index.ts first");

    // 7. `tab clip latest --alt 2` prints alternate #2
    const latestAlt2 = await invokeCli(["clip", "latest", "--alt", "2"], { env, cwd: repoDir });
    assert.equal(latestAlt2.code, 0, latestAlt2.stderr);
    assert.equal(latestAlt2.stdout.trim(), "Run pnpm run typecheck && pnpm run build");

    // 8. `tab clip osc52 <8-char-prefix> --alt 1` writes OSC 52 payload for alternate #1
    const oscWrites: string[] = [];
    const oscClipboard = new ClipboardManager({
      config: { mode: "guard", allowRemoteSsh: false, osc52: true },
      deps: {
        platform: "linux",
        env: { SSH_CONNECTION: "1 2 3 4" },
        hasCommand: () => false,
        runCommand: () => ({ ok: false, exitCode: 1, stdout: "" }),
        writeTty: (sequence: string) => {
          oscWrites.push(sequence);
          return true;
        },
      },
    });
    const oscRes = await invokeCli(["clip", "osc52", "11223344", "--alt", "1"], {
      env,
      cwd: repoDir,
      clipboard: oscClipboard,
    });
    assert.equal(oscRes.code, 0, oscRes.stderr);
    assert.equal(oscWrites.length, 1);
    const expectedB64 = Buffer.from("Inspect git diff src/cli/index.ts first", "utf8").toString("base64");
    assert.ok(oscWrites[0]!.includes(expectedB64), "OSC 52 output must encode selected alternate text");

    // 9. Ambiguous prefix returns exit code 1 with actionable error (text and JSON)
    const ambigText = await invokeCli(["clip", "copy", "abcdef12"], { env, cwd: repoDir, clipboard });
    assert.equal(ambigText.code, 1);
    assert.ok(ambigText.stderr.includes('Ambiguous suggestion prefix "abcdef12"'));
    assert.ok(ambigText.stderr.includes(uuidSharedA));
    assert.ok(ambigText.stderr.includes(uuidSharedB));
    assert.ok(ambigText.stderr.includes("longer ID prefix"));

    const ambigJsonRes = await invokeCli(["clip", "copy", "abcdef12", "--json"], {
      env,
      cwd: repoDir,
      clipboard,
    });
    assert.equal(ambigJsonRes.code, 1);
    const ambigJson = JSON.parse(ambigJsonRes.stdout) as {
      copied: boolean;
      reason: string;
      matches: Array<{ id: string }>;
    };
    assert.equal(ambigJson.copied, false);
    assert.equal(ambigJson.reason, "ambiguous_suggestion_id");
    assert.equal(ambigJson.matches.length, 2);

    // Disambiguating with a longer prefix succeeds
    const disambig = await invokeCli(["clip", "copy", "abcdef12-bbbb"], { env, cwd: repoDir, clipboard });
    assert.equal(disambig.code, 0, disambig.stderr);
    assert.equal(written.at(-1), "Review the diff before committing");

    // 10. Non-existent ID returns exit code 1 with clear error
    const missing = await invokeCli(["clip", "copy", "deadc0de"], { env, cwd: repoDir, clipboard });
    assert.equal(missing.code, 1);
    assert.ok(missing.stderr.includes('Suggestion "deadc0de" not found.'));

    // 11. Invalid or out-of-range `--alt` fails cleanly with actionable errors
    const altZero = await invokeCli(["clip", "copy", "11223344", "--alt", "0"], {
      env,
      cwd: repoDir,
      clipboard,
    });
    assert.equal(altZero.code, 1);
    assert.ok(altZero.stderr.includes('Invalid --alt value "0"'));

    const altNan = await invokeCli(["clip", "copy", "11223344", "--alt", "abc"], {
      env,
      cwd: repoDir,
      clipboard,
    });
    assert.equal(altNan.code, 1);
    assert.ok(altNan.stderr.includes('Invalid --alt value "abc"'));

    const altOutOfRange = await invokeCli(["clip", "copy", "11223344", "--alt", "5"], {
      env,
      cwd: repoDir,
      clipboard,
    });
    assert.equal(altOutOfRange.code, 1);
    assert.ok(altOutOfRange.stderr.includes("Alternate #5 not found"));
    assert.ok(altOutOfRange.stderr.includes("available: 1..2"));

    const altNone = await invokeCli(["clip", "copy", "abcdef12-aaaa", "--alt", "1"], {
      env,
      cwd: repoDir,
      clipboard,
    });
    assert.equal(altNone.code, 1);
    assert.ok(altNone.stderr.includes("has no alternate suggestions"));
  });
});

