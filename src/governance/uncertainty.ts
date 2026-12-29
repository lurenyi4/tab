/**
 * Prior-Turn Uncertainty & Missing Completion Evidence Evaluator for V2
 * Auto-Continuation Governance.
 *
 * Before V2 auto-continuation injects a next turn, inspects the prior turn's
 * outcome for:
 * 1. `unresolved_questions_or_blockers` — open questions, unchosen options, or blockers
 * 2. `contradictory_or_partial_tool_outcomes` — mixed pass/fail or partial/timed-out tools
 * 3. `missing_completion_evidence` — completion claims with skipped/unrun verification
 * 4. `explicit_uncertainty_markers` — assistant expressing low certainty or ambiguity
 * 5. `low_confidence_or_ambiguous_intent` — prediction confidence in the ambiguous V2 band
 *    or reasoning explicitly flagging ambiguity/uncertainty
 *
 * Zero extra LLM calls — 100% deterministic, fast, and fail-closed for V2.
 */

import type { PredictionResult, VisibleTurn } from "../core/index.ts";

export type UncertaintyTrigger =
  | "unresolved_questions_or_blockers"
  | "contradictory_or_partial_tool_outcomes"
  | "missing_completion_evidence"
  | "explicit_uncertainty_markers"
  | "low_confidence_or_ambiguous_intent";

export interface ToolOutcomeSummary {
  tool: string;
  status: "passed" | "failed" | "partial" | "timeout" | "skipped" | "unknown";
  detail?: string;
}

export interface TurnUncertaintyInput {
  /** Latest assistant response text (if known directly). */
  lastAssistantMessage?: string | null;
  /** Recent visible turns from the session transcript (optional). */
  visibleTurns?: readonly VisibleTurn[];
  /** Pending host dialog or question text (optional). */
  pendingDialog?: string | null;
  /** Structured tool outcomes from the prior turn (optional). */
  toolOutcomes?: readonly ToolOutcomeSummary[];
  /** Candidate prediction being considered for V2 auto-injection. */
  prediction: PredictionResult;
  /** Minimum confidence required for V2 auto-continuation without human pause (default 0.72). */
  minV2Confidence?: number;
}

export interface UncertaintyEvaluationResult {
  uncertain: boolean;
  triggers: UncertaintyTrigger[];
  reason: string;
  evidence: string[];
}

export const DEFAULT_MIN_V2_CONFIDENCE = 0.72;

const UNRESOLVED_QUESTION_OR_BLOCKER_RE =
  /\b(?:which\s+(?:option|approach|one|strategy|path)|option\s+[a1]\s+(?:or|vs\.?)\s+option\s+[b2]|do\s+you\s+(?:want|prefer)|would\s+you\s+(?:like|prefer)|should\s+i\s+(?:proceed|use|keep|delete|overwrite|migrate)|please\s+(?:clarify|confirm|choose|advise|let\s+me\s+know)|blocked\s+(?:by|on)|waiting\s+(?:for|on)\s+(?:your|human|approval|clarification|credentials|access)|need(?:s)?\s+(?:your\s+)?(?:input|clarification|decision|confirmation))\b|需要你(?:确认|选择|决定)|请问|你更倾向|方案\s*[A1]\s*(?:还是|或)\s*方案\s*[B2]|等待(?:你的)?(?:确认|回复)|被阻塞/i;

const TRAILING_DIRECT_QUESTION_RE =
  /(?:^|\n)[^\n]{6,220}\?\s*$/;

