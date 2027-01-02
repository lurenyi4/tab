import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import {
  createDefaultConfig,
  deriveProjectIdentity,
  ensureTabHome,
  resolveTabPaths,
  saveConfig,
  type PredictionRecord,
} from "../src/core/index.ts";
import type {
  AgentAdapter,
  BranchPredictionRequest,
  BranchPredictionResponse,
} from "../src/adapters/types.ts";
import { AdapterRegistry } from "../src/adapters/registry.ts";
import { mapCodexSampleToBranchResponse } from "../src/adapters/codex/protocol.ts";
import { parseClaudeHeadlessJsonOutput } from "../src/adapters/claude/index.ts";
import {
  HistoryStore,
  PredictionStore,
  openTabDatabase,
} from "../src/storage/index.ts";
import {
  SoulCalibrator,
  SoulStore,
  compareFeedback,
} from "../src/soul/index.ts";
import { TabOrchestrator } from "../src/predictor/index.ts";
import { V2GovernanceGate } from "../src/governance/index.ts";
import { extractReplaySamplesFromHistory } from "../src/eval/replay.ts";
import { runCli } from "../src/cli/index.ts";

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeMockAdapter(
  onRequest: (req: BranchPredictionRequest) => BranchPredictionResponse,
): AgentAdapter {
  const capabilities = {
    agent: "claude" as const,
    displayName: "Mock claude",
    supportsNativeFork: true,
    supportsStandaloneBranchPrediction: true,
    supportsToolBlockingWithPrefixIntact: true,
    exposesCacheTokenMetrics: true,
    supportsStopHook: true,
    supportsAsyncStopHook: true,
    supportsV2ContinuationInject: true,
    knownCaveats: [] as string[],
  };
  const installStatus = {
    agent: "claude" as const,
    installed: true,
    hookFiles: [] as string[],
    binaryFound: true,
    binaryPath: "/usr/bin/mock",
  };
  return {
    id: "claude",
    capabilities,
    async detect() {
      return installStatus;
    },
    async doctor() {
      return { agent: "claude", capabilities, installStatus, checks: [], overall: "ready" };
    },
    async planInstall() {
      return { agent: "claude", changes: [], warnings: [] };
    },
    async install() {
      return { agent: "claude", changes: [], warnings: [] };
    },
    async planUninstall() {
      return { agent: "claude", changes: [], warnings: [] };
    },
    async uninstall() {
      return { agent: "claude", changes: [], warnings: [] };
    },
    parseStopEvent() {
      return null;
    },
    async parseTranscript() {
      return {
        agent: "claude",
        sessionId: "sess-1",
        turns: [],
        lastAssistantReply: null,
        totalRecordsParsed: 0,
        compacted: false,
        warnings: [],
      };
    },
    async discoverTranscripts() {
      return [];
    },
    async snapshotSessionFingerprint() {
      return "fp-1";
    },
    async runBranchPrediction(req: BranchPredictionRequest) {
      return onRequest(req);
    },
  };
}

const UNVERIFIED_CACHE = {
  status: "unverified" as const,
  prefixConsistent: true,
  inputTokens: null,
  cachedInputTokens: null,
  cacheCreationInputTokens: null,
  outputTokens: null,
  hitRate: null,
  latencyMs: 10,
  extraCostUsd: null,
};

