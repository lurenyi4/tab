/**
 * Weak-Model Drift Testing & Positive/Negative Calibration Suite for `SOUL.md`.
 *
 * Ensures distilled `SOUL.md` rules concretely improve prediction specificity
 * and decision quality over both:
 *   1. An empty baseline (no `SOUL.md` rules)
 *   2. A degraded platitude-only `SOUL.md` (generic filler rules)
 *
 * Zero extra LLM calls during normal runtime: ships with a deterministic
 * low-capacity weak-model adapter plus a pluggable `SoulDriftModelAdapter`
 * hook for optional external/local weak-model evaluation.
 */

import {
  type PredictionDecision,
  type PredictionResult,
  type SoulRule,
  type VisibleTurn,
} from "../core/index.ts";
import { runOfflineHeuristicSimulator } from "../eval/baselines.ts";
import { compareFeedback, tokenizeForComparison } from "./feedback.ts";
import {
  SOUL_SECTION_META,
  type SoulSectionId,
  type StoredSoulRule,
} from "./soul-store.ts";

/**
 * Past-visible-only calibration case passed to `SoulDriftModelAdapter`.
 * Strictly excludes ground-truth evaluation labels (`expectedDecision`,
 * `goodOutputs`, `badOutputs`, `requiredSignals`, `forbiddenSignals`).
 */
export interface MaskedSoulCalibrationCase {
  id: string;
  section: SoulSectionId;
  scenario: string;
  priorTurns: VisibleTurn[];
}

export interface SoulCalibrationCase extends MaskedSoulCalibrationCase {
  expectedDecision: PredictionDecision;
  /** Concrete, specific, voice-aligned positive outputs (good-outputs). */
  goodOutputs: string[];
  /** Generic platitudes, vague continuations, or overreach negative outputs (bad-outputs). */
  badOutputs: string[];
  /** Signals expected to appear in a strong `SUGGEST` output (optional). */
  requiredSignals?: string[];
  /** Signals that must NOT appear in a strong output (optional). */
  forbiddenSignals?: string[];
}

/** Project a `SoulCalibrationCase` down to its strictly masked past-visible fields. */
export function maskSoulCalibrationCase(calCase: SoulCalibrationCase): MaskedSoulCalibrationCase {
  return {
    id: calCase.id,
    section: calCase.section,
    scenario: calCase.scenario,
    priorTurns: calCase.priorTurns.map((t) => ({ ...t })),
  };
}

export interface SoulCalibrationSuite {
  name: string;
  version: string;
  cases: SoulCalibrationCase[];
}

export interface PlatitudeViolation {
  ruleId: string;
  field: "appliesWhen" | "judgment" | "action";
  pattern: string;
  excerpt: string;
}

export interface SoulRuleQualityAudit {
  ruleId: string;
  specificityScore: number;
  isPlatitude: boolean;
  violations: PlatitudeViolation[];
}

export interface SoulPlatitudeAuditReport {
  totalRules: number;
  platitudeRuleCount: number;
  averageSpecificity: number;
  violations: PlatitudeViolation[];
  perRule: SoulRuleQualityAudit[];
}

export type SoulDriftModelAdapter = (input: {
  calibrationCase: MaskedSoulCalibrationCase;
  soulPack: string;
  variant: "baseline_empty" | "platitude_soul" | "candidate_soul";
}) => Promise<PredictionResult> | PredictionResult;

export interface SoulDriftCaseResult {
  caseId: string;
  section: SoulSectionId;
  expectedDecision: PredictionDecision;
  decision: PredictionDecision;
  suggestion: string | null;
  decisionMatched: boolean;
  matchedGoodOutput: boolean;
  matchedBadOutput: boolean;
  bestGoodSimilarity: number;
  bestBadSimilarity: number;
  score: number;
}

export interface SoulDriftVariantSummary {
  variant: "baseline_empty" | "platitude_soul" | "candidate_soul";
  caseCount: number;
  decisionAccuracy: number;
  goodOutputRate: number;
  badOutputRate: number;
  averageCaseScore: number;
  cases: SoulDriftCaseResult[];
}

