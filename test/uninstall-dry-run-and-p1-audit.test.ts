import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import type { ChildProcess } from "node:child_process";
import {
  AdapterRegistry,
  AntigravityAdapter,
  buildClaudeForkArgs,
  ClaudeAdapter,
  CodexAdapter,
  createDefaultConfig,
  createLiveAdapterReplayRunner,
  createPiRuntimeDeps,
  HistoryStore,
  openTabDatabase,
  PiAdapter,
  PredictionStore,
  quotePowerShellArg,
  quoteShellArg,
  quoteWindowsCmdArg,
  resolveTabPaths,
  runCli,
  runLiveVerification,
  runOfflineReplay,
  SoulCalibrator,
  SoulStore,
  TabOrchestrator,
  type AgentAdapter,
  type BranchPredictionRequest,
  type BranchPredictionResponse,
  type ReplayTurnSample,
} from "../src/index.ts";
import tabPiExtension, {
  type PiAgentMessage,
  type PiExtensionAPI,
  type PiExtensionContext,
} from "../src/adapters/pi/extension.ts";

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function createFakeAcpChild(
  onMessage: (msg: Record<string, unknown>, send: (payload: Record<string, unknown>) => void) => void,
): ChildProcess {
  const proc = new EventEmitter() as unknown as ChildProcess;
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  (proc as unknown as Record<string, unknown>).stdin = stdin;
  (proc as unknown as Record<string, unknown>).stdout = stdout;
  (proc as unknown as Record<string, unknown>).stderr = stderr;
  (proc as unknown as Record<string, unknown>).pid = 99999;
  (proc as unknown as Record<string, unknown>).killed = false;
  (proc as unknown as Record<string, unknown>).kill = () => {
    (proc as unknown as Record<string, unknown>).killed = true;
    proc.emit("close", 0, null);
    return true;
  };

  let buf = "";
  const send = (payload: Record<string, unknown>): void => {
    stdout.write(`${JSON.stringify(payload)}\n`);
  };
  stdin.on("data", (chunk: Buffer) => {
    buf += chunk.toString("utf8");
    let nl = buf.indexOf("\n");
    while (nl !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) {
        onMessage(JSON.parse(line) as Record<string, unknown>, send);
      }
      nl = buf.indexOf("\n");
    }
  });

  return proc;
}

