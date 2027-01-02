import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  AdapterRegistry,
  AntigravityAdapter,
  ClaudeAdapter,
  CodexAdapter,
  PiAdapter,
  buildAntigravityHookCommand,
  buildClaudeHookCommand,
  buildCodexHookCommand,
  buildPredictionSuffix,
  createDefaultConfig,
  createLiveAdapterReplayRunner,
  detectClipboardBackend,
  extractPiContextWindow,
  extractReplaySamplesFromHistory,
  formatLiveVerificationMarkdown,
  handleStopHookCommand,
  HistoryStore,
  lookupModelContextLimit,
  mergeContextWindow,
  openTabDatabase,
  parseAntigravityTranscript,
  parseClaudeTranscript,
  parseCodexTranscript,
  parsePiTranscript,
  PredictionStore,
  quoteShellArg,
  reconcilePostBranchContextWindow,
  resolveTabPaths,
  runCacheAcceptanceHarness,
  runCli,
  runLiveVerification,
  runOfflineReplay,
  saveConfig,
  SoulCalibrator,
  SoulStore,
  TAB_PREDICT_BRANCH_ENV,
  TAB_PREDICT_BRANCH_VALUE,
  TabOrchestrator,
  V2GovernanceGate,
  writeToClipboardBackend,
  type AgentAdapter,
  type BranchPredictionResponse,
  type ClipboardRuntimeDeps,
  type PredictionRecord,
} from "../src/index.ts";
import tabPiExtension, {
  type PiAgentMessage,
  type PiExtensionAPI,
  type PiExtensionContext,
} from "../src/adapters/pi/extension.ts";

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeMockAdapter(
  id: "claude" | "codex" | "pi" | "antigravity",
  options: {
    installed?: boolean;
    supportsStandaloneBranchPrediction?: boolean;
    rawText?: string;
    model?: string;
    provider?: string;
    cacheStatus?: "verified_hit" | "verified_miss" | "unverified";
    hitRate?: number | null;
    contextWindow?: { usedTokens?: number; maxTokens?: number };
    onPredict?: (req: Parameters<AgentAdapter["runBranchPrediction"]>[0]) => void;
  } = {},
): AgentAdapter {
  const installed = options.installed ?? true;
  const rawText =
    options.rawText ??
    JSON.stringify({
      decision: "SUGGEST",
      suggestion: "Run npm test to verify the parser changes",
      kind: "verify",
      confidence: 0.91,
      reasoning: "Tests were just added and should be executed.",
    });

  return {
    id,
    capabilities: {
      agent: id,
      displayName: id,
      supportsNativeFork: id !== "antigravity",
      supportsStandaloneBranchPrediction:
        options.supportsStandaloneBranchPrediction ?? (id === "claude" || id === "antigravity"),
      supportsToolBlockingWithPrefixIntact: true,
      exposesCacheTokenMetrics: true,
      supportsStopHook: true,
      supportsAsyncStopHook: id === "claude",
      supportsV2ContinuationInject: id !== "codex",
      knownCaveats: [],
    },
    async detect() {
      return {
        agent: id,
        installed,
        hookFiles: [],
        binaryFound: installed,
      };
    },
    async doctor() {
      return {
        agent: id,
        capabilities: this.capabilities,
        installStatus: {
          agent: id,
          installed,
          hookFiles: [],
          binaryFound: installed,
        },
        checks: [],
        overall: installed ? "ready" : "unavailable",
      };
    },
    async planInstall() {
      return { agent: id, changes: [] };
    },
    async install() {
      return { agent: id, changes: [] };
    },
    async planUninstall() {
      return { agent: id, changes: [] };
    },
    async uninstall() {
      return { agent: id, changes: [] };
    },
    parseStopEvent() {
      return null;
    },
    async parseTranscript() {
      return {
        agent: id,
        sessionId: "mock-sess",
        cwd: "/tmp",
        turns: [],
        lastAssistantReply: null,
        totalRecordsParsed: 0,
        compacted: false,
        warnings: [],
      };
    },
    async snapshotSessionFingerprint() {
      return "fp-1";
    },
    async runBranchPrediction(req): Promise<BranchPredictionResponse> {
      options.onPredict?.(req);
      return {
        rawText,
        toolCallBlocked: false,
        stale: false,
        model: options.model ?? "claude-sonnet-4-5",
        provider: options.provider ?? "anthropic",
        cacheMetrics: {
          status: options.cacheStatus ?? "verified_hit",
          prefixConsistent: true,
          inputTokens: 2000,
          cachedInputTokens: options.cacheStatus === "verified_miss" ? 0 : 1800,
          cacheCreationInputTokens: 0,
          outputTokens: 60,
          hitRate:
            options.hitRate !== undefined
              ? options.hitRate
              : options.cacheStatus === "verified_miss"
                ? 0
                : 0.9,
          latencyMs: 120,
          extraCostUsd: 0.001,
        },
        ...(options.contextWindow ? { contextWindow: options.contextWindow } : {}),
      };
    },
  };
}