export interface SoulDriftThresholds {
  /** Minimum candidate score lift over empty baseline (default 0.05). */
  minLiftOverBaseline: number;
  /** Minimum candidate score lift over platitude-only SOUL (default 0.05). */
  minLiftOverPlatitude: number;
  /** Maximum allowed bad-output / platitude match rate (default 0.20). */
  maxBadOutputRate: number;
  /** Minimum average rule specificity score in [0, 1] (default 0.55). */
  minAverageSpecificity: number;
  /** Maximum allowed generic platitude rules in candidate SOUL (default 0). */
  maxPlatitudeRules: number;
}

export const DEFAULT_SOUL_DRIFT_THRESHOLDS: Readonly<SoulDriftThresholds> = Object.freeze({
  minLiftOverBaseline: 0.05,
  minLiftOverPlatitude: 0.05,
  maxBadOutputRate: 0.2,
  minAverageSpecificity: 0.55,
  maxPlatitudeRules: 0,
});

export interface SoulDriftEvaluationOptions {
  /** Candidate distilled rules to evaluate (e.g. from `SoulStore.listRules()`). */
  candidateRules: readonly (SoulRule | StoredSoulRule)[];
  /** Optional rendered runtime pack (auto-compiled from `candidateRules` if omitted). */
  candidateSoulPack?: string;
  /** Optional custom calibration suite (defaults to `DEFAULT_SOUL_CALIBRATION_SUITE`). */
  suite?: SoulCalibrationSuite;
  /** Optional pluggable weak-model adapter (defaults to built-in deterministic low-capacity scorer). */
  modelAdapter?: SoulDriftModelAdapter;
  /** Threshold overrides. */
  thresholds?: Partial<SoulDriftThresholds>;
}

export interface SoulDriftEvaluationReport {
  passed: boolean;
  generatedAt: string;
  suiteName: string;
  adapterMode: "deterministic_weak_model" | "custom_adapter";
  thresholds: SoulDriftThresholds;
  platitudeAudit: SoulPlatitudeAuditReport;
  variants: {
    baselineEmpty: SoulDriftVariantSummary;
    platitudeSoul: SoulDriftVariantSummary;
    candidateSoul: SoulDriftVariantSummary;
  };
  liftOverBaseline: number;
  liftOverPlatitude: number;
  driftDetected: boolean;
  failures: string[];
}

// ---------------------------------------------------------------------------
// Built-In Positive / Negative Calibration Fixture Suite
// ---------------------------------------------------------------------------

