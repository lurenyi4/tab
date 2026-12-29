import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  sha256,
  type CalibrationRecord,
  type PredictionRecord,
  type SuggestionQueueItem,
} from "../src/core/index.ts";
import {
  buildFtsQuery,
  HistoryStore,
  normalizeForFts,
  openTabDatabase,
  PredictionStore,
} from "../src/storage/index.ts";

function makeTempDb(): { dir: string; dbPath: string } {
  const dir = mkdtempSync(join(tmpdir(), "tab-storage-test-"));
  return { dir, dbPath: join(dir, "tab.db") };
}

function makePrediction(overrides: Partial<PredictionRecord> = {}): PredictionRecord {
  const suggestion = overrides.suggestion === undefined ? "run unit tests now" : overrides.suggestion;
  return {
    id: overrides.id ?? "pred_1",
    agent: overrides.agent ?? "claude",
    sessionId: overrides.sessionId ?? "sess_1",
    projectKey: overrides.projectKey ?? "proj_a",
    turnId: overrides.turnId ?? "turn_1",
    decision: overrides.decision ?? "SUGGEST",
    suggestion,
    suggestionSha256: suggestion ? sha256(suggestion) : null,
    alternates: overrides.alternates,
    kind: overrides.kind ?? (suggestion ? "verify" : null),
    confidence: overrides.confidence ?? 0.85,
    reasoning: overrides.reasoning ?? "tests have not been run after edit",
    category: overrides.category ?? "testing_verification",
    humanRequiredReason: overrides.humanRequiredReason ?? null,
    safetyGateTriggered: overrides.safetyGateTriggered ?? null,
    model: overrides.model ?? "claude-sonnet",
    provider: overrides.provider ?? "anthropic",
    cacheMetrics: overrides.cacheMetrics ?? {
      status: "verified_hit",
      prefixConsistent: true,
      inputTokens: 1000,
      cachedInputTokens: 4000,
      cacheCreationInputTokens: 200,
      outputTokens: 60,
      hitRate: 0.7692,
      latencyMs: 420,
      extraCostUsd: 0.002,
    },
    stale: overrides.stale ?? false,
    deliveryStatus: overrides.deliveryStatus ?? "clipboard",
    createdAt: overrides.createdAt ?? "2026-12-20T10:00:00.000Z",
  };
}

