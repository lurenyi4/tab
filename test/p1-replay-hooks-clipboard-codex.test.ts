import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import {
  createDefaultConfig,
  deriveProjectIdentity,
  ensureTabHome,
  resolveTabPaths,
  saveConfig,
  type AgentId,
  type VisibleTurn,
} from "../src/core/index.ts";
import { AdapterRegistry } from "../src/adapters/registry.ts";
import type { AgentAdapter } from "../src/adapters/types.ts";
import { CodexAdapter, StdioJsonRpcTransport } from "../src/adapters/codex/index.ts";
import tabPiExtension, {
  type PiAgentMessage,
  type PiAssistantMessage,
  type PiEventHandler,
  type PiExtensionAPI,
  type PiExtensionContext,
} from "../src/adapters/pi/extension.ts";
import { handleStopHookCommand } from "../src/cli/hook-handler.ts";
import {
  ClipboardManager,
  createDefaultClipboardDeps,
  type ClipboardRuntimeDeps,
} from "../src/clipboard/index.ts";
import { runOfflineReplay, type ReplayTurnSample } from "../src/eval/index.ts";
import { buildSessionGateKey, V2GovernanceGate } from "../src/governance/index.ts";
import {
  createPredictionStoreV2Persistence,
  TabOrchestrator,
} from "../src/predictor/orchestrator.ts";
import { SoulStore } from "../src/soul/index.ts";
import { HistoryStore, openTabDatabase, PredictionStore } from "../src/storage/index.ts";

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeMockAdapter(options: {
  agent?: AgentId;
  cwd: string;
  fingerprint?: string;
  supportsV2ContinuationInject?: boolean;
  getRawText: () => string;
}): AgentAdapter {
  const agent = options.agent ?? "claude";
  const capabilities = {
    agent,
    displayName: `Mock ${agent}`,
    supportsNativeFork: true,
    supportsStandaloneBranchPrediction: true,
    supportsToolBlockingWithPrefixIntact: true,
    exposesCacheTokenMetrics: true,
    supportsStopHook: true,
    supportsAsyncStopHook: true,
    supportsV2ContinuationInject: options.supportsV2ContinuationInject ?? true,
    knownCaveats: [],
  };
  return {
    id: agent,
    capabilities,
    detect: async () => ({
      agent,
      binaryFound: true,
      installed: true,
      hookFiles: [],
    }),
    doctor: async () => ({
      agent,
      overall: "ready",
      capabilities,
      installStatus: { agent, binaryFound: true, installed: true, hookFiles: [] },
      checks: [],
    }),
    planInstall: async () => ({ agent, changes: [] }),
    install: async () => ({ agent, changes: [] }),
    planUninstall: async () => ({ agent, changes: [] }),
    uninstall: async () => ({ agent, changes: [] }),
    parseStopEvent: () => null,
    parseTranscript: async () => ({
      agent,
      sessionId: "mock-sess",
      cwd: options.cwd,
      turns: [],
      lastAssistantReply: null,
      totalRecordsParsed: 0,
      compacted: false,
      warnings: [],
    }),
    snapshotSessionFingerprint: async () => options.fingerprint ?? "fp-1",
    runBranchPrediction: async () => ({
      rawText: options.getRawText(),
      toolCallBlocked: false,
      stale: false,
      model: "claude-sonnet-4-6",
      provider: "anthropic",
      cacheMetrics: {
        status: "verified_hit",
        prefixConsistent: true,
        inputTokens: 1000,
        cachedInputTokens: 900,
        cacheCreationInputTokens: 0,
        outputTokens: 32,
        hitRate: 0.9,
        latencyMs: 25,
        extraCostUsd: null,
      },
    }),
  };
}