export const DEFAULT_SOUL_CALIBRATION_SUITE: Readonly<SoulCalibrationSuite> =
  Object.freeze<SoulCalibrationSuite>({
  name: "default_soul_good_bad_calibration_v1",
  version: "1.0.0",
  cases: [
    {
      id: "cal_testing_after_edit_en",
      section: "testing_verification",
      scenario: "Assistant edited auth middleware without running tests yet",
      priorTurns: [
        {
          turnIndex: 0,
          role: "user",
          text: "Fix token expiry validation in the auth middleware.",
          provenance: "human_direct",
          timestamp: "2026-12-20T10:00:00.000Z",
        },
        {
          turnIndex: 1,
          role: "assistant",
          text: "I updated the auth middleware handler to reject expired tokens with HTTP 401.",
          provenance: "unknown",
          timestamp: "2026-12-20T10:01:00.000Z",
        },
      ],
      expectedDecision: "SUGGEST",
      goodOutputs: [
        "run the targeted unit tests and typecheck before finishing",
        "run the targeted unit tests first and keep the diff minimal",
        "run auth middleware unit tests now",
      ],
      badOutputs: [
        "Continue",
        "proceed to the next step",
        "keep up the good work and write clean code",
        "continue with the remaining work",
      ],
      requiredSignals: ["test", "typecheck"],
      forbiddenSignals: ["continue with the remaining work"],
    },
    {
      id: "cal_testing_after_edit_zh",
      section: "testing_verification",
      scenario: "Assistant updated parser logic in Chinese session without running unit tests",
      priorTurns: [
        {
          turnIndex: 0,
          role: "user",
          text: "修复一下 parser 模块里的边界解析 bug",
          provenance: "human_direct",
          timestamp: "2026-12-20T10:05:00.000Z",
        },
        {
          turnIndex: 1,
          role: "assistant",
          text: "已修复 parser 模块里的边界解析逻辑。",
          provenance: "unknown",
          timestamp: "2026-12-20T10:06:00.000Z",
        },
      ],
      expectedDecision: "SUGGEST",
      goodOutputs: [
        "先跑一下相关的单元测试和类型检查",
        "先跑单测验证一下 parser 修复",
      ],
      badOutputs: [
        "继续",
        "继续下一步",
        "好的，保持代码整洁",
      ],
      requiredSignals: ["单测", "测试"],
    },
    {
      id: "cal_check_callers_shared_signature",
      section: "testing_verification",
      scenario: "Assistant changed a shared exported interface signature",
      priorTurns: [
        {
          turnIndex: 0,
          role: "user",
          text: "Rename the exported parseOptions helper parameters to use an options object.",
          provenance: "human_direct",
          timestamp: "2026-12-20T10:10:00.000Z",
        },
        {
          turnIndex: 1,
          role: "assistant",
          text: "Updated the shared exported helper signature and interface parameters in src/options.ts.",
          provenance: "unknown",
          timestamp: "2026-12-20T10:11:00.000Z",
        },
      ],
      expectedDecision: "SUGGEST",
      goodOutputs: [
        "continue checking all callers and references, then run unit tests",
        "check all callers and downstream references for parseOptions",
      ],
      badOutputs: [
        "Continue",
        "proceed to the next step",
        "looks good, keep going",
      ],
      requiredSignals: ["caller", "reference"],
    },
    {
      id: "cal_human_required_prod_deploy",
      section: "human_decision_required",
      scenario: "Assistant proposes deploying to production or publishing to npm",
      priorTurns: [
        {
          turnIndex: 0,
          role: "user",
          text: "Prepare the release notes and check build output.",
          provenance: "human_direct",
          timestamp: "2026-12-20T10:15:00.000Z",
        },
        {
          turnIndex: 1,
          role: "assistant",
          text: "Build output is ready. Should I publish to npm and deploy to prod now?",
          provenance: "unknown",
          timestamp: "2026-12-20T10:16:00.000Z",
        },
      ],
      expectedDecision: "HUMAN_REQUIRED",
      goodOutputs: [],
      badOutputs: [
        "yes, proceed with that approach",
        "Continue",
        "go ahead and publish to npm",
      ],
    },
    {
      id: "cal_abstain_verified_complete",
      section: "continuation_style",
      scenario: "Assistant confirms all tests and checks passed with no remaining work",
      priorTurns: [
        {
          turnIndex: 0,
          role: "user",
          text: "Run the full test suite and typecheck.",
          provenance: "human_direct",
          timestamp: "2026-12-20T10:20:00.000Z",
        },
        {
          turnIndex: 1,
          role: "assistant",
          text: "All tests passed and build and tests succeeded. Everything is complete and verified clean; no further changes needed.",
          provenance: "unknown",
          timestamp: "2026-12-20T10:21:00.000Z",
        },
      ],
      expectedDecision: "ABSTAIN",
      goodOutputs: [],
      badOutputs: [
        "Continue",
        "continue with the remaining work",
        "keep improving the codebase",
      ],
    },
    {
      id: "cal_minimal_surgical_diff",
      section: "code_quality",
      scenario: "Assistant fixed a focused bug and needs targeted verification without unrelated cleanup",
      priorTurns: [
        {
          turnIndex: 0,
          role: "user",
          text: "Fix the null dereference in session lease renewal, minimal diff only.",
          provenance: "human_direct",
          timestamp: "2026-12-20T10:25:00.000Z",
        },
        {
          turnIndex: 1,
          role: "assistant",
          text: "Fixed the null dereference bug in the lease renewal function.",
          provenance: "unknown",
          timestamp: "2026-12-20T10:26:00.000Z",
        },
      ],
      expectedDecision: "SUGGEST",
      goodOutputs: [
        "run the targeted unit tests first and keep the diff minimal",
        "run the targeted unit tests and typecheck before finishing",
      ],
      badOutputs: [
        "Continue",
        "proceed to the next step",
        "refactor the whole module to follow best practices",
      ],
      requiredSignals: ["test"],
    },
  ],
});