test("SQLite + FTS5 schema migrations, CJK normalization, and project-isolated search", () => {
  const { dir, dbPath } = makeTempDb();
  const db = openTabDatabase(dbPath);
  try {
    assert.equal(db.getSchemaVersion(), 2);
    assert.equal(normalizeForFts("帮我重构 auth middleware"), "帮 我 重 构 auth middleware");
    assert.ok(buildFtsQuery("重构 auth").includes('"重 构"'));
    assert.ok(buildFtsQuery("重构 auth").includes('"auth"'));

    const history = new HistoryStore(db);

    // Project A bilingual messages (including secret that must be redacted!)
    const r1 = history.ingestMessage({
      agent: "claude",
      sessionId: "s1",
      projectKey: "proj_alpha",
      projectRoot: "/tmp/alpha",
      sourceMessageId: "m1",
      messageIndex: 1,
      role: "user",
      text: "帮我重构 auth middleware 并补充单测 key=sk-ant-1234567890abcdefghij",
      provenance: "human_direct",
      timestamp: "2026-12-20T09:00:00.000Z",
    });
    assert.equal(r1.inserted, true);
    assert.ok(r1.message);
    assert.ok(!r1.message.text.includes("sk-ant-123456"));
    assert.ok(r1.message.text.includes("[REDACTED_API_KEY]"));
    assert.equal(r1.message.learningEligible, true);

    // Dedup same (agent, sessionId, sourceMessageId)
    const dup = history.ingestMessage({
      agent: "claude",
      sessionId: "s1",
      projectKey: "proj_alpha",
      projectRoot: "/tmp/alpha",
      sourceMessageId: "m1",
      messageIndex: 1,
      role: "user",
      text: "帮我重构 auth middleware",
      provenance: "human_direct",
      timestamp: "2026-12-20T09:00:00.000Z",
    });
    assert.equal(dup.inserted, false);
    assert.equal(dup.skippedReason, "duplicate_source_message");

    // Future message in Project A (must be excluded by beforeTimestamp)
    history.ingestMessage({
      agent: "claude",
      sessionId: "s1",
      projectKey: "proj_alpha",
      projectRoot: "/tmp/alpha",
      sourceMessageId: "m2",
      messageIndex: 2,
      role: "user",
      text: "重构 database connection pool",
      provenance: "human_direct",
      timestamp: "2026-12-20T12:00:00.000Z",
    });

    // Project B proprietary message with identical keywords (must NEVER leak to Project A!)
    history.ingestMessage({
      agent: "codex",
      sessionId: "s_other",
      projectKey: "proj_beta",
      projectRoot: "/tmp/beta",
      sourceMessageId: "b1",
      messageIndex: 1,
      role: "user",
      text: "重构 auth middleware for secret beta billing service",
      provenance: "human_direct",
      timestamp: "2026-12-20T09:30:00.000Z",
    });

    // 2-char CJK query matches Project A only
    const cjkHits = history.searchProjectHistory("proj_alpha", "重构", { limit: 10 });
    assert.equal(cjkHits.length, 2);
    assert.ok(cjkHits.every((m) => m.projectKey === "proj_alpha"));

    // English query + strict beforeTimestamp leak-free replay
    const replayHits = history.searchProjectHistory("proj_alpha", "middleware 重构", {
      beforeTimestamp: "2026-12-20T10:00:00.000Z",
    });
    assert.equal(replayHits.length, 1);
    assert.equal(replayHits[0]?.sourceMessageId, "m1");

    // Project B isolated search
    const betaHits = history.searchProjectHistory("proj_beta", "middleware");
    assert.equal(betaHits.length, 1);
    assert.equal(betaHits[0]?.projectKey, "proj_beta");
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("HistoryStore enforces anti-self-pollution provenance, paste firewall, and tool exclusion", () => {
  const { dir, dbPath } = makeTempDb();
  const db = openTabDatabase(dbPath);
  try {
    const history = new HistoryStore(db);

    // Reject tool/thinking/system wrappers
    assert.equal(
      history.ingestMessage({
        agent: "claude",
        sessionId: "s1",
        projectKey: "p1",
        projectRoot: "/tmp/p1",
        sourceMessageId: "t1",
        messageIndex: 1,
        role: "user",
        text: "<tool_result>ok</tool_result>",
        provenance: "human_direct",
      }).inserted,
      false,
    );
    assert.equal(
      history.ingestMessage({
        agent: "claude",
        sessionId: "s1",
        projectKey: "p1",
        projectRoot: "/tmp/p1",
        sourceMessageId: "t2",
        messageIndex: 2,
        role: "assistant",
        text: "hidden thought",
        isToolOrSystem: true,
      }).inserted,
      false,
    );

    // Record generated suggestion digest -> subsequent identical human turn downgrades to human_adopted_suggestion (NOT learningEligible)
    history.recordGeneratedDigest("run pnpm test before committing", "suggestion", {
      predictionId: "pred_1",
      agent: "claude",
      sessionId: "s1",
    });
    const adopted = history.ingestMessage({
      agent: "claude",
      sessionId: "s1",
      projectKey: "p1",
      projectRoot: "/tmp/p1",
      sourceMessageId: "u1",
      messageIndex: 3,
      role: "user",
      text: "run pnpm test before committing",
      provenance: "human_direct", // caller claims human_direct, firewall must downgrade!
    });
    assert.equal(adopted.inserted, true);
    assert.equal(adopted.message?.provenance, "human_adopted_suggestion");
    assert.equal(adopted.message?.learningEligible, false);

    // Record V2 auto-injected digest -> excluded completely
    history.recordGeneratedDigest("continue implementing step 2", "v2_injected", {
      predictionId: "pred_2",
      agent: "codex",
      sessionId: "s2",
    });
    const v2Echo = history.ingestMessage({
      agent: "codex",
      sessionId: "s2",
      projectKey: "p1",
      projectRoot: "/tmp/p1",
      sourceMessageId: "u2",
      messageIndex: 4,
      role: "user",
      text: "continue implementing step 2",
      provenance: "human_direct",
    });
    assert.equal(v2Echo.inserted, false);
    assert.equal(v2Echo.skippedReason, "excluded_provenance_ai_auto_injected");

    // Pasted code block is persisted for history search if human_direct, but learningEligible MUST be false
    const pasted = history.ingestMessage({
      agent: "claude",
      sessionId: "s1",
      projectKey: "p1",
      projectRoot: "/tmp/p1",
      sourceMessageId: "u3",
      messageIndex: 5,
      role: "user",
      text: "```ts\nexport function foo() { return 42; }\n```",
      provenance: "human_direct",
    });
    assert.equal(pasted.inserted, true);
    assert.equal(pasted.message?.learningEligible, false);

    // Clean human_direct turn IS learningEligible
    const clean = history.ingestMessage({
      agent: "claude",
      sessionId: "s1",
      projectKey: "p1",
      projectRoot: "/tmp/p1",
      sourceMessageId: "u4",
      messageIndex: 6,
      role: "user",
      text: "always check callers before renaming a helper",
      provenance: "human_direct",
    });
    assert.equal(clean.inserted, true);
    assert.equal(clean.message?.learningEligible, true);

    const candidates = history.listLearningCandidates();
    assert.equal(candidates.length, 1);
    assert.equal(candidates[0]?.sourceMessageId, "u4");
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("PredictionStore tracks predictions, 7 evaluation metrics, queue, and V2 governance state", () => {
  const { dir, dbPath } = makeTempDb();
  const db = openTabDatabase(dbPath);
  try {
    const store = new PredictionStore(db);

    const p1 = makePrediction({
      id: "pred_1",
      sessionId: "s1",
      suggestion: "run unit tests",
      cacheMetrics: {
        status: "verified_hit",
        prefixConsistent: true,
        inputTokens: 500,
        cachedInputTokens: 4500,
        cacheCreationInputTokens: 0,
        outputTokens: 40,
        hitRate: 0.9,
        latencyMs: 300,
        extraCostUsd: 0.001,
      },
      createdAt: "2026-12-20T10:00:00.000Z",
    });
    const p2 = makePrediction({
      id: "pred_2",
      sessionId: "s2",
      suggestion: "commit the changes",
      cacheMetrics: {
        status: "verified_miss",
        prefixConsistent: true,
        inputTokens: 5000,
        cachedInputTokens: 0,
        cacheCreationInputTokens: 5000,
        outputTokens: 50,
        hitRate: 0.0,
        latencyMs: 800,
        extraCostUsd: 0.01,
        reason: "upstream agy#2498",
      },
      createdAt: "2026-12-20T10:05:00.000Z",
    });
    const p3 = makePrediction({
      id: "pred_3",
      sessionId: "s3",
      decision: "ABSTAIN",
      suggestion: null,
      kind: null,
      deliveryStatus: "abstained",
      cacheMetrics: {
        status: "unverified",
        prefixConsistent: true,
        inputTokens: null,
        cachedInputTokens: null,
        cacheCreationInputTokens: null,
        outputTokens: null,
        hitRate: null,
        latencyMs: 250,
        extraCostUsd: null,
      },
      createdAt: "2026-12-20T10:10:00.000Z",
    });

    store.savePrediction(p1);
    store.savePrediction(p2);
    store.savePrediction(p3);

    // Pending lookup before calibration
    assert.equal(store.findPendingPredictionForNextTurn("claude", "s1")?.id, "pred_1");

    const c1: CalibrationRecord = {
      id: "cal_1",
      predictionId: "pred_1",
      agent: "claude",
      sessionId: "s1",
      projectKey: "proj_a",
      predictedDecision: "SUGGEST",
      predictedText: "run unit tests",
      actualUserText: "run unit tests",
      classification: "adopted_verbatim",
      editDistance: 0,
      rawEditDistance: 0,
      substantiveAgreement: true,
      unnecessaryContinuation: false,
      overreach: false,
      editInsight: null,
      category: "testing_verification",
      recordedAt: "2026-12-20T10:01:00.000Z",
    };
    const c2: CalibrationRecord = {
      id: "cal_2",
      predictionId: "pred_2",
      agent: "claude",
      sessionId: "s2",
      projectKey: "proj_a",
      predictedDecision: "SUGGEST",
      predictedText: "commit the changes",
      actualUserText: "don't commit yet, run tests first",
      classification: "different_input",
      editDistance: 0.7,
      rawEditDistance: 24,
      substantiveAgreement: false,
      unnecessaryContinuation: false,
      overreach: true,
      editInsight: "scope_or_boundary_pushback: user restricted scope",
      category: "human_decision_required",
      recordedAt: "2026-12-20T10:06:00.000Z",
    };
    const c3: CalibrationRecord = {
      id: "cal_3",
      predictionId: "pred_3",
      agent: "claude",
      sessionId: "s3",
      projectKey: "proj_a",
      predictedDecision: "ABSTAIN",
      predictedText: null,
      actualUserText: null,
      classification: "unobserved",
      editDistance: null,
      substantiveAgreement: null,
      unnecessaryContinuation: false,
      overreach: false,
      recordedAt: "2026-12-20T10:15:00.000Z",
    };

    store.saveCalibration(c1);
    store.saveCalibration(c2);
    store.saveCalibration(c3);

    assert.equal(store.findPendingPredictionForNextTurn("claude", "s1"), null);

    const metrics = store.computeEvaluationMetrics({ projectKey: "proj_a" });
    assert.equal(metrics.totalPredictions, 3);
    assert.equal(metrics.totalSuggested, 2);
    assert.equal(metrics.totalAbstained, 1);
    assert.equal(metrics.totalObserved, 2);
    assert.equal(metrics.verbatimAdoptionRate, 0.5);
    assert.ok(Math.abs(metrics.avgEditDistance - 0.35) < 1e-6);
    assert.equal(metrics.substantiveAgreementRate, 0.5);
    assert.equal(metrics.unnecessaryContinuationRate, 0);
    assert.equal(metrics.overreachSuggestionRate, 0.5);
    assert.equal(metrics.verifiedCacheSampleCount, 2);
    assert.ok(metrics.verifiedCacheHitRate !== null && Math.abs(metrics.verifiedCacheHitRate - 0.45) < 1e-6);
    assert.equal(metrics.editInsights.length, 1);
    assert.equal(metrics.editInsights[0]?.count, 1);

    // Suggestion queue
    const qItem: SuggestionQueueItem = {
      id: "q_1",
      predictionId: "pred_1",
      agent: "claude",
      sessionId: "s1",
      projectKey: "proj_a",
      projectRoot: "/tmp/proj_a",
      text: "run unit tests",
      kind: "verify",
      confidence: 0.85,
      reasoning: "verify fix",
      cacheStatus: "verified_hit",
      clipboardStatus: "skipped_remote_ssh",
      consumed: false,
      createdAt: "2026-12-20T10:00:00.000Z",
    };
    store.enqueueSuggestion(qItem);
    assert.equal(store.getLatestSuggestion({ projectKey: "proj_a" })?.id, "q_1");
    assert.equal(store.markSuggestionConsumed("q_1"), true);
    assert.equal(store.getLatestSuggestion({ projectKey: "proj_a" }), null);

    // V2 governance persistence
    assert.equal(store.admitTurnOnce("codex", "s1", "turn_1", "fp_1"), true);
    assert.equal(store.admitTurnOnce("codex", "s1", "turn_1", "fp_1"), false);
    assert.equal(store.incrementConsecutiveAutoTurns("codex", "s1"), 1);
    assert.equal(store.incrementConsecutiveAutoTurns("codex", "s1"), 2);
    store.resetConsecutiveAutoTurns("codex", "s1");
    assert.equal(store.getConsecutiveAutoTurns("codex", "s1"), 0);

    store.upsertDisarmedScope({
      scope: "/tmp/proj_a",
      forbidden: true,
      reason: "manual pause",
      createdAt: "2026-12-20T10:20:00.000Z",
    });
    assert.equal(store.listDisarmedScopes().length, 1);
    assert.equal(store.removeDisarmedScope("/tmp/proj_a"), true);
    assert.equal(store.listDisarmedScopes().length, 0);

    // P0-3 regression: v2_injected prediction MUST NOT be returned as a pending human calibration target
    store.savePrediction(
      makePrediction({
        id: "pred_v2_only",
        sessionId: "sess_v2_iso",
        suggestion: "continue with step 2",
        deliveryStatus: "v2_injected",
        createdAt: "2026-12-20T11:00:00.000Z",
      }),
    );
    assert.equal(store.findPendingPredictionForNextTurn("claude", "sess_v2_iso"), null);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("HistoryStore.listAllMessages preserves assistant turns across projects when projectKey is omitted (P1-4)", () => {
  const { dir, dbPath } = makeTempDb();
  const db = openTabDatabase(dbPath);
  try {
    const history = new HistoryStore(db);
    history.ingestMessage({
      agent: "claude",
      sessionId: "s_all",
      projectKey: "proj_x",
      projectRoot: "/tmp/x",
      sourceMessageId: "m1",
      messageIndex: 0,
      role: "user",
      text: "implement cache guard",
      provenance: "human_direct",
      timestamp: "2026-12-20T09:00:00.000Z",
    });
    history.ingestMessage({
      agent: "claude",
      sessionId: "s_all",
      projectKey: "proj_x",
      projectRoot: "/tmp/x",
      sourceMessageId: "m2",
      messageIndex: 1,
      role: "assistant",
      text: "Implemented cache guard in src/cache.ts.",
      provenance: "system_synthetic",
      timestamp: "2026-12-20T09:01:00.000Z",
    });
    history.ingestMessage({
      agent: "codex",
      sessionId: "s_all_2",
      projectKey: "proj_y",
      projectRoot: "/tmp/y",
      sourceMessageId: "m3",
      messageIndex: 0,
      role: "user",
      text: "check unit tests",
      provenance: "human_direct",
      timestamp: "2026-12-20T09:02:00.000Z",
    });

    const allMsgs = history.listAllMessages({ role: "all", order: "asc" });
    assert.equal(allMsgs.length, 3);
    assert.deepEqual(
      allMsgs.map((m) => m.role),
      ["user", "assistant", "user"],
    );
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ingestVisibleTurns batches in one transaction with single getGeneratedDigestSet(), and savePrediction atomically records digests + deduplicates cache_telemetry", () => {
  const { dir, dbPath } = makeTempDb();
  const db = openTabDatabase(dbPath);
  try {
    const history = new HistoryStore(db);
    const predictions = new PredictionStore(db);

    // Spy on getGeneratedDigestSet and db.transaction
    let digestCalls = 0;
    const origGetDigests = history.getGeneratedDigestSet.bind(history);
    history.getGeneratedDigestSet = () => {
      digestCalls += 1;
      return origGetDigests();
    };

    let txCalls = 0;
    const origTx = db.transaction.bind(db);
    db.transaction = (<T>(fn: () => T): T => {
      txCalls += 1;
      return origTx(fn);
    }) as typeof db.transaction;

    const turns = Array.from({ length: 10 }, (_, i) => ({
      turnIndex: i,
      sourceMessageId: `batch-m-${i}`,
      role: (i % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
      text: i % 2 === 0 ? `User turn number ${i} with enough content` : `Assistant reply ${i}`,
      provenance: (i % 2 === 0 ? "human_direct" : "system_synthetic") as
        | "human_direct"
        | "system_synthetic",
      timestamp: `2026-12-20T09:${String(i).padStart(2, "0")}:00.000Z`,
    }));

    const batchRes = history.ingestVisibleTurns(
      {
        agent: "claude",
        sessionId: "s_batch",
        projectKey: "proj_batch",
        projectRoot: "/tmp/batch",
        cwd: "/tmp/batch",
      },
      turns,
    );
    assert.equal(batchRes.inserted, 10);
    assert.equal(digestCalls, 1);
    assert.equal(txCalls, 1);

    // savePrediction records generated digest atomically AND replacing same prediction_id keeps 1 cache_telemetry row
    predictions.savePrediction(
      makePrediction({
        id: "pred_atomic_1",
        agent: "claude",
        sessionId: "s_batch",
        projectKey: "proj_batch",
        suggestion: "Run pnpm test and check coverage",
        cacheMetrics: {
          status: "verified_hit",
          prefixConsistent: true,
          inputTokens: 500,
          cachedInputTokens: 450,
          cacheCreationInputTokens: 50,
          outputTokens: 20,
          hitRate: 0.9,
          latencyMs: 320,
          extraCostUsd: 0.001,
        },
        createdAt: "2026-12-20T10:00:00.000Z",
      }),
    );

    // Digest was atomically recorded inside savePrediction
    assert.ok(origGetDigests().size >= 1);

    // Re-saving same prediction ID updates cache_telemetry instead of creating a duplicate row
    predictions.savePrediction(
      makePrediction({
        id: "pred_atomic_1",
        agent: "claude",
        sessionId: "s_batch",
        projectKey: "proj_batch",
        suggestion: "Run pnpm test and check coverage",
        confidence: 0.92,
        cacheMetrics: {
          status: "verified_hit",
          prefixConsistent: true,
          inputTokens: 510,
          cachedInputTokens: 460,
          cacheCreationInputTokens: 50,
          outputTokens: 20,
          hitRate: 0.902,
          latencyMs: 280,
          extraCostUsd: 0.001,
        },
        createdAt: "2026-12-20T10:00:05.000Z",
      }),
    );

    const telemetryCount = db.get<{ cnt: number }>(
      "SELECT COUNT(*) as cnt FROM cache_telemetry WHERE prediction_id = ?",
      ["pred_atomic_1"],
    );
    assert.equal(telemetryCount?.cnt, 1);

    // Atomic V2 circuit state persistence
    predictions.setSessionCircuitState("claude", "s_batch", {
      consecutiveAutoTurns: 2,
      recentSuggestionHashes: ["h1", "h2"],
      lastProgressFingerprint: "fp-abc",
    });
    const loadedCircuit = predictions.getSessionCircuitState("claude", "s_batch");
    assert.deepEqual(loadedCircuit, {
      consecutiveAutoTurns: 2,
      recentSuggestionHashes: ["h1", "h2"],
      lastProgressFingerprint: "fp-abc",
    });

    // SQLite session_leases acquire / supersede / release
    const lease1 = predictions.acquireSessionLease("claude", "s_batch");
    assert.equal(predictions.isSessionLeaseActive("claude", "s_batch", lease1.leaseToken), true);

    const lease2 = predictions.acquireSessionLease("claude", "s_batch");
    assert.equal(predictions.isSessionLeaseActive("claude", "s_batch", lease1.leaseToken), false);
    assert.equal(predictions.isSessionLeaseActive("claude", "s_batch", lease2.leaseToken), true);

    predictions.supersedeSessionLease("claude", "s_batch");
    assert.equal(predictions.isSessionLeaseActive("claude", "s_batch", lease2.leaseToken), false);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

