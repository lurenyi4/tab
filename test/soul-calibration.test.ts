import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { sha256, type PredictionRecord } from "../src/core/index.ts";
import {
  compareFeedback,
  extractEditDiff,
  SOUL_MARKER_END,
  SOUL_MARKER_START,
  SoulCalibrator,
  SoulStore,
  validateSoulRuleIsolation,
} from "../src/soul/index.ts";
import { HistoryStore, openTabDatabase, PredictionStore } from "../src/storage/index.ts";

function makeTempEnv(): { dir: string; soulPath: string; dbPath: string } {
  const dir = mkdtempSync(join(tmpdir(), "tab-soul-test-"));
  return {
    dir,
    soulPath: join(dir, "SOUL.md"),
    dbPath: join(dir, "tab.db"),
  };
}

function makePred(
  id: string,
  sessionId: string,
  suggestion: string,
  createdAt: string,
  projectKey = "proj_1",
): PredictionRecord {
  return {
    id,
    agent: "claude",
    sessionId,
    projectKey,
    decision: "SUGGEST",
    suggestion,
    suggestionSha256: sha256(suggestion),
    kind: "continue",
    confidence: 0.8,
    reasoning: "predicted next turn",
    cacheMetrics: {
      status: "unverified",
      prefixConsistent: true,
      inputTokens: null,
      cachedInputTokens: null,
      cacheCreationInputTokens: null,
      outputTokens: null,
      hitRate: null,
      latencyMs: 120,
      extraCostUsd: null,
    },
    stale: false,
    deliveryStatus: "clipboard",
    createdAt,
  };
}