describe("P1 Data-Loss Bug (db6a4665): tab uninstall --dry-run leaves all 4 host hook files untouched", () => {
  it("reports planned removals for Codex, Pi, Claude, and Antigravity without mutating any file on disk", async () => {
    const dir = makeTempDir("tab-uninstall-dryrun-");
    try {
      const tabHome = join(dir, "tab-home");
      const codexHome = join(dir, "codex-home");
      const piAgentDir = join(dir, "pi-agent");
      const claudeCfg = join(dir, "claude-cfg");
      const geminiCfg = join(dir, "gemini-cfg");

      mkdirSync(codexHome, { recursive: true });
      mkdirSync(piAgentDir, { recursive: true });
      mkdirSync(claudeCfg, { recursive: true });
      mkdirSync(geminiCfg, { recursive: true });

      // Seed sibling user hooks/extensions in all 4 host config files before installing tab
      const codexHooksPath = join(codexHome, "hooks.json");
      writeFileSync(
        codexHooksPath,
        `${JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "echo user-codex-hook" }] }] } }, null, 2)}\n`,
      );
      const piSettingsPath = join(piAgentDir, "settings.json");
      writeFileSync(
        piSettingsPath,
        `${JSON.stringify({ extensions: ["user-custom-extension"] }, null, 2)}\n`,
      );
      const claudeSettingsPath = join(claudeCfg, "settings.json");
      writeFileSync(
        claudeSettingsPath,
        `${JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "echo user-claude-hook" }] }] } }, null, 2)}\n`,
      );
      const agyHooksPath = join(geminiCfg, "hooks.json");
      writeFileSync(
        agyHooksPath,
        `${JSON.stringify({ "user-sibling-hook": { enabled: true, Stop: [{ type: "command", command: "echo user-agy-hook" }] } }, null, 2)}\n`,
      );

      const env: NodeJS.ProcessEnv = {
        ...process.env,
        TAB_HOME: tabHome,
        CODEX_HOME: codexHome,
        PI_AGENT_DIR: piAgentDir,
        CLAUDE_CONFIG_DIR: claudeCfg,
        ANTIGRAVITY_CONFIG_DIR: geminiCfg,
      };

      // Install tab hooks/extensions across all 4 adapters
      const installCode = await runCli(["install", "all", "--scope", "user"], {
        env,
        cwd: dir,
        stdout: () => {},
        stderr: () => {},
      });
      assert.equal(installCode, 0);

      // Snapshot exact file contents on disk after install
      const files = [codexHooksPath, piSettingsPath, claudeSettingsPath, agyHooksPath];
      const beforeDryRun = new Map<string, string>();
      for (const f of files) {
        assert.equal(existsSync(f), true, `Expected installed file ${f}`);
        beforeDryRun.set(f, readFileSync(f, "utf8"));
      }

      // Run `tab uninstall all --dry-run --json`
      let dryOut = "";
      const dryCode = await runCli(["uninstall", "all", "--scope", "user", "--dry-run", "--json"], {
        env,
        cwd: dir,
        stdout: (c) => {
          dryOut += c;
        },
        stderr: () => {},
      });
      assert.equal(dryCode, 0);

      const parsedDry = JSON.parse(dryOut) as {
        mode: string;
        dryRun: boolean;
        plans: Array<{ agent: string; changes: Array<{ filePath: string; action: string; preview?: string }> }>;
      };
      assert.equal(parsedDry.mode, "uninstall");
      assert.equal(parsedDry.dryRun, true);
      assert.equal(parsedDry.plans.length, 4);

      for (const plan of parsedDry.plans) {
        assert.equal(plan.changes.length, 1);
        assert.equal(
          plan.changes[0]!.action,
          "update",
          `Expected dry-run uninstall plan for ${plan.agent} to report "update"`,
        );
        assert.ok(plan.changes[0]!.preview, `Expected preview for ${plan.agent}`);
      }

      // CRITICAL INVARIANT: every single file on disk MUST be byte-for-byte untouched!
      for (const f of files) {
        assert.equal(
          readFileSync(f, "utf8"),
          beforeDryRun.get(f),
          `--dry-run MUST NOT mutate ${f} on disk`,
        );
      }

      // Real uninstall (without --dry-run) actually removes tab entries while preserving siblings
      const realCode = await runCli(["uninstall", "all", "--scope", "user"], {
        env,
        cwd: dir,
        stdout: () => {},
        stderr: () => {},
      });
      assert.equal(realCode, 0);

      for (const f of files) {
        assert.notEqual(
          readFileSync(f, "utf8"),
          beforeDryRun.get(f),
          `Real uninstall must update ${f}`,
        );
      }
      assert.ok(readFileSync(codexHooksPath, "utf8").includes("user-codex-hook"));
      assert.ok(readFileSync(piSettingsPath, "utf8").includes("user-custom-extension"));
      assert.ok(readFileSync(claudeSettingsPath, "utf8").includes("user-claude-hook"));
      assert.ok(readFileSync(agyHooksPath, "utf8").includes("user-sibling-hook"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("planUninstall handles missing files and malformed JSON gracefully without throwing or mutating", async () => {
    const dir = makeTempDir("tab-plan-uninstall-edge-");
    try {
      const codexHome = join(dir, "codex");
      const piDir = join(dir, "pi");
      const claudeDir = join(dir, "claude");
      const agyDir = join(dir, "agy");
      mkdirSync(codexHome, { recursive: true });
      mkdirSync(piDir, { recursive: true });
      mkdirSync(claudeDir, { recursive: true });
      mkdirSync(agyDir, { recursive: true });

      const corrupt = "{ not valid json";
      writeFileSync(join(codexHome, "hooks.json"), corrupt);
      writeFileSync(join(piDir, "settings.json"), corrupt);
      writeFileSync(join(claudeDir, "settings.json"), corrupt);
      writeFileSync(join(agyDir, "hooks.json"), corrupt);

      const adapters: AgentAdapter[] = [
        new CodexAdapter({ codexHome, env: {} }),
        new PiAdapter({ piAgentDir: piDir, env: {} }),
        new ClaudeAdapter({ claudeConfigDir: claudeDir, env: {} }),
        new AntigravityAdapter({ geminiConfigDir: agyDir, env: {} }),
      ];

      for (const adapter of adapters) {
        const plan = await adapter.planUninstall({ scope: "user" });
        assert.equal(plan.changes[0]!.action, "unchanged");
        assert.ok(plan.warnings && plan.warnings.length > 0, `Expected warning for ${adapter.id}`);
      }

      // Files remain untouched
      assert.equal(readFileSync(join(codexHome, "hooks.json"), "utf8"), corrupt);
      assert.equal(readFileSync(join(piDir, "settings.json"), "utf8"), corrupt);
      assert.equal(readFileSync(join(claudeDir, "settings.json"), "utf8"), corrupt);
      assert.equal(readFileSync(join(agyDir, "hooks.json"), "utf8"), corrupt);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("P1.1: live-runner / tab verify standalone mode for synthetic sessionId", () => {
  it("omits --resume and --fork-session in buildClaudeForkArgs when standalone: true", () => {
    const baseReq: BranchPredictionRequest = {
      session: {
        agent: "claude",
        sessionId: "tab-verify-claude-1",
        cwd: "/tmp/proj",
        projectKey: "proj",
        projectRoot: "/tmp/proj",
      },
      prompt: "Predict next step",
      timeoutMs: 10_000,
    };

    const forkArgs = buildClaudeForkArgs(baseReq);
    assert.ok(forkArgs.includes("--resume"));
    assert.ok(forkArgs.includes("tab-verify-claude-1"));
    assert.ok(forkArgs.includes("--fork-session"));

    const standaloneArgs = buildClaudeForkArgs({ ...baseReq, standalone: true });
    assert.equal(standaloneArgs.includes("--resume"), false);
    assert.equal(standaloneArgs.includes("tab-verify-claude-1"), false);
    assert.equal(standaloneArgs.includes("--fork-session"), false);
    assert.ok(standaloneArgs.includes("-p"));
    assert.ok(standaloneArgs.includes("--no-session-persistence"));
    assert.ok(standaloneArgs.includes("--max-turns"));
    assert.equal(standaloneArgs[standaloneArgs.length - 1], "Predict next step");
  });

  it("uses ACP session/new instead of session/fork for Antigravity standalone mode", async () => {
    const methodsSeen: string[] = [];
    const cleanedSessions: string[] = [];

    const agyAdapter = new AntigravityAdapter({
      env: {},
      onCleanupFork: (sid) => {
        cleanedSessions.push(sid);
      },
      spawnProcess: () =>
        createFakeAcpChild((msg, send) => {
          const method = String(msg.method ?? "");
          methodsSeen.push(method);
          if (method === "initialize") {
            // Deliberately omit sessionCapabilities.fork to verify standalone does not require it
            send({ jsonrpc: "2.0", id: msg.id, result: { agentCapabilities: {} } });
          } else if (method === "session/new") {
            send({
              jsonrpc: "2.0",
              id: msg.id,
              result: { sessionId: "agy-standalone-ephemeral-1" },
            });
          } else if (method === "session/prompt") {
            send({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "agy-standalone-ephemeral-1",
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: {
                    type: "text",
                    text: JSON.stringify({
                      decision: "SUGGEST",
                      suggestion: "Run npm test",
                      kind: "verify",
                      confidence: 0.9,
                      reasoning: "Tests should be run.",
                    }),
                  },
                },
              },
            });
            send({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                stopReason: "end_turn",
                usage: { inputTokens: 100, outputTokens: 25, cachedReadTokens: 0 },
              },
            });
          } else if (method === "session/close") {
            send({ jsonrpc: "2.0", id: msg.id, result: {} });
          }
        }),
    });

    const res = await agyAdapter.runBranchPrediction({
      session: {
        agent: "antigravity",
        sessionId: "tab-verify-antigravity-synthetic",
        cwd: "/tmp/proj",
        projectKey: "proj",
        projectRoot: "/tmp/proj",
      },
      prompt: "Predict next step",
      timeoutMs: 5_000,
      standalone: true,
    });

    assert.ok(methodsSeen.includes("session/new"), "Standalone mode must use session/new");
    assert.equal(methodsSeen.includes("session/fork"), false, "Standalone mode must NOT call session/fork");
    assert.equal(res.error, undefined);
    assert.ok(res.rawText && res.rawText.includes("Run npm test"));
    assert.deepEqual(cleanedSessions, ["agy-standalone-ephemeral-1"]);
  });

  it("CodexAdapter returns honest codex_standalone_unsupported on standalone synthetic sessions", async () => {
    const codexAdapter = new CodexAdapter({ env: {} });
    const res = await codexAdapter.runBranchPrediction({
      session: {
        agent: "codex",
        sessionId: "tab-verify-codex-1",
        cwd: "/tmp/proj",
        projectKey: "proj",
        projectRoot: "/tmp/proj",
      },
      prompt: "Predict next step",
      timeoutMs: 5_000,
      standalone: true,
    });
    assert.equal(res.rawText, null);
    assert.equal(res.cacheMetrics.reason, "codex_standalone_unsupported");
  });

  it("passes standalone: true from both createLiveAdapterReplayRunner and runLiveVerification (Probes 1 & 3)", async () => {
    const standaloneFlags: Array<{ sessionId: string; standalone?: boolean }> = [];
    const mockAdapter: AgentAdapter = {
      id: "claude",
      capabilities: {
        agent: "claude",
        displayName: "Claude Code",
        supportsNativeFork: true,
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
      parseTranscript: async () => ({
        agent: "claude",
        sessionId: "s",
        turns: [],
        lastAssistantReply: null,
        totalRecordsParsed: 0,
        compacted: false,
        warnings: [],
      }),
      snapshotSessionFingerprint: async () => "fp-1",
      runBranchPrediction: async (req): Promise<BranchPredictionResponse> => {
        standaloneFlags.push({ sessionId: req.session.sessionId, standalone: req.standalone });
        return {
          rawText: JSON.stringify({
            decision: "SUGGEST",
            suggestion: "Run npm test",
            kind: "verify",
            confidence: 0.9,
            reasoning: "Verify changes",
          }),
          toolCallBlocked: false,
          stale: false,
          model: "claude-sonnet-4-5",
          provider: "anthropic",
          cacheMetrics: {
            status: "verified_hit",
            prefixConsistent: true,
            inputTokens: 100,
            cachedInputTokens: 900,
            cacheCreationInputTokens: 0,
            outputTokens: 30,
            hitRate: 0.9,
            latencyMs: 25,
            extraCostUsd: 0,
          },
        };
      },
    };

    const registry = new AdapterRegistry([mockAdapter]);
    const verifyReport = await runLiveVerification({ agents: ["claude"], registry });
    assert.equal(verifyReport.passed, true);
    assert.equal(standaloneFlags.length, 2, "Expected Probe 1 and Probe 3 to invoke adapter");
    assert.ok(standaloneFlags.every((f) => f.standalone === true), "All verify probes must set standalone: true");

    // Also verify createLiveAdapterReplayRunner sets standalone: true
    standaloneFlags.length = 0;
    const dir = makeTempDir("tab-live-runner-");
    try {
      const db = openTabDatabase(join(dir, "tab.db"));
      try {
        const historyStore = new HistoryStore(db);
        const predictionStore = new PredictionStore(db);
        const soulStore = new SoulStore({ soulPath: join(dir, "SOUL.md"), db });
        soulStore.ensureInitialized();
        const sample: ReplayTurnSample = {
          agent: "claude",
          sessionId: "orig-sess-1",
          projectKey: "proj-1",
          turnIndex: 1,
          turnTimestamp: "2026-03-01T00:00:05.000Z",
          priorTurns: [
            { turnIndex: 0, role: "user", text: "Fix parser bug", provenance: "human_direct", timestamp: "2026-03-01T00:00:00.000Z" },
            { turnIndex: 1, role: "assistant", text: "Fixed parser bug.", provenance: "system_synthetic", timestamp: "2026-03-01T00:00:01.000Z" },
          ],
          actualNextUserInput: "Run npm test",
          actualNextProvenance: "human_direct",
          isTaskComplete: false,
        };
        const runner = createLiveAdapterReplayRunner({ registry, cwd: dir });
        await runOfflineReplay({
          historyStore,
          soulStore,
          predictionStore,
          samples: [sample],
          baselines: ["full_branch_soul_history"],
          modelRunner: runner,
          runnerMode: "live_adapter",
        });
        assert.equal(standaloneFlags.length, 1);
        assert.equal(standaloneFlags[0]!.standalone, true);
      } finally {
        db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("P1.2: Calibration cursor commit ordering & O(K) targeted bucket hydration", () => {
  it("does not advance cursors or persist buckets when SOUL.md promotion fails, allowing clean retry", () => {
    const dir = makeTempDir("tab-cal-tx-");
    try {
      const db = openTabDatabase(join(dir, "tab.db"));
      try {
        const historyStore = new HistoryStore(db);
        const predictionStore = new PredictionStore(db);
        const soulStore = new SoulStore({ soulPath: join(dir, "SOUL.md"), db });
        soulStore.ensureInitialized();
        const calibrator = new SoulCalibrator({ soulStore, historyStore, predictionStore });

        for (let i = 0; i < 2; i++) {
          historyStore.ingestMessage({
            agent: "claude",
            sessionId: `tx-sess-${i}`,
            projectKey: "proj-tx",
            projectRoot: dir,
            sourceMessageId: `tx-msg-${i}`,
            messageIndex: 0,
            role: "user",
            text: "Always run unit tests first before finishing",
            provenance: "human_direct",
            timestamp: `2026-03-01T00:00:0${i}.000Z`,
          });
        }

        // Simulate a write failure during SOUL.md promotion
        const origPropose = soulStore.proposeOrApplyRule.bind(soulStore);
        let shouldFail = true;
        soulStore.proposeOrApplyRule = ((...args: Parameters<SoulStore["proposeOrApplyRule"]>) => {
          if (shouldFail) {
            throw new Error("Simulated disk full during SOUL.md write");
          }
          return origPropose(...args);
        }) as SoulStore["proposeOrApplyRule"];

        assert.throws(() => calibrator.calibrateFromHistory(), /Simulated disk full/);

        // Cursor and evidence buckets MUST remain uncommitted after failure!
        assert.equal(predictionStore.getCalibrationCursor("messages_learning_v1"), null);
        assert.equal(predictionStore.listCalibrationEvidenceBuckets().length, 0);

        // Retry after transient failure resolves -> succeeds and commits cursor + rule + buckets!
        shouldFail = false;
        const retryRes = calibrator.calibrateFromHistory();
        assert.equal(retryRes.candidatesScanned, 2);
        assert.ok(soulStore.getRule("rule_verify_tests_before_finish"));
        assert.ok(predictionStore.getCalibrationCursor("messages_learning_v1"));
        assert.equal(predictionStore.listCalibrationEvidenceBuckets().length, 2);
      } finally {
        db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("avoids O(N) full-bucket reload: 0 queries on empty/benign batches and targeted bucketKeys query on touched buckets", () => {
    const dir = makeTempDir("tab-cal-buckets-");
    try {
      const db = openTabDatabase(join(dir, "tab.db"));
      try {
        const historyStore = new HistoryStore(db);
        const predictionStore = new PredictionStore(db);
        const soulStore = new SoulStore({ soulPath: join(dir, "SOUL.md"), db });
        soulStore.ensureInitialized();
        const calibrator = new SoulCalibrator({ soulStore, historyStore, predictionStore });

        // Seed initial evidence across 2 distinct template buckets
        historyStore.ingestMessage({
          agent: "claude",
          sessionId: "b-sess-1",
          projectKey: "proj-b",
          projectRoot: dir,
          sourceMessageId: "b-msg-1",
          messageIndex: 0,
          role: "user",
          text: "Always run unit tests first before finishing",
          provenance: "human_direct",
          timestamp: "2026-03-02T00:00:01.000Z",
        });
        historyStore.ingestMessage({
          agent: "claude",
          sessionId: "b-sess-2",
          projectKey: "proj-b",
          projectRoot: dir,
          sourceMessageId: "b-msg-2",
          messageIndex: 0,
          role: "user",
          text: "Keep the diff small and minimal please",
          provenance: "human_direct",
          timestamp: "2026-03-02T00:00:02.000Z",
        });
        calibrator.calibrateFromHistory();

        // Spy on listCalibrationEvidenceBuckets
        const calls: Array<{ bucketKey?: string; bucketKeys?: readonly string[] } | undefined> = [];
        const origList = predictionStore.listCalibrationEvidenceBuckets.bind(predictionStore);
        predictionStore.listCalibrationEvidenceBuckets = ((opts) => {
          calls.push(opts);
          return origList(opts);
        }) as PredictionStore["listCalibrationEvidenceBuckets"];

        // 1. Run with 0 new rows -> 0 bucket queries
        const emptyRes = calibrator.calibrateFromHistory();
        assert.equal(emptyRes.candidatesScanned, 0);
        assert.equal(calls.length, 0);

        // 2. Run with 1 benign message touching 0 buckets -> 0 bucket queries, cursor advances
        historyStore.ingestMessage({
          agent: "claude",
          sessionId: "b-sess-3",
          projectKey: "proj-b",
          projectRoot: dir,
          sourceMessageId: "b-msg-3",
          messageIndex: 0,
          role: "user",
          text: "Inspect src/index.ts line 10",
          provenance: "human_direct",
          timestamp: "2026-03-02T00:00:03.000Z",
        });
        const benignRes = calibrator.calibrateFromHistory();
        assert.equal(benignRes.candidatesScanned, 1);
        assert.equal(calls.length, 0);

        // 3. Run with 1 message touching ONLY `rule_keep_changes_minimal` -> targeted bucketKeys query
        historyStore.ingestMessage({
          agent: "claude",
          sessionId: "b-sess-4",
          projectKey: "proj-b",
          projectRoot: dir,
          sourceMessageId: "b-msg-4",
          messageIndex: 0,
          role: "user",
          text: "Keep the diff small and only touch this helper",
          provenance: "human_direct",
          timestamp: "2026-03-02T00:00:04.000Z",
        });
        const targetedRes = calibrator.calibrateFromHistory();
        assert.equal(targetedRes.candidatesScanned, 1);
        assert.equal(calls.length, 1);
        assert.deepEqual(calls[0]?.bucketKeys, ["tpl:rule_keep_changes_minimal"]);
        // Combined with prior bucket row -> promotes rule_keep_changes_minimal!
        assert.ok(soulStore.getRule("rule_keep_changes_minimal"));
      } finally {
        db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("P1.3: Pi adapter v2Gate receives lastUserInput for full human-turn governance context", () => {
  it("extracts lastUserInput in createPiRuntimeDeps.v2Gate and clears sticky HUMAN_REQUIRED pause", async () => {
    const dir = makeTempDir("tab-pi-v2-user-");
    try {
      const paths = resolveTabPaths(join(dir, "tab-home"));
      const db = openTabDatabase(paths.dbPath);
      try {
        const cfg = createDefaultConfig();
        cfg.v2.enabled = true;
        cfg.v2.v1ReliabilityOverride = { acknowledged: true, reason: "test" };
        cfg.prediction.includeGitState = false;

        const piAdapter = new PiAdapter({ env: {} });
        const registry = new AdapterRegistry([piAdapter]);
        const orchestrator = new TabOrchestrator({
          registry,
          db,
          config: cfg,
          paths,
          env: { TAB_HOME: paths.home },
        });

        // Pre-arm a sticky HUMAN_REQUIRED pause on this Pi session
        const slotKey = "pi:pi-sess-v2-1";
        orchestrator.v2Gate.activateHumanRequiredPause(slotKey, {
          agent: "pi",
          sessionId: "pi-sess-v2-1",
          projectKey: "proj-pi",
          turnId: "turn-prior",
          reason: "model_human_required",
          triggers: ["model_human_required"],
          evidence: ["Waiting for human confirmation"],
          pausedAt: new Date().toISOString(),
        });
        assert.ok(orchestrator.v2Gate.getHumanRequiredPause(slotKey));

        // Capture StopEventContext passed to handleStopEvent
        const seenStopEvents: Array<{ lastUserInput?: string | null }> = [];
        const origHandleStop = orchestrator.handleStopEvent.bind(orchestrator);
        orchestrator.handleStopEvent = (async (event, opts) => {
          seenStopEvents.push({ lastUserInput: event.lastUserInput });
          return origHandleStop(event, opts);
        }) as TabOrchestrator["handleStopEvent"];

        const handlers = new Map<string, Array<(e: Record<string, unknown>, c: PiExtensionContext) => unknown>>();
        const mockPi: PiExtensionAPI = {
          on(ev, fn) {
            const list = handlers.get(ev) ?? [];
            list.push(fn);
            handlers.set(ev, list);
          },
        };

        const piDeps = createPiRuntimeDeps(orchestrator, {
          v1ReliabilityOverride: { acknowledged: true, reason: "test" },
        });
        tabPiExtension(mockPi, {
          ...piDeps,
          disableDefaultBootstrap: true,
        });

        const ctx: PiExtensionContext = {
          cwd: dir,
          model: {
            id: "claude-sonnet-4-5",
            provider: "anthropic",
            api: "anthropic-messages",
            contextWindow: 200_000,
          },
          sessionManager: {
            getLeafId: () => "leaf-100",
            getSessionId: () => "pi-sess-v2-1",
            getSessionFile: () => undefined,
            getCwd: () => dir,
            getBranch: () => [],
            buildSessionProjection: () => ({ entries: [], messages: [] as PiAgentMessage[] }),
          },
          modelRegistry: {
            streamSimple: () => ({
              result: async () => ({
                role: "assistant",
                content: [
                  {
                    type: "text",
                    text: JSON.stringify({
                      decision: "SUGGEST",
                      suggestion: "Run npm test",
                      kind: "verify",
                      confidence: 0.92,
                      reasoning: "User confirmed, run tests.",
                    }),
                  },
                ],
                stopReason: "stop",
                usage: {
                  input: 500,
                  output: 40,
                  cacheRead: 10_000,
                  cacheWrite: 0,
                  totalTokens: 10_540,
                },
                timestamp: Date.now(),
              }),
            }),
          },
          isIdle: () => true,
        };

        // Fire context_with_system with a real user turn + message_end + agent_before_settle
        for (const h of handlers.get("context_with_system") ?? []) {
          await h(
            {
              type: "context_with_system",
              messages: [
                {
                  role: "user",
                  content: [{ type: "text", text: "Yes, go ahead and run the unit tests now." }],
                  timestamp: Date.now() - 2000,
                },
              ],
            },
            ctx,
          );
        }
        for (const h of handlers.get("message_end") ?? []) {
          await h(
            {
              type: "message_end",
              message: {
                role: "assistant",
                content: [{ type: "text", text: "Updated the parser helper." }],
                stopReason: "stop",
                usage: { input: 500, output: 30, cacheRead: 9_000, cacheWrite: 0, totalTokens: 9_530 },
                timestamp: Date.now() - 1000,
              },
            },
            ctx,
          );
        }

        let beforeSettleResult: unknown;
        for (const h of handlers.get("agent_before_settle") ?? []) {
          beforeSettleResult = await h(
            { type: "agent_before_settle", outcome: "completed", entries: [], continue: false },
            ctx,
          );
        }

        assert.equal(seenStopEvents.length, 1);
        assert.equal(
          seenStopEvents[0]!.lastUserInput,
          "Yes, go ahead and run the unit tests now.",
          "v2Gate must pass lastUserInput into orchestrator.handleStopEvent",
        );
        // Because authentic lastUserInput was passed, sticky HUMAN_REQUIRED pause was cleared!
        assert.equal(orchestrator.v2Gate.getHumanRequiredPause(slotKey), null);
        assert.ok(
          beforeSettleResult &&
            typeof beforeSettleResult === "object" &&
            (beforeSettleResult as { continue?: boolean }).continue === true,
          "Expected V2 continuation to be approved after human turn cleared sticky pause",
        );
      } finally {
        db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("P1.4: Windows quoteShellArg semantics (cmd.exe vs PowerShell)", () => {
  it("quotes cmd.exe arguments safely with CRT backslash rules, %VAR%/!VAR! neutralization, and metacharacters", () => {
    // Simple path stays unquoted
    assert.equal(quoteWindowsCmdArg("C:\\tools\\tab\\index.js"), "C:\\tools\\tab\\index.js");
    // Empty string
    assert.equal(quoteWindowsCmdArg(""), '""');
    // Spaces preserve internal backslashes
    assert.equal(
      quoteShellArg("C:\\Program Files\\tab intent\\index.js", "win32"),
      '"C:\\Program Files\\tab intent\\index.js"',
    );
    // Trailing backslash before closing quote MUST be doubled for CommandLineToArgvW
    assert.equal(
      quoteShellArg("C:\\Program Files\\tab\\", "win32"),
      '"C:\\Program Files\\tab\\\\"',
    );
    assert.equal(
      quoteShellArg("C:\\Program Files\\tab\\\\", "win32"),
      '"C:\\Program Files\\tab\\\\\\\\"',
    );
    // Embedded quotes and backslashes preceding quotes
    assert.equal(
      quoteShellArg('C:\\tmp\\a"b\\tab.js', "win32"),
      '"C:\\tmp\\a\\"b\\tab.js"',
    );
    assert.equal(
      quoteShellArg('C:\\tmp\\a\\"b\\tab.js', "win32"),
      '"C:\\tmp\\a\\\\\\"b\\tab.js"',
    );
    // cmd.exe %VAR% and delayed !VAR! expansion broken outside quotes
    assert.equal(
      quoteShellArg("C:\\Users\\%USERNAME%\\tab.js", "win32"),
      '"C:\\Users\\\\"^%"USERNAME"^%"\\tab.js"',
    );
    assert.equal(
      quoteShellArg("C:\\Users\\!TEMP!\\tab.js", "win32"),
      '"C:\\Users\\\\"^!"TEMP"^!"\\tab.js"',
    );
    // & and | metacharacters wrapped in double quotes
    assert.equal(
      quoteShellArg("C:\\Users\\a & calc.exe\\tab.js", "win32"),
      '"C:\\Users\\a & calc.exe\\tab.js"',
    );
    // CR/LF/NUL stripped to block cmd.exe command splitting
    assert.equal(
      quoteShellArg("C:\\Program Files\\tab\r\n& calc.exe", "win32"),
      '"C:\\Program Files\\tab& calc.exe"',
    );
  });

  it("quotes PowerShell arguments with literal single quotes preventing $var, backtick, and %VAR% expansion", () => {
    assert.equal(quotePowerShellArg("C:\\tools\\tab\\index.js"), "C:\\tools\\tab\\index.js");
    assert.equal(quotePowerShellArg(""), "''");
    assert.equal(
      quoteShellArg("C:\\Program Files\\tab intent\\index.js", {
        platform: "win32",
        windowsShell: "powershell",
      }),
      "'C:\\Program Files\\tab intent\\index.js'",
    );
    assert.equal(
      quoteShellArg("C:\\Users\\$env:PATH\\tab`n.js", {
        platform: "win32",
        windowsShell: "powershell",
      }),
      "'C:\\Users\\$env:PATH\\tab`n.js'",
    );
    assert.equal(
      quoteShellArg("C:\\Users\\O'Brien\\tab\\", {
        platform: "win32",
        windowsShell: "powershell",
      }),
      "'C:\\Users\\O''Brien\\tab\\'",
    );
  });

  it("continues to use POSIX quoting on linux/darwin for non-Windows paths", () => {
    assert.equal(
      quoteShellArg("/Users/alice/my dir/$HOME/tab.js", "darwin"),
      '"/Users/alice/my dir/\\$HOME/tab.js"',
    );
  });
});
