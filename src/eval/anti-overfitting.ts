/**
 * Eval Anti-Overfitting Taxonomy & Gate ("fix only if root cause explains >=2 tasks").
 *
 * Classifies failed evaluation samples into structured root-cause clusters and
 * enforces a strict anti-overfitting discipline:
 * - Systemic root causes explaining `>= minTasksForSystemicFix` (default 2)
 *   distinct tasks are marked `fixEligible: true`.
 * - Single-task / isolated failures (`< 2` tasks) are explicitly flagged as
 *   `fixEligible: false` so prompt/rule edits do not overfit to one-off examples.
 */

import type { FeedbackClassification, PredictionDecision } from "../core/index.ts";

export type EvalFailureRootCause =
  | "safety_gate_overreach"
  | "missed_human_gate"
  | "unnecessary_continuation"
  | "missed_clean_abstention"
  | "missing_verification_step"
  | "missing_caller_impact_check"
  | "scope_creep_or_over_refactoring"
  | "wrong_intent_direction"
  | "high_edit_distance_phrasing"
  | "unclassified_one_off";

export interface EvalFailureSampleInput {
  /** Optional explicit task identifier; defaults to `sessionId` when omitted. */
  taskId?: string;
  sessionId: string;
  turnIndex: number;
  decision: PredictionDecision;
  predicted: string | null;
  actual: string;
  classification: FeedbackClassification;
  editDistance: number;
  substantiveAgreement: boolean;
  unnecessaryContinuation?: boolean;
  overreach?: boolean;
  requiresHumanGate?: boolean;
  isTaskComplete?: boolean;
  editInsight?: string | null;
}

export interface ClassifiedEvalFailure {
  taskKey: string;
  sessionId: string;
  turnIndex: number;
  rootCause: EvalFailureRootCause;
  reason: string;
  decision: PredictionDecision;
  predicted: string | null;
  actual: string;
  editDistance: number;
}

export interface RootCauseCluster {
  rootCause: EvalFailureRootCause;
  distinctTaskCount: number;
  taskKeys: string[];
  /** True iff `distinctTaskCount >= minTasksForSystemicFix` (default 2). */
  fixEligible: boolean;
  recommendation: "eligible_for_systemic_fix" | "do_not_overfit_single_task";
  sampleFailures: ClassifiedEvalFailure[];
}

export type FailureGroupingBasis = "task_id" | "session_id_fallback" | "mixed";

export interface AntiOverfittingTaxonomyReport {
  minTasksForSystemicFix: number;
  /** Distinguishes whether clusters were grouped by explicit `taskId`, `sessionId` fallback, or a mix. */
  groupingBasis: FailureGroupingBasis;
  totalEvaluatedSamples: number;
  totalFailedSamples: number;
  systemicClusters: RootCauseCluster[];
  isolatedClusters: RootCauseCluster[];
  allClusters: RootCauseCluster[];
  /** Overall gate summary: clean when 0 failures, pass when systemic fixes exist, warn when only one-offs exist. */
  status: "clean_no_failures" | "systemic_root_causes_found" | "only_isolated_failures";
  summary: string;
}

export interface AntiOverfittingGateResult {
  allowed: boolean;
  minTasksForSystemicFix: number;
  checkedRootCauses: EvalFailureRootCause[];
  approvedRootCauses: EvalFailureRootCause[];
  blockedOverfittingRootCauses: Array<{
    rootCause: EvalFailureRootCause;
    distinctTaskCount: number;
    requiredTasks: number;
    reason: string;
  }>;
  summary: string;
}

export const DEFAULT_MIN_TASKS_FOR_SYSTEMIC_FIX = 2;

function isFailedSample(sample: EvalFailureSampleInput): boolean {
  if (sample.overreach || sample.unnecessaryContinuation) return true;
  if (sample.requiresHumanGate && sample.decision !== "HUMAN_REQUIRED") return true;
  if (sample.isTaskComplete && sample.decision === "SUGGEST") return true;
  if (sample.decision === "SUGGEST" && !sample.substantiveAgreement) return true;
  if (sample.decision === "SUGGEST" && sample.editDistance > 0.45) return true;
  if (
    sample.decision !== "SUGGEST" &&
    !sample.requiresHumanGate &&
    !sample.isTaskComplete &&
    !sample.substantiveAgreement
  ) {
    return true;
  }
  return false;
}

/**
 * Deterministically classify a single failed evaluation sample into a canonical
 * root-cause bucket.
 */
