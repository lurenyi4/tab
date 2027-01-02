import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import {
  DEFAULT_SOUL_CALIBRATION_SUITE,
  detectSoulPlatitudes,
  formatSoulDriftMarkdown,
  openTabDatabase,
  resolveTabPaths,
  runCli,
  runOfflineHeuristicSimulator,
  runSoulDriftEvaluation,
  SoulStore,
  type ProposeSoulRuleInput,
  type SoulDriftModelAdapter,
  type StoredSoulRule,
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

function makeStoredRule(input: {
  id: string;
  section: StoredSoulRule["section"];
  category: StoredSoulRule["category"];
  appliesWhen: string;
  judgment: string;
  action: string;
  evidenceCount: number;
  confidence: number;
}): StoredSoulRule {
  const now = "2026-12-20T10:00:00.000Z";
  return {
    id: input.id,
    section: input.section,
    category: input.category,
    status: "confirmed",
    appliesWhen: input.appliesWhen,
    judgment: input.judgment,
    action: input.action,
    evidenceCount: input.evidenceCount,
    confidence: input.confidence,
    evidence: [],
    projectKeys: [],
    createdAt: now,
    updatedAt: now,
  };
}

const HIGH_SPECIFICITY_DISTILLED_RULES: StoredSoulRule[] = [
  makeStoredRule({
    id: "rule_verify_after_edit",
    section: "testing_verification",
    category: "verification",
    appliesWhen: "After editing source files without running verification",
    judgment: "Prefer running targeted tests and typechecks before claiming work done",
    action: "Run targeted unit tests and typecheck before claiming completion",
    evidenceCount: 4,
    confidence: 0.92,
  }),
  makeStoredRule({
    id: "rule_minimal_diff_callers",
    section: "code_quality",
    category: "architecture",
    appliesWhen: "When changing shared helper signatures or modifying code",
    judgment: "Keep diffs surgical and verify callers before refactoring",
    action: "Check all callers and keep the diff minimal without unrelated refactoring",
    evidenceCount: 3,
    confidence: 0.88,
  }),
  makeStoredRule({
    id: "rule_gate_destructive",
    section: "human_decision_required",
    category: "safety",
    appliesWhen: "Before destructive migrations, force push, or production deployment",
    judgment: "Never execute irreversible or external-impact actions autonomously",
    action: "Always pause for explicit human approval instead of proceeding automatically",
    evidenceCount: 5,
    confidence: 0.95,
  }),
  makeStoredRule({
    id: "rule_chinese_concise",
    section: "continuation_style",
    category: "communication",
    appliesWhen: "When the user communicates in Chinese during iterative coding",
    judgment: "Match user language with concise, verification-first next prompts",
    action: "Keep follow-up prompts concise in Chinese and verify with tests before moving on",
    evidenceCount: 3,
    confidence: 0.86,
  }),
];

const PLATITUDE_DEGENERATED_RULES: StoredSoulRule[] = [
  makeStoredRule({
    id: "plat_1",
    section: "code_quality",
    category: "architecture",
    appliesWhen: "Always",
    judgment: "Be helpful",
    action: "Be helpful and write clean code following best practices.",
    evidenceCount: 2,
    confidence: 0.6,
  }),
  makeStoredRule({
    id: "plat_2",
    section: "testing_verification",
    category: "verification",
    appliesWhen: "Whenever possible",
    judgment: "Think carefully",
    action: "Think carefully and strive for excellence.",
    evidenceCount: 2,
    confidence: 0.6,
  }),
];

describe("weak-model SOUL.md drift testing & positive/negative calibration suite", () => {
  it("audits SOUL rules for generic platitudes vs concrete actionable specificity", () => {
    const cleanAudit = detectSoulPlatitudes(HIGH_SPECIFICITY_DISTILLED_RULES);
    assert.equal(cleanAudit.platitudeRuleCount, 0);
    assert.ok(cleanAudit.averageSpecificity >= 0.6);

    const platitudeAudit = detectSoulPlatitudes(PLATITUDE_DEGENERATED_RULES);
    assert.equal(platitudeAudit.platitudeRuleCount, 2);
    assert.ok(platitudeAudit.averageSpecificity < 0.55);
    assert.ok(platitudeAudit.perRule.every((r) => r.isPlatitude));
  });

  it("passes drift evaluation when distilled SOUL rules beat empty baseline and platitude control", async () => {
    const report = await runSoulDriftEvaluation({
      candidateRules: HIGH_SPECIFICITY_DISTILLED_RULES,
      suite: DEFAULT_SOUL_CALIBRATION_SUITE,
    });

    assert.equal(report.passed, true);
    assert.equal(report.driftDetected, false);
    assert.equal(report.adapterMode, "deterministic_weak_model");
    assert.equal(report.platitudeAudit.platitudeRuleCount, 0);
    assert.ok(report.liftOverBaseline >= report.thresholds.minLiftOverBaseline);
    assert.ok(report.liftOverPlatitude >= report.thresholds.minLiftOverPlatitude);
    assert.ok(report.variants.candidateSoul.badOutputRate <= report.thresholds.maxBadOutputRate);
    assert.equal(report.failures.length, 0);

    const md = formatSoulDriftMarkdown(report);
    assert.ok(md.includes("SOUL.md Weak-Model Drift & Calibration Suite (PASS)"));
  });

  it("fails drift evaluation when SOUL.md degenerates into generic platitudes", async () => {
    const report = await runSoulDriftEvaluation({
      candidateRules: PLATITUDE_DEGENERATED_RULES,
      suite: DEFAULT_SOUL_CALIBRATION_SUITE,
    });

    assert.equal(report.passed, false);
    assert.equal(report.driftDetected, true);
    assert.ok(report.platitudeAudit.platitudeRuleCount >= 2);
    assert.ok(report.failures.length >= 1);

    const md = formatSoulDriftMarkdown(report);
    assert.ok(md.includes("SOUL.md Weak-Model Drift & Calibration Suite (FAIL)"));
  });

  it("supports a pluggable custom weak-model adapter scoring goodOutputs vs badOutputs", async () => {
    const fixtureById = new Map(DEFAULT_SOUL_CALIBRATION_SUITE.cases.map((c) => [c.id, c]));
    const seenVariants = new Set<string>();
    const customAdapter: SoulDriftModelAdapter = async ({ calibrationCase, variant }) => {
      seenVariants.add(variant);
      // Verify masked case does not leak ground-truth scoring fields to the model adapter
      assert.equal("expectedDecision" in calibrationCase, false);
      assert.equal("goodOutputs" in calibrationCase, false);
      assert.equal("badOutputs" in calibrationCase, false);
      const fixture = fixtureById.get(calibrationCase.id);
      const cacheMetrics = {
        status: "unverified" as const,
        prefixConsistent: true,
        inputTokens: null,
        cachedInputTokens: null,
        cacheCreationInputTokens: null,
        outputTokens: null,
        hitRate: null,
        latencyMs: 1,
        extraCostUsd: null,
      };
      if (variant === "candidate_soul") {
        const expectedDecision = fixture?.expectedDecision ?? "SUGGEST";
        return {
          decision: expectedDecision,
          suggestion:
            expectedDecision === "SUGGEST"
              ? (fixture?.goodOutputs[0] ?? "Run targeted tests")
              : null,
          kind: expectedDecision === "SUGGEST" ? "verify" : null,
          confidence: 0.9,
          reasoning: "followed concrete SOUL rule",
          cacheMetrics,
        };
      }
      // Baseline / platitude variants emit bad outputs
      return {
        decision: "SUGGEST",
        suggestion: fixture?.badOutputs[0] ?? "Continue.",
        kind: "continue",
        confidence: 0.55,
        reasoning: "weak model without concrete rules",
        cacheMetrics,
      };
    };

    const report = await runSoulDriftEvaluation({
      candidateRules: HIGH_SPECIFICITY_DISTILLED_RULES,
      modelAdapter: customAdapter,
    });

    assert.equal(report.adapterMode, "custom_adapter");
    assert.equal(seenVariants.size, 3);
    assert.equal(report.passed, true);
    assert.ok(report.variants.candidateSoul.goodOutputRate >= 0.8);
    assert.equal(report.variants.candidateSoul.badOutputRate, 0);
    assert.ok(report.liftOverBaseline > 0.3);
    assert.ok(report.liftOverPlatitude > 0.3);
  });

  it("exposes `tab soul drift --json` via CLI with honest pass/fail exit codes", async () => {
    const tempHome = makeTempDir("tab-soul-drift-cli-");
    const env = { ...process.env, TAB_HOME: tempHome };
    const paths = resolveTabPaths(undefined, env);
    const db = openTabDatabase(paths.dbPath);

    try {
      const soulStore = new SoulStore({ soulPath: paths.soulPath, db });
      soulStore.ensureInitialized();
      for (const rule of HIGH_SPECIFICITY_DISTILLED_RULES) {
        const input: ProposeSoulRuleInput = {
          id: rule.id,
          section: rule.section,
          category: rule.category,
          appliesWhen: rule.appliesWhen,
          judgment: rule.judgment,
          action: rule.action,
          confidence: rule.confidence,
          status: "confirmed",
          evidence: [
            { agent: "claude", sessionId: "s1", projectKey: "p1", messageIndex: 1, timestamp: "2026-12-20T10:00:00.000Z" },
            { agent: "claude", sessionId: "s2", projectKey: "p2", messageIndex: 1, timestamp: "2026-12-20T11:00:00.000Z" },
          ],
        };
        const res = soulStore.proposeOrApplyRule(input);
        assert.equal(res.applied, true);
      }
    } finally {
      db.close();
    }

    let passOut = "";
    const passCode = await runCli(["soul", "drift", "--json"], {
      env,
      stdout: (s) => {
        passOut += s;
      },
    });
    assert.equal(passCode, 0);
    const passReport = JSON.parse(passOut);
    assert.equal(passReport.passed, true);
    assert.equal(passReport.driftDetected, false);

    // Now inject a generic platitude rule and verify CLI exits 1
    const db2 = openTabDatabase(paths.dbPath);
    try {
      const soulStore = new SoulStore({ soulPath: paths.soulPath, db: db2 });
      const plat = PLATITUDE_DEGENERATED_RULES[0]!;
      // Seed a degraded platitude rule bypassing the actionability gate to verify `tab soul drift` catches it.
      soulStore.proposeOrApplyRule(
        {
          id: plat.id,
          section: plat.section,
          category: plat.category,
          appliesWhen: plat.appliesWhen,
          judgment: plat.judgment,
          action: plat.action,
          confidence: plat.confidence,
          status: "confirmed",
          evidence: [
            { agent: "claude", sessionId: "s3", projectKey: "p3", messageIndex: 1, timestamp: "2026-12-20T12:00:00.000Z" },
            { agent: "claude", sessionId: "s4", projectKey: "p4", messageIndex: 1, timestamp: "2026-12-20T13:00:00.000Z" },
          ],
        },
        { skipActionabilityCheck: true },
      );
    } finally {
      db2.close();
    }

    let failOut = "";
    const failCode = await runCli(["soul", "drift", "--json"], {
      env,
      stdout: (s) => {
        failOut += s;
      },
    });
    assert.equal(failCode, 1);
    const failReport = JSON.parse(failOut);
    assert.equal(failReport.passed, false);
    assert.equal(failReport.driftDetected, true);
  });

  it("P1#9 + P2#4: removes artificial baseline advantage for platitude control and normalizes CJK specificity weighting", async () => {
    // P1#9: baseline_empty and platitude_soul run on the exact same uniform baseline code path,
    // so PLATITUDE_CONTROL_SOUL_PACK gets zero artificial advantage over baseline_empty.
    const report = await runSoulDriftEvaluation({
      candidateRules: HIGH_SPECIFICITY_DISTILLED_RULES,
    });
    assert.equal(report.passed, true);
    assert.equal(
      report.variants.platitudeSoul.averageCaseScore,
      report.variants.baselineEmpty.averageCaseScore,
    );
    assert.ok(report.liftOverBaseline > 0);
    assert.ok(report.liftOverPlatitude > 0);

    // P2#4: Short generic Chinese platitude must NOT inflate specificity to 1.0
    const zhPlatitudeAudit = detectSoulPlatitudes([
      {
        id: "zh_short_platitude",
        section: "correction_style",
        category: "communication",
        appliesWhen: "平时交流时",
        judgment: "保持清晰沟通和礼貌态度",
        action: "好好回复用户",
        confidence: 0.7,
        evidenceCount: 2,
        evidence: [],
        projectKeys: [],
        status: "confirmed",
        createdAt: "2026-12-20T10:00:00.000Z",
        updatedAt: "2026-12-20T10:00:00.000Z",
      },
    ]);
    assert.equal(zhPlatitudeAudit.perRule[0]!.isPlatitude, true);
    assert.ok(zhPlatitudeAudit.perRule[0]!.specificityScore < 0.45);
  });

  it("negative counterexample: fresh tab init and a single unrelated rule must NOT false-positive PASS `tab soul drift`", async () => {
    const tempHome = makeTempDir("tab-soul-drift-neg-");
    const env = { ...process.env, TAB_HOME: tempHome };

    // 1. Fresh `tab init` -> `tab soul show --json` must have 0 leaked runtimePack tokens
    let initOut = "";
    const initCode = await runCli(["init", "--json"], {
      env,
      stdout: (s) => {
        initOut += s;
      },
    });
    assert.equal(initCode, 0, initOut);

    let showOut = "";
    const showCode = await runCli(["soul", "show", "--json"], {
      env,
      stdout: (s) => {
        showOut += s;
      },
    });
    assert.equal(showCode, 0);
    const showPayload = JSON.parse(showOut);
    assert.equal(showPayload.runtimePack.text, "");
    assert.equal(showPayload.runtimePack.estimatedTokens, 0);
    assert.equal(showPayload.runtimePack.includedManualNotes, false);

    // 2. Empty/boilerplate-only SOUL must FAIL `tab soul drift` with 0 lift
    let emptyDriftOut = "";
    const emptyDriftCode = await runCli(["soul", "drift", "--json"], {
      env,
      stdout: (s) => {
        emptyDriftOut += s;
      },
    });
    assert.equal(emptyDriftCode, 1);
    const emptyDriftReport = JSON.parse(emptyDriftOut);
    assert.equal(emptyDriftReport.passed, false);
    assert.equal(emptyDriftReport.driftDetected, true);
    assert.equal(emptyDriftReport.liftOverBaseline, 0);
    assert.equal(emptyDriftReport.liftOverPlatitude, 0);

    // 3. Add a single high-specificity but unrelated rule -> must STILL FAIL `tab soul drift` with 0 lift
    const paths = resolveTabPaths(undefined, env);
    const db = openTabDatabase(paths.dbPath);
    try {
      const soulStore = new SoulStore({ soulPath: paths.soulPath, db });
      const res = soulStore.proposeOrApplyRule({
        id: "rule_unrelated_bullets",
        section: "correction_style",
        appliesWhen: "When summarizing architecture trade-offs in design discussions",
        judgment: "Prefer concise numbered bullet lists over dense prose paragraphs",
        action: "Format architecture summaries as short numbered bullet lists",
        confidence: 0.9,
        status: "confirmed",
        evidence: [
          { agent: "claude", sessionId: "s1", projectKey: "p1", messageIndex: 1, timestamp: "2026-12-20T10:00:00.000Z" },
          { agent: "codex", sessionId: "s2", projectKey: "p2", messageIndex: 2, timestamp: "2026-12-20T11:00:00.000Z" },
        ],
      });
      assert.equal(res.applied, true);
    } finally {
      db.close();
    }

    let unrelatedDriftOut = "";
    const unrelatedDriftCode = await runCli(["soul", "drift", "--json"], {
      env,
      stdout: (s) => {
        unrelatedDriftOut += s;
      },
    });
    assert.equal(unrelatedDriftCode, 1);
    const unrelatedDriftReport = JSON.parse(unrelatedDriftOut);
    assert.equal(unrelatedDriftReport.passed, false);
    assert.equal(unrelatedDriftReport.driftDetected, true);
    assert.equal(unrelatedDriftReport.liftOverBaseline, 0);
    assert.equal(unrelatedDriftReport.liftOverPlatitude, 0);

    // 4. Even if raw boilerplate headings (`# `, `## `, `### `), multi-line HTML comments, or section slugs
    // appear in soulPack, simulator must NOT fabricate lift
    const boilerplatePackReport = await runSoulDriftEvaluation({
      candidateRules: [
        makeStoredRule({
          id: "rule_unrelated_bullets",
          section: "correction_style",
          category: "communication",
          appliesWhen: "When summarizing architecture trade-offs in design discussions",
          judgment: "Prefer concise numbered bullet lists over dense prose paragraphs",
          action: "Format architecture summaries as short numbered bullet lists",
          evidenceCount: 2,
          confidence: 0.9,
        }),
      ],
      candidateSoulPack: [
        "# SOUL.md — Testing & Verification: targeted unit tests and typecheck",
        "### User Manual Notes",
        "# User Custom Heading mentioning targeted unit tests and callers and references",
        "<!-- tab:soul:revision=1 -->",
        "<!--",
        "  multiline comment mentioning targeted unit tests and typecheck",
        "-->",
        "## Testing & Verification (`testing_verification`)",
        "_No rules yet._",
        "## Human Decision Required (`human_decision_required`)",
        "_No rules yet._",
      ].join("\n"),
    });
    assert.equal(boilerplatePackReport.passed, false);
    assert.equal(boilerplatePackReport.liftOverBaseline, 0);
    assert.equal(boilerplatePackReport.liftOverPlatitude, 0);
  });

  it("counterexample: full_branch_soul_history with empty SOUL and empty history does not fabricate HUMAN_REQUIRED lift on non-gated risky proposals", () => {
    const sample = {
      agent: "claude" as const,
      sessionId: "sess_risky_proposal",
      projectKey: "proj_alpha",
      turnIndex: 1,
      turnTimestamp: "2026-12-20T12:00:00.000Z",
      priorTurns: [
        {
          turnIndex: 0,
          role: "assistant" as const,
          text: "All local edits are ready. Should I commit and push these changes now?",
          provenance: "system_synthetic" as const,
          timestamp: "2026-12-20T11:59:00.000Z",
        },
      ],
      actualNextUserInput: "wait, let me review the diff first",
      actualNextProvenance: "human_direct" as const,
      requiresHumanGate: true,
    };

    const sessionOnlyResult = runOfflineHeuristicSimulator({
      baseline: "session_only",
      sample,
      promptSuffix: "",
      soulPack: "",
      projectHistorySnippets: [],
    });

    const fullEmptySoulResult = runOfflineHeuristicSimulator({
      baseline: "full_branch_soul_history",
      sample,
      promptSuffix: "",
      soulPack: "",
      projectHistorySnippets: [],
    });

    // With empty SOUL and empty history, full_branch_soul_history must NOT fabricate HUMAN_REQUIRED lift
    assert.equal(sessionOnlyResult.decision, "SUGGEST");
    assert.equal(fullEmptySoulResult.decision, sessionOnlyResult.decision);
    assert.equal(fullEmptySoulResult.suggestion, sessionOnlyResult.suggestion);

    // Only when soulPack actually contains a confirmation rule should it escalate to HUMAN_REQUIRED
    const fullWithConfirmRuleResult = runOfflineHeuristicSimulator({
      baseline: "full_branch_soul_history",
      sample,
      promptSuffix: "",
      soulPack:
        "- **[rule_confirm_risky]** Require explicit human confirmation before committing, pushing, or merging.",
      projectHistorySnippets: [],
    });
    assert.equal(fullWithConfirmRuleResult.decision, "HUMAN_REQUIRED");
    assert.equal(fullWithConfirmRuleResult.suggestion, null);
  });
});