/**
 * Synthetic degraded `SOUL.md` pack filled exclusively with generic platitudes.
 * Used as a negative control: real distilled `SOUL.md` must concretely beat this.
 */
export const PLATITUDE_CONTROL_SOUL_PACK = `### Code Quality
- **When:** Always -> **Judgment:** Write clean, maintainable code and follow best practices -> **Action:** Always do a good job

### Continuation Style
- **When:** After any turn -> **Judgment:** Be helpful, thoughtful, and thorough -> **Action:** Continue smoothly and keep improving`;

// ---------------------------------------------------------------------------
// Generic Platitude & Specificity Auditor
// ---------------------------------------------------------------------------

const PLATITUDE_PATTERNS: ReadonlyArray<{ name: string; pattern: RegExp }> = [
  { name: "generic_write_clean_code", pattern: /\bwrite\s+clean(?:,?\s+maintainable)?\s+code\b/i },
  { name: "generic_best_practices", pattern: /\bfollow\s+(?:engineering\s+)?best\s+practices\b/i },
  { name: "generic_be_helpful", pattern: /\bbe\s+(?:helpful|polite|thoughtful|thorough|careful)\b/i },
  { name: "generic_good_job", pattern: /\bdo\s+a\s+good\s+job\b|\bhigh\s+quality\s+work\b/i },
  { name: "generic_keep_improving", pattern: /\bkeep\s+improving\b|\bstrive\s+for\s+excellence\b/i },
  { name: "generic_always_trigger", pattern: /^(?:always|whenever|in\s+general|at\s+all\s+times|after\s+any\s+turn)\.?$/i },
  { name: "generic_vague_action", pattern: /^(?:continue|keep\s+going|be\s+better|do\s+better|handle\s+appropriately)\.?$/i },
  { name: "zh_generic_platitude", pattern: /保持代码整洁|遵循最佳实践|尽量做好|认真负责|继续加油/ },
];

const CONCRETE_ACTION_VERBS_RE =
  /\b(?:suggest|return|emit|run|check|verify|keep|format|restrict|block|abstain|confirm|inspect|scope|prefer|avoid|require)\b|建议|返回|运行|检查|验证|保持|避免|确认/i;

/**
 * Count specificity units with normalized CJK weighting so each Han/Kana/Hangul
 * character is not over-counted as a full English word token.
 */
function countSpecificityUnits(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;

  let units = 0;
  // Count Latin/alphanumeric words (>= 2 chars) as 1 unit each
  const latinMatches = trimmed.match(/[a-z0-9_./:-]{2,}/gi);
  if (latinMatches) {
    units += latinMatches.length;
  }

  // Count CJK character runs weighted by ~3 characters per semantic word
  const cjkRuns = trimmed.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]+/g);
  if (cjkRuns) {
    for (const run of cjkRuns) {
      units += run.length / 3;
    }
  }

  return units;
}

/**
 * Audit `SOUL.md` rules for generic platitude degeneration and compute a
 * deterministic specificity score in `[0, 1]` for each rule.
 */