const MISSING_VERIFICATION_EVIDENCE_RE =
  /\b(?:unable\s+to\s+(?:run|execute|verify)|could\s+not\s+(?:run|execute|verify)|did\s+not\s+(?:run|verify|test)|haven'?t\s+(?:run|tested|verified)|not\s+yet\s+(?:tested|verified)|skipped\s+(?:the\s+)?(?:tests?|verification|checks?)|untested|unverified|no\s+(?:test|verification)\s+(?:output|evidence)|cannot\s+verify\s+without)\b|无法(?:运行|执行|验证)(?:测试|单测)?|未(?:运行|执行)?(?:测试|验证)|跳过了(?:测试|验证)/i;

const EXPLICIT_UNCERTAINTY_RE =
  /\b(?:i'?m\s+not\s+(?:100%\s+)?sure|not\s+certain|uncertain\s+(?:whether|if|how|about)|ambiguous\s+(?:requirement|spec|behavior|intent|state)|cannot\s+(?:determine|tell)\s+(?:whether|if|which)|i\s+might\s+be\s+wrong|hard\s+to\s+(?:tell|say)\s+without|unclear\s+(?:whether|which|how|what))\b|不太?确定|无法确定|需求不明确|存在歧义|不清楚(?:是否|应该)/i;

const MIXED_TOOL_PASS_RE =
  /\b(?:\d+\s+passed|tests?\s+passed|build\s+succeeded|typecheck\s+passed)\b|通过/i;

const MIXED_TOOL_FAIL_RE =
  /\b(?:[1-9]\d*\s+failed|tests?\s+failed|exit\s+code\s+[1-9]\d*|timed?\s*out|partial(?:ly)?\s+(?:failed|completed|applied)|flaky|intermittent\s+failure|command\s+failed)\b|失败|超时|报错|部分(?:失败|完成)/i;

const COMPLETION_CLAIM_RE =
  /\b(?:all\s+done|fixed\s+the\s+(?:bug|issue|defect)|completed\s+the\s+(?:fix|change|refactor)|ready\s+to\s+merge)\b|已经修复|全部完成/i;

const CODE_EDIT_CLAIM_RE =
  /\b(?:updated|edited|modified|changed|fixed|refactored|patched)\b|修改了|更新了|重构了/i;

const VERIFICATION_EVIDENCE_RE =
  /\b(?:tests?|typecheck|tsc|build|lint|passed|verified|pnpm|npm|pytest|vitest|jest|cargo\s+test|go\s+test)\b|测试|通过|构建|验证/i;

const REASONING_AMBIGUITY_RE =
  /\b(?:ambiguous|unclear|uncertain|missing\s+evidence|conflicting\s+signals?|low\s+certainty|needs?\s+human\s+(?:review|confirmation|clarification))\b|不确定|存在歧义|缺少验证/i;

function resolveLastAssistantTurn(input: TurnUncertaintyInput): {
  text: string;
  toolSummaries: string[];
} {
  let latestAssistant: VisibleTurn | null = null;
  if (input.visibleTurns) {
    for (let i = input.visibleTurns.length - 1; i >= 0; i--) {
      const turn = input.visibleTurns[i];
      if (turn?.role === "assistant") {
        latestAssistant = turn;
        break;
      }
    }
  }

  const text = (input.lastAssistantMessage ?? latestAssistant?.text ?? "").trim();
  const toolSummaries = latestAssistant?.toolSummaries ?? [];
  return { text, toolSummaries };
}

/**
 * Evaluate the prior turn's outcome for ambiguity, unresolved blockers,
 * contradictory/partial tool results, or missing completion evidence before
 * allowing V2 auto-continuation.
 */
export function evaluateTurnUncertainty(
  input: TurnUncertaintyInput,
): UncertaintyEvaluationResult {
  const triggers: UncertaintyTrigger[] = [];
  const evidence: string[] = [];

  const addTrigger = (trigger: UncertaintyTrigger, detail: string): void => {
    if (!triggers.includes(trigger)) {
      triggers.push(trigger);
    }
    evidence.push(detail);
  };

  const { text: assistantText, toolSummaries } = resolveLastAssistantTurn(input);
  const minV2Confidence = input.minV2Confidence ?? DEFAULT_MIN_V2_CONFIDENCE;

  // 1. Unresolved questions, unchosen options, pending dialogs, or blockers
  if (input.pendingDialog && input.pendingDialog.trim().length > 0) {
    addTrigger(
      "unresolved_questions_or_blockers",
      `Pending host dialog/question: "${input.pendingDialog.trim().slice(0, 120)}"`,
    );
  }
  if (assistantText) {
    const qMatch = UNRESOLVED_QUESTION_OR_BLOCKER_RE.exec(assistantText);
    if (qMatch) {
      addTrigger(
        "unresolved_questions_or_blockers",
        `Assistant turn contains unresolved question/blocker ("${qMatch[0]}").`,
      );
    } else if (TRAILING_DIRECT_QUESTION_RE.test(assistantText)) {
      addTrigger(
        "unresolved_questions_or_blockers",
        "Assistant turn ends with an open question awaiting human choice.",
      );
    }
  }

  // 2. Contradictory or partial tool outcomes
  if (input.toolOutcomes && input.toolOutcomes.length > 0) {
    const statuses = new Set(input.toolOutcomes.map((o) => o.status));
    const hasProblem =
      statuses.has("failed") ||
      statuses.has("partial") ||
      statuses.has("timeout") ||
      statuses.has("unknown");
    const hasPassed = statuses.has("passed");

    if (hasProblem && hasPassed) {
      const summary = input.toolOutcomes
        .map((o) => `${o.tool}:${o.status}`)
        .join(", ");
      addTrigger(
        "contradictory_or_partial_tool_outcomes",
        `Contradictory tool outcomes observed (${summary}).`,
      );
    } else if (statuses.has("partial") || statuses.has("timeout")) {
      const summary = input.toolOutcomes
        .filter((o) => o.status === "partial" || o.status === "timeout")
        .map((o) => `${o.tool}:${o.status}`)
        .join(", ");
      addTrigger(
        "contradictory_or_partial_tool_outcomes",
        `Partial or timed-out tool execution (${summary}).`,
      );
    }
  }

  if (toolSummaries.length > 0) {
    const joinedTools = toolSummaries.join(" | ");
    if (
      (MIXED_TOOL_PASS_RE.test(joinedTools) && MIXED_TOOL_FAIL_RE.test(joinedTools)) ||
      /\b(?:partial|timed?\s*out|interrupted)\b/i.test(joinedTools)
    ) {
      addTrigger(
        "contradictory_or_partial_tool_outcomes",
        `Tool summaries indicate mixed or partial outcomes: "${joinedTools.slice(0, 140)}"`,
      );
    }
  } else if (
    assistantText &&
    MIXED_TOOL_PASS_RE.test(assistantText) &&
    MIXED_TOOL_FAIL_RE.test(assistantText)
  ) {
    addTrigger(
      "contradictory_or_partial_tool_outcomes",
      "Assistant turn reports contradictory pass and fail tool results.",
    );
  }

  // 3. Missing verification / completion evidence
  if (assistantText) {
    const mvMatch = MISSING_VERIFICATION_EVIDENCE_RE.exec(assistantText);
    if (mvMatch) {
      addTrigger(
        "missing_completion_evidence",
        `Missing verification/completion evidence detected ("${mvMatch[0]}").`,
      );
    } else if (
      COMPLETION_CLAIM_RE.test(assistantText) &&
      CODE_EDIT_CLAIM_RE.test(assistantText) &&
      !VERIFICATION_EVIDENCE_RE.test(assistantText)
    ) {
      addTrigger(
        "missing_completion_evidence",
        "Assistant claimed completion after code edits without citing verification or test evidence.",
      );
    }
  }

  // 4. Explicit uncertainty markers
  if (assistantText) {
    const uncMatch = EXPLICIT_UNCERTAINTY_RE.exec(assistantText);
    if (uncMatch) {
      addTrigger(
        "explicit_uncertainty_markers",
        `Explicit uncertainty marker detected in assistant output ("${uncMatch[0]}").`,
      );
    }
  }

  // 5. Low-confidence or ambiguous intent in V2 band
  if (
    input.prediction.decision === "SUGGEST" &&
    Number.isFinite(input.prediction.confidence) &&
    input.prediction.confidence < minV2Confidence
  ) {
    addTrigger(
      "low_confidence_or_ambiguous_intent",
      `Prediction confidence (${input.prediction.confidence.toFixed(2)}) is below V2 auto-continuation certainty floor (${minV2Confidence.toFixed(2)}).`,
    );
  }
  if (
    input.prediction.reasoning &&
    REASONING_AMBIGUITY_RE.test(input.prediction.reasoning)
  ) {
    addTrigger(
      "low_confidence_or_ambiguous_intent",
      `Prediction reasoning indicates ambiguity: "${input.prediction.reasoning.slice(0, 120)}"`,
    );
  }

  if (triggers.length === 0) {
    return {
      uncertain: false,
      triggers: [],
      reason: "Prior turn outcome is unambiguous with no missing completion evidence.",
      evidence: [],
    };
  }

  return {
    uncertain: true,
    triggers,
    reason: `HUMAN_REQUIRED pause triggered (${triggers.join(", ")}): ${evidence[0] ?? "ambiguous prior turn outcome"}`,
    evidence,
  };
}
