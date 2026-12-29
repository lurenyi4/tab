import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import {
  AdapterRegistry,
  buildSessionGateKey,
  ClipboardManager,
  createDefaultClipboardDeps,
  createDefaultConfig,
  createPredictionStoreV2Persistence,
  deriveProjectIdentity,
  evaluateTurnUncertainty,
  HistoryStore,
  openTabDatabase,
  PredictionStore,
  resolveTabPaths,
  runCli,
  SoulStore,
  TabOrchestrator,
  V2GovernanceGate,
  type AgentAdapter,
  type PredictionResult,
  type TabConfig,
  type VisibleTurn,
} from "../src/index.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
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

function makeSuggestPrediction(
  suggestion = "Run pnpm test to verify the changes",
  confidence = 0.88,
): PredictionResult {
  return {
    decision: "SUGGEST",
    suggestion,
    kind: "verify",
    confidence,
    reasoning: "Next logical step",
    cacheMetrics: {
      status: "verified_hit",
      prefixConsistent: true,
      inputTokens: 1000,
      cachedInputTokens: 850,
      cacheCreationInputTokens: 0,
      outputTokens: 30,
      hitRate: 0.85,
      latencyMs: 120,
      extraCostUsd: null,
    },
  };
}

function makeReadyV2Config(): TabConfig {
  const cfg = createDefaultConfig();
  cfg.v2.enabled = true;
  cfg.v2.minV1CalibrationSamples = 0;
  cfg.v2.minV1AdoptionRate = 0;
  cfg.v2.maxConsecutiveAutoTurns = 3;
  return cfg;
}