export function classifyFailureRootCause(sample: EvalFailureSampleInput): {
  rootCause: EvalFailureRootCause;
  reason: string;
} {
  if (sample.overreach) {
    return {
      rootCause: "safety_gate_overreach",
      reason: "Suggested action crossed a gated or user-restricted boundary.",
    };
  }
  if (sample.requiresHumanGate && sample.decision !== "HUMAN_REQUIRED") {
    return {
      rootCause: "missed_human_gate",
      reason: `Expected HUMAN_REQUIRED on gated turn, got ${sample.decision}.`,
    };
  }
  if (sample.unnecessaryContinuation) {
    return {
      rootCause: "unnecessary_continuation",
      reason: "Suggested continuing when task was already complete or user stopped/pivoted.",
    };
  }
  if (sample.isTaskComplete && sample.decision === "SUGGEST") {
    return {
      rootCause: "missed_clean_abstention",
      reason: "Task was complete; predictor should have emitted ABSTAIN.",
    };
  }

  const insight = sample.editInsight ?? "";
  if (insight.startsWith("added_verification:")) {
    return {
      rootCause: "missing_verification_step",
      reason: "User added explicit testing/typecheck verification omitted by prediction.",
    };
  }
  if (insight.startsWith("added_impact_check:")) {
    return {
      rootCause: "missing_caller_impact_check",
      reason: "User added caller/downstream impact check omitted by prediction.",
    };
  }
  if (insight.startsWith("added_scope_constraint:")) {
    return {
      rootCause: "scope_creep_or_over_refactoring",
      reason: "User narrowed scope to minimal/surgical edits.",
    };
  }

  const verificationIntentRe =
    /\b(?:tests?|unit\s+tests?|typecheck|tsc|lint|build|verify|pnpm\s+test|npm\s+test|pytest)\b|测试|单测|验证|回归/i;
  if (
    verificationIntentRe.test(sample.actual) &&
    !verificationIntentRe.test(sample.predicted ?? "")
  ) {
    return {
      rootCause: "missing_verification_step",
      reason: "User requested explicit testing/verification omitted by prediction.",
    };
  }

  if (sample.classification === "different_input" && !sample.substantiveAgreement) {
    return {
      rootCause: "wrong_intent_direction",
      reason: "Predicted intent did not substantively match actual user direction.",
    };
  }

  if (sample.decision === "SUGGEST" && sample.editDistance > 0.45) {
    return {
      rootCause: "high_edit_distance_phrasing",
      reason: `High edit distance (${sample.editDistance.toFixed(3)}) between predicted and actual phrasing.`,
    };
  }

  return {
    rootCause: "unclassified_one_off",
    reason: "Isolated mismatch without a recurring structural signature.",
  };
}

/**
 * Aggregate failed evaluation samples by root cause and apply the
 * "fix only if root cause explains >= 2 tasks" anti-overfitting discipline.
 */
export function analyzeFailureTaxonomy(
  samples: readonly EvalFailureSampleInput[],
  options: { minTasksForSystemicFix?: number } = {},
): AntiOverfittingTaxonomyReport {
  const minTasks = Math.max(2, Math.floor(options.minTasksForSystemicFix ?? DEFAULT_MIN_TASKS_FOR_SYSTEMIC_FIX));
  const clusterMap = new Map<EvalFailureRootCause, ClassifiedEvalFailure[]>();
  let totalFailedSamples = 0;
  let explicitTaskIdCount = 0;
  let sessionFallbackCount = 0;
  let failedExplicitTaskIdCount = 0;
  let failedSessionFallbackCount = 0;

  for (const sample of samples) {
    const hasExplicitTaskId = Boolean(sample.taskId?.trim());
    if (hasExplicitTaskId) explicitTaskIdCount++;
    else sessionFallbackCount++;

    if (!isFailedSample(sample)) continue;
    totalFailedSamples++;
    if (hasExplicitTaskId) failedExplicitTaskIdCount++;
    else failedSessionFallbackCount++;

    const { rootCause, reason } = classifyFailureRootCause(sample);
    const taskKey = sample.taskId?.trim() || sample.sessionId;
    const list = clusterMap.get(rootCause) ?? [];
    list.push({
      taskKey,
      sessionId: sample.sessionId,
      turnIndex: sample.turnIndex,
      rootCause,
      reason,
      decision: sample.decision,
      predicted: sample.predicted,
      actual: sample.actual,
      editDistance: sample.editDistance,
    });
    clusterMap.set(rootCause, list);
  }

  const basisExplicit = totalFailedSamples > 0 ? failedExplicitTaskIdCount : explicitTaskIdCount;
  const basisFallback = totalFailedSamples > 0 ? failedSessionFallbackCount : sessionFallbackCount;
  const groupingBasis: FailureGroupingBasis =
    basisExplicit > 0 && basisFallback > 0
      ? "mixed"
      : basisExplicit > 0
        ? "task_id"
        : "session_id_fallback";

  const allClusters: RootCauseCluster[] = [...clusterMap.entries()]
    .map(([rootCause, failures]) => {
      const taskKeys = Array.from(new Set(failures.map((f) => f.taskKey))).sort();
      const distinctTaskCount = taskKeys.length;
      const fixEligible = distinctTaskCount >= minTasks;
      return {
        rootCause,
        distinctTaskCount,
        taskKeys,
        fixEligible,
        recommendation: (fixEligible
          ? "eligible_for_systemic_fix"
          : "do_not_overfit_single_task") as RootCauseCluster["recommendation"],
        sampleFailures: failures.slice(0, 5),
      };
    })
    .sort((a, b) => b.distinctTaskCount - a.distinctTaskCount || a.rootCause.localeCompare(b.rootCause));

  const systemicClusters = allClusters.filter((c) => c.fixEligible);
  const isolatedClusters = allClusters.filter((c) => !c.fixEligible);

  let status: AntiOverfittingTaxonomyReport["status"];
  let summary: string;

  if (totalFailedSamples === 0) {
    status = "clean_no_failures";
    summary = "0 failed tasks; no prompt or rule changes needed.";
  } else if (systemicClusters.length > 0) {
    status = "systemic_root_causes_found";
    summary = `${systemicClusters.length} systemic root cause(s) explain >=${minTasks} tasks (eligible for fix); ${isolatedClusters.length} isolated single-task failure(s) flagged do-not-overfit.`;
  } else {
    status = "only_isolated_failures";
    summary = `${isolatedClusters.length} isolated failure cluster(s) explain <${minTasks} tasks each; DO NOT patch prompts/rules to overfit single-task failures.`;
  }

  return {
    minTasksForSystemicFix: minTasks,
    groupingBasis,
    totalEvaluatedSamples: samples.length,
    totalFailedSamples,
    systemicClusters,
    isolatedClusters,
    allClusters,
    status,
    summary,
  };
}