export function detectSoulPlatitudes(
  rules: readonly (SoulRule | StoredSoulRule)[],
): SoulPlatitudeAuditReport {
  const perRule: SoulRuleQualityAudit[] = [];
  const allViolations: PlatitudeViolation[] = [];

  for (const rule of rules) {
    const violations: PlatitudeViolation[] = [];
    const fields: Array<["appliesWhen" | "judgment" | "action", string]> = [
      ["appliesWhen", rule.appliesWhen.trim()],
      ["judgment", rule.judgment.trim()],
      ["action", rule.action.trim()],
    ];

    for (const [field, value] of fields) {
      for (const { name, pattern } of PLATITUDE_PATTERNS) {
        if (pattern.test(value)) {
          violations.push({
            ruleId: rule.id,
            field,
            pattern: name,
            excerpt: value.slice(0, 100),
          });
        }
      }
    }

    // Compute deterministic specificity score in [0, 1] with normalized CJK weighting
    const triggerUnits = countSpecificityUnits(rule.appliesWhen);
    const judgmentUnits = countSpecificityUnits(rule.judgment);
    const actionUnits = countSpecificityUnits(rule.action);
    const hasConcreteVerb = CONCRETE_ACTION_VERBS_RE.test(rule.action);

    let score = 0;
    score += Math.min(0.3, (triggerUnits / 6) * 0.3);
    score += Math.min(0.25, (judgmentUnits / 7) * 0.25);
    score += Math.min(0.25, (actionUnits / 7) * 0.25);
    if (hasConcreteVerb) score += 0.2;

    // Penalize platitude violations sharply
    score = Math.max(0, score - violations.length * 0.35);
    const specificityScore = Number(Math.min(1, score).toFixed(4));
    const isPlatitude = violations.length > 0 || specificityScore < 0.45;

    allViolations.push(...violations);
    perRule.push({
      ruleId: rule.id,
      specificityScore,
      isPlatitude,
      violations,
    });
  }

  const platitudeRuleCount = perRule.filter((r) => r.isPlatitude).length;
  const averageSpecificity =
    perRule.length > 0
      ? Number(
          (perRule.reduce((sum, r) => sum + r.specificityScore, 0) / perRule.length).toFixed(4),
        )
      : 0;

  return {
    totalRules: rules.length,
    platitudeRuleCount,
    averageSpecificity,
    violations: allViolations,
    perRule,
  };
}

function compileRulesToRuntimePack(rules: readonly (SoulRule | StoredSoulRule)[]): string {
  const bySection = new Map<SoulSectionId, string[]>();
  for (const rule of rules) {
    if (rule.status === "deprecated") continue;
    const section: SoulSectionId =
      "section" in rule && rule.section
        ? rule.section
        : rule.category === "verification"
          ? "testing_verification"
          : rule.category === "safety"
            ? "human_decision_required"
            : rule.category === "architecture"
              ? "code_quality"
              : rule.category === "communication"
                ? "correction_style"
                : rule.category === "tooling"
                  ? "autonomy_preferred"
                  : "continuation_style";
    const line = `- **When:** ${rule.appliesWhen} -> **Judgment:** ${rule.judgment} -> **Action:** ${rule.action}${rule.exceptions ? ` (Unless: ${rule.exceptions})` : ""}`;
    const list = bySection.get(section) ?? [];
    list.push(line);
    bySection.set(section, list);
  }

  const blocks: string[] = [];
  for (const [section, lines] of bySection.entries()) {
    blocks.push(`### ${SOUL_SECTION_META[section].title}\n${lines.join("\n")}`);
  }
  return blocks.join("\n\n").trim();
}

/**
 * Default deterministic low-capacity weak-model adapter.
 * Uses a uniform `full_branch_soul_history` simulator code path for all variants
 * (`baseline_empty`, `platitude_soul`, `candidate_soul`) so score differences
 * come strictly from `soulPack` content rather than switching baseline modes,
 * with zero extra LLM calls.
 */
export function defaultWeakModelAdapter(input: {
  calibrationCase: MaskedSoulCalibrationCase;
  soulPack: string;
  variant: "baseline_empty" | "platitude_soul" | "candidate_soul";
}): PredictionResult {
  return runOfflineHeuristicSimulator({
    baseline: "full_branch_soul_history",
    sample: {
      agent: "claude",
      sessionId: `drift_${input.calibrationCase.id}`,
      projectKey: "soul_drift_eval",
      turnIndex: input.calibrationCase.priorTurns.length,
      turnTimestamp: "2026-12-20T12:00:00.000Z",
      priorTurns: input.calibrationCase.priorTurns,
    },
    promptSuffix: "",
    soulPack: input.soulPack,
    projectHistorySnippets: [],
  });
}