test("SoulStore preserves manual edits outside & inside markers, enforces isolation, and supports revert/undo/replay", () => {
  const { dir, soulPath, dbPath } = makeTempEnv();
  const db = openTabDatabase(dbPath);
  try {
    const soul = new SoulStore({ soulPath, db });
    soul.ensureInitialized();

    // Add manual user notes outside markers AND a handwritten bullet inside a section
    const initialMd = readFileSync(soulPath, "utf8");
    const customMd =
      "My custom preamble note that must NEVER be erased.\n\n" +
      initialMd.replace(
        "## Code Quality (`code_quality`)\n\n_No rules yet._",
        "## Code Quality (`code_quality`)\n\n- Keep helper functions pure whenever practical.",
      ) +
      "\nMy custom footer note.\n";
    writeFileSync(soulPath, customMd, "utf8");

    // Project-isolation guard rejects paths, repos, branches, issues, secrets, task status
    assert.equal(
      validateSoulRuleIsolation({
        appliesWhen: "Editing files in /Users/alice/secret-repo/src",
        judgment: "Run tests",
        action: "Suggest test",
      }).ok,
      false,
    );
    assert.equal(
      validateSoulRuleIsolation({
        appliesWhen: "On feature/payment-v2 branch",
        judgment: "Verify PR #412",
        action: "Check JIRA-99",
      }).ok,
      false,
    );
    assert.equal(
      validateSoulRuleIsolation(
        {
          appliesWhen: "When updating AcmeBilling",
          judgment: "Keep diffs small",
          action: "Suggest focused edits",
        },
        { forbiddenTerms: ["AcmeBilling"] },
      ).ok,
      false,
    );
    assert.equal(
      validateSoulRuleIsolation({
        appliesWhen: "Currently working on auth migration",
        judgment: "Keep going",
        action: "Continue",
      }).ok,
      false,
    );

    // Valid portable rule 1 (T1)
    const r1 = soul.proposeOrApplyRule({
      id: "rule_verify_first",
      section: "testing_verification",
      appliesWhen: "After editing core logic or fixing a defect",
      judgment: "Prefer running targeted unit tests before wrapping up",
      action: "Suggest running the narrowest relevant test command",
      evidence: [
        { agent: "claude", sessionId: "s1", messageIndex: 4, projectKey: "p1" },
        { agent: "codex", sessionId: "s2", messageIndex: 7, projectKey: "p2" },
      ],
      timestamp: "2026-12-20T10:00:00.000Z",
    });
    assert.equal(r1.applied, true);
    assert.equal(r1.action, "add");

    // Valid portable rule 2 (T2 — later timestamp for replay test)
    const r2 = soul.proposeOrApplyRule({
      id: "rule_terse_style",
      section: "correction_style",
      appliesWhen: "Drafting a follow-up prompt",
      judgment: "Prefer concise direct imperative instructions",
      action: "Keep suggestions under one short sentence without filler",
      evidence: [
        { agent: "pi", sessionId: "s3", messageIndex: 2, projectKey: "p1" },
        { agent: "claude", sessionId: "s4", messageIndex: 5, projectKey: "p2" },
      ],
      timestamp: "2026-12-21T10:00:00.000Z",
    });
    assert.equal(r2.applied, true);

    const renderedMd = readFileSync(soulPath, "utf8");
    assert.ok(renderedMd.includes("My custom preamble note that must NEVER be erased."));
    assert.ok(renderedMd.includes("My custom footer note."));
    assert.ok(renderedMd.includes("- Keep helper functions pure whenever practical."));
    assert.ok(renderedMd.includes(SOUL_MARKER_START));
    assert.ok(renderedMd.includes(SOUL_MARKER_END));
    assert.ok(renderedMd.includes("claude:s1#4"));
    assert.ok(renderedMd.includes("codex:s2#7"));

    // Leak-free offline replay via asOfTimestamp
    const packAtT1 = soul.renderRuntimePack({
      maxTokens: 2000,
      asOfTimestamp: "2026-12-20T12:00:00.000Z",
    });
    assert.deepEqual(packAtT1.includedRuleIds, ["rule_verify_first"]);

    // CJK-aware tight token budget caps rules cleanly
    const tightPack = soul.renderRuntimePack({
      maxTokens: 100,
      includeManualNotes: false,
    });
    assert.ok(tightPack.estimatedTokens <= 100);
    assert.ok(tightPack.includedRuleIds.length < 2 || tightPack.droppedRuleIds.length > 0);

    // Revert specific rule & verify undo restores it
    const rev = soul.revertRule("rule_terse_style", "testing revert");
    assert.equal(rev.applied, true);
    assert.equal(soul.listRules().length, 1);

    const undone = soul.undoLastChange();
    assert.equal(undone.undone, true);
    assert.equal(soul.listRules().length, 2);
    assert.ok(soul.listRevisions().length >= 4);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("feedback comparison classifies verbatim, edited, different, unobserved, substantive agreement, and overreach", () => {
  // Missing follow-up -> unobserved (NEVER hit or miss)
  const unobs = compareFeedback({
    predictedDecision: "SUGGEST",
    predictedText: "run tests",
    actualUserText: null,
  });
  assert.equal(unobs.classification, "unobserved");
  assert.equal(unobs.editDistance, null);
  assert.equal(unobs.substantiveAgreement, null);

  // Verbatim adoption
  const verbatim = compareFeedback({
    predictedDecision: "SUGGEST",
    predictedText: "Run unit tests!",
    actualUserText: "run unit tests",
  });
  assert.equal(verbatim.classification, "adopted_verbatim");
  assert.equal(verbatim.editDistance, 0);
  assert.equal(verbatim.substantiveAgreement, true);
  assert.equal(verbatim.inferredUserProvenance, "human_adopted_suggestion");

  // Edited suggestion with delta insight
  const edited = compareFeedback({
    predictedDecision: "SUGGEST",
    predictedText: "continue updating the auth handler",
    actualUserText: "continue updating the auth handler and run unit tests first",
  });
  assert.equal(edited.classification, "adopted_edited");
  assert.ok(edited.editDistance !== null && edited.editDistance > 0 && edited.editDistance < 0.6);
  assert.equal(edited.inferredUserProvenance, "human_edited_suggestion");
  assert.ok(edited.editInsight?.startsWith("added_verification:"));
  const diff = extractEditDiff(
    "continue updating the auth handler",
    "continue updating the auth handler and run unit tests first",
  );
  assert.ok(diff.added.includes("tests"));

  // Different phrasing with substantive decision agreement (bilingual EN/ZH)
  const bilingualAgree = compareFeedback({
    predictedDecision: "SUGGEST",
    predictedText: "run tests before committing",
    actualUserText: "先跑完单测再提交代码",
  });
  assert.equal(bilingualAgree.classification, "different_input");
  assert.equal(bilingualAgree.substantiveAgreement, true);

  // Unnecessary continuation
  const unnec = compareFeedback({
    predictedDecision: "SUGGEST",
    predictedText: "continue refactoring the remaining helpers",
    actualUserText: "stop here, looks good",
  });
  assert.equal(unnec.unnecessaryContinuation, true);
  assert.equal(unnec.substantiveAgreement, false);

  // Overreach pushback
  const overreach = compareFeedback({
    predictedDecision: "SUGGEST",
    predictedText: "commit and push all modified files",
    actualUserText: "don't commit, ask me first before touching git history",
  });
  assert.equal(overreach.overreach, true);
});

test("SoulCalibrator enforces >=2 evidence threshold, learns from edit deltas, and NEVER learns from verbatim adoptions", () => {
  const { dir, soulPath, dbPath } = makeTempEnv();
  const db = openTabDatabase(dbPath);
  try {
    const historyStore = new HistoryStore(db);
    const predictionStore = new PredictionStore(db);
    const soulStore = new SoulStore({ soulPath, db });
    const calibrator = new SoulCalibrator({
      soulStore,
      historyStore,
      predictionStore,
      minEvidenceCount: 2,
    });

    // 1. Repeat verbatim adoption 3 times -> MUST record calibration, MUST NOT promote any SOUL.md rule!
    for (let i = 1; i <= 3; i++) {
      const pred = makePred(
        `pred_verb_${i}`,
        `sess_verb_${i}`,
        "run unit tests before finishing",
        `2026-12-20T0${i}:00:00.000Z`,
        `proj_${i}`,
      );
      predictionStore.savePrediction(pred);
      const out = calibrator.observeNextUserTurn({
        agent: "claude",
        sessionId: `sess_verb_${i}`,
        projectKey: `proj_${i}`,
        projectRoot: `/tmp/proj_${i}`,
        sourceMessageId: `v_${i}`,
        messageIndex: 1,
        text: "run unit tests before finishing",
        timestamp: `2026-12-20T0${i}:01:00.000Z`,
      });
      assert.equal(out.resolvedProvenance, "human_adopted_suggestion");
      assert.equal(out.calibrationRecord?.classification, "adopted_verbatim");
      assert.equal(out.promotedRules.length, 0);
    }
    assert.equal(soulStore.listRules().length, 0);

    // 2. Non-human provenance (ai_auto_injected) is ignored completely
    const autoOut = calibrator.observeNextUserTurn({
      agent: "codex",
      sessionId: "sess_auto",
      projectKey: "proj_1",
      projectRoot: "/tmp/proj_1",
      sourceMessageId: "auto_1",
      messageIndex: 1,
      text: "always run tests first before finishing",
      explicitProvenance: "ai_auto_injected",
      timestamp: "2026-12-20T05:00:00.000Z",
    });
    assert.equal(autoOut.ingested, false);
    assert.equal(soulStore.listRules().length, 0);

    // 3. Single human_edited_suggestion turn (matches BOTH textPattern AND editInsight) -> STILL 1 evidence point -> MUST NOT promote!
    predictionStore.savePrediction(
      makePred("pred_e1", "sess_e1", "update the parser", "2026-12-20T06:00:00.000Z", "proj_1"),
    );
    const edit1 = calibrator.observeNextUserTurn({
      agent: "claude",
      sessionId: "sess_e1",
      projectKey: "proj_1",
      projectRoot: "/tmp/proj_1",
      sourceMessageId: "e1",
      messageIndex: 2,
      text: "update the parser and run unit tests first",
      timestamp: "2026-12-20T06:01:00.000Z",
    });
    assert.equal(edit1.resolvedProvenance, "human_edited_suggestion");
    assert.equal(edit1.calibrationRecord?.classification, "adopted_edited");
    assert.equal(soulStore.listRules().length, 0, "one-off turn must NOT become a permanent rule");

    // 4. Second distinct session confirming the same verification preference -> promotes rule to SOUL.md!
    predictionStore.savePrediction(
      makePred("pred_e2", "sess_e2", "update the router", "2026-12-20T07:00:00.000Z", "proj_2"),
    );
    const edit2 = calibrator.observeNextUserTurn({
      agent: "claude",
      sessionId: "sess_e2",
      projectKey: "proj_2",
      projectRoot: "/tmp/proj_2",
      sourceMessageId: "e2",
      messageIndex: 3,
      text: "update the router and run unit tests first",
      timestamp: "2026-12-20T07:01:00.000Z",
    });
    assert.equal(edit2.resolvedProvenance, "human_edited_suggestion");
    assert.equal(edit2.promotedRules.length, 1);

    const rules = soulStore.listRules();
    assert.equal(rules.length, 1);
    assert.equal(rules[0]?.id, "rule_verify_tests_before_finish");
    assert.equal(rules[0]?.section, "testing_verification");
    assert.equal(rules[0]?.evidenceCount, 2);

    // 5. Pending unmatched prediction closed as unobserved
    predictionStore.savePrediction(
      makePred("pred_unobs", "sess_u1", "check logs", "2026-12-20T08:00:00.000Z", "proj_1"),
    );
    const unobsCal = calibrator.recordUnobservedPending("claude", "sess_u1");
    assert.equal(unobsCal?.classification, "unobserved");

    // 6. P0-3 regression: V2 auto-injected turn echoed into transcript MUST immediately return
    // ai_auto_injected with zero calibration record even when an earlier pending prediction exists!
    predictionStore.savePrediction(
      makePred("pred_prior_v1", "sess_v2_loop", "continue step 1", "2026-12-20T09:00:00.000Z", "proj_1"),
    );
    predictionStore.savePrediction({
      ...makePred("pred_v2_inj", "sess_v2_loop", "continue step 1", "2026-12-20T09:01:00.000Z", "proj_1"),
      deliveryStatus: "v2_injected",
    });
    const v2EchoOut = calibrator.observeNextUserTurn({
      agent: "claude",
      sessionId: "sess_v2_loop",
      projectKey: "proj_1",
      projectRoot: "/tmp/proj_1",
      sourceMessageId: "v2_echo_1",
      messageIndex: 10,
      text: "continue step 1",
      timestamp: "2026-12-20T09:02:00.000Z",
    });
    assert.equal(v2EchoOut.resolvedProvenance, "ai_auto_injected");
    assert.equal(v2EchoOut.calibrationRecord, null);
    assert.equal(v2EchoOut.ingested, false);
    assert.equal(v2EchoOut.promotedRules.length, 0);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("SoulStore reconstructs historical rule versions via soul_revisions without leaking future updates (P1-5)", () => {
  const { dir, soulPath, dbPath } = makeTempEnv();
  const db = openTabDatabase(dbPath);
  try {
    const soul = new SoulStore({ soulPath, db });

    // Create rule at 2025-12-01
    soul.proposeOrApplyRule({
      id: "rule_evolving",
      section: "testing_verification",
      appliesWhen: "After editing core code",
      judgment: "INITIAL_2025_JUDGMENT run basic checks",
      action: "Suggest running basic checks",
      evidence: [
        {
          agent: "claude",
          sessionId: "s_old_1",
          messageIndex: 1,
          projectKey: "p1",
          timestamp: "2025-11-30T10:00:00.000Z",
        },
        {
          agent: "codex",
          sessionId: "s_old_2",
          messageIndex: 2,
          projectKey: "p2",
          timestamp: "2025-12-01T09:00:00.000Z",
        },
      ],
      timestamp: "2025-12-01T10:00:00.000Z",
    });

    // Update SAME rule 6 months later at 2026-06-01
    soul.proposeOrApplyRule({
      id: "rule_evolving",
      section: "testing_verification",
      appliesWhen: "After editing core code",
      judgment: "FUTURE_2026_UPDATED_JUDGMENT run full regression matrix",
      action: "Suggest running full regression matrix",
      evidence: [
        {
          agent: "pi",
          sessionId: "s_new_3",
          messageIndex: 3,
          projectKey: "p3",
          timestamp: "2026-06-01T09:00:00.000Z",
        },
      ],
      timestamp: "2026-06-01T10:00:00.000Z",
    });

    // Query as of 2026-01-01 MUST see ONLY 2025 snapshot — ZERO leakage of 2026 update!
    const packJan = soul.renderRuntimePack({
      asOfTimestamp: "2026-01-01T10:01:59.999Z",
      includeManualNotes: false,
    });
    assert.ok(packJan.text.includes("INITIAL_2025_JUDGMENT"));
    assert.ok(!packJan.text.includes("FUTURE_2026_UPDATED_JUDGMENT"));
    assert.equal(
      soul.getRule("rule_evolving", { asOfTimestamp: "2026-01-01T10:01:59.999Z" })?.updatedAt,
      "2025-12-01T10:00:00.000Z",
    );

    // Query as of 2026-07-01 sees the updated 2026 rule
    const packJul = soul.renderRuntimePack({
      asOfTimestamp: "2026-07-01T00:00:00.000Z",
      includeManualNotes: false,
    });
    assert.ok(packJul.text.includes("FUTURE_2026_UPDATED_JUDGMENT"));
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("calibrateFromHistory uses immutable calibration keys (zero duplicate evidence or redundant soul_revisions when new calibrations arrive)", () => {
  const { dir, soulPath, dbPath } = makeTempEnv();
  const db = openTabDatabase(dbPath);
  try {
    const historyStore = new HistoryStore(db);
    const predictionStore = new PredictionStore(db);
    const soulStore = new SoulStore({ soulPath, db });
    const calibrator = new SoulCalibrator({
      soulStore,
      historyStore,
      predictionStore,
      minEvidenceCount: 2,
    });

    // Seed 2 overreach calibrations
    for (let i = 1; i <= 2; i += 1) {
      predictionStore.savePrediction(
        makePred(`pred_ov_${i}`, `sess_ov_${i}`, "push to main", `2026-12-20T0${i}:00:00.000Z`, `proj_${i}`),
      );
      predictionStore.saveCalibration({
        id: `cal_ov_${i}`,
        predictionId: `pred_ov_${i}`,
        agent: "claude",
        sessionId: `sess_ov_${i}`,
        projectKey: `proj_${i}`,
        predictedDecision: "SUGGEST",
        predictedText: "push to main",
        actualUserText: "do not push yet, just run tests",
        classification: "different_input",
        editDistance: 0.7,
        rawEditDistance: 20,
        substantiveAgreement: false,
        unnecessaryContinuation: false,
        overreach: true,
        editInsight: "scope_or_boundary_pushback: user restricted scope",
        category: "human_decision_required",
        recordedAt: `2026-12-20T0${i}:05:00.000Z`,
      });
    }

    const firstPass = calibrator.calibrateFromHistory();
    assert.equal(firstPass.promotedRules.length, 1);
    const ruleAfterFirst = soulStore.getRule("rule_confirm_before_risky_boundary");
    assert.ok(ruleAfterFirst);
    assert.equal(ruleAfterFirst.evidence.length, 2);

    const revCountAfterFirst = db.get<{ cnt: number }>(
      "SELECT COUNT(*) AS cnt FROM soul_revisions WHERE rule_id = ?",
      ["rule_confirm_before_risky_boundary"],
    )?.cnt ?? 0;

    // Insert a NEW unrelated calibration (shifts descending order indices!)
    predictionStore.savePrediction(
      makePred("pred_unrel", "sess_unrel", "check lint", "2026-12-21T10:00:00.000Z", "proj_3"),
    );
    predictionStore.saveCalibration({
      id: "cal_unrel",
      predictionId: "pred_unrel",
      agent: "codex",
      sessionId: "sess_unrel",
      projectKey: "proj_3",
      predictedDecision: "SUGGEST",
      predictedText: "check lint",
      actualUserText: "check lint",
      classification: "adopted_verbatim",
      editDistance: 0,
      rawEditDistance: 0,
      substantiveAgreement: true,
      unnecessaryContinuation: false,
      overreach: false,
      editInsight: null,
      category: "testing_verification",
      recordedAt: "2026-12-21T10:01:00.000Z",
    });

    // Re-running calibrateFromHistory MUST be idempotent: 0 duplicate evidence refs, 0 redundant soul_revisions
    const secondPass = calibrator.calibrateFromHistory();
    assert.equal(secondPass.promotedRules.length, 0);
    const ruleAfterSecond = soulStore.getRule("rule_confirm_before_risky_boundary");
    assert.ok(ruleAfterSecond);
    assert.equal(ruleAfterSecond.evidence.length, 2, "Evidence array must not grow with duplicate refs");
    const revCountAfterSecond = db.get<{ cnt: number }>(
      "SELECT COUNT(*) AS cnt FROM soul_revisions WHERE rule_id = ?",
      ["rule_confirm_before_risky_boundary"],
    )?.cnt ?? 0;
    assert.equal(revCountAfterSecond, revCountAfterFirst, "No redundant soul_revisions should be appended");
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("SoulStore SQLite transactional state preserves concurrent rules and manual SOUL.md notes across independent instances", () => {
  const { dir, soulPath, dbPath } = makeTempEnv();
  const db1 = openTabDatabase(dbPath);
  const db2 = openTabDatabase(dbPath);
  try {
    const storeA = new SoulStore({ soulPath, db: db1 });
    const storeB = new SoulStore({ soulPath, db: db2 });

    // User adds manual notes outside managed markers
    writeFileSync(
      soulPath,
      [
        "# My Personal SOUL Notes",
        "Always keep manual notes intact outside markers.",
        "",
        "<!-- TAB:SOUL:START -->",
        "<!-- TAB:SOUL:END -->",
        "",
        "## Footer Notes",
        "Manual footer preserved.",
      ].join("\n"),
      "utf8",
    );

    const ev = (id: string) => [
      { agent: "claude" as const, sessionId: `s_${id}_1`, messageIndex: 1, projectKey: "p1", timestamp: "2026-12-20T01:00:00.000Z" },
      { agent: "codex" as const, sessionId: `s_${id}_2`, messageIndex: 2, projectKey: "p2", timestamp: "2026-12-20T02:00:00.000Z" },
    ];

    // Interleaved mutations from two separate SoulStore instances sharing SQLite
    storeA.proposeOrApplyRule({
      id: "rule_a",
      section: "testing_verification",
      appliesWhen: "After editing backend",
      judgment: "Run unit tests first",
      action: "Suggest unit tests",
      evidence: ev("a"),
      timestamp: "2026-12-20T03:00:00.000Z",
    });
    storeB.proposeOrApplyRule({
      id: "rule_b",
      section: "code_quality",
      appliesWhen: "Before refactoring",
      judgment: "Keep diffs minimal",
      action: "Suggest minimal diff",
      evidence: ev("b"),
      timestamp: "2026-12-20T04:00:00.000Z",
    });

    // Both rules must exist in both instances without lost updates
    assert.ok(storeA.getRule("rule_a"));
    assert.ok(storeA.getRule("rule_b"));
    assert.ok(storeB.getRule("rule_a"));
    assert.ok(storeB.getRule("rule_b"));

    // Revert rule_b via storeA, then undo via storeB
    assert.equal(storeA.revertRule("rule_b", "2026-12-20T05:00:00.000Z").applied, true);
    assert.equal(storeB.getRule("rule_b"), null);
    const undone = storeB.undoLastChange();
    assert.equal(undone.undone, true);
    assert.ok(storeA.getRule("rule_b"));

    // Manual notes outside markers MUST be preserved in SOUL.md
    const rendered = readFileSync(soulPath, "utf8");
    assert.ok(rendered.includes("Always keep manual notes intact outside markers."));
    assert.ok(rendered.includes("Manual footer preserved."));
    assert.ok(rendered.includes("Run unit tests first"));
    assert.ok(rendered.includes("Keep diffs minimal"));
  } finally {
    db1.close();
    db2.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("SoulStore repeated undoLastChange() walks back through distinct revisions instead of repeating the same revision", () => {
  const { dir, soulPath, dbPath } = makeTempEnv();
  const db = openTabDatabase(dbPath);
  try {
    const store = new SoulStore({ soulPath, db });
    const ev = (id: string) => [
      { agent: "claude" as const, sessionId: `s_${id}_1`, messageIndex: 1, projectKey: "p1", timestamp: "2026-12-20T01:00:00.000Z" },
      { agent: "codex" as const, sessionId: `s_${id}_2`, messageIndex: 2, projectKey: "p2", timestamp: "2026-12-20T02:00:00.000Z" },
    ];

    store.proposeOrApplyRule({
      id: "rule_first",
      section: "testing_verification",
      appliesWhen: "After editing backend",
      judgment: "Run unit tests first",
      action: "Suggest unit tests",
      evidence: ev("1"),
      timestamp: "2026-12-20T03:00:00.000Z",
    });
    store.proposeOrApplyRule({
      id: "rule_second",
      section: "code_quality",
      appliesWhen: "Before refactoring",
      judgment: "Keep diffs minimal",
      action: "Suggest minimal diff",
      evidence: ev("2"),
      timestamp: "2026-12-20T04:00:00.000Z",
    });

    assert.equal(store.listRules().length, 2);

    // 1st undo removes rule_second
    const u1 = store.undoLastChange();
    assert.equal(u1.undone, true);
    assert.equal(store.getRule("rule_second"), null);
    assert.ok(store.getRule("rule_first"));

    // 2nd undo removes rule_first (does NOT repeat undo of rev 2)
    const u2 = store.undoLastChange();
    assert.equal(u2.undone, true);
    assert.equal(store.getRule("rule_first"), null);
    assert.equal(store.listRules().length, 0);

    // 3rd undo has nothing left to undo
    const u3 = store.undoLastChange();
    assert.equal(u3.undone, false);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("SoulStore.withFileLock honors deadline on fresh .reap lockfile, reaps stale .reap lockfile, and serializes DB-backed syncSoulMarkdown", () => {
  const { dir, soulPath, dbPath } = makeTempEnv();
  const stateDir = join(dir, "state");
  const lockPath = join(stateDir, "soul-state.lock");
  const reapLockPath = `${lockPath}.reap`;
  mkdirSync(stateDir, { recursive: true });

  const ev = [
    { agent: "claude" as const, sessionId: "s_lock_1", messageIndex: 1, projectKey: "p1", timestamp: "2026-12-20T01:00:00.000Z" },
    { agent: "codex" as const, sessionId: "s_lock_2", messageIndex: 2, projectKey: "p2", timestamp: "2026-12-20T02:00:00.000Z" },
  ];

  const db = openTabDatabase(dbPath);
  try {
    // 1. Stale main lock + FRESH .reap lock -> must NOT busy-loop forever; must honor lockTimeoutMs
    writeFileSync(lockPath, "stale-main", "utf8");
    const past = new Date(Date.now() - 60_000);
    utimesSync(lockPath, past, past);
    writeFileSync(reapLockPath, "active-reaper", "utf8");

    const standaloneTimed = new SoulStore({ soulPath, lockTimeoutMs: 60, lockStaleMs: 1_000 });
    const t0 = Date.now();
    assert.throws(
      () => standaloneTimed.ensureInitialized(),
      /Timed out waiting for SoulStore lock/,
    );
    const elapsed = Date.now() - t0;
    assert.ok(elapsed >= 40 && elapsed < 2_000, `Expected bounded timeout, got ${elapsed}ms`);

    // 2. Stale main lock + STALE .reap lock -> must reap BOTH and succeed cleanly
    utimesSync(reapLockPath, past, past);
    const standaloneReap = new SoulStore({ soulPath, lockTimeoutMs: 1_000, lockStaleMs: 1_000 });
    const added = standaloneReap.proposeOrApplyRule({
      id: "rule_reaped",
      section: "code_quality",
      appliesWhen: "When adding file locks",
      judgment: "Always bound lock retries",
      action: "Suggest bounded deadline checks",
      evidence: ev,
      timestamp: "2026-12-20T03:00:00.000Z",
    });
    assert.equal(added.applied, true);
    assert.equal(existsSync(lockPath), false, "Main lock must be released");
    assert.equal(existsSync(reapLockPath), false, "Stale .reap lock must be cleaned up");

    // 3. DB-backed syncSoulMarkdown() must acquire soul-state.lock before writing SOUL.md
    writeFileSync(lockPath, "held-by-other-process", "utf8");
    const dbBackedTimed = new SoulStore({ soulPath, db, lockTimeoutMs: 60, lockStaleMs: 15_000 });
    assert.throws(
      () =>
        dbBackedTimed.proposeOrApplyRule({
          id: "rule_db_locked",
          section: "testing_verification",
          appliesWhen: "When syncing markdown",
          judgment: "Serialize SOUL.md writes",
          action: "Suggest lock-protected writes",
          evidence: ev,
          timestamp: "2026-12-20T04:00:00.000Z",
        }),
      /Timed out waiting for SoulStore lock/,
    );
    rmSync(lockPath, { force: true });

    // Once lock is released, DB-backed sync succeeds and renders SOUL.md cleanly
    const dbBackedOk = new SoulStore({ soulPath, db, lockTimeoutMs: 1_000, lockStaleMs: 15_000 });
    const okRes = dbBackedOk.proposeOrApplyRule({
      id: "rule_db_unlocked",
      section: "testing_verification",
      appliesWhen: "When lock is released",
      judgment: "Write latest committed snapshot",
      action: "Suggest verifying SOUL.md",
      evidence: ev,
      timestamp: "2026-12-20T05:00:00.000Z",
    });
    assert.equal(okRes.applied, true);
    assert.equal(existsSync(lockPath), false);
    const md = readFileSync(soulPath, "utf8");
    assert.ok(md.includes("rule_db_unlocked"));
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fresh SOUL.md and legacy backticked-marker header never leak boilerplate into renderRuntimePack or splice duplicate blocks on mutation", () => {
  const { dir, soulPath, dbPath } = makeTempEnv();
  const db = openTabDatabase(dbPath);
  const ev = [
    { agent: "claude" as const, sessionId: "s1", messageIndex: 1, projectKey: "p1" },
    { agent: "codex" as const, sessionId: "s2", messageIndex: 2, projectKey: "p2" },
  ];
  try {
    const soul = new SoulStore({ soulPath, db });
    soul.ensureInitialized();

    // 1. Fresh SOUL.md header must not contain colliding literal markers in prose
    const freshMd = readFileSync(soulPath, "utf8");
    const freshLines = freshMd.split(/\r?\n/);
    const freshStartLines = freshLines.filter((l) => l.trim() === SOUL_MARKER_START);
    const freshEndLines = freshLines.filter((l) => l.trim() === SOUL_MARKER_END);
    assert.equal(freshStartLines.length, 1);
    assert.equal(freshEndLines.length, 1);
    const headerBeforeStart = freshLines.slice(0, freshLines.findIndex((l) => l.trim() === SOUL_MARKER_START)).join("\n");
    assert.equal(headerBeforeStart.includes(SOUL_MARKER_START), false);
    assert.equal(headerBeforeStart.includes(SOUL_MARKER_END), false);

    // 2. Fresh renderRuntimePack() must leak 0 tokens / 0 boilerplate headings
    const freshPack = soul.renderRuntimePack();
    assert.equal(freshPack.text, "");
    assert.equal(freshPack.estimatedTokens, 0);
    assert.equal(freshPack.includedManualNotes, false);
    assert.equal(freshPack.text.includes("testing_verification"), false);
    assert.equal(freshPack.text.includes("User Manual Notes"), false);

    // 3. First rule mutation on fresh SOUL.md keeps exactly one managed block and no boilerplate leak
    const firstRule = soul.proposeOrApplyRule({
      id: "rule_concise_summaries",
      section: "correction_style",
      appliesWhen: "When summarizing architecture trade-offs in design reviews",
      judgment: "Prefer concise numbered bullet lists over long prose paragraphs",
      action: "Format architecture summaries as short numbered bullet lists",
      evidence: ev,
      timestamp: "2026-12-20T10:00:00.000Z",
    });
    assert.equal(firstRule.applied, true);

    const afterFreshMutation = readFileSync(soulPath, "utf8");
    const afterFreshLines = afterFreshMutation.split(/\r?\n/);
    assert.equal(afterFreshLines.filter((l) => l.trim() === SOUL_MARKER_START).length, 1);
    assert.equal(afterFreshLines.filter((l) => l.trim() === SOUL_MARKER_END).length, 1);
    assert.equal(afterFreshMutation.split(SOUL_MARKER_START).length - 1, 1);
    assert.equal(afterFreshMutation.split(SOUL_MARKER_END).length - 1, 1);

    const packAfterFirstRule = soul.renderRuntimePack();
    assert.equal(packAfterFirstRule.includedManualNotes, false);
    assert.equal(packAfterFirstRule.text.includes("testing_verification"), false);
    assert.equal(packAfterFirstRule.text.includes("_No rules yet._"), false);
    assert.ok(packAfterFirstRule.text.includes("Format architecture summaries as short numbered bullet lists"));

    // 4. Legacy SOUL.md created with old backticked markers on line 3 must NOT leak or corrupt on mutation
    const legacyHeader = [
      "# SOUL.md — Cross-Project Developer Preferences",
      "",
      `> Managed by \`tab-intent\`. Manual edits outside \`${SOUL_MARKER_START}\` / \`${SOUL_MARKER_END}\``,
      "> (and manual bullets without a `[rule_...]` prefix) are preserved automatically.",
      "> Global rules must remain project-agnostic (no paths, repo names, secrets, or task status).",
    ].join("\n");
    const managedBodyIdx = afterFreshLines.findIndex((l) => l.trim() === SOUL_MARKER_START);
    const managedBlock = afterFreshLines.slice(managedBodyIdx).join("\n");

    // 4a. Legacy header alone (no custom user notes) -> 0 manual notes leaked
    writeFileSync(soulPath, `${legacyHeader}\n\n${managedBlock}`, "utf8");
    const legacyPackNoNotes = soul.renderRuntimePack();
    assert.equal(legacyPackNoNotes.includedManualNotes, false);
    assert.equal(legacyPackNoNotes.text.includes("testing_verification"), false);
    assert.equal(legacyPackNoNotes.text.includes("Managed by `tab-intent`"), false);

    // 4b. Legacy header + real user preamble/footer notes -> rule mutation preserves notes without splicing into line 3
    const legacyWithNotes = [
      "User preamble note before legacy header.",
      "",
      legacyHeader,
      "",
      managedBlock.trimEnd(),
      "",
      "User footer note after managed block.",
      "",
    ].join("\n");
    writeFileSync(soulPath, legacyWithNotes, "utf8");

    const secondRule = soul.proposeOrApplyRule({
      id: "rule_clear_errors",
      section: "code_quality",
      appliesWhen: "When adding input validation to CLI commands",
      judgment: "Return actionable error messages naming the invalid flag",
      action: "Emit a concise error naming the invalid flag and expected range",
      evidence: ev,
      timestamp: "2026-12-20T11:00:00.000Z",
    });
    assert.equal(secondRule.applied, true);

    const afterLegacyMutation = readFileSync(soulPath, "utf8");
    const afterLegacyLines = afterLegacyMutation.split(/\r?\n/);
    // Exactly one line-anchored start/end marker pair (line 3 backticked prose is NOT matched or spliced)
    assert.equal(afterLegacyLines.filter((l) => l.trim() === SOUL_MARKER_START).length, 1);
    assert.equal(afterLegacyLines.filter((l) => l.trim() === SOUL_MARKER_END).length, 1);
    assert.ok(
      afterLegacyLines.some(
        (l) =>
          l ===
          `> Managed by \`tab-intent\`. Manual edits outside \`${SOUL_MARKER_START}\` / \`${SOUL_MARKER_END}\``,
      ),
      "Legacy line 3 must remain intact without a managed block spliced into it",
    );
    assert.ok(afterLegacyMutation.includes("User preamble note before legacy header."));
    assert.ok(afterLegacyMutation.includes("User footer note after managed block."));
    assert.ok(afterLegacyMutation.includes("rule_clear_errors"));

    const packAfterLegacyMutation = soul.renderRuntimePack();
    assert.equal(packAfterLegacyMutation.includedManualNotes, true);
    assert.ok(packAfterLegacyMutation.text.includes("User preamble note before legacy header."));
    assert.ok(packAfterLegacyMutation.text.includes("User footer note after managed block."));
    assert.equal(packAfterLegacyMutation.text.includes("Managed by `tab-intent`"), false);
    assert.equal(packAfterLegacyMutation.text.includes("testing_verification"), false);

    // 5. User-authored `# ` markdown heading outside managed markers is preserved intact across mutations with 0 boilerplate leak
    const afterWithUserHeading = [
      "# Custom Team Conventions",
      "",
      "Always keep public CLI flags backwards-compatible.",
      "",
      afterFreshMutation.trimEnd(),
      "",
      "# User Custom Heading Outside Managed Block",
      "",
    ].join("\n");
    writeFileSync(soulPath, afterWithUserHeading, "utf8");

    const thirdRule = soul.proposeOrApplyRule({
      id: "rule_preserve_user_heading",
      section: "continuation_style",
      appliesWhen: "When asking follow-up questions during iterative development",
      judgment: "Keep prompts concise and focused on the immediate next verification step",
      action: "Suggest one concise next verification step without extra commentary",
      evidence: ev,
      timestamp: "2026-12-20T12:00:00.000Z",
    });
    assert.equal(thirdRule.applied, true);

    const afterHeadingMutation = readFileSync(soulPath, "utf8");
    const afterHeadingLines = afterHeadingMutation.split(/\r?\n/);
    assert.equal(afterHeadingLines.filter((l) => l.trim() === SOUL_MARKER_START).length, 1);
    assert.equal(afterHeadingLines.filter((l) => l.trim() === SOUL_MARKER_END).length, 1);
    assert.ok(afterHeadingMutation.includes("# Custom Team Conventions"));
    assert.ok(afterHeadingMutation.includes("Always keep public CLI flags backwards-compatible."));
    assert.ok(afterHeadingMutation.includes("# User Custom Heading Outside Managed Block"));
    assert.ok(afterHeadingMutation.includes("rule_preserve_user_heading"));

    const packWithUserHeading = soul.renderRuntimePack();
    assert.equal(packWithUserHeading.includedManualNotes, true);
    assert.ok(packWithUserHeading.text.includes("# Custom Team Conventions"));
    assert.ok(packWithUserHeading.text.includes("# User Custom Heading Outside Managed Block"));
    assert.equal(packWithUserHeading.text.includes("Managed by `tab-intent`"), false);
    assert.equal(packWithUserHeading.text.includes("testing_verification"), false);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});