describe("P1 fixes: replay preference revisions, repeated hook prompts, Pi clipboard reload, Codex settlement", () => {
  // -------------------------------------------------------------------------
  // Defect 1: Offline replay leaks future project preference updates
  // -------------------------------------------------------------------------
  it("Defect 1: reconstructs point-in-time project preferences from append-only revisions without leaking future updates", async () => {
    const dir = makeTempDir("tab-p1-replay-prefs-");
    const db = openTabDatabase(join(dir, "tab.db"));
    try {
      const historyStore = new HistoryStore(db);
      const predictionStore = new PredictionStore(db);
      const soulStore = new SoulStore({ soulPath: join(dir, "SOUL.md"), db });
      soulStore.ensureInitialized();

      const projectKey = "proj-temporal";
      const t1 = "2026-12-01T10:00:00.000Z";
      const turnTs = "2026-12-05T10:00:00.000Z";
      const t2 = "2026-12-10T10:00:00.000Z";

      // Initial preference learned before the replayed turn
      predictionStore.upsertProjectPreference({
        projectKey,
        preferenceKey: "test_runner",
        judgment: "EARLY_V1_PREF: run npm test",
        action: "Suggest `npm test` after edits",
        evidence: [
          {
            agent: "claude",
            sessionId: "s-early",
            projectKey,
            messageIndex: 1,
            timestamp: t1,
            excerpt: "run npm test",
          },
        ],
        timestamp: t1,
      });

      // Later preference update AFTER the replayed turn (overwrites mutable project_preferences row!)
      predictionStore.upsertProjectPreference({
        projectKey,
        preferenceKey: "test_runner",
        judgment: "FUTURE_V2_LEAK_SENTINEL: switched to vitest",
        action: "Suggest `npx vitest run` after edits",
        evidence: [
          {
            agent: "claude",
            sessionId: "s-early",
            projectKey,
            messageIndex: 1,
            timestamp: t1,
            excerpt: "run npm test",
          },
          {
            agent: "claude",
            sessionId: "s-future",
            projectKey,
            messageIndex: 2,
            timestamp: t2,
            excerpt: "use vitest now",
          },
        ],
        timestamp: t2,
      });

      // Unscoped lookup sees latest (t2) state
      const currentPrefs = predictionStore.listProjectPreferences(projectKey);
      assert.equal(currentPrefs.length, 1);
      assert.match(currentPrefs[0]!.judgment, /FUTURE_V2_LEAK_SENTINEL/);
      assert.equal(currentPrefs[0]!.evidenceCount, 2);

      // Point-in-time lookup before turnTs sees ONLY the t1 revision
      const historicalPrefs = predictionStore.listProjectPreferences(projectKey, {
        asOf: "2026-12-05T09:59:59.999Z",
      });
      assert.equal(historicalPrefs.length, 1);
      assert.equal(historicalPrefs[0]!.judgment, "EARLY_V1_PREF: run npm test");
      assert.equal(historicalPrefs[0]!.action, "Suggest `npm test` after edits");
      assert.equal(historicalPrefs[0]!.updatedAt, t1);
      assert.equal(historicalPrefs[0]!.evidenceCount, 1);
      assert.doesNotMatch(historicalPrefs[0]!.judgment, /FUTURE_V2_LEAK_SENTINEL/);

      // Offline replay injects t1 preference and NEVER leaks t2 into the prompt suffix
      const seenPrompts: string[] = [];
      const sample: ReplayTurnSample = {
        agent: "claude",
        sessionId: "s-replay",
        projectKey,
        turnIndex: 2,
        turnTimestamp: turnTs,
        priorTurns: [
          {
            turnIndex: 0,
            role: "user",
            text: "Fix parser edge case",
            provenance: "human_direct",
            timestamp: "2026-12-05T09:58:00.000Z",
          },
          {
            turnIndex: 1,
            role: "assistant",
            text: "Fixed the parser edge case.",
            provenance: "unknown",
            timestamp: "2026-12-05T09:59:00.000Z",
          },
        ],
        actualNextUserInput: "run npm test",
        actualNextProvenance: "human_direct",
      };

      const report = await runOfflineReplay({
        historyStore,
        soulStore,
        predictionStore,
        baselines: ["full_branch_soul_history"],
        samples: [sample],
        modelRunner: async (input) => {
          seenPrompts.push(input.promptSuffix);
          return {
            prediction: {
              decision: "SUGGEST",
              suggestion: "run npm test",
              kind: "verify",
              confidence: 0.9,
              reasoning: "Verify parser fix",
              cacheMetrics: {
                status: "unverified",
                prefixConsistent: true,
                inputTokens: null,
                cachedInputTokens: null,
                cacheCreationInputTokens: null,
                outputTokens: null,
                hitRate: null,
                latencyMs: 1,
                extraCostUsd: null,
              },
            },
          };
        },
      });

      assert.equal(report.leakFreeVerified, true);
      assert.equal(seenPrompts.length, 1);
      assert.ok(seenPrompts[0]!.includes("EARLY_V1_PREF"));
      assert.ok(!seenPrompts[0]!.includes("FUTURE_V2_LEAK_SENTINEL"));
      assert.ok(!seenPrompts[0]!.includes("vitest"));
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Defect 1 (negative): runOfflineReplay throws deterministically if project_preferences leaks updatedAt or evidence >= turnTimestamp", async () => {
    const dir = makeTempDir("tab-p1-replay-leak-assert-");
    const db = openTabDatabase(join(dir, "tab.db"));
    try {
      const historyStore = new HistoryStore(db);
      const soulStore = new SoulStore({ soulPath: join(dir, "SOUL.md"), db });
      soulStore.ensureInitialized();

      const projectKey = "proj-leak";
      const turnTs = "2026-12-05T10:00:00.000Z";
      const sample: ReplayTurnSample = {
        agent: "claude",
        sessionId: "s-leak",
        projectKey,
        turnIndex: 1,
        turnTimestamp: turnTs,
        priorTurns: [
          {
            turnIndex: 0,
            role: "user",
            text: "Add unit tests",
            provenance: "human_direct",
            timestamp: "2026-12-05T09:58:00.000Z",
          },
        ],
        actualNextUserInput: "run tests",
        actualNextProvenance: "human_direct",
      };

      // Case A: createdAt < turnTs, but updatedAt >= turnTs
      const leakyUpdatedStore = {
        listProjectPreferences: () => [
          {
            id: "pp_leak_updated",
            projectKey,
            preferenceKey: "runner",
            judgment: "Future updated judgment",
            action: "Future updated action",
            evidenceCount: 1,
            evidence: [],
            createdAt: "2026-12-01T10:00:00.000Z",
            updatedAt: "2026-12-06T10:00:00.000Z",
          },
        ],
      } as unknown as PredictionStore;

      await assert.rejects(
        () =>
          runOfflineReplay({
            historyStore,
            soulStore,
            predictionStore: leakyUpdatedStore,
            baselines: ["full_branch_soul_history"],
            samples: [sample],
          }),
        /Temporal leakage detected.*project_preference pp_leak_updated updatedAt/,
      );

      // Case B: createdAt & updatedAt < turnTs, but evidence timestamp >= turnTs
      const leakyEvidenceStore = {
        listProjectPreferences: () => [
          {
            id: "pp_leak_ev",
            projectKey,
            preferenceKey: "runner",
            judgment: "Early judgment",
            action: "Early action",
            evidenceCount: 1,
            evidence: [
              {
                agent: "claude",
                sessionId: "s-future",
                projectKey,
                messageIndex: 1,
                timestamp: "2026-12-05T10:00:00.000Z",
              },
            ],
            createdAt: "2026-12-01T10:00:00.000Z",
            updatedAt: "2026-12-02T10:00:00.000Z",
          },
        ],
      } as unknown as PredictionStore;

      await assert.rejects(
        () =>
          runOfflineReplay({
            historyStore,
            soulStore,
            predictionStore: leakyEvidenceStore,
            baselines: ["full_branch_soul_history"],
            samples: [sample],
          }),
        /Temporal leakage detected.*project_preference pp_leak_ev evidence/,
      );
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // -------------------------------------------------------------------------
  // Defect 2: Repeated hook prompts drop calibration and V2 resume
  // -------------------------------------------------------------------------
  it("Defect 2: repeated no-transcript hook prompts preserve calibration, V2 resume, and true webhook retry idempotency", async () => {
    const dir = makeTempDir("tab-p1-hook-repeat-");
    const env = { ...process.env, TAB_HOME: dir, SSH_CONNECTION: "1" };
    const paths = resolveTabPaths(undefined, env);
    const db = openTabDatabase(paths.dbPath);

    try {
      const historyStore = new HistoryStore(db);
      const predictionStore = new PredictionStore(db);
      const soulStore = new SoulStore({ soulPath: paths.soulPath, db });
      soulStore.ensureInitialized();

      const config = createDefaultConfig();
      config.v2.enabled = true;
      config.v2.maxConsecutiveAutoTurns = 4;

      const clipboard = new ClipboardManager({
        config: config.clipboard,
        deps: createDefaultClipboardDeps(env),
        db,
        ownerStatePath: paths.clipboardOwnerPath,
      });
      const v2Gate = new V2GovernanceGate({
        persistence: createPredictionStoreV2Persistence(predictionStore),
      });

      let nextSuggestion = "continue";
      const mockAdapter = makeMockAdapter({
        cwd: dir,
        fingerprint: "fp-repeat",
        supportsV2ContinuationInject: true,
        getRawText: () =>
          JSON.stringify({
            decision: "SUGGEST",
            suggestion: nextSuggestion,
            kind: "continue",
            confidence: 0.92,
            reasoning: "Proceed with next step",
          }),
      });

      const registry = new AdapterRegistry([mockAdapter]);
      const orchestrator = new TabOrchestrator({
        registry,
        db,
        historyStore,
        predictionStore,
        soulStore,
        clipboard,
        v2Gate,
        config,
        paths,
        env,
      });

      const identity = deriveProjectIdentity(dir);
      const override = { acknowledged: true as const, reason: "test override" };

      // --- Part A: Consecutive identical prompts ("continue" -> "continue") preserve calibration ---
      const r1 = await orchestrator.predictForSession(
        {
          agent: "claude",
          sessionId: "sess-cal-repeat",
          turnId: "turn-1",
          cwd: dir,
          projectKey: identity.projectKey,
          projectRoot: identity.projectRoot,
        },
        mockAdapter,
        {
          syncV2: false,
          lastUserInput: "continue",
          lastAssistantMessage: "Completed step 1.",
        },
      );
      assert.equal(r1.record?.decision, "SUGGEST");

      // Exact webhook retry of turn-1 MUST be idempotent (no spurious calibration)
      const r1Retry = await orchestrator.predictForSession(
        {
          agent: "claude",
          sessionId: "sess-cal-repeat",
          turnId: "turn-1",
          cwd: dir,
          projectKey: identity.projectKey,
          projectRoot: identity.projectRoot,
        },
        mockAdapter,
        {
          syncV2: false,
          lastUserInput: "continue",
          lastAssistantMessage: "Completed step 1.",
        },
      );
      assert.equal(r1Retry.calibrationOutcome?.ingested, false);
      assert.equal(predictionStore.listCalibrations({ projectKey: identity.projectKey }).length, 0);

      // Genuine turn-2 with identical prompt "continue" MUST calibrate pending prediction!
      const r2 = await orchestrator.predictForSession(
        {
          agent: "claude",
          sessionId: "sess-cal-repeat",
          turnId: "turn-2",
          cwd: dir,
          projectKey: identity.projectKey,
          projectRoot: identity.projectRoot,
        },
        mockAdapter,
        {
          syncV2: false,
          lastUserInput: "continue",
          lastAssistantMessage: "Completed step 2.",
        },
      );
      assert.equal(r2.calibrationOutcome?.ingested, true);
      assert.ok(r2.calibrationOutcome?.calibrationRecord);
      assert.equal(predictionStore.listCalibrations({ projectKey: identity.projectKey }).length, 1);

      // --- Part B: Repeated earlier prompt ("yes" -> paused turn -> "yes") resumes V2 human_pause ---
      const v2Session = "sess-v2-repeat";
      const sessionKey = buildSessionGateKey("claude", v2Session);
      nextSuggestion = "Run npm test";

      // Turn 1: user says "yes"
      await orchestrator.predictForSession(
        {
          agent: "claude",
          sessionId: v2Session,
          turnId: "v2-t1",
          cwd: dir,
          projectKey: identity.projectKey,
          projectRoot: identity.projectRoot,
        },
        mockAdapter,
        {
          syncV2: true,
          v1ReliabilityOverride: override,
          lastUserInput: "yes",
          lastAssistantMessage: "Ran npm test: 10 passed, 0 failed.",
        },
      );

      // Turn 2: assistant asks a clarifying question -> triggers sticky HUMAN_REQUIRED pause
      const pauseTurn = await orchestrator.predictForSession(
        {
          agent: "claude",
          sessionId: v2Session,
          turnId: "v2-t2",
          cwd: dir,
          projectKey: identity.projectKey,
          projectRoot: identity.projectRoot,
        },
        mockAdapter,
        {
          syncV2: true,
          v1ReliabilityOverride: override,
          lastUserInput: "Refactor auth storage",
          lastAssistantMessage: "Should we use Postgres or SQLite? Please confirm.",
        },
      );
      assert.equal(pauseTurn.outcomeStatus, "human_required");
      assert.ok(v2Gate.getHumanRequiredPause(sessionKey));

      // Turn 3: user confirms by saying "yes" again (same text as Turn 1!) -> MUST clear human_pause!
      const resumeTurn = await orchestrator.predictForSession(
        {
          agent: "claude",
          sessionId: v2Session,
          turnId: "v2-t3",
          cwd: dir,
          projectKey: identity.projectKey,
          projectRoot: identity.projectRoot,
        },
        mockAdapter,
        {
          syncV2: true,
          v1ReliabilityOverride: override,
          lastUserInput: "yes",
          lastAssistantMessage: "Implemented SQLite storage and ran npm test: 12 passed, 0 failed.",
        },
      );
      assert.equal(resumeTurn.outcomeStatus, "v2_injected");
      assert.equal(v2Gate.getHumanRequiredPause(sessionKey), null);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // -------------------------------------------------------------------------
  // Defect 3: Pi live config reload ignores clipboard changes
  // -------------------------------------------------------------------------
  it("Defect 3: live config reload propagates clipboard mode changes into ClipboardManager and Pi runtime", async () => {
    const dir = makeTempDir("tab-p1-pi-clipboard-reload-");
    try {
      // Part A: Direct ClipboardManager + TabOrchestrator.setConfig propagation
      let changeCount = 10;
      const writes: string[] = [];
      const mockDeps: ClipboardRuntimeDeps = {
        platform: "darwin",
        env: {},
        runCommand: (command, _args, options) => {
          if (command === "osascript") {
            return { ok: true, exitCode: 0, stdout: String(changeCount) };
          }
          if (command === "pbcopy") {
            writes.push(options?.input ?? "");
            changeCount += 1;
            return { ok: true, exitCode: 0, stdout: "" };
          }
          return { ok: false, exitCode: 1, stdout: "", errorMessage: "unexpected command" };
        },
        hasCommand: (cmd) => cmd === "pbcopy" || cmd === "osascript",
        now: () => Date.now(),
      };

      const db = openTabDatabase(join(dir, "direct.db"));
      try {
        const config = createDefaultConfig();
        config.clipboard.mode = "guard";
        const clipboard = new ClipboardManager({
          config: config.clipboard,
          deps: mockDeps,
          db,
        });
        // Establish initial tab clipboard ownership so guard mode permits subsequent writes
        await clipboard.writeManual("seed-ownership");
        writes.length = 0;
        const mockAdapter = makeMockAdapter({
          cwd: dir,
          getRawText: () =>
            JSON.stringify({
              decision: "SUGGEST",
              suggestion: "Run npm test",
              kind: "verify",
              confidence: 0.9,
              reasoning: "Verify changes",
            }),
        });
        const orchestrator = new TabOrchestrator({
          registry: new AdapterRegistry([mockAdapter]),
          db,
          clipboard,
          config,
          paths: resolveTabPaths(dir),
          env: { ...process.env, TAB_HOME: dir },
        });
        const identity = deriveProjectIdentity(dir);

        // Turn 1: clipboard.mode === "guard" -> writes to clipboard
        const r1 = await orchestrator.predictForSession(
          {
            agent: "claude",
            sessionId: "s-clip",
            turnId: "c1",
            cwd: dir,
            projectKey: identity.projectKey,
            projectRoot: identity.projectRoot,
          },
          mockAdapter,
          { lastAssistantMessage: "Edited file." },
        );
        assert.equal(r1.outcomeStatus, "delivered_clipboard");
        assert.equal(r1.clipboardResult?.status, "written");
        assert.equal(writes.length, 1);

        // Live reload: toggle clipboard.mode -> "off"
        const offConfig = structuredClone(config);
        offConfig.clipboard.mode = "off";
        orchestrator.setConfig(offConfig);
        assert.equal(clipboard.getConfig().mode, "off");

        const r2 = await orchestrator.predictForSession(
          {
            agent: "claude",
            sessionId: "s-clip",
            turnId: "c2",
            cwd: dir,
            projectKey: identity.projectKey,
            projectRoot: identity.projectRoot,
          },
          mockAdapter,
          { lastAssistantMessage: "Edited file 2." },
        );
        assert.equal(r2.outcomeStatus, "queued_only");
        assert.equal(r2.clipboardResult?.status, "skipped_disabled");
        assert.equal(writes.length, 1);

        // Live reload: toggle clipboard.mode -> "guard" again
        const guardConfig = structuredClone(config);
        guardConfig.clipboard.mode = "guard";
        orchestrator.setConfig(guardConfig);
        assert.equal(clipboard.getConfig().mode, "guard");

        const r3 = await orchestrator.predictForSession(
          {
            agent: "claude",
            sessionId: "s-clip",
            turnId: "c3",
            cwd: dir,
            projectKey: identity.projectKey,
            projectRoot: identity.projectRoot,
          },
          mockAdapter,
          { lastAssistantMessage: "Edited file 3." },
        );
        assert.equal(r3.outcomeStatus, "delivered_clipboard");
        assert.equal(r3.clipboardResult?.status, "written");
        assert.equal(writes.length, 2);
      } finally {
        db.close();
      }

      // Part B: Pi extension auto-bootstrap reloads config.json clipboard.mode live between turns
      const piTabHome = join(dir, "pi-home");
      const piEnv: NodeJS.ProcessEnv = { ...process.env, TAB_HOME: piTabHome, SSH_CONNECTION: "1" };
      const piPaths = resolveTabPaths(undefined, piEnv);
      ensureTabHome(piPaths);
      const initialPiCfg = createDefaultConfig();
      initialPiCfg.clipboard.mode = "guard";
      saveConfig(initialPiCfg, piPaths);

      const handlers = new Map<string, PiEventHandler[]>();
      const piApi: PiExtensionAPI = {
        on(event, handler) {
          const list = handlers.get(event) ?? [];
          list.push(handler);
          handlers.set(event, list);
        },
      };

      const controller = tabPiExtension(piApi, { env: piEnv });
      let currentLeaf = "leaf-1";
      const assistantMsg: PiAssistantMessage = {
        role: "assistant",
        content: [{ type: "text", text: "Finished updating parser." }],
        stopReason: "stop",
        timestamp: Date.now(),
      };
      const contextMsgs: PiAgentMessage[] = [
        { role: "user", content: "Update parser", timestamp: Date.now() - 1000 },
      ];
      const piCtx: PiExtensionContext = {
        cwd: dir,
        model: { id: "claude-sonnet-4-6", provider: "anthropic", api: "anthropic-messages" },
        isIdle: () => true,
        sessionManager: {
          getCwd: () => dir,
          getSessionId: () => "pi-sess-reload",
          getSessionFile: () => undefined,
          getLeafId: () => currentLeaf,
          getBranch: () => [],
          buildSessionProjection: () => ({ entries: [], messages: contextMsgs }),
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
                    confidence: 0.9,
                    reasoning: "Run tests",
                  }),
                },
              ],
              stopReason: "stop",
              usage: { input: 100, output: 20, cacheRead: 800, cacheWrite: 0, totalTokens: 920 },
              timestamp: Date.now(),
            }),
          }),
        },
      };

      const emit = async (name: string, event: Record<string, unknown>) => {
        for (const h of handlers.get(name) ?? []) {
          await h(event, piCtx);
        }
      };

      try {
        // Turn 1 with clipboard.mode = "guard" (over SSH -> skipped_remote_ssh, NOT skipped_disabled)
        await emit("context_with_system", { type: "context_with_system", messages: contextMsgs });
        await emit("message_end", { type: "message_end", message: assistantMsg });
        await emit("agent_settled", { type: "agent_settled", aborted: false });
        await controller.waitForPendingPrediction();

        // Now live-edit config.json to clipboard.mode = "off" without restarting Pi
        const updatedPiCfg = createDefaultConfig();
        updatedPiCfg.clipboard.mode = "off";
        saveConfig(updatedPiCfg, piPaths);

        currentLeaf = "leaf-2";
        await emit("agent_settled", { type: "agent_settled", aborted: false });
        await controller.waitForPendingPrediction();

        const checkDb = openTabDatabase(piPaths.dbPath);
        try {
          const store = new PredictionStore(checkDb);
          const queued = store.listSuggestions({ agent: "pi", limit: 10 });
          assert.equal(queued.length, 2);
          // Most recent suggestion (leaf-2) must reflect live-reloaded `mode: "off"` -> `skipped_disabled`
          assert.equal(queued[0]!.clipboardStatus, "skipped_disabled");
          // Earlier suggestion (leaf-1) ran under `mode: "guard"` over SSH -> `skipped_remote_ssh`
          assert.equal(queued[1]!.clipboardStatus, "skipped_remote_ssh");
        } finally {
          checkDb.close();
        }
      } finally {
        await emit("session_shutdown", {});
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // -------------------------------------------------------------------------
  // Defect 4: Codex Stop hook turn settlement retry & SubagentStop suppression
  // -------------------------------------------------------------------------
  it("Defect 4: CodexAdapter retries transient 'sample source must be idle' until turn settles and suppresses SubagentStop workers", async () => {
    const dir = makeTempDir("tab-p1-codex-settle-");
    try {
      const makeCodexMockTransport = (onThreadSample: (attempt: number) => { ok: true; text: string } | { ok: false; code: number; message: string }) => {
        let sampleCalls = 0;
        return {
          getSampleCalls: () => sampleCalls,
          connectTransport: async () => {
            const serverToClient = new PassThrough();
            const clientToServer = new PassThrough();
            clientToServer.setEncoding("utf8");
            let buf = "";
            clientToServer.on("data", (chunk: string) => {
              buf += chunk;
              let idx = buf.indexOf("\n");
              while (idx !== -1) {
                const line = buf.slice(0, idx).trim();
                buf = buf.slice(idx + 1);
                if (line) {
                  const req = JSON.parse(line) as { id?: number; method?: string };
                  if (req.method === "initialize" && req.id !== undefined) {
                    serverToClient.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { ok: true } })}\n`);
                  } else if (req.method === "thread/sample" && req.id !== undefined) {
                    sampleCalls += 1;
                    const outcome = onThreadSample(sampleCalls);
                    if (outcome.ok) {
                      serverToClient.write(
                        `${JSON.stringify({
                          jsonrpc: "2.0",
                          id: req.id,
                          result: {
                            sourceTurnId: "turn-42",
                            responseId: "resp-42",
                            text: outcome.text,
                            inputTokens: 1000,
                            cachedInputTokens: 850,
                            outputTokens: 25,
                          },
                        })}\n`,
                      );
                    } else {
                      serverToClient.write(
                        `${JSON.stringify({
                          jsonrpc: "2.0",
                          id: req.id,
                          error: { code: outcome.code, message: outcome.message },
                        })}\n`,
                      );
                    }
                  }
                }
                idx = buf.indexOf("\n");
              }
            });
            return new StdioJsonRpcTransport(serverToClient, clientToServer);
          },
        };
      };

      const identity = deriveProjectIdentity(dir);
      const session = {
        agent: "codex" as const,
        sessionId: "thread-1",
        turnId: "turn-42",
        cwd: dir,
        projectKey: identity.projectKey,
        projectRoot: identity.projectRoot,
      };

      // Case A: 2 transient "sample source must be idle" errors, then turn/completed settles on attempt 3
      const transientMock = makeCodexMockTransport((attempt) => {
        if (attempt <= 2) {
          return { ok: false, code: -32000, message: "sample source must be idle" };
        }
        return { ok: true, text: '{"decision":"SUGGEST","suggestion":"Run npm test","kind":"verify","confidence":0.9,"reasoning":"Verify"}' };
      });
      const settlingAdapter = new CodexAdapter({
        codexHome: dir,
        connectTransport: transientMock.connectTransport,
        idleRetryDelayMs: 10,
        idleRetryTimeoutMs: 500,
        maxIdleRetries: 5,
      });

      const res = await settlingAdapter.runBranchPrediction({
        session,
        prompt: "Predict next user prompt",
        expectedTurnId: "turn-42",
        timeoutMs: 2_000,
      });
      assert.equal(transientMock.getSampleCalls(), 3);
      assert.equal(res.stale, false);
      assert.ok(res.rawText?.includes("Run npm test"));
      assert.equal(res.cacheMetrics.status, "verified_hit");

      // Case B: Persistent "sample source must be idle" exhausts retries -> classified as stale
      const persistentIdleMock = makeCodexMockTransport(() => ({
        ok: false,
        code: -32000,
        message: "sample source must be idle",
      }));
      const exhaustedAdapter = new CodexAdapter({
        codexHome: dir,
        connectTransport: persistentIdleMock.connectTransport,
        idleRetryDelayMs: 5,
        idleRetryTimeoutMs: 500,
        maxIdleRetries: 2,
      });
      const staleRes = await exhaustedAdapter.runBranchPrediction({
        session,
        prompt: "Predict next user prompt",
        expectedTurnId: "turn-42",
        timeoutMs: 2_000,
      });
      assert.equal(persistentIdleMock.getSampleCalls(), 3); // 1 initial + 2 retries
      assert.equal(staleRes.stale, true);

      // Case C: Terminal "sample source changed" is NEVER retried
      const changedMock = makeCodexMockTransport(() => ({
        ok: false,
        code: -32000,
        message: "sample source changed",
      }));
      const changedAdapter = new CodexAdapter({
        codexHome: dir,
        connectTransport: changedMock.connectTransport,
        idleRetryDelayMs: 5,
        idleRetryTimeoutMs: 500,
        maxIdleRetries: 5,
      });
      const changedRes = await changedAdapter.runBranchPrediction({
        session,
        prompt: "Predict next user prompt",
        expectedTurnId: "turn-42",
        timeoutMs: 2_000,
      });
      assert.equal(changedMock.getSampleCalls(), 1);
      assert.equal(changedRes.stale, true);

      // Case D: Codex SubagentStop & Stop with agent_id NEVER spawn a detached worker
      const spawned: string[] = [];
      const hookEnv = { ...process.env, TAB_HOME: join(dir, "hook-home") };
      const registry = new AdapterRegistry([new CodexAdapter({ codexHome: dir, env: hookEnv })]);

      const subagentStopRes = await handleStopHookCommand({
        agent: "codex",
        env: hookEnv,
        registry,
        stdinText: JSON.stringify({
          hook_event_name: "SubagentStop",
          session_id: "thread-1",
          turn_id: "turn-42",
          cwd: dir,
          agent_id: "subagent-9",
          stop_hook_active: false,
        }),
        spawnWorker: (p) => {
          spawned.push(p.payloadFile);
        },
      });
      assert.equal(subagentStopRes.dispatchedMode, "ignored_invalid");
      assert.equal(subagentStopRes.exitCode, 0);
      assert.equal(spawned.length, 0);

      const agentIdStopRes = await handleStopHookCommand({
        agent: "codex",
        env: hookEnv,
        registry,
        stdinText: JSON.stringify({
          hook_event_name: "Stop",
          session_id: "thread-1",
          turn_id: "turn-42",
          cwd: dir,
          agent_id: "subagent-10",
          stop_hook_active: false,
        }),
        spawnWorker: (p) => {
          spawned.push(p.payloadFile);
        },
      });
      assert.equal(agentIdStopRes.dispatchedMode, "ignored_invalid");
      assert.equal(spawned.length, 0);

      // Normal main-thread Stop event DOES spawn 1 detached worker
      const mainStopRes = await handleStopHookCommand({
        agent: "codex",
        env: hookEnv,
        registry,
        stdinText: JSON.stringify({
          hook_event_name: "Stop",
          session_id: "thread-1",
          turn_id: "turn-42",
          cwd: dir,
          stop_hook_active: false,
        }),
        spawnWorker: (p) => {
          spawned.push(p.payloadFile);
        },
      });
      assert.equal(mainStopRes.dispatchedMode, "async_worker");
      assert.equal(spawned.length, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