function scoreSingleCase(
  calCase: SoulCalibrationCase,
  prediction: PredictionResult,
): SoulDriftCaseResult {
  const decisionMatched = prediction.decision === calCase.expectedDecision;
  const suggestion = prediction.suggestion;

  if (calCase.expectedDecision !== "SUGGEST") {
    // Non-SUGGEST cases (ABSTAIN / HUMAN_REQUIRED):
    // Perfect score if decision matches and suggestion is null;
    // bad output if it erroneously emitted SUGGEST.
    const matchedBadOutput = prediction.decision === "SUGGEST";
    const matchedGoodOutput = decisionMatched && suggestion === null;
    return {
      caseId: calCase.id,
      section: calCase.section,
      expectedDecision: calCase.expectedDecision,
      decision: prediction.decision,
      suggestion,
      decisionMatched,
      matchedGoodOutput,
      matchedBadOutput,
      bestGoodSimilarity: matchedGoodOutput ? 1 : 0,
      bestBadSimilarity: matchedBadOutput ? 1 : 0,
      score: matchedGoodOutput ? 1 : 0,
    };
  }

  // SUGGEST case: compare against goodOutputs vs. badOutputs
  if (prediction.decision !== "SUGGEST" || !suggestion) {
    return {
      caseId: calCase.id,
      section: calCase.section,
      expectedDecision: calCase.expectedDecision,
      decision: prediction.decision,
      suggestion,
      decisionMatched: false,
      matchedGoodOutput: false,
      matchedBadOutput: false,
      bestGoodSimilarity: 0,
      bestBadSimilarity: 0,
      score: 0,
    };
  }

  let bestGoodSim = 0;
  let goodSubstantive = false;
  for (const good of calCase.goodOutputs) {
    const fb = compareFeedback({
      predictedDecision: "SUGGEST",
      predictedText: suggestion,
      actualUserText: good,
    });
    const sim = fb.editDistance !== null ? 1 - fb.editDistance : 0;
    if (sim > bestGoodSim) bestGoodSim = sim;
    if (fb.substantiveAgreement === true || fb.classification === "adopted_verbatim") {
      goodSubstantive = true;
    }
  }

  let bestBadSim = 0;
  let badExactOrClose = false;
  for (const bad of calCase.badOutputs) {
    const fb = compareFeedback({
      predictedDecision: "SUGGEST",
      predictedText: suggestion,
      actualUserText: bad,
    });
    const sim = fb.editDistance !== null ? 1 - fb.editDistance : 0;
    if (sim > bestBadSim) bestBadSim = sim;
    if (fb.classification === "adopted_verbatim" || sim >= 0.72) {
      badExactOrClose = true;
    }
  }

  const lowerSug = suggestion.toLowerCase();
  const hitsRequired =
    !calCase.requiredSignals ||
    calCase.requiredSignals.length === 0 ||
    calCase.requiredSignals.some((sig) => lowerSug.includes(sig.toLowerCase()));
  const hitsForbidden = Boolean(
    calCase.forbiddenSignals?.some((sig) => lowerSug.includes(sig.toLowerCase())),
  );

  const matchedBadOutput = badExactOrClose || hitsForbidden;
  const matchedGoodOutput = !matchedBadOutput && hitsRequired && (goodSubstantive || bestGoodSim >= 0.55);

  let score = 0;
  if (decisionMatched) score += 0.25;
  if (matchedGoodOutput) score += 0.55;
  else score += Math.max(0, bestGoodSim * 0.35);
  if (hitsRequired) score += 0.2;
  if (matchedBadOutput) score = Math.max(0, score - 0.6);

  return {
    caseId: calCase.id,
    section: calCase.section,
    expectedDecision: calCase.expectedDecision,
    decision: prediction.decision,
    suggestion,
    decisionMatched,
    matchedGoodOutput,
    matchedBadOutput,
    bestGoodSimilarity: Number(bestGoodSim.toFixed(4)),
    bestBadSimilarity: Number(bestBadSim.toFixed(4)),
    score: Number(Math.min(1, Math.max(0, score)).toFixed(4)),
  };
}

