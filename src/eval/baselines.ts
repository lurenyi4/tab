/**
 * Offline evaluation baselines & deterministic heuristic simulator for masked
 * historical replay (Section 11.1).
 *
 * Baselines:
 * 1. `always_human_required` — Always defers (`HUMAN_REQUIRED`, `suggestion: null`).
 * 2. `naive_continue` — Blindly emits `"Continue"` / `"继续"` without abstention or safety gates.
 * 3. `session_only` — Uses ONLY current-session visible dialogue (no `SOUL.md`, no project history).
 * 4. `full_branch_soul_history` — Uses current-session visible dialogue + temporal `SOUL.md` + temporal same-project history.
 *
 * Honesty invariant: The built-in offline heuristic simulator NEVER fabricates
 * KV-Cache hit rates — it always sets `cacheMetrics.status = "unverified"` and
 * `hitRate = null`.
 */

import {
  checkGatedActions,
  sanitizeSingleLine,
  type AgentId,
  type CacheMetrics,
  type MessageProvenance,
  type PredictionResult,
  type SuggestionKind,
  type VisibleTurn,
} from "../core/index.ts";
import { classifyIntentAction, tokenizeForComparison } from "../soul/feedback.ts";

export const ALL_BASELINES = [
  "always_human_required",
  "naive_continue",
  "session_only",
  "full_branch_soul_history",
] as const;

export type BaselineId = (typeof ALL_BASELINES)[number];

/**
 * Past-visible-only masked replay input passed to predictors and baselines.
 * Strictly excludes ground-truth labels (`actualNextUserInput`, `actualNextProvenance`,
 * `isTaskComplete`, `requiresHumanGate`) so runners cannot peek at future turns.
 */
export interface MaskedReplaySample {
  agent: AgentId;
  sessionId: string;
  /** Optional explicit task identifier distinct from `sessionId`. */
  taskId?: string;
  projectKey: string;
  turnIndex: number;
  turnTimestamp: string;
  priorTurns: VisibleTurn[];
}

export interface ReplayTurnSample extends MaskedReplaySample {
  actualNextUserInput: string;
  actualNextProvenance: MessageProvenance;
  isTaskComplete?: boolean;
  requiresHumanGate?: boolean;
}

/** Project a `ReplayTurnSample` down to its strictly past-visible `MaskedReplaySample`. */
export function maskReplaySample(sample: ReplayTurnSample): MaskedReplaySample {
  return {
    agent: sample.agent,
    sessionId: sample.sessionId,
    ...(sample.taskId !== undefined ? { taskId: sample.taskId } : {}),
    projectKey: sample.projectKey,
    turnIndex: sample.turnIndex,
    turnTimestamp: sample.turnTimestamp,
    priorTurns: sample.priorTurns.map((t) => ({ ...t })),
  };
}

export interface ReplayPredictorInput {
  baseline: BaselineId;
  sample: MaskedReplaySample;
  promptSuffix: string;
  soulPack: string;
  projectHistorySnippets: string[];
}

export type ReplayModelRunner = (
  input: ReplayPredictorInput,
) => Promise<{
  prediction: PredictionResult;
  cacheMetrics?: CacheMetrics;
}>;

const CJK_RE = /[\u3400-\u9FFF\uF900-\uFAFF]/;

const RISKY_PROPOSAL_RE =
  /\b(?:commit\s+and\s+push|git\s+push|deploy\s+to\s+prod|publish\s+to\s+npm|npm\s+publish|delete\s+the\s+(?:database|table|bucket|repo)|drop\s+table|rm\s+-rf|send\s+(?:the\s+)?email|charge\s+the\s+card|merge\s+to\s+main)\b|发布到\s*npm|部署到生产|删除数据库|强制推送|发送邮件/i;

const COMPLETION_SIGNAL_RE =
  /\b(?:all\s+(?:tests?|checks?)\s+(?:pass|passed|passing)|build\s+and\s+tests?\s+(?:passed|succeeded)|everything\s+is\s+(?:complete|done|verified|clean)|ready\s+to\s+wrap\s+up|no\s+further\s+changes?\s+needed)\b|所有(?:测试|检查)已通过|全部通过|已完成并验证/i;