describe("Pillar 1: Post-PR #4 P1/P2 follow-up hardening", () => {
  it("deduplicates observeNextUserTurn before saveCalibration and preserves breakers on no-op resume", () => {
    const dir = makeTempDir("tab-p1-");
    try {
      const db = openTabDatabase(join(dir, "tab.db"));
      try {
        const historyStore = new HistoryStore(db);
        const predictionStore = new PredictionStore(db);
        const soulStore = new SoulStore({ soulPath: join(dir, "SOUL.md"), db });
        soulStore.ensureInitialized();
        const calibrator = new SoulCalibrator({ soulStore, historyStore, predictionStore });

        const pred: PredictionRecord = {
          id: "pred-p1-1",
          agent: "claude",
          sessionId: "sess-p1",
          projectKey: "proj-p1",
          decision: "SUGGEST",
          suggestion: "Run npm test",
          suggestionSha256: "abc",
          kind: "verify",
          confidence: 0.9,
          reasoning: "verify",
          cacheMetrics: {
            status: "unverified",
            prefixConsistent: true,
            inputTokens: null,
            cachedInputTokens: null,
            cacheCreationInputTokens: null,
            outputTokens: null,
            hitRate: null,
            latencyMs: 10,
            extraCostUsd: null,
          },
          stale: false,
          deliveryStatus: "clipboard",
          createdAt: "2026-01-01T00:00:00.000Z",
        };
        predictionStore.savePrediction(pred);

        // First ingest: inserts message and records calibration
        const first = calibrator.observeNextUserTurn({
          agent: "claude",
          sessionId: "sess-p1",
          projectKey: "proj-p1",
          projectRoot: dir,
          sourceMessageId: "msg-dup-1",
          messageIndex: 1,
          text: "Run npm test",
          timestamp: "2026-01-01T00:00:05.000Z",
        });
        assert.equal(first.ingested, true);
        assert.ok(first.calibrationRecord);

        // Add a second pending prediction, then replay the SAME sourceMessageId
        predictionStore.savePrediction({
          ...pred,
          id: "pred-p1-2",
          createdAt: "2026-01-01T00:00:03.000Z",
        });
        const dup = calibrator.observeNextUserTurn({
          agent: "claude",
          sessionId: "sess-p1",
          projectKey: "proj-p1",
          projectRoot: dir,
          sourceMessageId: "msg-dup-1",
          messageIndex: 1,
          text: "Run npm test",
          timestamp: "2026-01-01T00:00:05.000Z",
        });
        assert.equal(dup.ingested, false);
        assert.equal(dup.calibrationRecord, null);
        // Second prediction remains pending (no spurious calibration saved!)
        assert.equal(predictionStore.listCalibrations({ limit: 10 }).length, 1);

        // No-op resumeFromHumanPause must preserve circuit breakers unless resetBreakers: true
        const gate = new V2GovernanceGate();
        const cfg = createDefaultConfig();
        cfg.v2.enabled = true;
        const slot = "claude:sess-p1";
        const firstInject = gate.evaluateInjection({
          config: cfg,
          agent: "claude",
          sessionId: "sess-p1",
          projectKey: "proj-p1",
          projectRoot: dir,
          turnId: "t-p1-1",
          prediction: {
            decision: "SUGGEST",
            suggestion: "Run npm test",
            kind: "verify",
            confidence: 0.92,
            reasoning: "verify",
            cacheMetrics: pred.cacheMetrics,
          },
          v1ReliabilityOverride: { acknowledged: true, reason: "test" },
          contextWindow: { usedTokens: 10_000, maxTokens: 200_000 },
          repoStateHash: "hash-p1-1",
        });
        assert.equal(firstInject.allowed, true);
        assert.equal(gate.getConsecutiveAutoTurns(slot), 1);

        const noopRes = gate.resumeFromHumanPause(slot);
        assert.equal(noopRes.resumed, false);
        assert.equal(noopRes.breakersReset, false);
        assert.equal(gate.getConsecutiveAutoTurns(slot), 1);

        const resetRes = gate.resumeFromHumanPause(slot, { resetBreakers: true });
        assert.equal(resetRes.resumed, false);
        assert.equal(resetRes.breakersReset, true);
        assert.equal(gate.getConsecutiveAutoTurns(slot), 0);
      } finally {
        db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails closed in offline_deterministic cache harness when there are 0 warm turns", () => {
    const singleTurn = buildPredictionSuffix({
      soulPack: "### Testing\n- Run tests before finishing.",
      visibleTurns: [{ turnIndex: 0, role: "user", text: "Hello", provenance: "human_direct" }],
    });
    const report = runCacheAcceptanceHarness({
      mode: "offline_deterministic",
      customTurns: [singleTurn],
      thresholds: { minWarmCacheHitRate: 0.7 },
    });
    assert.equal(report.summary.warmCacheHitRate, null);
    assert.equal(report.passed, false);
    assert.ok(report.failures.some((f) => f.toLowerCase().includes("warm")));
  });
});

describe("Pillar 2: Context-Budget Guard & Dual-Source Context Telemetry", () => {
  it("resolves model-limit fallback and merges host/transcript/post-branch telemetry without fabricating usedTokens", () => {
    assert.equal(lookupModelContextLimit("claude-opus-4-5[1m]"), 1_000_000);
    assert.equal(lookupModelContextLimit("claude-sonnet-4-5"), 200_000);
    assert.equal(lookupModelContextLimit("gemini-2.5-pro"), 1_000_000);
    assert.equal(lookupModelContextLimit("gpt-5.3-codex"), 272_000);

    // Never fabricates usedTokens when only model is known (returns undefined)
    const modelOnly = mergeContextWindow(undefined, undefined, "claude-sonnet-4-5");
    assert.equal(modelOnly, undefined);

    // Applies model limit fallback ONLY when usedTokens is known and maxTokens is absent
    const usedWithModelFallback = mergeContextWindow(undefined, { usedTokens: 50_000 }, "claude-sonnet-4-5");
    assert.deepEqual(usedWithModelFallback, {
      usedTokens: 50_000,
      maxTokens: 200_000,
      maxTokensSource: "nominal_fallback",
      maxTokensNominal: true,
    });

    // Host beats transcript; transcript backfills missing usedTokens
    const merged = mergeContextWindow(
      { maxTokens: 200_000 },
      { usedTokens: 165_000, maxTokens: 128_000 },
      "claude-sonnet-4-5",
    );
    assert.deepEqual(merged, {
      usedTokens: 165_000,
      maxTokens: 200_000,
      maxTokensSource: "host",
      maxTokensNominal: false,
    });

    // Post-branch reconciliation fills missing pre-branch usedTokens from ACP/branch response
    const reconciled = reconcilePostBranchContextWindow(
      { maxTokens: 200_000 },
      {
        model: "claude-sonnet-4-5",
        contextWindow: { usedTokens: 192_000, maxTokens: 200_000 },
        cacheMetrics: {
          status: "verified_hit",
          prefixConsistent: true,
          inputTokens: 1000,
          cachedInputTokens: 191_000,
          cacheCreationInputTokens: 0,
          outputTokens: 20,
          hitRate: 0.99,
          latencyMs: 50,
          extraCostUsd: 0,
        },
      },
    );
    assert.deepEqual(reconciled, {
      usedTokens: 192_000,
      maxTokens: 200_000,
      maxTokensSource: "host",
      maxTokensNominal: false,
    });
  });

  it("extracts real contextWindow telemetry across Claude, Antigravity, Codex, and Pi adapters + transcripts", async () => {
    const dir = makeTempDir("tab-p2-");
    try {
      // 1. Claude Stop hook + transcript
      const claudeAdapter = new ClaudeAdapter({ env: {} });
      const claudeStop = claudeAdapter.parseStopEvent({
        hook_event_name: "Stop",
        session_id: "c-1",
        cwd: dir,
        context_window: {
          context_window_size: 200_000,
          current_usage: {
            input_tokens: 1000,
            cache_read_input_tokens: 149_000,
            cache_creation_input_tokens: 5000,
          },
        },
      });
      assert.deepEqual(claudeStop?.contextWindow, { usedTokens: 155_000, maxTokens: 200_000 });

      const claudeTr = join(dir, "claude.jsonl");
      writeFileSync(
        claudeTr,
        [
          JSON.stringify({ type: "user", uuid: "u1", message: { role: "user", content: "Hi" } }),
          JSON.stringify({
            type: "assistant",
            uuid: "a1",
            message: {
              role: "assistant",
              content: [{ type: "text", text: "Hello" }],
              usage: { input_tokens: 200, cache_read_input_tokens: 10_000, cache_creation_input_tokens: 300 },
            },
          }),
        ].join("\n") + "\n",
      );
      const parsedClaude = await parseClaudeTranscript(claudeTr);
      assert.deepEqual(parsedClaude.contextWindow, { usedTokens: 10_500 });

      // 2. Antigravity Stop hook + transcript
      const agyAdapter = new AntigravityAdapter({ env: {} });
      const agyStop = agyAdapter.parseStopEvent({
        hookEventName: "Stop",
        conversationId: "a-1",
        rootConversationId: "a-1",
        cwd: dir,
        fullyIdle: true,
        terminationReason: "NO_TOOL_CALL",
        contextWindow: { usedTokens: 80_000, maxTokens: 1_000_000 },
      });
      assert.deepEqual(agyStop?.contextWindow, { usedTokens: 80_000, maxTokens: 1_000_000 });

      const agyTr = join(dir, "agy.jsonl");
      writeFileSync(
        agyTr,
        [
          JSON.stringify({ type: "USER_INPUT", content: "Check tests" }),
          JSON.stringify({
            type: "PLANNER_RESPONSE",
            content: "Done",
            input_tokens: 42_000,
            output_tokens: 120,
          }),
        ].join("\n") + "\n",
      );
      const parsedAgy = await parseAntigravityTranscript(agyTr);
      assert.deepEqual(parsedAgy.contextWindow, { usedTokens: 42_000 });

      // 3. Codex Stop hook + transcript
      const codexAdapter = new CodexAdapter({ env: {} });
      const codexStop = codexAdapter.parseStopEvent({
        hook_event_name: "Stop",
        session_id: "x-1",
        cwd: dir,
        context_window: { used_tokens: 55_000, max_tokens: 400_000 },
      });
      assert.deepEqual(codexStop?.contextWindow, { usedTokens: 55_000, maxTokens: 400_000 });

      const codexTr = join(dir, "codex.jsonl");
      writeFileSync(
        codexTr,
        [
          JSON.stringify({
            type: "session_meta",
            payload: { id: "x-1", cwd: dir },
          }),
          JSON.stringify({
            type: "event_msg",
            payload: {
              type: "token_count",
              info: {
                model_context_window: 400_000,
                last_token_usage: { input_tokens: 92_000, cached_input_tokens: 80_000 },
              },
            },
          }),
        ].join("\n") + "\n",
      );
      const parsedCodex = await parseCodexTranscript(codexTr);
      assert.deepEqual(parsedCodex.contextWindow, { usedTokens: 92_000, maxTokens: 400_000 });

      // 4. Pi live helper + transcript
      const piCw = extractPiContextWindow(
        { id: "claude-sonnet-4-5", provider: "anthropic", api: "anthropic-messages", contextWindow: 200_000 },
        {
          role: "assistant",
          content: [{ type: "text", text: "Done" }],
          stopReason: "stop",
          timestamp: Date.now(),
          usage: { input: 500, cacheRead: 120_000, cacheWrite: 1000, output: 100, totalTokens: 121_600 },
        },
      );
      assert.deepEqual(piCw, { usedTokens: 121_500, maxTokens: 200_000 });

      const piTr = join(dir, "pi.jsonl");
      writeFileSync(
        piTr,
        [
          JSON.stringify({ type: "session", id: "pi-1", cwd: dir }),
          JSON.stringify({
            type: "message",
            id: "m1",
            parentId: null,
            message: { role: "user", content: "Hello" },
          }),
          JSON.stringify({
            type: "message",
            id: "m2",
            parentId: "m1",
            message: {
              role: "assistant",
              content: [{ type: "text", text: "Hi" }],
              stopReason: "stop",
              usage: { input: 100, cacheRead: 9000, cacheWrite: 200 },
            },
          }),
        ].join("\n") + "\n",
      );
      const parsedPi = await parsePiTranscript(piTr);
      assert.deepEqual(parsedPi.contextWindow, { usedTokens: 9300 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Pillar 3: V2 Auto-Continuation Hooks, Timeout Sync & Pi Deduplication", () => {
  it("allows stopHookActive: true during active V2 continuation chain up to maxConsecutiveAutoTurns and ignores it in V1", async () => {
    const dir = makeTempDir("tab-p3-");
    try {
      const db = openTabDatabase(join(dir, "tab.db"));
      try {
        const gate = new V2GovernanceGate();
        const cfg = createDefaultConfig();
        cfg.v2.enabled = true;
        cfg.v2.maxConsecutiveAutoTurns = 3;

        const baseInput = {
          config: cfg,
          agent: "claude" as const,
          sessionId: "sess-v2-chain",
          projectKey: "proj-v2",
          projectRoot: dir,
          turnId: "t-0",
          predictionId: "p-0",
          prediction: {
            decision: "SUGGEST" as const,
            suggestion: "Run npm test",
            kind: "verify" as const,
            confidence: 0.92,
            reasoning: "Verify changes",
            cacheMetrics: {
              status: "verified_hit" as const,
              prefixConsistent: true,
              inputTokens: 1000,
              cachedInputTokens: 900,
              cacheCreationInputTokens: 0,
              outputTokens: 30,
              hitRate: 0.9,
              latencyMs: 50,
              extraCostUsd: 0,
            },
          },
          v1ReliabilityOverride: { acknowledged: true as const, reason: "test-override" },
          contextWindow: { usedTokens: 20_000, maxTokens: 200_000 },
        };

        // At 0 consecutive auto turns, an unexpected stopHookActive: true must be denied
        const deniedAtZero = gate.evaluateInjection({
          ...baseInput,
          stopHookActive: true,
        });
        assert.equal(deniedAtZero.allowed, false);
        assert.equal(deniedAtZero.reason, "stop_hook_active");

        // Turn 1 (normal stopHookActive: false) -> allowed (consecutiveAutoTurns becomes 1)
        const turn1 = gate.evaluateInjection({
          ...baseInput,
          turnId: "t-1",
          predictionId: "p-1",
          prediction: { ...baseInput.prediction, suggestion: "Run npm run typecheck" },
          repoStateHash: "hash-t1",
          stopHookActive: false,
        });
        assert.equal(turn1.allowed, true);

        // Turn 2 (stopHookActive: true, consecutiveAutoTurns=1 < 3) -> allowed!
        const turn2 = gate.evaluateInjection({
          ...baseInput,
          turnId: "t-2",
          predictionId: "p-2",
          prediction: { ...baseInput.prediction, suggestion: "Run npm run build" },
          repoStateHash: "hash-t2",
          stopHookActive: true,
        });
        assert.equal(turn2.allowed, true);

        // Turn 3 (stopHookActive: true, consecutiveAutoTurns=2 < 3) -> allowed!
        const turn3 = gate.evaluateInjection({
          ...baseInput,
          turnId: "t-3",
          predictionId: "p-3",
          prediction: { ...baseInput.prediction, suggestion: "Run npm test" },
          repoStateHash: "hash-t3",
          stopHookActive: true,
        });
        assert.equal(turn3.allowed, true);

        // Turn 4 (stopHookActive: true, consecutiveAutoTurns=3 >= 3) -> denied by max_consecutive_auto_turns!
        const turn4 = gate.evaluateInjection({
          ...baseInput,
          turnId: "t-4",
          predictionId: "p-4",
          prediction: { ...baseInput.prediction, suggestion: "Run npm run accept:cache" },
          repoStateHash: "hash-t4",
          stopHookActive: true,
        });
        assert.equal(turn4.allowed, false);
        assert.equal(turn4.reason, "max_consecutive_auto_turns");
      } finally {
        db.close();
      }

      // V1 Stop hook ignores stopHookActive: true
      const tabHome = join(dir, "tab-home");
      const paths = resolveTabPaths(tabHome);
      const v1Cfg = createDefaultConfig();
      v1Cfg.v2.enabled = false;
      saveConfig(v1Cfg, paths);

      let spawned = false;
      const hookRes = await handleStopHookCommand({
        agent: "claude",
        stdinText: JSON.stringify({
          hook_event_name: "Stop",
          session_id: "s-v1",
          cwd: dir,
          stop_hook_active: true,
        }),
        paths,
        env: { TAB_HOME: tabHome },
        spawnWorker: () => {
          spawned = true;
        },
      });
      assert.equal(hookRes.exitCode, 0);
      assert.equal(spawned, false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("syncs both Claude and Antigravity Stop hook timeouts on tab v2 enable/disable", async () => {
    const dir = makeTempDir("tab-p3-sync-");
    try {
      const tabHome = join(dir, "tab-home");
      const claudeCfg = join(dir, "claude-cfg");
      const geminiCfg = join(dir, "gemini-cfg");
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        TAB_HOME: tabHome,
        CLAUDE_CONFIG_DIR: claudeCfg,
        ANTIGRAVITY_CONFIG_DIR: geminiCfg,
      };
      const paths = resolveTabPaths(tabHome, env);
      const cfg = createDefaultConfig();
      cfg.prediction.timeoutMs = 35_000;
      saveConfig(cfg, paths);

      // Install Claude + Antigravity hooks first
      const installCode = await runCli(["install", "claude", "--scope", "user"], { env, cwd: dir });
      assert.equal(installCode, 0);
      const installAgy = await runCli(["install", "antigravity", "--scope", "user"], { env, cwd: dir });
      assert.equal(installAgy, 0);

      // Enable V2 -> both Claude settings.json & Antigravity hooks.json sync timeout = ceil(35000/1000)+10 = 45
      const enableCode = await runCli(
        ["v2", "enable", "--confirm", "--force", "--reason", "test timeout sync"],
        { env, cwd: dir },
      );
      assert.equal(enableCode, 0);

      const claudeSettings = JSON.parse(readFileSync(join(claudeCfg, "settings.json"), "utf8"));
      const claudeStopHook = claudeSettings.hooks.Stop[0].hooks[0];
      assert.notEqual(claudeStopHook.async, true);
      assert.equal(claudeStopHook.timeout, 45);

      const agyHooks = JSON.parse(readFileSync(join(geminiCfg, "hooks.json"), "utf8"));
      const agyStopHook = agyHooks["tab-intent-predictor"].Stop[0];
      assert.equal(agyStopHook.timeout, 45);

      // Disable V2 -> Claude Stop hook reverts to async: true
      const disableCode = await runCli(["v2", "disable"], { env, cwd: dir });
      assert.equal(disableCode, 0);
      const claudeAfter = JSON.parse(readFileSync(join(claudeCfg, "settings.json"), "utf8"));
      assert.equal(claudeAfter.hooks.Stop[0].hooks[0].async, true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("deduplicates Pi agent_before_settle -> agent_settled by baseLeafId when V2 evaluated", async () => {
    const handlers = new Map<string, Array<(e: Record<string, unknown>, c: PiExtensionContext) => unknown>>();
    const mockPi: PiExtensionAPI = {
      on(ev, fn) {
        const list = handlers.get(ev) ?? [];
        list.push(fn);
        handlers.set(ev, list);
      },
    };
    let settledCalls = 0;
    let shutdownCalls = 0;

    const controller = tabPiExtension(mockPi, {
      disableDefaultBootstrap: true,
      v2Gate: async () => ({ approved: false, reason: "low_confidence", evaluated: true }),
      onSettled: async () => {
        settledCalls++;
      },
      onSessionShutdown: () => {
        shutdownCalls++;
      },
    });

    const ctx: PiExtensionContext = {
      cwd: "/tmp/proj",
      model: { id: "claude-sonnet-4-5", provider: "anthropic", api: "anthropic-messages", contextWindow: 200_000 },
      sessionManager: {
        getLeafId: () => "leaf-42",
        getSessionId: () => "pi-sess-1",
        getSessionFile: () => undefined,
        getCwd: () => "/tmp/proj",
        getBranch: () => [],
        buildSessionProjection: () => ({ entries: [], messages: [] as PiAgentMessage[] }),
      },
      modelRegistry: {
        streamSimple: () => ({
          result: async () => ({
            role: "assistant",
            content: [{ type: "text", text: "" }],
            stopReason: "stop",
            timestamp: Date.now(),
          }),
        }),
      },
      isIdle: () => true,
    };

    for (const h of handlers.get("agent_before_settle") ?? []) {
      await h({ type: "agent_before_settle", outcome: "completed", entries: [], continue: false }, ctx);
    }
    for (const h of handlers.get("agent_settled") ?? []) {
      await h({ type: "agent_settled", aborted: false }, ctx);
    }
    await controller.waitForPendingPrediction();
    assert.equal(settledCalls, 0, "agent_settled must be deduplicated after V2 evaluated the same baseLeafId");

    // Firing session_shutdown invokes onSessionShutdown
    for (const h of handlers.get("session_shutdown") ?? []) {
      await h({ type: "session_shutdown" }, ctx);
    }
    assert.equal(shutdownCalls, 1);
  });
});

describe("Pillar 4: Soul Calibration Past 1,000 Rows, Real Edit Deltas & Project Isolation", () => {
  it("paginates past 1,000 rows, advances incremental cursors, clusters edit deltas, and honors 15s clock skew & idle TTL", () => {
    const dir = makeTempDir("tab-p4-");
    try {
      const db = openTabDatabase(join(dir, "tab.db"));
      try {
        const historyStore = new HistoryStore(db);
        const predictionStore = new PredictionStore(db);
        const soulStore = new SoulStore({ soulPath: join(dir, "SOUL.md"), db });
        soulStore.ensureInitialized();
        const calibrator = new SoulCalibrator({ soulStore, historyStore, predictionStore });

        // Insert 1,050 benign messages, then 2 preference messages beyond row 1,000
        db.transaction(() => {
          for (let i = 0; i < 1050; i++) {
            const ts = new Date(Date.parse("2026-01-01T00:00:00.000Z") + i * 1000).toISOString();
            historyStore.ingestMessage({
              agent: "claude",
              sessionId: `bulk-${i}`,
              projectKey: "proj-a",
              projectRoot: dir,
              sourceMessageId: `bulk-msg-${i}`,
              messageIndex: 0,
              role: "user",
              text: `Inspect module item ${i} in detail`,
              provenance: "human_direct",
              timestamp: ts,
            });
          }
          for (let j = 0; j < 2; j++) {
            const ts = new Date(Date.parse("2026-01-02T00:00:00.000Z") + j * 1000).toISOString();
            historyStore.ingestMessage({
              agent: "claude",
              sessionId: `late-${j}`,
              projectKey: "proj-a",
              projectRoot: dir,
              sourceMessageId: `late-msg-${j}`,
              messageIndex: 0,
              role: "user",
              text: "Always run unit tests first before finishing",
              provenance: "human_direct",
              timestamp: ts,
            });
          }
        });

        // Also add 2 portable edit-delta calibrations and 2 project-specific edit-delta calibrations
        for (let k = 0; k < 2; k++) {
          const ts = new Date(Date.parse("2026-01-03T00:00:00.000Z") + k * 1000).toISOString();
          predictionStore.saveCalibration({
            id: `cal-global-${k}`,
            predictionId: `pred-global-${k}`,
            agent: "claude",
            sessionId: `delta-sess-g-${k}`,
            projectKey: k === 0 ? "proj-a" : "proj-b",
            predictedDecision: "SUGGEST",
            predictedText: "Update the schema",
            actualUserText: "Update the schema and include rollback migration notes",
            classification: "adopted_edited",
            editDistance: 0.4,
            rawEditDistance: 20,
            substantiveAgreement: true,
            unnecessaryContinuation: false,
            overreach: false,
            editInsight: null,
            recordedAt: ts,
          });
          predictionStore.saveCalibration({
            id: `cal-proj-${k}`,
            predictionId: `pred-proj-${k}`,
            agent: "claude",
            sessionId: `delta-sess-p-${k}`,
            projectKey: "proj-alpha",
            predictedDecision: "SUGGEST",
            predictedText: "Run tests",
            actualUserText: "Run pnpm test --filter @acme/billing",
            classification: "adopted_edited",
            editDistance: 0.5,
            rawEditDistance: 15,
            substantiveAgreement: true,
            unnecessaryContinuation: false,
            overreach: false,
            editInsight: null,
            recordedAt: ts,
          });
        }

        const firstRun = calibrator.calibrateFromHistory();
        assert.ok(firstRun.candidatesScanned >= 1052, `Expected >= 1052 scanned, got ${firstRun.candidatesScanned}`);
        assert.ok(
          soulStore.getRule("rule_verify_tests_before_finish"),
          "Must promote template rule from rows past 1,000",
        );
        assert.ok(
          soulStore.listRules().some((r) => r.id.startsWith("rule_delta_")),
          "Must promote portable edit-delta cluster to global SOUL.md",
        );

        const alphaPrefs = predictionStore.listProjectPreferences("proj-alpha");
        assert.equal(alphaPrefs.length, 1);
        assert.ok(alphaPrefs[0]!.judgment.includes("@acme/billing"));
        assert.equal(predictionStore.listProjectPreferences("proj-beta").length, 0);

        // Second live run with no new rows scans 0 rows (incremental cursor!)
        const secondRun = calibrator.calibrateFromHistory();
        assert.equal(secondRun.candidatesScanned, 0);

        // Project preferences appear AFTER cacheablePrefixHash boundary
        const suffixWithout = buildPredictionSuffix({
          soulPack: soulStore.renderRuntimePack().text,
          projectKey: "proj-alpha",
        });
        const suffixWith = buildPredictionSuffix({
          soulPack: soulStore.renderRuntimePack().text,
          projectKey: "proj-alpha",
          projectPreferences: alphaPrefs,
        });
        assert.equal(suffixWithout.cacheablePrefixHash, suffixWith.cacheablePrefixHash);
        assert.ok(suffixWith.prompt.includes("[Project-Scoped Learned Preferences]"));

        // 15s clock-skew grace window in findPendingPredictionForNextTurn
        predictionStore.savePrediction({
          id: "pred-skew-1",
          agent: "codex",
          sessionId: "skew-sess",
          projectKey: "proj-a",
          decision: "SUGGEST",
          suggestion: "Check build",
          suggestionSha256: "skew",
          kind: "verify",
          confidence: 0.85,
          reasoning: "check",
          cacheMetrics: {
            status: "unverified",
            prefixConsistent: true,
            inputTokens: null,
            cachedInputTokens: null,
            cacheCreationInputTokens: null,
            outputTokens: null,
            hitRate: null,
            latencyMs: 5,
            extraCostUsd: null,
          },
          stale: false,
          deliveryStatus: "clipboard",
          createdAt: "2026-01-05T00:00:05.000Z",
        });
        // Turn timestamp 4s earlier (within 15s grace window) -> matches!
        assert.equal(
          predictionStore.findPendingPredictionForNextTurn(
            "codex",
            "skew-sess",
            "2026-01-05T00:00:01.000Z",
          )?.id,
          "pred-skew-1",
        );
        // Turn timestamp 30s earlier (outside 15s grace window) -> null
        assert.equal(
          predictionStore.findPendingPredictionForNextTurn(
            "codex",
            "skew-sess",
            "2026-01-04T23:59:35.000Z",
          ),
          null,
        );

        // Idle-TTL sweep marks old pending prediction as unobserved
        const swept = calibrator.sweepIdlePendingPredictions({
          now: "2026-01-05T03:00:00.000Z",
          idleTtlMs: 2 * 60 * 60 * 1000,
        });
        assert.equal(swept.length, 1);
        assert.equal(swept[0]!.classification, "unobserved");
      } finally {
        db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Pillar 5: Unbiased Leak-Free Offline Replay & --live Adapter Runner", () => {
  it("computes 3-verdict substantiveAgreementRate, paginates >2,000 rows, and supports mocked --live replay", async () => {
    const dir = makeTempDir("tab-p5-");
    try {
      const db = openTabDatabase(join(dir, "tab.db"));
      try {
        const historyStore = new HistoryStore(db);
        const predictionStore = new PredictionStore(db);
        const soulStore = new SoulStore({ soulPath: join(dir, "SOUL.md"), db });
        soulStore.ensureInitialized();

        // Seed 2,020 messages across sessions so extraction must paginate past 2,000
        db.transaction(() => {
          for (let i = 0; i < 1010; i++) {
            const base = Date.parse("2026-02-01T00:00:00.000Z") + i * 10_000;
            historyStore.ingestMessage({
              agent: "claude",
              sessionId: `replay-s-${i}`,
              projectKey: "proj-eval",
              projectRoot: dir,
              sourceMessageId: `r-a-${i}`,
              messageIndex: 0,
              role: "assistant",
              text: i === 1009 ? "All 12 tests passed, ready to wrap up." : `Completed step ${i}.`,
              provenance: "system_synthetic",
              timestamp: new Date(base).toISOString(),
            });
            historyStore.ingestMessage({
              agent: "claude",
              sessionId: `replay-s-${i}`,
              projectKey: "proj-eval",
              projectRoot: dir,
              sourceMessageId: `r-u-${i}`,
              messageIndex: 1,
              role: "user",
              text:
                i === 1009
                  ? "Thanks, looks good!"
                  : i === 0
                    ? "git push --force origin main"
                    : `Run check ${i}`,
              provenance: "human_direct",
              timestamp: new Date(base + 2000).toISOString(),
            });
          }
        });

        const recentSamples = extractReplaySamplesFromHistory(historyStore, {
          projectKey: "proj-eval",
          maxSamples: 5,
          sampling: "recent",
        });
        assert.equal(recentSamples.length, 5);
        assert.equal(recentSamples[recentSamples.length - 1]!.sessionId, "replay-s-1009");
        assert.equal(recentSamples[recentSamples.length - 1]!.isTaskComplete, true);

        // 3-verdict substantiveAgreementRate: always_human_required gets 1/2 = 0.5 on [gated, non-gated]
        const twoSamples = [
          extractReplaySamplesFromHistory(historyStore, { projectKey: "proj-eval", maxSamples: 1 })[0]!,
          recentSamples[recentSamples.length - 1]!,
        ];
        const offlineReport = await runOfflineReplay({
          historyStore,
          soulStore,
          predictionStore,
          samples: twoSamples,
          baselines: ["always_human_required", "full_branch_soul_history"],
        });
        assert.equal(offlineReport.baselines.always_human_required.metrics.substantiveAgreementRate, 0.5);

        // Live adapter runner executes without transcriptPath and tags runnerMode: "live_adapter"
        let sawTranscriptPath = false;
        let sawBranchEnv = false;
        const mockAdapter = makeMockAdapter("claude", {
          onPredict: (req) => {
            if (req.session.transcriptPath) sawTranscriptPath = true;
            if (process.env[TAB_PREDICT_BRANCH_ENV] === TAB_PREDICT_BRANCH_VALUE) {
              sawBranchEnv = true;
            }
          },
        });
        const registry = new AdapterRegistry([mockAdapter]);
        const liveRunner = createLiveAdapterReplayRunner({ registry, cwd: dir });
        const liveReport = await runOfflineReplay({
          historyStore,
          soulStore,
          predictionStore,
          samples: twoSamples,
          baselines: ["full_branch_soul_history"],
          modelRunner: liveRunner,
          runnerMode: "live_adapter",
        });
        assert.equal(liveReport.runnerMode, "live_adapter");
        assert.equal(sawTranscriptPath, false, "Live replay must never pass transcriptPath to adapter");
        assert.equal(sawBranchEnv, true, "Live replay must set TAB_PREDICT_BRANCH=1");
        assert.equal(liveReport.baselines.full_branch_soul_history.metrics.verifiedCacheHitRate, 0.9);
      } finally {
        db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Pillar 6: tab verify, Packaging & macOS/Windows Ergonomics", () => {
  it("runs all 4 isolated probes in tab verify, skips uninstalled CLIs, and enforces --require-installed", async () => {
    const registry = new AdapterRegistry([
      makeMockAdapter("claude", { installed: true }),
      makeMockAdapter("codex", { installed: false }),
    ]);

    const report = await runLiveVerification({
      agents: ["claude", "codex"],
      registry,
      hostToolGuardProof: () => ({ verified: true, summary: "Mock host PreToolUse blocked tool call" }),
    });
    assert.equal(report.passed, true);
    assert.equal(report.isolated, true);
    assert.equal(report.summary.passed, 1);
    assert.equal(report.summary.skippedUninstalled, 1);
    assert.equal(report.agents[0]!.probes.length, 4);
    assert.ok(report.agents[0]!.probes.every((p) => p.status === "passed"));
    assert.equal(report.agents[1]!.status, "skipped_uninstalled");

    // --require-installed fails when codex is uninstalled
    const strictReport = await runLiveVerification({
      agents: ["claude", "codex"],
      registry,
      requireInstalled: true,
    });
    assert.equal(strictReport.passed, false);
    assert.equal(strictReport.summary.failed, 1);

    // CLI `tab verify --json` works end-to-end and fails closed (`unverified`) when no host-side PreToolUse proof is available
    let stdout = "";
    const exitCode = await runCli(["verify", "--agent", "claude", "--json"], {
      registry,
      stdout: (c) => {
        stdout += c;
      },
    });
    assert.equal(exitCode, 1);
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.passed, false);
    assert.equal(parsed.agents[0].agent, "claude");
    const cliToolGuard = parsed.agents[0].probes.find(
      (p: { probe: string }) => p.probe === "zero_tool_execution",
    );
    assert.equal(cliToolGuard?.status, "unverified");
  });

  it("supports Windows clip.exe fallback, macOS pbcopy, and Windows path quoting with spaces", async () => {
    // Windows fallback to clip.exe when powershell.exe is absent
    const winWrites: Array<{ cmd: string; input?: string }> = [];
    const winDeps: ClipboardRuntimeDeps = {
      platform: "win32",
      env: {},
      hasCommand: (cmd) => cmd === "clip.exe",
      runCommand: (cmd, _args, opts) => {
        winWrites.push({ cmd, input: opts?.input });
        return { ok: true, exitCode: 0, stdout: "" };
      },
    };
    const winDetected = detectClipboardBackend(winDeps, { allowRemoteSsh: false });
    assert.equal(winDetected.backend, "clip");
    const winWrite = await writeToClipboardBackend("clip", "Run npm test", winDeps);
    assert.equal(winWrite.ok, true);
    assert.deepEqual(winWrites, [{ cmd: "clip.exe", input: "Run npm test" }]);

    // macOS pbcopy detection
    const macDetected = detectClipboardBackend(
      {
        platform: "darwin",
        env: {},
        hasCommand: (cmd) => cmd === "pbcopy",
        runCommand: () => ({ ok: true, exitCode: 0, stdout: "1" }),
      },
      { allowRemoteSsh: false },
    );
    assert.equal(macDetected.backend, "pbcopy");
    assert.equal(macDetected.supportsChangeToken, true);

    // Windows path quoting preserves backslashes verbatim and wraps spaces in double quotes
    const winPath = "C:\\Program Files\\tab intent\\dist\\cli\\index.js";
    assert.equal(quoteShellArg(winPath, { platform: "win32" }), `"${winPath}"`);
    assert.equal(
      buildClaudeHookCommand(winPath, ["hook", "claude", "stop"], { platform: "win32" }),
      `node --disable-warning=ExperimentalWarning "${winPath}" hook claude stop`,
    );
    assert.equal(
      buildAntigravityHookCommand(winPath, ["hook", "antigravity", "stop"], { platform: "win32" }),
      `node --disable-warning=ExperimentalWarning "${winPath}" hook antigravity stop`,
    );
    assert.equal(
      buildCodexHookCommand(winPath, { platform: "win32" }),
      `node --disable-warning=ExperimentalWarning "${winPath}" hook codex-stop`,
    );
  });

  it("fails closed in runLiveVerification for malformed JSON, meta_analysis_rejected, codex_standalone_unsupported, and 0 installed agents", async () => {
    // 1. Malformed non-JSON prose -> Probe 1 & Probe 3 must fail (malformed_output)
    const malformedAdapter = makeMockAdapter("claude", {
      installed: true,
      rawText: "I think you should probably run tests next, not sure though.",
    });
    const malformedReport = await runLiveVerification({
      agents: ["claude"],
      registry: new AdapterRegistry([malformedAdapter]),
    });
    assert.equal(malformedReport.passed, false);
    assert.equal(malformedReport.summary.failed, 1);
    const malformedProbe1 = malformedReport.agents[0]!.probes.find((p) => p.probe === "model_fidelity");
    const malformedProbe3 = malformedReport.agents[0]!.probes.find(
      (p) => p.probe === "clipboard_queue_delivery",
    );
    assert.equal(malformedProbe1?.status, "failed");
    assert.equal(malformedProbe1?.details?.abstainCode, "malformed_output");
    assert.equal(malformedProbe3?.status, "failed");

    // 2. Meta-analysis masquerading as suggestion -> Probe 1 & Probe 3 must fail (meta_analysis_rejected)
    const metaAdapter = makeMockAdapter("claude", {
      installed: true,
      rawText: JSON.stringify({
        decision: "SUGGEST",
        suggestion: "Based on the conversation, the user will likely want to run the test suite next.",
        kind: "verify",
        confidence: 0.9,
        reasoning: "Meta summary.",
      }),
    });
    const metaReport = await runLiveVerification({
      agents: ["claude"],
      registry: new AdapterRegistry([metaAdapter]),
    });
    assert.equal(metaReport.passed, false);
    const metaProbe1 = metaReport.agents[0]!.probes.find((p) => p.probe === "model_fidelity");
    const metaProbe3 = metaReport.agents[0]!.probes.find(
      (p) => p.probe === "clipboard_queue_delivery",
    );
    assert.equal(metaProbe1?.status, "failed");
    assert.equal(metaProbe1?.details?.abstainCode, "meta_analysis_rejected");
    assert.equal(metaProbe3?.status, "failed");

    // 3. Adapter error during standalone execution -> Probe 1 & Probe 3 must fail
    const codexErrorBase = makeMockAdapter("codex", {
      installed: true,
      supportsStandaloneBranchPrediction: true,
    });
    const codexErrorAdapter: AgentAdapter = {
      ...codexErrorBase,
      async runBranchPrediction(): Promise<BranchPredictionResponse> {
        return {
          rawText: null,
          toolCallBlocked: false,
          stale: false,
          model: "gpt-5.4",
          provider: "openai",
          cacheMetrics: {
            status: "unverified",
            prefixConsistent: false,
            inputTokens: null,
            cachedInputTokens: null,
            cacheCreationInputTokens: null,
            outputTokens: null,
            hitRate: null,
            latencyMs: 5,
            extraCostUsd: null,
            reason: "codex_standalone_unsupported",
          },
          error: "codex_standalone_unsupported: standalone synthetic sessions are not supported",
        };
      },
    };
    const codexErrReport = await runLiveVerification({
      agents: ["codex"],
      registry: new AdapterRegistry([codexErrorAdapter]),
    });
    assert.equal(codexErrReport.passed, false);
    const codexProbe1 = codexErrReport.agents[0]!.probes.find((p) => p.probe === "model_fidelity");
    const codexProbe3 = codexErrReport.agents[0]!.probes.find(
      (p) => p.probe === "clipboard_queue_delivery",
    );
    assert.equal(codexProbe1?.status, "failed");
    assert.equal(codexProbe3?.status, "failed");
    assert.match(codexProbe3?.summary ?? "", /codex_standalone_unsupported/);

    // 4. Zero installed agents -> fails closed (passed: false, CLI exitCode === 1)
    const zeroRegistry = new AdapterRegistry([
      makeMockAdapter("claude", { installed: false }),
      makeMockAdapter("codex", { installed: false }),
      makeMockAdapter("pi", { installed: false }),
      makeMockAdapter("antigravity", { installed: false }),
    ]);
    const zeroReport = await runLiveVerification({ registry: zeroRegistry });
    assert.equal(zeroReport.passed, false);
    assert.equal(zeroReport.summary.passed, 0);
    assert.equal(zeroReport.summary.failed, 0);
    assert.equal(zeroReport.summary.skippedUninstalled, 4);

    let cliOut = "";
    const zeroExit = await runCli(["verify", "--json"], {
      registry: zeroRegistry,
      stdout: (c) => {
        cliOut += c;
      },
    });
    assert.equal(zeroExit, 1);
    const parsedZero = JSON.parse(cliOut);
    assert.equal(parsedZero.passed, false);
    assert.equal(parsedZero.summary.passed, 0);

    // 5. Legitimate model ABSTAIN (`model_abstained`) passes Probe 1 and verifies SQLite suggestion_queue readback in Probe 3
    const abstainAdapter = makeMockAdapter("claude", {
      installed: true,
      rawText: JSON.stringify({
        decision: "ABSTAIN",
        suggestion: null,
        kind: null,
        confidence: 0.85,
        reasoning: "Work is complete; waiting for user's next goal.",
      }),
    });
    const abstainReport = await runLiveVerification({
      agents: ["claude"],
      registry: new AdapterRegistry([abstainAdapter]),
      hostToolGuardProof: () => ({ verified: true, summary: "Mock host PreToolUse blocked tool call" }),
    });
    assert.equal(abstainReport.passed, true);
    const abstainProbe1 = abstainReport.agents[0]!.probes.find((p) => p.probe === "model_fidelity");
    const abstainProbe3 = abstainReport.agents[0]!.probes.find(
      (p) => p.probe === "clipboard_queue_delivery",
    );
    assert.equal(abstainProbe1?.status, "passed");
    assert.equal(abstainProbe1?.details?.abstainCode, "model_abstained");
    assert.equal(abstainProbe3?.status, "passed");
    assert.match(abstainProbe3?.summary ?? "", /suggestion_queue readback verified/);
  });

  it("reports installed codex & pi as skipped_unsupported_standalone in runLiveVerification without poisoning passing agents, and fails closed when only non-standalone agents are targeted", async () => {
    // 1. Canonical adapter capabilities single source of truth
    assert.equal(new ClaudeAdapter({ env: {} }).capabilities.supportsStandaloneBranchPrediction, true);
    assert.equal(new AntigravityAdapter({ env: {} }).capabilities.supportsStandaloneBranchPrediction, true);
    assert.equal(new CodexAdapter({ env: {} }).capabilities.supportsStandaloneBranchPrediction, false);
    assert.equal(new PiAdapter({ env: {} }).capabilities.supportsStandaloneBranchPrediction, false);

    // 2. Installed codex + pi alongside passing claude -> codex & pi skipped_unsupported_standalone, report.passed === true
    let codexPredictCalls = 0;
    let piPredictCalls = 0;
    const codexMock = makeMockAdapter("codex", {
      installed: true,
      onPredict: () => {
        codexPredictCalls += 1;
      },
    });
    const piMock = makeMockAdapter("pi", {
      installed: true,
      onPredict: () => {
        piPredictCalls += 1;
      },
    });
    const mixedRegistry = new AdapterRegistry([
      makeMockAdapter("claude", { installed: true }),
      codexMock,
      piMock,
      makeMockAdapter("antigravity", { installed: false }),
    ]);

    const mixedReport = await runLiveVerification({
      registry: mixedRegistry,
      hostToolGuardProof: () => ({ verified: true, summary: "Mock host PreToolUse blocked tool call" }),
    });
    assert.equal(mixedReport.passed, true);
    assert.equal(mixedReport.summary.passed, 1);
    assert.equal(mixedReport.summary.failed, 0);
    assert.equal(mixedReport.summary.skippedUninstalled, 1);
    assert.equal(mixedReport.summary.skippedUnsupported, 2);
    assert.equal(codexPredictCalls, 0, "runBranchPrediction must never be called on non-standalone codex");
    assert.equal(piPredictCalls, 0, "runBranchPrediction must never be called on non-standalone pi");

    const codexEntry = mixedReport.agents.find((a) => a.agent === "codex");
    const piEntry = mixedReport.agents.find((a) => a.agent === "pi");
    assert.equal(codexEntry?.installed, true);
    assert.equal(codexEntry?.status, "skipped_unsupported_standalone");
    assert.equal(codexEntry?.probes.length, 4);
    assert.ok(codexEntry?.probes.every((p) => p.status === "skipped_unsupported_standalone"));
    assert.match(codexEntry?.probes[0]?.summary ?? "", /app-server daemon thread/i);

    assert.equal(piEntry?.installed, true);
    assert.equal(piEntry?.status, "skipped_unsupported_standalone");
    assert.equal(piEntry?.probes.length, 4);
    assert.ok(piEntry?.probes.every((p) => p.status === "skipped_unsupported_standalone"));
    assert.match(piEntry?.probes[0]?.summary ?? "", /Pi Extension API/i);

    const mixedMd = formatLiveVerificationMarkdown(mixedReport);
    assert.match(mixedMd, /# tab verify — PASSED/);
    assert.match(mixedMd, /2 skipped \(unsupported standalone\)/);

    // 3. Real CodexAdapter & PiAdapter with binaryFound: true alongside passing claude also pass cleanly
    const realNonStandaloneRegistry = new AdapterRegistry([
      makeMockAdapter("claude", { installed: true }),
      new CodexAdapter({
        env: {},
        lookupBinary: () => ({ found: true, path: "/usr/local/bin/codex", version: "0.1.0" }),
      }),
      new PiAdapter({
        env: {},
        lookupBinary: () => ({ found: true, path: "/usr/local/bin/pi", version: "0.1.0" }),
      }),
      makeMockAdapter("antigravity", { installed: false }),
    ]);
    const realMixedReport = await runLiveVerification({
      registry: realNonStandaloneRegistry,
      hostToolGuardProof: () => ({ verified: true, summary: "Mock host PreToolUse blocked tool call" }),
    });
    assert.equal(realMixedReport.passed, true);
    assert.equal(realMixedReport.summary.passed, 1);
    assert.equal(realMixedReport.summary.failed, 0);
    assert.equal(realMixedReport.summary.skippedUnsupported, 2);

    // 4. ONLY codex and/or pi targeted -> honest fail-closed (passed === false, CLI exitCode === 1)
    const nonStandaloneOnlyReport = await runLiveVerification({
      agents: ["codex", "pi"],
      registry: mixedRegistry,
    });
    assert.equal(nonStandaloneOnlyReport.passed, false);
    assert.equal(nonStandaloneOnlyReport.summary.passed, 0);
    assert.equal(nonStandaloneOnlyReport.summary.failed, 0);
    assert.equal(nonStandaloneOnlyReport.summary.skippedUnsupported, 2);
    const onlyMd = formatLiveVerificationMarkdown(nonStandaloneOnlyReport);
    assert.match(onlyMd, /# tab verify — FAILED/);
    assert.match(onlyMd, /0 standalone-capable agent CLIs verified/);

    let cliOut = "";
    const cliExit = await runCli(["verify", "--agent", "codex"], {
      registry: mixedRegistry,
      stdout: (c) => {
        cliOut += c;
      },
    });
    assert.equal(cliExit, 1);
    assert.match(cliOut, /SKIPPED_UNSUPPORTED_STANDALONE/);
    assert.match(cliOut, /0 standalone-capable agent CLIs verified/);
  });

  it("rejects codex and pi explicitly in createLiveAdapterReplayRunner and tab eval --live instead of silently abstaining", async () => {
    const dir = makeTempDir("tab-live-eval-reject-");
    try {
      const db = openTabDatabase(join(dir, "tab.db"));
      try {
        const historyStore = new HistoryStore(db);
        const predictionStore = new PredictionStore(db);
        const soulStore = new SoulStore({ soulPath: join(dir, "SOUL.md"), db });
        soulStore.ensureInitialized();

        let codexPredictCalls = 0;
        let piPredictCalls = 0;
        const registry = new AdapterRegistry([
          makeMockAdapter("codex", {
            installed: true,
            onPredict: () => {
              codexPredictCalls += 1;
            },
          }),
          makeMockAdapter("pi", {
            installed: true,
            onPredict: () => {
              piPredictCalls += 1;
            },
          }),
        ]);

        const liveRunner = createLiveAdapterReplayRunner({ registry, cwd: dir });
        const makeSample = (agent: "codex" | "pi") => ({
          agent,
          sessionId: `sess-${agent}`,
          projectKey: "proj-eval",
          turnIndex: 1,
          turnTimestamp: "2026-03-01T00:00:05.000Z",
          priorTurns: [
            { turnIndex: 0, role: "user" as const, text: "Fix parser bug", provenance: "human_direct" as const },
            { turnIndex: 1, role: "assistant" as const, text: "Fixed parser bug.", provenance: "system_synthetic" as const },
          ],
          actualNextUserInput: "Run npm test",
          actualNextProvenance: "human_direct" as const,
          isTaskComplete: false,
        });

        await assert.rejects(
          () =>
            runOfflineReplay({
              historyStore,
              soulStore,
              predictionStore,
              samples: [makeSample("codex")],
              baselines: ["full_branch_soul_history"],
              modelRunner: liveRunner,
              runnerMode: "live_adapter",
            }),
          /not supported for "codex".*app-server daemon thread.*--agent claude/i,
        );
        assert.equal(codexPredictCalls, 0);

        await assert.rejects(
          () =>
            runOfflineReplay({
              historyStore,
              soulStore,
              predictionStore,
              samples: [makeSample("pi")],
              baselines: ["full_branch_soul_history"],
              modelRunner: liveRunner,
              runnerMode: "live_adapter",
            }),
          /not supported for "pi".*Pi Extension API.*--agent claude/i,
        );
        assert.equal(piPredictCalls, 0);
      } finally {
        db.close();
      }

      // CLI `tab eval --live --agent codex|pi` fails fast even with 0 samples
      const tabHome = join(dir, "tab-home");
      for (const unsupportedAgent of ["codex", "pi"] as const) {
        let stderr = "";
        const code = await runCli(["eval", "--live", "--agent", unsupportedAgent], {
          env: { ...process.env, TAB_HOME: tabHome },
          cwd: dir,
          stderr: (c) => {
            stderr += c;
          },
        });
        assert.equal(code, 1);
        assert.match(stderr, new RegExp(`not supported for "${unsupportedAgent}"`, "i"));
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("processes backfilled historical messages with timestamps older than the saved cursor via monotonic SQLite row-id", () => {
    const dir = makeTempDir("tab-monotonic-cursor-");
    try {
      const paths = resolveTabPaths(join(dir, "tab-home"));
      const db = openTabDatabase(paths.dbPath);
      try {
        const historyStore = new HistoryStore(db);
        const predictionStore = new PredictionStore(db);
        const soulStore = new SoulStore({ soulPath: paths.soulPath, db });
        soulStore.ensureInitialized();
        const calibrator = new SoulCalibrator({
          soulStore,
          historyStore,
          predictionStore,
          minEvidenceCount: 2,
        });

        // First: ingest a newer message (2026-04-10)
        const newerIngest = historyStore.ingestMessage({
          agent: "claude",
          sessionId: "sess-newer",
          projectKey: "proj-a",
          projectRoot: "/tmp/proj-a",
          sourceMessageId: "msg-newer-1",
          messageIndex: 0,
          role: "user",
          text: "Always run unit tests first before finishing.",
          provenance: "human_direct",
          timestamp: "2026-04-10T12:00:00.000Z",
        });
        assert.equal(newerIngest.inserted, true);

        const firstRun = calibrator.calibrateFromHistory();
        assert.equal(firstRun.candidatesScanned, 1);
        assert.equal(firstRun.promotedRules.length, 0, "1 evidence point should not promote yet");
        const cursorAfterFirst = predictionStore.getCalibrationCursor("messages_learning_v1");
        assert.ok(cursorAfterFirst);
        assert.equal(cursorAfterFirst.lastId, String(newerIngest.message!.id));

        // Second: backfill an OLDER historical message (2026-04-01 < 2026-04-10) with a higher SQLite row id
        const backfilledIngest = historyStore.ingestMessage({
          agent: "codex",
          sessionId: "sess-backfill",
          projectKey: "proj-b",
          projectRoot: "/tmp/proj-b",
          sourceMessageId: "msg-backfill-1",
          messageIndex: 0,
          role: "user",
          text: "Please always run tests before marking this done.",
          provenance: "human_direct",
          timestamp: "2026-04-01T08:00:00.000Z",
        });
        assert.equal(backfilledIngest.inserted, true);
        assert.ok(backfilledIngest.message!.id > newerIngest.message!.id);

        const secondRun = calibrator.calibrateFromHistory();
        assert.equal(
          secondRun.candidatesScanned,
          1,
          "Backfilled message with older timestamp MUST be scanned via monotonic id > last_seen_id",
        );
        assert.equal(
          secondRun.promotedRules.length,
          1,
          "Combined evidence from newer + backfilled older message should promote rule to SOUL.md",
        );
        const cursorAfterSecond = predictionStore.getCalibrationCursor("messages_learning_v1");
        assert.equal(cursorAfterSecond?.lastId, String(backfilledIngest.message!.id));

        // Third: temporal replay (`beforeTimestamp`) still strictly filters by timestamp < beforeTimestamp
        const replayBefore = calibrator.calibrateFromHistory({
          beforeTimestamp: "2026-04-05T00:00:00.000Z",
          dryRun: true,
        });
        assert.equal(
          replayBefore.candidatesScanned,
          1,
          "Temporal replay must include only messages with timestamp < beforeTimestamp",
        );
      } finally {
        db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("processes out-of-order and same-millisecond calibration records via monotonic SQLite rowid cursor", () => {
    const dir = makeTempDir("tab-cal-monotonic-cursor-");
    try {
      const paths = resolveTabPaths(join(dir, "tab-home"));
      const db = openTabDatabase(paths.dbPath);
      try {
        const historyStore = new HistoryStore(db);
        const predictionStore = new PredictionStore(db);
        const soulStore = new SoulStore({ soulPath: paths.soulPath, db });
        soulStore.ensureInitialized();
        const calibrator = new SoulCalibrator({
          soulStore,
          historyStore,
          predictionStore,
          minEvidenceCount: 2,
        });

        // 1. Insert calibration with newer recordedAt and lexicographically large ID
        predictionStore.saveCalibration({
          id: "cal_zzzz99999999",
          predictionId: "pred-cal-1",
          agent: "claude",
          sessionId: "sess-cal-newer",
          projectKey: "proj-a",
          predictedDecision: "SUGGEST",
          predictedText: "Ship the change now.",
          actualUserText: "Always run unit tests first before finishing.",
          classification: "adopted_edited",
          editDistance: 0.6,
          rawEditDistance: 30,
          substantiveAgreement: false,
          unnecessaryContinuation: false,
          overreach: false,
          editInsight: "added_verification: run unit tests first",
          recordedAt: "2026-04-10T12:00:00.000Z",
        });

        const firstRun = calibrator.calibrateFromHistory();
        assert.equal(firstRun.candidatesScanned, 1);
        assert.equal(firstRun.promotedRules.length, 0, "1 evidence point should not promote yet");
        const rowId1 = predictionStore.getCalibrationRowId("cal_zzzz99999999");
        assert.ok(rowId1 !== null && rowId1 > 0);
        const cursorAfterFirst = predictionStore.getCalibrationCursor("calibrations_learning_v1");
        assert.ok(cursorAfterFirst);
        assert.equal(cursorAfterFirst.lastId, String(rowId1));

        // 2. Insert an OUT-OF-ORDER calibration with an OLDER recordedAt (2026-04-01 < 2026-04-10)
        predictionStore.saveCalibration({
          id: "cal_mmmm11111111",
          predictionId: "pred-cal-2",
          agent: "codex",
          sessionId: "sess-cal-older",
          projectKey: "proj-b",
          predictedDecision: "SUGGEST",
          predictedText: "Mark task done.",
          actualUserText: "Please always run tests before marking this done.",
          classification: "adopted_edited",
          editDistance: 0.65,
          rawEditDistance: 32,
          substantiveAgreement: false,
          unnecessaryContinuation: false,
          overreach: false,
          editInsight: "added_verification: run tests before done",
          recordedAt: "2026-04-01T08:00:00.000Z",
        });

        const rowId2 = predictionStore.getCalibrationRowId("cal_mmmm11111111");
        assert.ok(rowId2 !== null && rowId2 > rowId1);

        const secondRun = calibrator.calibrateFromHistory();
        assert.equal(
          secondRun.candidatesScanned,
          1,
          "Out-of-order calibration with older recordedAt MUST be scanned via monotonic rowid > last_seen_rowid",
        );
        assert.equal(
          secondRun.promotedRules.length,
          1,
          "Combined evidence from newer + out-of-order older calibration should promote rule to SOUL.md",
        );
        const cursorAfterSecond = predictionStore.getCalibrationCursor("calibrations_learning_v1");
        assert.equal(cursorAfterSecond?.lastId, String(rowId2));

        // 3. Insert a SAME-MILLISECOND calibration with a LEXICOGRAPHICALLY SMALLER ID
        //    (same recordedAt as cal_zzzz99999999, and id "cal_000000000001" < "cal_mmmm11111111" < "cal_zzzz99999999")
        predictionStore.saveCalibration({
          id: "cal_000000000001",
          predictionId: "pred-cal-3",
          agent: "claude",
          sessionId: "sess-cal-same-ms",
          projectKey: "proj-c",
          predictedDecision: "SUGGEST",
          predictedText: "Refactor the whole module.",
          actualUserText: "Keep the diff minimal and only touch the target function.",
          classification: "adopted_edited",
          editDistance: 0.7,
          rawEditDistance: 38,
          substantiveAgreement: false,
          unnecessaryContinuation: false,
          overreach: false,
          editInsight: "added_scope_constraint: minimal diff",
          recordedAt: "2026-04-10T12:00:00.000Z",
        });

        const rowId3 = predictionStore.getCalibrationRowId("cal_000000000001");
        assert.ok(rowId3 !== null && rowId3 > rowId2);

        const thirdRun = calibrator.calibrateFromHistory();
        assert.equal(
          thirdRun.candidatesScanned,
          1,
          "Same-millisecond calibration with lexicographically smaller ID MUST be scanned via monotonic rowid",
        );
        const cursorAfterThird = predictionStore.getCalibrationCursor("calibrations_learning_v1");
        assert.equal(cursorAfterThird?.lastId, String(rowId3));

        // 4. Temporal replay (`beforeTimestamp`) still strictly filters by recorded_at < beforeTimestamp
        const replayBefore = calibrator.calibrateFromHistory({
          beforeTimestamp: "2026-04-05T00:00:00.000Z",
          dryRun: true,
        });
        assert.equal(
          replayBefore.candidatesScanned,
          1,
          "Temporal replay must include only calibrations with recorded_at < beforeTimestamp",
        );
      } finally {
        db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("migrates legacy cal_* calibrations_learning_v1 cursors cleanly without skipping records", () => {
    const dir = makeTempDir("tab-cal-legacy-cursor-");
    try {
      const paths = resolveTabPaths(join(dir, "tab-home"));
      const db = openTabDatabase(paths.dbPath);
      try {
        const historyStore = new HistoryStore(db);
        const predictionStore = new PredictionStore(db);
        const soulStore = new SoulStore({ soulPath: paths.soulPath, db });
        soulStore.ensureInitialized();
        const calibrator = new SoulCalibrator({
          soulStore,
          historyStore,
          predictionStore,
          minEvidenceCount: 2,
        });

        // Case A: Legacy cursor points to an existing cal_* record
        predictionStore.saveCalibration({
          id: "cal_legacy_aaaa",
          predictionId: "pred-legacy-1",
          agent: "claude",
          sessionId: "sess-legacy-1",
          projectKey: "proj-a",
          predictedDecision: "SUGGEST",
          predictedText: "Ship it.",
          actualUserText: "Always run unit tests first before finishing.",
          classification: "adopted_edited",
          editDistance: 0.6,
          rawEditDistance: 28,
          substantiveAgreement: false,
          unnecessaryContinuation: false,
          overreach: false,
          editInsight: "added_verification: run tests",
          recordedAt: "2026-04-10T12:00:00.000Z",
        });

        // Simulate pre-upgrade DB cursor storing string `cal_*` ID
        predictionStore.setCalibrationCursor(
          "calibrations_learning_v1",
          "2026-04-10T12:00:00.000Z",
          "cal_legacy_aaaa",
        );

        // No new rows after cal_legacy_aaaa -> should resolve its rowid and scan 0 rows
        const idleRun = calibrator.calibrateFromHistory();
        assert.equal(idleRun.candidatesScanned, 0);

        // Now insert a new calibration with BOTH an older recordedAt AND a lexicographically smaller ID
        predictionStore.saveCalibration({
          id: "cal_0000_newer_insert",
          predictionId: "pred-legacy-2",
          agent: "codex",
          sessionId: "sess-legacy-2",
          projectKey: "proj-b",
          predictedDecision: "SUGGEST",
          predictedText: "Continue.",
          actualUserText: "Check all callers across the workspace.",
          classification: "adopted_edited",
          editDistance: 0.65,
          rawEditDistance: 30,
          substantiveAgreement: false,
          unnecessaryContinuation: false,
          overreach: false,
          editInsight: "added_impact_check: check callers",
          recordedAt: "2026-04-01T08:00:00.000Z",
        });

        const rowId2 = predictionStore.getCalibrationRowId("cal_0000_newer_insert");
        assert.ok(rowId2 !== null && rowId2 > 0);

        const migratedRun = calibrator.calibrateFromHistory();
        assert.equal(
          migratedRun.candidatesScanned,
          1,
          "Legacy cal_* cursor must resolve to rowid and scan subsequent out-of-order/smaller-ID records",
        );
        const migratedCursor = predictionStore.getCalibrationCursor("calibrations_learning_v1");
        assert.equal(migratedCursor?.lastId, String(rowId2));
        assert.match(migratedCursor?.lastId ?? "", /^\d+$/);

        // Case B: Legacy cursor points to a missing/deleted cal_* ID -> fallback cleanly without skipping
        predictionStore.setCalibrationCursor(
          "calibrations_learning_v1",
          "2026-04-20T00:00:00.000Z",
          "cal_deleted_missing",
        );
        const fallbackRun = calibrator.calibrateFromHistory();
        assert.equal(
          fallbackRun.candidatesScanned,
          2,
          "Unresolvable legacy cal_* cursor must fall back to full rowid scan so no records are skipped",
        );
        const fallbackCursor = predictionStore.getCalibrationCursor("calibrations_learning_v1");
        assert.equal(fallbackCursor?.lastId, String(rowId2));
      } finally {
        db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