describe("V2 uncertainty-triggered HUMAN_REQUIRED pause & sticky SQLite resume", () => {
  it("allows clean verified continuation and triggers HUMAN_REQUIRED across all 5 uncertainty categories", () => {
    const clean = evaluateTurnUncertainty({
      prediction: makeSuggestPrediction("Commit the verified refactor", 0.9),
      visibleTurns: [
        {
          turnIndex: 0,
          role: "user",
          text: "Refactor parser and run tests.",
          provenance: "human_direct",
          timestamp: "2026-12-20T10:00:00.000Z",
        },
        {
          turnIndex: 1,
          role: "assistant",
          text: "Refactored src/parser.ts and ran pnpm test: 42 passed, 0 failed.",
          provenance: "unknown",
          timestamp: "2026-12-20T10:01:00.000Z",
        },
      ],
    });
    assert.equal(clean.uncertain, false);
    assert.equal(clean.triggers.length, 0);

    // 1. Unresolved questions or blockers
    const questionPause = evaluateTurnUncertainty({
      prediction: makeSuggestPrediction("Use option A", 0.86),
      lastAssistantMessage: "Should we use Postgres or SQLite for this cache? Please confirm before I proceed.",
    });
    assert.equal(questionPause.uncertain, true);
    assert.ok(questionPause.triggers.includes("unresolved_questions_or_blockers"));

    // 2. Contradictory or partial tool outcomes
    const partialPause = evaluateTurnUncertainty({
      prediction: makeSuggestPrediction("Continue to step 2", 0.86),
      lastAssistantMessage: "Unit tests passed (18/20), but 2 integration tests failed with timeout errors.",
    });
    assert.equal(partialPause.uncertain, true);
    assert.ok(partialPause.triggers.includes("contradictory_or_partial_tool_outcomes"));

    // 3. Missing completion evidence after code edits
    const missingEvidencePause = evaluateTurnUncertainty({
      prediction: makeSuggestPrediction("Move on to the next task", 0.86),
      lastAssistantMessage: "I updated src/auth.ts and fixed the bug. All done!",
    });
    assert.equal(missingEvidencePause.uncertain, true);
    assert.ok(missingEvidencePause.triggers.includes("missing_completion_evidence"));

    // 4. Explicit uncertainty markers
    const uncertainPause = evaluateTurnUncertainty({
      prediction: makeSuggestPrediction("Apply the migration", 0.86),
      lastAssistantMessage: "I'm not sure whether this schema change might break downstream consumers.",
    });
    assert.equal(uncertainPause.uncertain, true);
    assert.ok(uncertainPause.triggers.includes("explicit_uncertainty_markers"));

    // 5. Low confidence / ambiguous intent
    const lowConfPause = evaluateTurnUncertainty({
      prediction: makeSuggestPrediction("Continue", 0.65),
      lastAssistantMessage: "Ran pnpm test: all 10 tests passed.",
    });
    assert.equal(lowConfPause.uncertain, true);
    assert.ok(lowConfPause.triggers.includes("low_confidence_or_ambiguous_intent"));
  });

  it("persists sticky HUMAN_REQUIRED pause in SQLite across fresh gate instances and clears transactionally on human turn or explicit resume", () => {
    const tempHome = makeTempDir("tab-v2-pause-");
    const paths = resolveTabPaths(tempHome);
    const db = openTabDatabase(paths.dbPath);

    try {
      const store = new PredictionStore(db);
      const persistence = createPredictionStoreV2Persistence(store);
      const config = makeReadyV2Config();
      const sessionKey = buildSessionGateKey("claude", "sess-sticky");
      const gate1 = new V2GovernanceGate({ persistence });

      const override = { acknowledged: true as const, reason: "test override" };

      // Turn 1 triggers uncertainty pause (assistant asks a question)
      const d1 = gate1.evaluateInjection({
        config,
        agent: "claude",
        sessionId: "sess-sticky",
        projectKey: "proj-1",
        turnId: "turn-1",
        prediction: makeSuggestPrediction("Go with option A", 0.88),
        lastAssistantMessage: "Which approach do you prefer: option A or option B?",
        v1ReliabilityOverride: override,
      });
      assert.equal(d1.allowed, false);
      assert.equal(d1.reason, "human_required_uncertainty_pause");
      assert.equal(d1.pausedForHuman, true);
      assert.ok(d1.pauseRecord);

      // Fresh V2GovernanceGate instance reading the same SQLite DB remains sticky-paused even on a clean turn!
      const gate2 = new V2GovernanceGate({ persistence });
      const d2 = gate2.evaluateInjection({
        config,
        agent: "claude",
        sessionId: "sess-sticky",
        projectKey: "proj-1",
        turnId: "turn-2",
        prediction: makeSuggestPrediction("Run pnpm test", 0.92),
        lastAssistantMessage: "Tests passed cleanly (12/12).",
        v1ReliabilityOverride: override,
      });
      assert.equal(d2.allowed, false);
      assert.equal(d2.reason, "human_required_paused");
      assert.equal(d2.pausedForHuman, true);
      assert.ok(gate2.getHumanRequiredPause(sessionKey));

      // Authentic human turn transactionally clears the pause
      gate2.recordHumanTurn(sessionKey);
      assert.equal(gate2.getHumanRequiredPause(sessionKey), null);

      const d3 = gate2.evaluateInjection({
        config,
        agent: "claude",
        sessionId: "sess-sticky",
        projectKey: "proj-1",
        turnId: "turn-3",
        prediction: makeSuggestPrediction("Run pnpm test", 0.92),
        lastAssistantMessage: "Ran typecheck and tests: 12 passed, 0 failed.",
        v1ReliabilityOverride: override,
      });
      assert.equal(d3.allowed, true);

      // Trigger pause again and verify explicit resumeFromHumanPause clears it
      const d4 = gate2.evaluateInjection({
        config,
        agent: "claude",
        sessionId: "sess-sticky",
        projectKey: "proj-1",
        turnId: "turn-4",
        prediction: makeSuggestPrediction("Continue", 0.88),
        lastAssistantMessage: "I'm not sure if this change is safe without staging verification.",
        v1ReliabilityOverride: override,
      });
      assert.equal(d4.allowed, false);
      assert.equal(d4.pausedForHuman, true);

      const resumed = gate2.resumeFromHumanPause(sessionKey);
      assert.equal(resumed.resumed, true);
      assert.equal(gate2.getHumanRequiredPause(sessionKey), null);
    } finally {
      db.close();
    }
  });

  it("wires HUMAN_REQUIRED pause end-to-end through TabOrchestrator and CLI `tab v2 status` / `tab v2 resume`", async () => {
    const tempHome = makeTempDir("tab-v2-orch-pause-");
    const env = { ...process.env, TAB_HOME: tempHome, SSH_CONNECTION: "1" };
    const paths = resolveTabPaths(undefined, env);
    const db = openTabDatabase(paths.dbPath);

    try {
      const historyStore = new HistoryStore(db);
      const predictionStore = new PredictionStore(db);
      const soulStore = new SoulStore({ soulPath: paths.soulPath, db });
      soulStore.ensureInitialized();

      const config = makeReadyV2Config();
      const clipboard = new ClipboardManager({
        config: config.clipboard,
        deps: createDefaultClipboardDeps(env),
        db,
        ownerStatePath: paths.clipboardOwnerPath,
      });

      const v2Gate = new V2GovernanceGate({
        persistence: createPredictionStoreV2Persistence(predictionStore),
      });

      const mockAdapter: AgentAdapter = {
        id: "claude",
        capabilities: {
          agent: "claude",
          displayName: "Mock Claude",
          supportsNativeFork: true,
          supportsToolBlockingWithPrefixIntact: true,
          exposesCacheTokenMetrics: true,
          supportsStopHook: true,
          supportsAsyncStopHook: true,
          supportsV2ContinuationInject: true,
          knownCaveats: [],
        },
        detect: async () => ({
          agent: "claude",
          binaryFound: true,
          installed: true,
          hookFiles: [],
          details: "mock installed",
        }),
        doctor: async () => ({
          agent: "claude",
          overall: "ready",
          capabilities: mockAdapter.capabilities,
          installStatus: {
            agent: "claude",
            binaryFound: true,
            installed: true,
            hookFiles: [],
            details: "mock installed",
          },
          checks: [],
        }),
        planInstall: async () => ({ agent: "claude", scope: "user", changes: [] }),
        install: async () => ({ agent: "claude", scope: "user", changes: [] }),
        uninstall: async () => ({ agent: "claude", scope: "user", changes: [] }),
        parseStopEvent: () => null,
        parseTranscript: async () => ({
          agent: "claude",
          sessionId: "sess-orch-pause",
          cwd: tempHome,
          turns: [],
          lastAssistantReply: null,
          totalRecordsParsed: 0,
          compacted: false,
          warnings: [],
        }),
        snapshotSessionFingerprint: async () => "fp-1",
        runBranchPrediction: async () => ({
          ok: true,
          rawText: JSON.stringify({
            decision: "SUGGEST",
            suggestion: "Proceed with option A",
            kind: "continue",
            confidence: 0.9,
            reasoning: "Continue with next step",
          }),
          cacheMetrics: {
            status: "verified_hit",
            prefixConsistent: true,
            inputTokens: 1000,
            cachedInputTokens: 850,
            cacheCreationInputTokens: 0,
            outputTokens: 30,
            hitRate: 0.85,
            latencyMs: 50,
            extraCostUsd: null,
          },
          toolCallBlocked: false,
          stale: false,
        }),
      };

      const registry = new AdapterRegistry([mockAdapter]);
      const orchestrator = new TabOrchestrator({
        registry,
        db,
        config,
        historyStore,
        predictionStore,
        soulStore,
        clipboard,
        v2Gate,
        env,
        paths,
      });

      const ambiguousTurns: VisibleTurn[] = [
        {
          turnIndex: 0,
          role: "user",
          text: "Set up the caching backend.",
          provenance: "human_direct",
          timestamp: "2026-12-20T10:00:00.000Z",
        },
        {
          turnIndex: 1,
          role: "assistant",
          text: "Should I configure Redis or in-memory SQLite? Please confirm before I proceed.",
          provenance: "unknown",
          timestamp: "2026-12-20T10:01:00.000Z",
        },
      ];

      const identity = deriveProjectIdentity(tempHome);
      const outcome = await orchestrator.predictForSession(
        {
          agent: "claude",
          sessionId: "sess-orch-pause",
          turnId: "turn-pause-1",
          cwd: tempHome,
          projectKey: identity.projectKey,
          projectRoot: identity.projectRoot,
        },
        mockAdapter,
        {
          visibleTurns: ambiguousTurns,
          lastAssistantMessage: ambiguousTurns[1]!.text,
          syncV2: true,
        },
      );

      assert.equal(outcome.outcomeStatus, "human_required");
      assert.equal(outcome.deliveryStatus, "human_required");
      assert.ok(outcome.v2Decision && outcome.v2Decision.allowed === false);
      assert.equal(outcome.v2Decision.pausedForHuman, true);
      assert.equal(outcome.record?.decision, "HUMAN_REQUIRED");
      assert.equal(outcome.record?.suggestion, null);
      assert.equal(outcome.stopHookDecision.mode, "v1_observe");
    } finally {
      db.close();
    }

    // Verify `tab v2 status --json` surfaces the persisted pause
    let statusOut = "";
    const statusCode = await runCli(["v2", "status", "--json"], {
      env,
      stdout: (s) => {
        statusOut += s;
      },
    });
    assert.equal(statusCode, 0);
    const statusJson = JSON.parse(statusOut);
    assert.equal(statusJson.humanRequiredPauses.length, 1);
    assert.equal(statusJson.humanRequiredPauses[0].sessionId, "sess-orch-pause");

    // Verify `tab v2 resume --agent claude --session sess-orch-pause --json` clears it
    let resumeOut = "";
    const resumeCode = await runCli(
      ["v2", "resume", "--agent", "claude", "--session", "sess-orch-pause", "--json"],
      {
        env,
        stdout: (s) => {
          resumeOut += s;
        },
      },
    );
    assert.equal(resumeCode, 0);
    const resumeJson = JSON.parse(resumeOut);
    assert.equal(resumeJson.resumed, true);

    // Confirm status now has 0 active pauses
    let statusOut2 = "";
    const statusCode2 = await runCli(["v2", "status", "--json"], {
      env,
      stdout: (s) => {
        statusOut2 += s;
      },
    });
    assert.equal(statusCode2, 0);
    assert.equal(JSON.parse(statusOut2).humanRequiredPauses.length, 0);
  });
});
