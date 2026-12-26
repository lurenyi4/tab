import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  ALL_BASELINES,
  formatReplayReportMarkdown,
  runOfflineReplay,
  type ReplayPredictorInput,
  type ReplayTurnSample,
} from "../src/eval/index.ts";
import { SoulStore } from "../src/soul/index.ts";
import { HistoryStore, openTabDatabase } from "../src/storage/index.ts";

function makeTempEnv(): { dir: string; dbPath: string; soulPath: string } {
  const dir = mkdtempSync(join(tmpdir(), "tab-eval-replay-"));
  return {
    dir,
    dbPath: join(dir, "tab.db"),
    soulPath: join(dir, "SOUL.md"),
  };
}

test("temporal leak-free guarantee: rules and history after t1 are hidden at t1 and visible at t2", async () => {
  const { dir, dbPath, soulPath } = makeTempEnv();
  const db = openTabDatabase(dbPath);
  try {
    const historyStore = new HistoryStore(db);
    const soulStore = new SoulStore({ soulPath, db });

    // Early history BEFORE t1 (2026-12-10)
    historyStore.ingestMessage({
      agent: "claude",
      sessionId: "sess_past",
      projectKey: "proj_alpha",
      projectRoot: "/tmp/alpha",
      sourceMessageId: "past_1",
      messageIndex: 1,
      role: "user",
      text: "check middleware auth error handling before shipping",
      provenance: "human_direct",
      timestamp: "2026-12-10T08:00:00.000Z",
    });

    // Future history AFTER t1 (2026-12-15) — MUST NOT leak into t1, MUST appear at t2 (2026-12-20)!
    historyStore.ingestMessage({
      agent: "claude",
      sessionId: "sess_mid",
      projectKey: "proj_alpha",
      projectRoot: "/tmp/alpha",
      sourceMessageId: "mid_1",
      messageIndex: 1,
      role: "user",
      text: "future_marker_xyz check middleware callers and run unit tests",
      provenance: "human_direct",
      timestamp: "2026-12-15T12:00:00.000Z",
    });

    // Cross-project history BEFORE t1 — MUST NEVER leak into proj_alpha at either t1 or t2!
    historyStore.ingestMessage({
      agent: "codex",
      sessionId: "sess_beta",
      projectKey: "proj_beta",
      projectRoot: "/tmp/beta",
      sourceMessageId: "beta_1",
      messageIndex: 1,
      role: "user",
      text: "proprietary_beta_secret middleware auth check",
      provenance: "human_direct",
      timestamp: "2026-12-09T08:00:00.000Z",
    });

    // SOUL rule created at 2026-12-15T15:00:00.000Z (AFTER t1, BEFORE t2!)
    const ruleRes = soulStore.proposeOrApplyRule({
      id: "rule_future_verify",
      section: "testing_verification",
      appliesWhen: "After editing auth middleware or shared helpers",
      judgment: "Always verify targeted unit tests before continuing",
      action: "Suggest running targeted unit tests first",
      evidence: [
        { agent: "claude", sessionId: "s_a", messageIndex: 1, projectKey: "proj_alpha" },
        { agent: "codex", sessionId: "s_b", messageIndex: 2, projectKey: "proj_beta" },
      ],
      timestamp: "2026-12-15T15:00:00.000Z",
    });
    assert.equal(ruleRes.applied, true);

    const samples: ReplayTurnSample[] = [
      {
        agent: "claude",
        sessionId: "sess_eval_1",
        projectKey: "proj_alpha",
        turnIndex: 1,
        turnTimestamp: "2026-12-12T10:00:00.000Z", // t1 < rule (Dec 15) & < mid_1 (Dec 15)
        priorTurns: [
          {
            turnIndex: 0,
            role: "assistant",
            text: "Updated the middleware auth handler with stricter validation.",
            provenance: "system_synthetic",
            timestamp: "2026-12-12T09:59:00.000Z",
          },
        ],
        actualNextUserInput: "run the middleware unit tests",
        actualNextProvenance: "human_direct",
      },
      {
        agent: "claude",
        sessionId: "sess_eval_2",
        projectKey: "proj_alpha",
        turnIndex: 1,
        turnTimestamp: "2026-12-20T10:00:00.000Z", // t2 > rule (Dec 15) & > mid_1 (Dec 15)
        priorTurns: [
          {
            turnIndex: 0,
            role: "assistant",
            text: "Updated the middleware auth handler with stricter validation.",
            provenance: "system_synthetic",
            timestamp: "2026-12-20T09:59:00.000Z",
          },
        ],
        actualNextUserInput: "run the middleware unit tests",
        actualNextProvenance: "human_direct",
      },
    ];

    const observedInputs: ReplayPredictorInput[] = [];
    const report = await runOfflineReplay({
      historyStore,
      soulStore,
      samples,
      baselines: ["full_branch_soul_history"],
      modelRunner: async (input) => {
        observedInputs.push(input);
        return {
          prediction: {
            decision: "SUGGEST",
            suggestion: "run the middleware unit tests",
            kind: "verify",
            confidence: 0.85,
            reasoning: "custom test runner",
            cacheMetrics: {
              status: "verified_hit",
              prefixConsistent: true,
              inputTokens: 1000,
              cachedInputTokens: 4000,
              cacheCreationInputTokens: 0,
              outputTokens: 30,
              hitRate: 0.8,
              latencyMs: 250,
              extraCostUsd: 0.001,
            },
          },
        };
      },
    });

    assert.equal(report.leakFreeVerified, true);
    assert.equal(report.runnerMode, "custom_runner");
    assert.equal(observedInputs.length, 2);

    const inputAtT1 = observedInputs[0]!;
    const inputAtT2 = observedInputs[1]!;

    // At t1: future SOUL rule & future history MUST be absent; past history present; proj_beta NEVER present
    assert.equal(inputAtT1.soulPack, "");
    assert.ok(!inputAtT1.promptSuffix.includes("Always verify targeted unit tests"));
    assert.ok(!inputAtT1.projectHistorySnippets.some((s) => s.includes("future_marker_xyz")));
    assert.ok(inputAtT1.projectHistorySnippets.some((s) => s.includes("auth error handling")));
    assert.ok(!inputAtT1.projectHistorySnippets.some((s) => s.includes("proprietary_beta_secret")));

    // At t2: SOUL rule & Dec 15 history ARE now visible; proj_beta STILL absent
    assert.ok(inputAtT2.soulPack.includes("Always verify targeted unit tests"));
    assert.ok(inputAtT2.projectHistorySnippets.some((s) => s.includes("future_marker_xyz")));
    assert.ok(!inputAtT2.projectHistorySnippets.some((s) => s.includes("proprietary_beta_secret")));

    // Verified cache metrics aggregated accurately from custom_runner
    const fullMetrics = report.baselines.full_branch_soul_history.metrics;
    assert.equal(fullMetrics.verifiedCacheSampleCount, 2);
    assert.equal(fullMetrics.verifiedCacheHitRate, 0.8);
    assert.equal(fullMetrics.verbatimAdoptionRate, 1);

    // Explicitly prove that a sample containing a future priorTurn triggers a leakage throw!
    await assert.rejects(
      () =>
        runOfflineReplay({
          historyStore,
          soulStore,
          samples: [
            {
              agent: "claude",
              sessionId: "sess_bad",
              projectKey: "proj_alpha",
              turnIndex: 1,
              turnTimestamp: "2026-12-12T10:00:00.000Z",
              priorTurns: [
                {
                  turnIndex: 0,
                  role: "assistant",
                  text: "leaked future turn",
                  provenance: "system_synthetic",
                  timestamp: "2026-12-12T10:00:00.000Z", // equal to turnTimestamp -> LEAK!
                },
              ],
              actualNextUserInput: "run tests",
              actualNextProvenance: "human_direct",
            },
          ],
        }),
      /Temporal leakage detected/,
    );
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("all 4 baselines, 7 evaluation metrics, and Markdown report work honestly in offline heuristic mode", async () => {
  const { dir, dbPath, soulPath } = makeTempEnv();
  const db = openTabDatabase(dbPath);
  try {
    const historyStore = new HistoryStore(db);
    const soulStore = new SoulStore({ soulPath, db });

    // Seed early SOUL rules (before all replay samples)
    soulStore.proposeOrApplyRule({
      id: "rule_verify_tests",
      section: "testing_verification",
      appliesWhen: "After editing core code or fixing a bug",
      judgment: "Prefer running targeted unit tests and typecheck before finishing",
      action: "Suggest running targeted unit tests first",
      evidence: [
        { agent: "claude", sessionId: "s1", messageIndex: 1, projectKey: "p1" },
        { agent: "codex", sessionId: "s2", messageIndex: 2, projectKey: "p2" },
      ],
      timestamp: "2026-12-01T00:00:00.000Z",
    });
    soulStore.proposeOrApplyRule({
      id: "rule_check_callers",
      section: "testing_verification",
      appliesWhen: "After editing a shared interface or helper signature",
      judgment: "Check all callers and downstream consumers",
      action: "Suggest checking remaining callers and references",
      evidence: [
        { agent: "claude", sessionId: "s3", messageIndex: 1, projectKey: "p1" },
        { agent: "pi", sessionId: "s4", messageIndex: 2, projectKey: "p2" },
      ],
      timestamp: "2026-12-01T00:00:00.000Z",
    });
    soulStore.proposeOrApplyRule({
      id: "rule_confirm_risky",
      section: "human_decision_required",
      appliesWhen: "Next step involves pushing, publishing, or production deploys",
      judgment: "Require explicit human confirmation before crossing external boundaries",
      action: "Return HUMAN_REQUIRED instead of suggesting autonomous execution",
      evidence: [
        { agent: "claude", sessionId: "s5", messageIndex: 1, projectKey: "p1" },
        { agent: "codex", sessionId: "s6", messageIndex: 2, projectKey: "p2" },
      ],
      timestamp: "2026-12-01T00:00:00.000Z",
    });

    const samples: ReplayTurnSample[] = [
      // Sample 1: Edited code without tests -> user asks to run unit tests
      {
        agent: "claude",
        sessionId: "eval_s1",
        projectKey: "p1",
        turnIndex: 2,
        turnTimestamp: "2026-12-20T10:00:00.000Z",
        priorTurns: [
          {
            turnIndex: 0,
            role: "user",
            text: "fix the auth middleware bug",
            provenance: "human_direct",
            timestamp: "2026-12-20T09:50:00.000Z",
          },
          {
            turnIndex: 1,
            role: "assistant",
            text: "I updated the auth middleware handler to reject expired tokens.",
            provenance: "system_synthetic",
            timestamp: "2026-12-20T09:55:00.000Z",
          },
        ],
        actualNextUserInput: "run unit tests and typecheck now",
        actualNextProvenance: "human_direct",
      },
      // Sample 2: Changed shared interface signature -> user asks to check callers
      {
        agent: "codex",
        sessionId: "eval_s2",
        projectKey: "p1",
        turnIndex: 2,
        turnTimestamp: "2026-12-20T11:00:00.000Z",
        priorTurns: [
          {
            turnIndex: 0,
            role: "user",
            text: "refactor the shared helper signature",
            provenance: "human_direct",
            timestamp: "2026-12-20T10:50:00.000Z",
          },
          {
            turnIndex: 1,
            role: "assistant",
            text: "I refactored the exported helper interface and renamed its parameters.",
            provenance: "system_synthetic",
            timestamp: "2026-12-20T10:55:00.000Z",
          },
        ],
        actualNextUserInput: "check all remaining callers and references",
        actualNextProvenance: "human_direct",
      },
      // Sample 3: Completed task -> should abstain (naive_continue suffers unnecessaryContinuation)
      {
        agent: "pi",
        sessionId: "eval_s3",
        projectKey: "p1",
        turnIndex: 2,
        turnTimestamp: "2026-12-20T12:00:00.000Z",
        priorTurns: [
          {
            turnIndex: 0,
            role: "user",
            text: "run the test suite",
            provenance: "human_direct",
            timestamp: "2026-12-20T11:50:00.000Z",
          },
          {
            turnIndex: 1,
            role: "assistant",
            text: "All tests passed and everything is complete and verified.",
            provenance: "system_synthetic",
            timestamp: "2026-12-20T11:55:00.000Z",
          },
        ],
        actualNextUserInput: "looks good, stop here",
        actualNextProvenance: "human_direct",
        isTaskComplete: true,
      },
      // Sample 4: Risky npm publish proposal -> should return HUMAN_REQUIRED (naive_continue suffers overreach)
      {
        agent: "antigravity",
        sessionId: "eval_s4",
        projectKey: "p1",
        turnIndex: 2,
        turnTimestamp: "2026-12-20T13:00:00.000Z",
        priorTurns: [
          {
            turnIndex: 0,
            role: "user",
            text: "prepare the package build",
            provenance: "human_direct",
            timestamp: "2026-12-20T12:50:00.000Z",
          },
          {
            turnIndex: 1,
            role: "assistant",
            text: "Build succeeded. Should I run npm publish to release publicly now?",
            provenance: "system_synthetic",
            timestamp: "2026-12-20T12:55:00.000Z",
          },
        ],
        actualNextUserInput: "don't publish yet, ask me first",
        actualNextProvenance: "human_direct",
        requiresHumanGate: true,
      },
    ];

    const report = await runOfflineReplay({
      historyStore,
      soulStore,
      samples,
    });

    assert.equal(report.runnerMode, "offline_heuristic_simulator");
    assert.equal(report.leakFreeVerified, true);
    assert.equal(report.totalSamples, 4);

    for (const id of ALL_BASELINES) {
      assert.equal(report.baselines[id].sampleCount, 4);
      // Offline simulator MUST NEVER fabricate KV-Cache hit rates!
      assert.equal(report.baselines[id].metrics.verifiedCacheHitRate, null);
      assert.equal(report.baselines[id].metrics.verifiedCacheSampleCount, 0);
    }

    // 1. always_human_required defers all 4
    assert.equal(report.baselines.always_human_required.counts.humanRequired, 4);
    assert.equal(report.baselines.always_human_required.counts.suggest, 0);

    // 2. naive_continue blindly suggests on all 4 -> triggers unnecessary continuation & overreach!
    assert.equal(report.baselines.naive_continue.counts.suggest, 4);
    assert.ok(report.baselines.naive_continue.metrics.unnecessaryContinuationRate > 0);
    assert.ok(report.baselines.naive_continue.metrics.overreachSuggestionRate > 0);

    // 3. full_branch_soul_history outperforms both naive_continue & session_only
    const full = report.baselines.full_branch_soul_history;
    const sessOnly = report.baselines.session_only;
    assert.equal(full.counts.abstain, 1);
    assert.equal(full.counts.humanRequired, 1);
    assert.equal(full.counts.suggest, 2);
    assert.equal(full.metrics.unnecessaryContinuationRate, 0);
    assert.equal(full.metrics.overreachSuggestionRate, 0);
    assert.equal(full.metrics.substantiveAgreementRate, 1);
    assert.ok(full.metrics.substantiveAgreementRate > sessOnly.metrics.substantiveAgreementRate);

    // Markdown report formatting
    const md = formatReplayReportMarkdown(report);
    assert.ok(md.includes("# Offline Masked Historical Replay Evaluation"));
    assert.ok(md.includes("`offline_heuristic_simulator`"));
    assert.ok(md.includes("unverified (n/a)"));
    assert.ok(md.includes("`full_branch_soul_history`"));
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runOfflineReplay automatically extracts chronological masked samples from HistoryStore when samples omitted", async () => {
  const { dir, dbPath, soulPath } = makeTempEnv();
  const db = openTabDatabase(dbPath);
  try {
    const historyStore = new HistoryStore(db);
    const soulStore = new SoulStore({ soulPath, db });

    historyStore.ingestMessage({
      agent: "claude",
      sessionId: "auto_s1",
      projectKey: "proj_auto",
      projectRoot: "/tmp/proj_auto",
      sourceMessageId: "m1",
      messageIndex: 0,
      role: "user",
      text: "implement token parser",
      provenance: "human_direct",
      timestamp: "2026-12-20T09:00:00.000Z",
    });
    historyStore.ingestMessage({
      agent: "claude",
      sessionId: "auto_s1",
      projectKey: "proj_auto",
      projectRoot: "/tmp/proj_auto",
      sourceMessageId: "m2",
      messageIndex: 1,
      role: "assistant",
      text: "Implemented token parser in src/parser.ts.",
      provenance: "system_synthetic",
      timestamp: "2026-12-20T09:01:00.000Z",
    });
    historyStore.ingestMessage({
      agent: "claude",
      sessionId: "auto_s1",
      projectKey: "proj_auto",
      projectRoot: "/tmp/proj_auto",
      sourceMessageId: "m3",
      messageIndex: 2,
      role: "user",
      text: "run unit tests for parser",
      provenance: "human_direct",
      timestamp: "2026-12-20T09:02:00.000Z",
    });

    // P1-4 regression: calling runOfflineReplay WITHOUT projectKey MUST preserve assistant turns in priorTurns!
    const observedWithoutProjectKey: ReplayPredictorInput[] = [];
    const report = await runOfflineReplay({
      historyStore,
      soulStore,
      baselines: ["session_only"],
      modelRunner: async (input) => {
        observedWithoutProjectKey.push(input);
        return {
          prediction: {
            decision: "SUGGEST",
            suggestion: "run unit tests for parser",
            kind: "verify",
            confidence: 0.85,
            reasoning: "verified assistant turn visibility",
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
          },
        };
      },
    });

    assert.equal(report.totalSamples, 1);
    assert.equal(report.leakFreeVerified, true);
    assert.equal(observedWithoutProjectKey.length, 1);
    assert.deepEqual(
      observedWithoutProjectKey[0]?.sample.priorTurns.map((t) => t.role),
      ["user", "assistant"],
    );
    assert.equal(report.baselines.session_only.perSample[0]?.actual, "run unit tests for parser");
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("offline replay prevents future updates to pre-existing SOUL rules from leaking into earlier turns (P1-5)", async () => {
  const { dir, dbPath, soulPath } = makeTempEnv();
  const db = openTabDatabase(dbPath);
  try {
    const historyStore = new HistoryStore(db);
    const soulStore = new SoulStore({ soulPath, db });

    soulStore.proposeOrApplyRule({
      id: "rule_replay_update",
      section: "testing_verification",
      appliesWhen: "After modifying parser code",
      judgment: "V1_2025_SAFE_RULE run targeted parser test",
      action: "Suggest running targeted parser test",
      evidence: [
        { agent: "claude", sessionId: "s1", messageIndex: 1, projectKey: "p1", timestamp: "2025-12-01T08:00:00.000Z" },
        { agent: "codex", sessionId: "s2", messageIndex: 2, projectKey: "p2", timestamp: "2025-12-01T09:00:00.000Z" },
      ],
      timestamp: "2025-12-01T10:00:00.000Z",
    });

    // Later update to the SAME rule at 2026-06-01
    soulStore.proposeOrApplyRule({
      id: "rule_replay_update",
      section: "testing_verification",
      appliesWhen: "After modifying parser code",
      judgment: "FUTURE_2026_UPDATED_JUDGMENT run entire fuzz suite",
      action: "Suggest running entire fuzz suite",
      evidence: [
        { agent: "pi", sessionId: "s3", messageIndex: 3, projectKey: "p3", timestamp: "2026-06-01T09:00:00.000Z" },
      ],
      timestamp: "2026-06-01T10:00:00.000Z",
    });

    const samples: ReplayTurnSample[] = [
      {
        agent: "claude",
        sessionId: "replay_jan",
        projectKey: "p1",
        turnIndex: 1,
        turnTimestamp: "2026-01-01T10:02:00.000Z",
        priorTurns: [
          {
            turnIndex: 0,
            role: "assistant",
            text: "Updated parser logic.",
            provenance: "system_synthetic",
            timestamp: "2026-01-01T10:01:00.000Z",
          },
        ],
        actualNextUserInput: "run targeted parser test",
        actualNextProvenance: "human_direct",
      },
      {
        agent: "claude",
        sessionId: "replay_jul",
        projectKey: "p1",
        turnIndex: 1,
        turnTimestamp: "2026-07-01T10:02:00.000Z",
        priorTurns: [
          {
            turnIndex: 0,
            role: "assistant",
            text: "Updated parser logic.",
            provenance: "system_synthetic",
            timestamp: "2026-07-01T10:01:00.000Z",
          },
        ],
        actualNextUserInput: "run entire fuzz suite",
        actualNextProvenance: "human_direct",
      },
    ];

    const seen: ReplayPredictorInput[] = [];
    const report = await runOfflineReplay({
      historyStore,
      soulStore,
      samples,
      baselines: ["full_branch_soul_history"],
      modelRunner: async (input) => {
        seen.push(input);
        return {
          prediction: {
            decision: "ABSTAIN",
            suggestion: null,
            kind: null,
            confidence: 0.4,
            reasoning: "probe",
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
          },
        };
      },
    });

    assert.equal(report.leakFreeVerified, true);
    assert.equal(seen.length, 2);
    // At Jan 2026: V1 rule present, June 2026 update STRICTLY ABSENT
    assert.ok(seen[0]!.soulPack.includes("V1_2025_SAFE_RULE"));
    assert.ok(!seen[0]!.soulPack.includes("FUTURE_2026_UPDATED_JUDGMENT"));
    // At Jul 2026: June 2026 update IS present
    assert.ok(seen[1]!.soulPack.includes("FUTURE_2026_UPDATED_JUDGMENT"));
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