describe("Wave 1 (issue #19) Items 5-7: Cross-Project Isolation, Model/Provider Fidelity & Adoption Gate", () => {
  it("Item 5: scopes pending calibration, session history, prompt context, and replay grouping by projectKey across cwd switches", async () => {
    const tabHome = makeTempDir("tab-w1-item5-home-");
    const projADir = makeTempDir("tab-w1-proj-a-");
    const projBDir = makeTempDir("tab-w1-proj-b-");
    const env = { ...process.env, TAB_HOME: tabHome };
    const paths = resolveTabPaths(undefined, env);
    ensureTabHome(paths);
    const db = openTabDatabase(paths.dbPath);

    try {
      const historyStore = new HistoryStore(db);
      const predictionStore = new PredictionStore(db);
      const soulStore = new SoulStore({ soulPath: paths.soulPath, db });
      soulStore.ensureInitialized();
      const calibrator = new SoulCalibrator({ soulStore, historyStore, predictionStore });

      const projA = deriveProjectIdentity(projADir);
      const projB = deriveProjectIdentity(projBDir);
      const sessionId = "shared-host-session";

      const predA: PredictionRecord = {
        id: "pred-proj-a",
        agent: "claude",
        sessionId,
        projectKey: projA.projectKey,
        decision: "SUGGEST",
        suggestion: "Run pytest in billing-service",
        suggestionSha256: "abc",
        kind: "verify",
        confidence: 0.9,
        reasoning: "Project A tests",
        cacheMetrics: UNVERIFIED_CACHE,
        stale: false,
        deliveryStatus: "queue_only",
        createdAt: "2027-01-01T10:00:00.000Z",
      };
      predictionStore.savePrediction(predA);

      assert.equal(
        predictionStore.findPendingPredictionForNextTurn("claude", sessionId, undefined, {
          projectKey: projB.projectKey,
        }),
        null,
      );
      assert.equal(
        predictionStore.findPendingPredictionForNextTurn("claude", sessionId, undefined, {
          projectKey: projA.projectKey,
        })?.id,
        "pred-proj-a",
      );

      const calB = calibrator.observeNextUserTurn({
        agent: "claude",
        sessionId,
        projectKey: projB.projectKey,
        projectRoot: projB.projectRoot,
        sourceMessageId: "msg-b-1",
        messageIndex: 0,
        text: "Build the mobile app bundle",
        timestamp: "2027-01-01T10:01:00.000Z",
      });
      assert.equal(calB.matchedPrediction, null);
      assert.equal(calB.calibrationRecord, null);

      const seedMsgs = [
        { p: projA, id: "msg-a-1", idx: 0, role: "user" as const, text: "SECRET_PROJECT_A_TOKEN fix billing", ts: "2027-01-01T09:58:00.000Z" },
        { p: projA, id: "msg-a-2", idx: 1, role: "assistant" as const, text: "Updated billing service", ts: "2027-01-01T09:59:00.000Z" },
        { p: projB, id: "msg-b-2", idx: 1, role: "assistant" as const, text: "Built mobile app", ts: "2027-01-01T10:02:00.000Z" },
        { p: projB, id: "msg-b-3", idx: 2, role: "user" as const, text: "Run detox e2e tests", ts: "2027-01-01T10:03:00.000Z" },
      ];
      for (const m of seedMsgs) {
        historyStore.ingestMessage({
          agent: "claude",
          sessionId,
          projectKey: m.p.projectKey,
          projectRoot: m.p.projectRoot,
          sourceMessageId: m.id,
          messageIndex: m.idx,
          role: m.role,
          text: m.text,
          provenance: "human_direct",
          timestamp: m.ts,
        });
      }

      const projBMsgs = historyStore.listSessionMessages("claude", sessionId, {
        projectKey: projB.projectKey,
      });
      assert.ok(projBMsgs.every((m) => m.projectKey === projB.projectKey));
      assert.ok(!projBMsgs.some((m) => m.text.includes("SECRET_PROJECT_A_TOKEN")));

      const samples = extractReplaySamplesFromHistory(historyStore, { maxSamples: 50 });
      const projBSample = samples.find((s) => s.projectKey === projB.projectKey);
      assert.ok(projBSample);
      assert.ok(projBSample.priorTurns.every((t) => !t.text.includes("SECRET_PROJECT_A_TOKEN")));

      let capturedPrompt = "";
      const adapter = makeMockAdapter((req) => {
        capturedPrompt = req.prompt;
        return {
          rawText: JSON.stringify({ decision: "ABSTAIN", suggestion: null, kind: null, confidence: 0.2, reasoning: "done" }),
          toolCallBlocked: false,
          stale: false,
          model: "claude-sonnet-4-5",
          provider: "anthropic",
          cacheMetrics: UNVERIFIED_CACHE,
        };
      });
      const orchestrator = new TabOrchestrator({
        registry: new AdapterRegistry([adapter]),
        db,
        config: createDefaultConfig(),
        paths,
        env,
      });
      await orchestrator.predictForSession(
        { agent: "claude", sessionId, cwd: projBDir, projectKey: projB.projectKey, projectRoot: projB.projectRoot },
        adapter,
        {
          visibleTurns: [
            { turnIndex: 0, role: "user", text: "SECRET_PROJECT_A_TOKEN fix billing", provenance: "human_direct", projectKey: projA.projectKey },
            { turnIndex: 1, role: "user", text: "Run detox e2e tests", provenance: "human_direct", projectKey: projB.projectKey },
          ],
        },
      );
      assert.ok(!capturedPrompt.includes("SECRET_PROJECT_A_TOKEN"));
    } finally {
      db.close();
      rmSync(tabHome, { recursive: true, force: true });
      rmSync(projADir, { recursive: true, force: true });
      rmSync(projBDir, { recursive: true, force: true });
    }
  });

  it("Item 6: fails closed on Codex/Claude model or provider mismatch and stops silent session-config backfill", async () => {
    const codexBase = {
      text: '{"decision":"SUGGEST","suggestion":"run tests","kind":"verify","confidence":0.9,"reasoning":"ok"}',
      responseId: "resp-1",
      sourceTurnId: "turn-1",
      inputTokens: 100,
      cachedInputTokens: 80,
      outputTokens: 20,
    };
    const codexModelMismatch = mapCodexSampleToBranchResponse(
      { ...codexBase, model: "gpt-4o-mini", provider: "openai" },
      20,
      "gpt-5.4",
      "openai",
    );
    assert.equal(codexModelMismatch.rawText, null);
    assert.equal(codexModelMismatch.cacheMetrics.prefixConsistent, false);
    assert.match(codexModelMismatch.error ?? "", /mismatch/i);

    const codexProviderMismatch = mapCodexSampleToBranchResponse(
      { ...codexBase, model: "gpt-5.4", provider: "azure-openai" },
      20,
      "gpt-5.4",
      "openai",
    );
    assert.equal(codexProviderMismatch.rawText, null);
    assert.equal(codexProviderMismatch.cacheMetrics.prefixConsistent, false);
    assert.match(codexProviderMismatch.error ?? "", /provider/i);

    const claudeStdout = JSON.stringify({
      type: "result",
      subtype: "success",
      is_error: false,
      result: '{"decision":"SUGGEST","suggestion":"run tests","kind":"verify","confidence":0.9,"reasoning":"ok"}',
      session_id: "claude-fork-1",
      usage: { input_tokens: 100, cache_read_input_tokens: 400, output_tokens: 20 },
      modelUsage: { "claude-sonnet-4-5": { provider: "bedrock" } },
    });
    const claudeProviderMismatch = parseClaudeHeadlessJsonOutput(
      claudeStdout,
      "claude-sonnet-4-5",
      30,
      "anthropic",
    );
    assert.equal(claudeProviderMismatch.rawText, null);
    assert.equal(claudeProviderMismatch.cacheMetrics.prefixConsistent, false);
    assert.match(claudeProviderMismatch.error ?? "", /Active provider mismatch/i);

    const tabHome = makeTempDir("tab-w1-item6-home-");
    const repoDir = makeTempDir("tab-w1-item6-repo-");
    const env = { ...process.env, TAB_HOME: tabHome };
    const paths = resolveTabPaths(undefined, env);
    ensureTabHome(paths);
    const db = openTabDatabase(paths.dbPath);
    try {
      const adapter = makeMockAdapter(() => ({
        rawText: JSON.stringify({ decision: "SUGGEST", suggestion: "Run npm test", kind: "verify", confidence: 0.9, reasoning: "Verify changes" }),
        toolCallBlocked: false,
        stale: false,
        cacheMetrics: UNVERIFIED_CACHE,
      }));
      const orchestrator = new TabOrchestrator({
        registry: new AdapterRegistry([adapter]),
        db,
        config: createDefaultConfig(),
        paths,
        env,
      });
      const identity = deriveProjectIdentity(repoDir);
      const res = await orchestrator.predictForSession(
        {
          agent: "claude",
          sessionId: "sess-no-backfill",
          cwd: repoDir,
          projectKey: identity.projectKey,
          projectRoot: identity.projectRoot,
          model: "claude-opus-4-5",
          provider: "anthropic",
        },
        adapter,
        { skipClipboard: true },
      );
      assert.equal(res.record?.model, undefined);
      assert.equal(res.record?.provider, undefined);
    } finally {
      db.close();
      rmSync(tabHome, { recursive: true, force: true });
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it("Item 7: rejects coarse action-verb overlap on unrelated different_input and requires actual adoptionRate to unlock V2", async () => {
    const unrelated = compareFeedback({
      predictedDecision: "SUGGEST",
      predictedText: "Fix the database migration script in schema.sql",
      actualUserText: "Fix the CSS padding on the login modal button",
    });
    assert.equal(unrelated.classification, "different_input");
    assert.equal(unrelated.substantiveAgreement, false);

    const cfg = createDefaultConfig();
    cfg.v2.enabled = true;
    const gate = new V2GovernanceGate();
    const denied = gate.evaluateInjection({
      config: cfg,
      agent: "claude",
      sessionId: "sess-adopt",
      projectKey: "proj-adopt",
      turnId: "t-adopt",
      prediction: {
        decision: "SUGGEST",
        suggestion: "Run npm test",
        kind: "verify",
        confidence: 0.9,
        reasoning: "Run verification",
        cacheMetrics: { ...UNVERIFIED_CACHE, status: "verified_hit", hitRate: 0.9 },
      },
      evaluationMetrics: {
        totalPredictions: 25,
        totalSuggested: 25,
        totalAbstained: 0,
        totalHumanRequired: 0,
        totalObserved: 25,
        observedSuggestedCount: 25,
        verbatimAdoptionRate: 0.2,
        adoptionRate: 0.3,
        avgEditDistance: 0.7,
        substantiveAgreementRate: 0.95,
        unnecessaryContinuationRate: 0,
        overreachSuggestionRate: 0,
        verifiedCacheHitRate: 0.9,
        verifiedCacheSampleCount: 25,
        editInsights: [],
      },
      contextWindow: { usedTokens: 10_000, maxTokens: 200_000 },
      repoStateHash: "hash-1",
    });
    assert.equal(denied.allowed, false);
    assert.equal(denied.reason, "v1_adoption_rate_too_low");

    const tabHome = makeTempDir("tab-w1-item7-home-");
    const env = { ...process.env, TAB_HOME: tabHome };
    const paths = resolveTabPaths(undefined, env);
    ensureTabHome(paths);
    saveConfig(createDefaultConfig(), paths);
    const db = openTabDatabase(paths.dbPath);
    try {
      const store = new PredictionStore(db);
      for (let i = 0; i < 20; i++) {
        store.saveCalibration({
          id: `cal-diff-${i}`,
          predictionId: `pred-diff-${i}`,
          agent: "claude",
          sessionId: "sess-cli",
          projectKey: "proj-cli",
          predictedDecision: "SUGGEST",
          predictedText: "Fix database migration",
          actualUserText: "Fix CSS button color",
          classification: "different_input",
          editDistance: 0.85,
          substantiveAgreement: true,
          unnecessaryContinuation: false,
          overreach: false,
          recordedAt: new Date(Date.now() + i * 1000).toISOString(),
        });
      }
      const metrics = store.computeEvaluationMetrics();
      assert.equal(metrics.substantiveAgreementRate, 1);
      assert.equal(metrics.adoptionRate, 0);
    } finally {
      db.close();
    }

    let stdout = "";
    const exitCode = await runCli(["v2", "enable", "--confirm", "--json"], {
      env,
      stdout: (s) => { stdout += s; },
      stderr: () => {},
    });
    assert.equal(exitCode, 1);
    const parsed = JSON.parse(stdout) as { enabled: boolean; error: string };
    assert.equal(parsed.enabled, false);
    assert.equal(parsed.error, "v1_reliability_gate_unmet");
    rmSync(tabHome, { recursive: true, force: true });
  });
});