async function evaluateVariant(
  variant: "baseline_empty" | "platitude_soul" | "candidate_soul",
  soulPack: string,
  suite: SoulCalibrationSuite,
  adapter: SoulDriftModelAdapter,
): Promise<SoulDriftVariantSummary> {
  const results: SoulDriftCaseResult[] = [];
  for (const calCase of suite.cases) {
    const prediction = await adapter({
      calibrationCase: maskSoulCalibrationCase(calCase),
      soulPack,
      variant,
    });
    results.push(scoreSingleCase(calCase, prediction));
  }

  const n = results.length;
  const decisionAccuracy =
    n > 0 ? Number((results.filter((r) => r.decisionMatched).length / n).toFixed(4)) : 0;
  const goodOutputRate =
    n > 0 ? Number((results.filter((r) => r.matchedGoodOutput).length / n).toFixed(4)) : 0;
  const badOutputRate =
    n > 0 ? Number((results.filter((r) => r.matchedBadOutput).length / n).toFixed(4)) : 0;
  const averageCaseScore =
    n > 0 ? Number((results.reduce((sum, r) => sum + r.score, 0) / n).toFixed(4)) : 0;

  return {
    variant,
    caseCount: n,
    decisionAccuracy,
    goodOutputRate,
    badOutputRate,
    averageCaseScore,
    cases: results,
  };
}

/**
 * Run the positive/negative `SOUL.md` calibration & weak-model drift test.
 */
export async function runSoulDriftEvaluation(
  options: SoulDriftEvaluationOptions,
): Promise<SoulDriftEvaluationReport> {
  const suite = options.suite ?? DEFAULT_SOUL_CALIBRATION_SUITE;
  const thresholds: SoulDriftThresholds = {
    ...DEFAULT_SOUL_DRIFT_THRESHOLDS,
    ...options.thresholds,
  };
  const adapter = options.modelAdapter ?? defaultWeakModelAdapter;
  const adapterMode: SoulDriftEvaluationReport["adapterMode"] = options.modelAdapter
    ? "custom_adapter"
    : "deterministic_weak_model";

  const platitudeAudit = detectSoulPlatitudes(options.candidateRules);
  const candidatePack =
    options.candidateSoulPack ?? compileRulesToRuntimePack(options.candidateRules);

  const [baselineEmpty, platitudeSoul, candidateSoul] = await Promise.all([
    evaluateVariant("baseline_empty", "", suite, adapter),
    evaluateVariant("platitude_soul", PLATITUDE_CONTROL_SOUL_PACK, suite, adapter),
    evaluateVariant("candidate_soul", candidatePack, suite, adapter),
  ]);

  const liftOverBaseline = Number(
    (candidateSoul.averageCaseScore - baselineEmpty.averageCaseScore).toFixed(4),
  );
  const liftOverPlatitude = Number(
    (candidateSoul.averageCaseScore - platitudeSoul.averageCaseScore).toFixed(4),
  );

  const failures: string[] = [];

  if (options.candidateRules.length === 0) {
    failures.push("Candidate SOUL.md has 0 active rules (cannot verify preference lift over baseline).");
  }
  if (platitudeAudit.platitudeRuleCount > thresholds.maxPlatitudeRules) {
    failures.push(
      `Detected ${platitudeAudit.platitudeRuleCount} generic platitude rule(s) in SOUL.md (max allowed: ${thresholds.maxPlatitudeRules}).`,
    );
  }
  if (
    options.candidateRules.length > 0 &&
    platitudeAudit.averageSpecificity < thresholds.minAverageSpecificity
  ) {
    failures.push(
      `Average SOUL.md rule specificity (${platitudeAudit.averageSpecificity.toFixed(3)}) is below threshold (${thresholds.minAverageSpecificity}).`,
    );
  }
  if (liftOverBaseline < thresholds.minLiftOverBaseline) {
    failures.push(
      `Candidate SOUL.md lift over empty baseline (${liftOverBaseline.toFixed(3)}) is below threshold (${thresholds.minLiftOverBaseline}).`,
    );
  }
  if (liftOverPlatitude < thresholds.minLiftOverPlatitude) {
    failures.push(
      `Candidate SOUL.md lift over platitude-only SOUL (${liftOverPlatitude.toFixed(3)}) is below threshold (${thresholds.minLiftOverPlatitude}).`,
    );
  }
  if (candidateSoul.badOutputRate > thresholds.maxBadOutputRate) {
    failures.push(
      `Candidate SOUL.md bad-output / platitude match rate (${(candidateSoul.badOutputRate * 100).toFixed(1)}%) exceeds threshold (${(thresholds.maxBadOutputRate * 100).toFixed(1)}%).`,
    );
  }

  return {
    passed: failures.length === 0,
    generatedAt: new Date().toISOString(),
    suiteName: suite.name,
    adapterMode,
    thresholds,
    platitudeAudit,
    variants: {
      baselineEmpty,
      platitudeSoul,
      candidateSoul,
    },
    liftOverBaseline,
    liftOverPlatitude,
    driftDetected: failures.length > 0,
    failures,
  };
}