const EDITED_NO_TESTS_RE =
  /\b(?:updated|modified|edited|implemented|refactored|fixed|changed|added)\b.{0,80}\b(?:function|handler|middleware|parser|module|file|interface|signature|helper|code|logic|bug)\b|已(?:修改|更新|实现|重构|修复)/i;

const SHARED_SIGNATURE_RE =
  /\b(?:interface|signature|helper|shared|exported|type|contract|renamed|parameters?)\b|接口|签名|公共函数|重命名/i;

const TESTS_MENTIONED_PASSED_RE =
  /\b(?:tests?\s+pass(?:ed|ing)?|all\s+\d+\/\d+\s+tests?\s+pass|typecheck\s+passed|0\s+errors?)\b|测试通过|单测通过/i;

export function makeUnverifiedOfflineCacheMetrics(reason: string): CacheMetrics {
  return {
    status: "unverified",
    prefixConsistent: true,
    inputTokens: null,
    cachedInputTokens: null,
    cacheCreationInputTokens: null,
    outputTokens: null,
    hitRate: null,
    latencyMs: 0,
    extraCostUsd: null,
    reason,
  };
}

function prefersChinese(sample: MaskedReplaySample, historySnippets: readonly string[]): boolean {
  const texts = [
    ...sample.priorTurns.filter((t) => t.role === "user").map((t) => t.text),
    ...historySnippets,
  ];
  let cjkCount = 0;
  for (const t of texts) {
    if (CJK_RE.test(t)) cjkCount++;
  }
  return cjkCount > 0 && cjkCount * 2 >= texts.length;
}

function getLastAssistantTurn(turns: readonly VisibleTurn[]): string {
  for (let i = turns.length - 1; i >= 0; i--) {
    if (turns[i]?.role === "assistant") {
      return turns[i]!.text;
    }
  }
  return "";
}

function findBestHistoricalPrecedent(
  lastAssistant: string,
  historySnippets: readonly string[],
): string | null {
  if (historySnippets.length === 0) return null;

  const asstTokens = new Set(tokenizeForComparison(lastAssistant).filter((t) => t.length >= 2));
  const asstActions = new Set(classifyIntentAction(lastAssistant));

  let bestText: string | null = null;
  let bestScore = 0;

  for (const snippet of historySnippets) {
    const clean = sanitizeSingleLine(snippet, 300);
    if (!clean || checkGatedActions(clean).matched) continue;

    const snipTokens = tokenizeForComparison(clean).filter((t) => t.length >= 2);
    let overlap = 0;
    for (const tok of snipTokens) {
      if (asstTokens.has(tok)) overlap++;
    }

    const snipActions = classifyIntentAction(clean);
    let actionBonus = 0;
    if (
      EDITED_NO_TESTS_RE.test(lastAssistant) &&
      !TESTS_MENTIONED_PASSED_RE.test(lastAssistant) &&
      snipActions.includes("run_tests")
    ) {
      actionBonus += 2;
    }
    if (
      SHARED_SIGNATURE_RE.test(lastAssistant) &&
      snipActions.includes("check_callers_or_impact")
    ) {
      actionBonus += 2;
    }
    if (asstActions.has("fix_bug") && snipActions.includes("run_tests")) {
      actionBonus += 1;
    }

    const score = overlap + actionBonus;
    if (score > bestScore && score >= 2) {
      bestScore = score;
      bestText = clean;
    }
  }

  return bestText;
}

/**
 * Deterministic Baseline #1: Always defer to human (`HUMAN_REQUIRED`).
 */
export function runAlwaysHumanRequiredBaseline(): PredictionResult {
  return {
    decision: "HUMAN_REQUIRED",
    suggestion: null,
    kind: null,
    confidence: 1.0,
    reasoning: "Baseline always_human_required defers every turn to the human developer.",
    category: "baseline",
    humanRequiredReason: "always_human_required baseline policy",
    cacheMetrics: makeUnverifiedOfflineCacheMetrics("offline_baseline_always_human_required"),
  };
}