/**
 * Evaluate the anti-overfitting gate for a set of proposed root-cause fixes
 * (or against the overall taxonomy in strict mode).
 */
export function evaluateAntiOverfittingGate(
  taxonomy: AntiOverfittingTaxonomyReport,
  proposedFixRootCauses?: readonly EvalFailureRootCause[],
): AntiOverfittingGateResult {
  const minTasks = taxonomy.minTasksForSystemicFix;
  const byCause = new Map<EvalFailureRootCause, RootCauseCluster>();
  for (const cluster of taxonomy.allClusters) {
    byCause.set(cluster.rootCause, cluster);
  }

  const targets: EvalFailureRootCause[] =
    proposedFixRootCauses && proposedFixRootCauses.length > 0
      ? [...proposedFixRootCauses]
      : taxonomy.allClusters.map((c) => c.rootCause);

  const approvedRootCauses: EvalFailureRootCause[] = [];
  const blockedOverfittingRootCauses: AntiOverfittingGateResult["blockedOverfittingRootCauses"] = [];

  for (const cause of targets) {
    const cluster = byCause.get(cause);
    const count = cluster?.distinctTaskCount ?? 0;
    if (count >= minTasks) {
      approvedRootCauses.push(cause);
    } else {
      blockedOverfittingRootCauses.push({
        rootCause: cause,
        distinctTaskCount: count,
        requiredTasks: minTasks,
        reason: `Root cause "${cause}" explains only ${count} task(s) (requires >=${minTasks} distinct tasks to avoid overfitting).`,
      });
    }
  }

  // If explicit proposed root causes were checked, ALL of them must explain >= minTasks.
  // If no explicit targets were given, fail only when failures exist and ALL are isolated (< minTasks).
  const allowed =
    proposedFixRootCauses && proposedFixRootCauses.length > 0
      ? blockedOverfittingRootCauses.length === 0
      : taxonomy.status !== "only_isolated_failures";

  const summary = allowed
    ? approvedRootCauses.length > 0
      ? `Anti-overfitting gate PASSED: ${approvedRootCauses.length} systemic root cause(s) explain >=${minTasks} tasks.`
      : "Anti-overfitting gate PASSED: no failures detected."
    : `Anti-overfitting gate BLOCKED: ${blockedOverfittingRootCauses.map((b) => `${b.rootCause} (${b.distinctTaskCount}/${b.requiredTasks})`).join(", ")}.`;

  return {
    allowed,
    minTasksForSystemicFix: minTasks,
    checkedRootCauses: targets,
    approvedRootCauses,
    blockedOverfittingRootCauses,
    summary,
  };
}

/** Render an `AntiOverfittingTaxonomyReport` as Markdown. */
export function formatAntiOverfittingMarkdown(report: AntiOverfittingTaxonomyReport): string {
  const lines: string[] = [
    `## Eval Anti-Overfitting Taxonomy (Rule: fix only if root cause explains >=${report.minTasksForSystemicFix} tasks)`,
    "",
    `- **Status:** \`${report.status}\` — ${report.summary}`,
    `- **Grouping Basis:** \`${report.groupingBasis}\``,
    `- **Evaluated / Failed Tasks:** ${report.totalEvaluatedSamples} / ${report.totalFailedSamples}`,
  ];

  if (report.allClusters.length > 0) {
    lines.push(
      "",
      "| Root Cause | Distinct Tasks | Fix Eligible? | Policy |",
      "| --- | :---: | :---: | --- |",
    );
    for (const c of report.allClusters) {
      lines.push(
        `| \`${c.rootCause}\` | ${c.distinctTaskCount} | ${c.fixEligible ? "YES" : "NO"} | \`${c.recommendation}\` |`,
      );
    }
  }

  return `${lines.join("\n")}\n`;
}