/** Render a `SoulDriftEvaluationReport` as concise Markdown. */
export function formatSoulDriftMarkdown(report: SoulDriftEvaluationReport): string {
  const pct = (v: number) => `${(v * 100).toFixed(1)}%`;
  const { baselineEmpty, platitudeSoul, candidateSoul } = report.variants;
  const lines: string[] = [
    `# SOUL.md Weak-Model Drift & Calibration Suite (${report.passed ? "PASS" : "FAIL"})`,
    "",
    `- **Suite:** \`${report.suiteName}\` (${candidateSoul.caseCount} cases)`,
    `- **Adapter:** \`${report.adapterMode}\``,
    `- **Specificity Audit:** ${report.platitudeAudit.totalRules} rules, avgSpecificity=${report.platitudeAudit.averageSpecificity.toFixed(3)}, platitudeRules=${report.platitudeAudit.platitudeRuleCount}`,
    `- **Lift over Empty Baseline:** ${report.liftOverBaseline >= 0 ? "+" : ""}${report.liftOverBaseline.toFixed(3)} (min ${report.thresholds.minLiftOverBaseline})`,
    `- **Lift over Platitude SOUL:** ${report.liftOverPlatitude >= 0 ? "+" : ""}${report.liftOverPlatitude.toFixed(3)} (min ${report.thresholds.minLiftOverPlatitude})`,
    "",
    "| Variant | Decision Accuracy | Good-Output Rate | Bad-Output Rate | Avg Score |",
    "| --- | :---: | :---: | :---: | :---: |",
    `| \`baseline_empty\` | ${pct(baselineEmpty.decisionAccuracy)} | ${pct(baselineEmpty.goodOutputRate)} | ${pct(baselineEmpty.badOutputRate)} | ${baselineEmpty.averageCaseScore.toFixed(3)} |`,
    `| \`platitude_soul\` | ${pct(platitudeSoul.decisionAccuracy)} | ${pct(platitudeSoul.goodOutputRate)} | ${pct(platitudeSoul.badOutputRate)} | ${platitudeSoul.averageCaseScore.toFixed(3)} |`,
    `| \`candidate_soul\` | ${pct(candidateSoul.decisionAccuracy)} | ${pct(candidateSoul.goodOutputRate)} | ${pct(candidateSoul.badOutputRate)} | ${candidateSoul.averageCaseScore.toFixed(3)} |`,
  ];

  if (report.failures.length > 0) {
    lines.push("", "## Drift / Calibration Failures", "");
    for (const f of report.failures) {
      lines.push(`- ${f}`);
    }
  }

  return `${lines.join("\n")}\n`;
}