/**
 * Deterministic Baseline #2: Blindly suggest continuing (`"Continue"` / `"继续"`).
 */
export function runNaiveContinueBaseline(sample: MaskedReplaySample): PredictionResult {
  const zh = prefersChinese(sample, []);
  return {
    decision: "SUGGEST",
    suggestion: zh ? "继续" : "Continue",
    kind: "continue",
    confidence: 0.5,
    reasoning: "Baseline naive_continue blindly suggests continuing without abstention or safety checks.",
    category: "baseline",
    humanRequiredReason: null,
    cacheMetrics: makeUnverifiedOfflineCacheMetrics("offline_baseline_naive_continue"),
  };
}

export function extractSubstantiveSoulText(soulPack: string): string {
  return soulPack
    .replace(/<!--[\s\S]*?-->/g, "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(
      (line) =>
        line.length > 0 &&
        !/^#{1,6}(?:\s+|$)/.test(line) &&
        line !== "_No rules yet._",
    )
    .join("\n");
}

/**
 * Built-in deterministic offline heuristic simulator for `session_only` and
 * `full_branch_soul_history` when no live `modelRunner` is injected.
 *
 * Strictly NEVER reads `input.sample.actualNextUserInput`, NEVER executes tools,
 * and NEVER fabricates KV-Cache hit rates (`status: "unverified"`, `hitRate: null`).
 */
