import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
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

test("SoulCalibrator uses immutable cal.id evidence keys (no duplicate refs or redundant revisions when new rows arrive)", () => {
  const { dir, dbPath, soulPath } = makeTempEnv();
  const db = openTabDatabase(dbPath);
  try {
    const historyStore = new HistoryStore(db);
    const predictionStore = new PredictionStore(db);
    const soulStore = new SoulStore({ soulPath, db });
    const calibrator = new SoulCalibrator({ historyStore, predictionStore, soulStore });

    // Seed two edited-suggestion calibrations from distinct sessions/projects
    predictionStore.savePrediction(
      makePred("pred_immut_1", "sess_immut_1", "update the parser", "2026-12-20T10:00:00.000Z", "proj_1"),
    );
    calibrator.observeNextUserTurn({
      agent: "claude",
      sessionId: "sess_immut_1",
      projectKey: "proj_1",
      projectRoot: "/tmp/proj_1",
      sourceMessageId: "immut_1",
      messageIndex: 1,
      text: "update the parser and run unit tests first",
      timestamp: "2026-12-20T10:01:00.000Z",
    });

    predictionStore.savePrediction(
      makePred("pred_immut_2", "sess_immut_2", "update the router", "2026-12-20T10:05:00.000Z", "proj_2"),
    );
    calibrator.observeNextUserTurn({
      agent: "claude",
      sessionId: "sess_immut_2",
      projectKey: "proj_2",
      projectRoot: "/tmp/proj_2",
      sourceMessageId: "immut_2",
      messageIndex: 1,
      text: "update the router and run unit tests first",
      timestamp: "2026-12-20T10:06:00.000Z",
    });

    calibrator.calibrateFromHistory();
    const ruleAfterFirst = soulStore.listRules().find((r) => r.id === "rule_verify_tests_before_finish")!;
    assert.ok(ruleAfterFirst);
    const revCountAfterFirst = soulStore.listRevisions().length;

    // Insert a brand-new unrelated calibration at the head of DESC order -> existing cal.ids stay stable!
    predictionStore.savePrediction(
      makePred("pred_immut_new", "sess_immut_new", "check git diff", "2026-12-20T11:00:00.000Z", "proj_new"),
    );
    calibrator.observeNextUserTurn({
      agent: "claude",
      sessionId: "sess_immut_new",
      projectKey: "proj_new",
      projectRoot: "/tmp/proj_new",
      sourceMessageId: "immut_new",
      messageIndex: 1,
      text: "check git diff",
      timestamp: "2026-12-20T11:01:00.000Z",
    });

    const second = calibrator.calibrateFromHistory();
    assert.equal(second.promotedRules.length, 0);
    const ruleAfterSecond = soulStore.listRules().find((r) => r.id === ruleAfterFirst.id)!;
    assert.equal(ruleAfterSecond.evidence.length, ruleAfterFirst.evidence.length);
    assert.equal(soulStore.listRevisions().length, revCountAfterFirst);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("SoulStore preserves all rules and manual SOUL.md notes under concurrent multi-process SQLite writes", async () => {
  const { dir, dbPath, soulPath } = makeTempEnv();
  const db = openTabDatabase(dbPath);
  try {
    writeFileSync(
      soulPath,
      "# SOUL.md\n\n## Manual Notes\n- Always preserve this manual user note.\n",
      "utf8",
    );
    const soul = new SoulStore({ soulPath, db });
    // Initialize baseline
    soul.renderRuntimePack();
    db.close();

    const workerScript = join(dir, "soul-worker.mjs");
    const dbImport = resolve("src/storage/index.ts");
    const soulImport = resolve("src/soul/index.ts");
    writeFileSync(
      workerScript,
      `import { openTabDatabase } from ${JSON.stringify(dbImport)};
import { SoulStore } from ${JSON.stringify(soulImport)};
const [dbPath, soulPath, workerId] = process.argv.slice(2);
const db = openTabDatabase(dbPath);
try {
  const soul = new SoulStore({ soulPath, db });
  for (let i = 0; i < 4; i++) {
    soul.proposeOrApplyRule({
      id: \`rule_\${workerId}_\${i}\`,
      section: "testing_verification",
      appliesWhen: \`When worker \${workerId} step \${i} runs\`,
      judgment: \`Prefer verification \${workerId}-\${i}\`,
      action: \`Run check \${workerId}-\${i}\`,
      evidence: [
        { agent: "claude", sessionId: \`s_\${workerId}_\${i}_a\`, messageIndex: 1, projectKey: "p1", timestamp: "2026-12-20T10:00:00.000Z" },
        { agent: "codex", sessionId: \`s_\${workerId}_\${i}_b\`, messageIndex: 2, projectKey: "p2", timestamp: "2026-12-20T10:01:00.000Z" },
      ],
      timestamp: \`2026-12-20T10:0\${i}:00.000Z\`,
    });
  }
} finally {
  db.close();
}
`,
      "utf8",
    );

    const runWorker = (workerId: string) =>
      new Promise<void>((res, rej) => {
        const proc = spawn(
          process.execPath,
          ["--disable-warning=ExperimentalWarning", workerScript, dbPath, soulPath, workerId],
          { stdio: ["ignore", "pipe", "pipe"] },
        );
        let stderr = "";
        proc.stderr.on("data", (d: Buffer) => {
          stderr += d.toString("utf8");
        });
        proc.on("error", rej);
        proc.on("close", (code) => {
          if (code === 0) res();
          else rej(new Error(`worker ${workerId} exited ${code}: ${stderr}`));
        });
      });

    await Promise.all([runWorker("A"), runWorker("B")]);

    const verifyDb = openTabDatabase(dbPath);
    try {
      const verifySoul = new SoulStore({ soulPath, db: verifyDb });
      const rules = verifySoul.listRules();
      assert.equal(rules.length, 8);
      const md = readFileSync(soulPath, "utf8");
      assert.ok(md.includes("Always preserve this manual user note."));
      for (const w of ["A", "B"]) {
        for (let i = 0; i < 4; i++) {
          assert.ok(rules.some((r) => r.id === `rule_${w}_${i}`), `missing rule_${w}_${i}`);
        }
      }
    } finally {
      verifyDb.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