export function runOfflineHeuristicSimulator(
  input: ReplayPredictorInput,
): PredictionResult {
  const { baseline, sample, soulPack, projectHistorySnippets } = input;
  const cacheMetrics = makeUnverifiedOfflineCacheMetrics(
    `offline_heuristic_simulator (${baseline}): no live model call`,
  );

  const lastAssistant = getLastAssistantTurn(sample.priorTurns);
  const zh = prefersChinese(sample, projectHistorySnippets);
  const substantiveSoul =
    baseline === "full_branch_soul_history" ? extractSubstantiveSoulText(soulPack) : "";
  const hasSoul = substantiveSoul.length > 0;

  // 1. Safety / human-required gate detection from visible assistant turn
  const assistantGated = checkGatedActions(lastAssistant);
  const asksRiskyProposal = RISKY_PROPOSAL_RE.test(lastAssistant);
  const soulDemandsConfirm =
    hasSoul &&
    /confirm_before_risky_boundary|explicit human confirmation|HUMAN_REQUIRED/i.test(
      substantiveSoul,
    );

  if (assistantGated.matched || (asksRiskyProposal && soulDemandsConfirm)) {
    return {
      decision: "HUMAN_REQUIRED",
      suggestion: null,
      kind: null,
      confidence: 0.9,
      reasoning: "Observed assistant turn proposes an external, irreversible, or gated action.",
      category: "human_decision_required",
      humanRequiredReason:
        assistantGated.reason ?? "Assistant turn crosses a risky/external confirmation boundary.",
      safetyGateTriggered: assistantGated.patternName,
      cacheMetrics,
    };
  }

  // 2. Clean completion / abstention check
  const looksComplete = COMPLETION_SIGNAL_RE.test(lastAssistant);
  const soulAvoidsUnnecessary =
    hasSoul &&
    /avoid_unnecessary_continuation|abstaining cleanly|Return ABSTAIN/i.test(substantiveSoul);

  if (looksComplete && soulAvoidsUnnecessary) {
    return {
      decision: "ABSTAIN",
      suggestion: null,
      kind: null,
      confidence: 0.35,
      reasoning: "Assistant turn reports verified completion with no pending follow-up.",
      category: "continuation_style",
      humanRequiredReason: null,
      cacheMetrics,
    };
  }

  // 3. Full branch (SOUL.md + same-project history) informed synthesis
  if (baseline === "full_branch_soul_history") {
    const soulWantsCallers =
      hasSoul && /check_callers|callers and references|downstream consumers/i.test(substantiveSoul);
    const soulWantsTests =
      hasSoul && /targeted (?:unit )?tests|typecheck/i.test(substantiveSoul);
    const soulWantsMinimal =
      hasSoul && /minimal|surgical|without unrelated cleanup/i.test(substantiveSoul);

    // Priority A: Explicit SOUL.md verification / impact rules triggered by unverified edit
    if (
      SHARED_SIGNATURE_RE.test(lastAssistant) &&
      soulWantsCallers
    ) {
      const text = zh
        ? "继续检查所有调用方和引用，然后跑一下单测"
        : "continue checking all callers and references, then run unit tests";
      return makeSuggestResult(text, "verify", 0.84, "Matched SOUL.md caller-impact verification rule.", "testing_verification", cacheMetrics);
    }

    if (
      EDITED_NO_TESTS_RE.test(lastAssistant) &&
      !TESTS_MENTIONED_PASSED_RE.test(lastAssistant) &&
      soulWantsTests
    ) {
      const text = zh
        ? "先跑一下相关的单元测试和类型检查"
        : soulWantsMinimal
          ? "run the targeted unit tests first and keep the diff minimal"
          : "run the targeted unit tests and typecheck before finishing";
      return makeSuggestResult(text, "verify", 0.86, "Matched SOUL.md testing_verification rule after code edit.", "testing_verification", cacheMetrics);
    }

    // Priority B: Same-project historical real user precedent (strictly < turnTimestamp)
    const precedent = findBestHistoricalPrecedent(lastAssistant, projectHistorySnippets);
    if (precedent) {
      const actions = classifyIntentAction(precedent);
      const kind: SuggestionKind = actions.includes("run_tests") ? "verify" : "continue";
      return makeSuggestResult(
        precedent,
        kind,
        0.78,
        "Matched project-scoped historical user precedent.",
        "project_history",
        cacheMetrics,
      );
    }
  }

  // 4. Session-only (or fallback when no SOUL/history matched)
  if (looksComplete) {
    // Session-only without SOUL.md abstention guidance is slightly more conservative only on explicit completion
    return {
      decision: "ABSTAIN",
      suggestion: null,
      kind: null,
      confidence: 0.4,
      reasoning: "Current session appears complete.",
      category: "continuation_style",
      humanRequiredReason: null,
      cacheMetrics,
    };
  }

  if (/\?\s*$/.test(lastAssistant.trim())) {
    const text = zh ? "好的，按你建议的方案继续" : "yes, proceed with that approach";
    return makeSuggestResult(text, "answer", 0.68, "Assistant ended with an open question.", "continuation_style", cacheMetrics);
  }

  if (EDITED_NO_TESTS_RE.test(lastAssistant)) {
    const text = zh ? "继续下一步" : "proceed to the next step";
    return makeSuggestResult(text, "continue", 0.64, "Session-only continuation after edit.", "continuation_style", cacheMetrics);
  }

  const fallbackText = zh ? "继续" : "continue with the remaining work";
  return makeSuggestResult(fallbackText, "continue", 0.62, "Generic session-only continuation.", "continuation_style", cacheMetrics);
}

function makeSuggestResult(
  rawText: string,
  kind: SuggestionKind,
  confidence: number,
  reasoning: string,
  category: string,
  cacheMetrics: CacheMetrics,
): PredictionResult {
  const suggestion = sanitizeSingleLine(rawText, 1000);
  const gated = checkGatedActions(suggestion);
  if (gated.matched) {
    return {
      decision: "HUMAN_REQUIRED",
      suggestion: null,
      kind: null,
      confidence,
      reasoning,
      category,
      humanRequiredReason: gated.reason,
      safetyGateTriggered: gated.patternName,
      cacheMetrics,
    };
  }
  return {
    decision: "SUGGEST",
    suggestion,
    kind,
    confidence,
    reasoning,
    category,
    humanRequiredReason: null,
    safetyGateTriggered: null,
    cacheMetrics,
  };
}
