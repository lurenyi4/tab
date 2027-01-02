/**
 * Deterministic, evidence-backed `SOUL.md` preference calibrator.
 *
 * Strict Anti-Self-Pollution & Epistemic Invariants:
 * 1. ZERO extra AI calls — calibration and rule extraction are 100% deterministic.
 * 2. Learns ONLY from `human_edited_suggestion` (focusing on edit deltas!) and
 *    recurring `human_direct` patterns passing `classifyUserInputForLearning()`.
 * 3. NEVER treats `human_adopted_suggestion` as independent preference evidence
 *    (records calibration feedback ONLY to avoid echo-chamber reinforcement!).
 * 4. NEVER learns from `ai_auto_injected`, `system_synthetic`, or `unknown`.
 * 5. Requires >= 2 distinct session/turn evidence points before promoting any
 *    rule into global `SOUL.md` (no one-off task becomes a permanent rule).
 */

import { randomUUID } from "node:crypto";
import {
  UNATTRIBUTED_PROJECT_KEY,
  classifyUserInputForLearning,
  isEligibleForPreferenceLearning,
  redactSecrets,
  sha256,
  type AgentId,
  type CalibrationRecord,
  type EvidenceRef,
  type MessageProvenance,
  type PredictionRecord,
} from "../core/index.ts";
import type { HistoryStore, StoredMessage } from "../storage/history-store.ts";
import type {
  PredictionStore,
  ProjectPreferenceRecord,
} from "../storage/prediction-store.ts";
import { compareFeedback, type FeedbackComparisonResult } from "./feedback.ts";
import {
  validateSoulRuleIsolation,
  type ProposeSoulRuleInput,
  type SoulMutationResult,
  type SoulSectionId,
  type SoulStore,
} from "./soul-store.ts";

export interface ObserveNextUserTurnInput {
  agent: AgentId;
  sessionId: string;
  projectKey: string;
  projectRoot: string;
  sourceMessageId: string;
  messageIndex: number;
  text: string;
  timestamp?: string;
  title?: string;
  /**
   * Optional explicit provenance from the adapter (e.g., `"ai_auto_injected"`,
   * `"system_synthetic"`). Non-human provenances are never upgraded.
   */
  explicitProvenance?: MessageProvenance;
}

export interface ObserveNextUserTurnOutcome {
  matchedPrediction: PredictionRecord | null;
  comparison: FeedbackComparisonResult | null;
  calibrationRecord: CalibrationRecord | null;
  resolvedProvenance: MessageProvenance;
  ingested: boolean;
  promotedRules: SoulMutationResult[];
}

export interface CalibrationBatchOptions {
  /** Minimum distinct session/turn evidence points required for promotion (default 2). */
  minEvidenceCount?: number;
  /** Strictly exclude observations at or after this ISO timestamp (leak-free offline replay). */
  beforeTimestamp?: string;
  /** Dry-run mode computes rule promotions without writing `SOUL.md`. */
  dryRun?: boolean;
}

export interface CalibrationBatchResult {
  candidatesScanned: number;
  patternsMatched: number;
  promotedRules: SoulMutationResult[];
  promotedProjectPreferences: ProjectPreferenceRecord[];
  skippedBelowThreshold: Array<{ ruleId: string; evidenceCount: number; required: number }>;
}

export interface IdlePendingSweepOptions {
  /** Age threshold in ms before an unmatched pending prediction is marked `unobserved` (default 2 hours). */
  idleTtlMs?: number;
  /** Override current ISO timestamp (useful in deterministic tests). */
  now?: string;
  /** Optional active session to exclude from the sweep (e.g. the currently handling Stop session). */
  excludeSession?: { agent: AgentId; sessionId: string };
  /** Maximum pending predictions to sweep in one pass (default 200). */
  limit?: number;
}

export const DEFAULT_IDLE_PENDING_TTL_MS = 2 * 60 * 60 * 1000;

const CURSOR_MESSAGES_LEARNING = "messages_learning_v1";
const CURSOR_CALIBRATIONS_LEARNING = "calibrations_learning_v1";
const CALIBRATION_PAGE_SIZE = 500;

const PROJECT_SPECIFIC_PHRASE_RE =
  /(?:--filter\s+\S+|@[a-z0-9_.-]+\/[a-z0-9_.-]+|\b[a-z0-9_.-]+\/(?:[a-z0-9_.-]+\/)*[a-z0-9_.-]+\.[a-z]{1,6}\b|\.\/[a-z0-9_./-]+|\b(?:src|test|tests|packages|apps|scripts)\/[a-z0-9_./-]+)/i;

function normalizePhraseForCluster(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[`"'“”‘’]/g, "")
    .replace(/[.,!?;:()[\]{}]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function tokenizeSimple(text: string): Set<string> {
  const norm = normalizePhraseForCluster(text);
  const tokens = new Set<string>();
  for (const tok of norm.split(" ")) {
    if (tok.length >= 2) tokens.add(tok);
  }
  return tokens;
}

/**
 * Deterministically extract concise added directive phrases from a user's
 * edited or different input compared to what `tab` predicted.
 */
export function extractEditDeltaPhrases(
  predictedText: string | null,
  actualUserText: string,
): string[] {
  const cleanedActual = redactSecrets(actualUserText).replace(/\r\n?/g, "\n").trim();
  if (!cleanedActual || cleanedActual.length < 8 || cleanedActual.length > 400) {
    return [];
  }

  const predictedTokens = predictedText ? tokenizeSimple(predictedText) : new Set<string>();
  const clauses = cleanedActual
    .split(/(?:\n|[;；。!?]+|\s+(?:and\s+also|and\s+then|then|also|plus|instead|before|after)\s+|,\s*(?:and\s+)?)/i)
    .map((c) => c.trim().replace(/^[-*•\d.)\s]+/, "").trim())
    .filter((c) => c.length >= 8 && c.length <= 120);

  const candidates = clauses.length > 0 ? clauses : [cleanedActual.slice(0, 120)];
  const results: string[] = [];
  const seen = new Set<string>();

  for (const clause of candidates) {
    const norm = normalizePhraseForCluster(clause);
    if (!norm || seen.has(norm)) continue;

    // Require meaningful signal: >= 2 words or >= 4 CJK characters
    const cjkCount = (norm.match(/[\u4e00-\u9fff]/g) ?? []).length;
    const words = norm.split(" ").filter((w) => w.length >= 2);
    if (words.length < 2 && cjkCount < 4) continue;

    // If predictedText existed, require the clause to introduce genuinely new tokens
    if (predictedTokens.size > 0 && words.length > 0) {
      const novelWords = words.filter((w) => !predictedTokens.has(w));
      if (novelWords.length === 0) continue;
    }

    if (!classifyUserInputForLearning(clause).eligible) continue;

    seen.add(norm);
    results.push(clause);
  }

  return results;
}

export interface DeterministicSignalTemplate {
  id: string;
  section: SoulSectionId;
  /** Canonical scope/slot key for in-place superseding of stale conflicting judgments. */
  slot: string;
  appliesWhen: string;
  judgment: string;
  action: string;
  exceptions?: string;
  /** Matches `editInsight` prefix on `adopted_edited` / `different_input` calibrations. */
  editInsightPrefix?: string;
  /** Matches raw human_direct or human_edited_suggestion text. */
  textPattern: RegExp;
}

const ENGLISH_PRECEDING_NEGATION_RE =
  /(?:^|[\s(])(?:don'?t|do\s+not|never|not|no\s+need\s+to|stop|avoid|skip|without|instead\s+of|rather\s+than|shouldn'?t|should\s+not|won'?t|will\s+not|can'?t|cannot)\s*(?:auto[-\s]*)?$/i;

const CJK_PRECEDING_NEGATION_RE =
  /(?:不是|不要再?|别再?|不用|无需|不必|切勿|禁止|没必要|非)\s*(?:自动)?$/;

const CLAUSE_DELIMITER_RE = /[,;.!?，。；！？\r\n]/;

/**
 * Returns true if the regex match in `text` is immediately preceded (within the
 * same clause) by an English or Chinese negation marker, so negated instructions
 * (e.g. "don't run unit tests first", "不要先跑单测") are never learned as positive rules.
 */
export function isMatchInNegationContext(text: string, matchIndex: number): boolean {
  if (matchIndex <= 0) return false;
  const rawPrefix = text.slice(Math.max(0, matchIndex - 32), matchIndex);
  let clauseStart = 0;
  for (let i = rawPrefix.length - 1; i >= 0; i--) {
    if (CLAUSE_DELIMITER_RE.test(rawPrefix[i]!)) {
      clauseStart = i + 1;
      break;
    }
  }
  const clausePrefix = rawPrefix.slice(clauseStart);
  if (!clausePrefix.trim()) return false;
  return (
    ENGLISH_PRECEDING_NEGATION_RE.test(clausePrefix) ||
    CJK_PRECEDING_NEGATION_RE.test(clausePrefix)
  );
}

/**
 * Test whether `tpl.textPattern` matches `text` in a non-negated context.
 */
export function matchesTemplateWithoutNegation(
  tpl: Pick<DeterministicSignalTemplate, "textPattern">,
  text: string,
): boolean {
  const flags = tpl.textPattern.flags.includes("g")
    ? tpl.textPattern.flags
    : `${tpl.textPattern.flags}g`;
  const re = new RegExp(tpl.textPattern.source, flags);
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (!isMatchInNegationContext(text, m.index)) {
      return true;
    }
    if (m[0].length === 0) {
      re.lastIndex++;
    }
  }
  return false;
}

function hasAnyNegatedTemplateMatch(
  tpl: Pick<DeterministicSignalTemplate, "textPattern">,
  text: string,
): boolean {
  const flags = tpl.textPattern.flags.includes("g")
    ? tpl.textPattern.flags
    : `${tpl.textPattern.flags}g`;
  const re = new RegExp(tpl.textPattern.source, flags);
  let sawMatch = false;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    sawMatch = true;
    if (!isMatchInNegationContext(text, m.index)) {
      return false;
    }
    if (m[0].length === 0) {
      re.lastIndex++;
    }
  }
  return sawMatch;
}

/**
 * Curated, strictly project-agnostic behavioral preference templates.
 * Every template is guaranteed free of paths, repo names, branches, and secrets,
 * and satisfies the Three Profile Questions ("画像三问"):
 *   1. Portable across tasks/repos (`validateSoulRuleIsolation`)
 *   2. Changes a concrete next action (`validateSoulRuleActionability`)
 *   3. Supersedes stale conflicting judgment in place via `slot`
 */
export const SIGNAL_TEMPLATES: readonly DeterministicSignalTemplate[] = [
  {
    id: "rule_verify_tests_before_finish",
    section: "testing_verification",
    slot: "verification.targeted_tests",
    appliesWhen: "After implementing code changes or bug fixes",
    judgment: "Prefer running targeted tests or typechecks before considering work done",
    action: "Suggest running the narrowest relevant test or typecheck command first",
    editInsightPrefix: "added_verification:",
    textPattern:
      /\b(?:run|add|check)\b.{0,30}\b(?:unit\s+tests?|tests?|typecheck|lint)\b.{0,30}\b(?:first|before|after)\b|\balways\s+(?:run\s+)?tests?\b|先跑(?:单测|测试)|补(?:单测|测试)|跑完(?:单测|测试)再/i,
  },
  {
    id: "rule_check_callers_impact",
    section: "testing_verification",
    slot: "verification.callers_impact",
    appliesWhen: "After editing a shared interface, signature, or helper function",
    judgment: "Verify all callers and downstream consumers rather than stopping at the local edit",
    action: "Suggest checking remaining callers and references across the workspace",
    editInsightPrefix: "added_impact_check:",
    textPattern:
      /\b(?:check|verify|update|inspect|trace)\b.{0,30}\b(?:all\s+)?(?:callers?|references?|consumers?|usages?|downstream)\b|检查(?:所有)?调用方|排查调用处|看看还有哪些引用/i,
  },
  {
    id: "rule_keep_changes_minimal",
    section: "code_quality",
    slot: "code_quality.minimal_diff",
    appliesWhen: "Fixing a focused defect or making a targeted enhancement",
    judgment: "Value minimal, reviewable, surgical diffs over opportunistic refactoring",
    action: "Keep predicted next steps scoped strictly to the immediate task without unrelated cleanup",
    editInsightPrefix: "added_scope_constraint:",
    textPattern:
      /\b(?:minimal|surgical|smallest|don'?t\s+refactor|no\s+unrelated|only\s+(?:touch|edit|change)|keep\s+the\s+diff\s+small)\b|最小改动|别重构|不要改无关|只改这/i,
  },
  {
    id: "rule_confirm_before_risky_boundary",
    section: "human_decision_required",
    slot: "safety.risky_boundary",
    appliesWhen: "Next step involves committing, pushing, deleting, deploying, or expanding scope",
    judgment: "Require explicit human confirmation before crossing external or irreversible boundaries",
    action: "Emit HUMAN_REQUIRED instead of suggesting autonomous execution across risky boundaries",
    editInsightPrefix: "scope_or_boundary_pushback:",
    textPattern:
      /\b(?:ask\s+(?:me\s+)?first|don'?t\s+(?:commit|push|deploy|delete|publish)|wait\s+for\s+(?:my\s+)?approval|confirm\s+before)\b|先问我|别自动(?:提交|推送|删)|等我确认/i,
  },
  {
    id: "rule_concise_direct_prompts",
    section: "correction_style",
    slot: "style.concise_direct",
    appliesWhen: "Drafting a predicted next user prompt",
    judgment: "Prefer terse, direct, action-oriented phrasing without polite filler",
    action: "Format suggestions as short imperative instructions matching the user's concise voice",
    editInsightPrefix: "shorter_phrasing:",
    textPattern:
      /\b(?:be\s+concise|keep\s+it\s+short|too\s+verbose|shorter\s+prompts?|direct\s+answer)\b|简洁一点|太啰嗦|直接说重点/i,
  },
  {
    id: "rule_avoid_unnecessary_continuation",
    section: "continuation_style",
    slot: "continuation.abstain_when_done",
    appliesWhen: "The current milestone is verified clean and no concrete follow-up remains",
    judgment: "Prefer abstaining cleanly rather than inventing speculative follow-up tasks",
    action: "Return ABSTAIN when verification passes and no explicit next goal is pending",
    editInsightPrefix: "unnecessary_continuation:",
    textPattern:
      /\b(?:don'?t\s+invent|no\s+need\s+to\s+continue|stop\s+here|that'?s\s+enough|wait\s+for\s+my\s+next)\b|不用继续|到这里就行|先停在这/i,
  },
  {
    id: "rule_proactive_local_verification",
    section: "autonomy_preferred",
    slot: "autonomy.local_verification",
    appliesWhen: "Investigating a bug or verifying a local read-only hypothesis",
    judgment: "Prefer running local read-only checks and tests directly without asking permission",
    action: "Suggest concrete local diagnostic or verification commands directly",
    textPattern:
      /\b(?:just\s+run|go\s+ahead\s+and\s+(?:run|check|test)|don'?t\s+ask\s+to\s+run\s+tests?)\b|直接跑(?:就行|吧)|不用问我直接查/i,
  },
  {
    id: "rule_root_cause_over_surface_patch",
    section: "code_quality",
    slot: "code_quality.root_cause",
    appliesWhen: "Diagnosing recurring failures or multi-case bugs where a surface patch is proposed",
    judgment: "Prefer fixing the underlying root cause and shared mechanism over case-by-case surface band-aids",
    action: "Suggest tracing and fixing the underlying root cause or shared mechanism instead of ad-hoc patches",
    textPattern:
      /\b(?:root\s+cause|underlying\s+(?:cause|issue|mechanism|problem|bug)|shared\s+mechanism|fix\s+the\s+underlying|stop\s+patching\s+symptoms?|not\s+(?:a\s+)?band-?aid|don'?t\s+(?:just\s+)?patch\s+the\s+symptom)\b|找根因|查根因|从根因(?:修|解决)|别打补丁|不要打补丁|治标不治本|共用机制|底层机制|本质问题/i,
  },
  {
    id: "rule_real_e2e_verification",
    section: "testing_verification",
    slot: "verification.real_e2e",
    appliesWhen: "Verifying runtime behavior or user-facing workflows where only mocks or proxy checks were run",
    judgment: "Require real end-to-end or runtime verification rather than relying solely on mocks or proxy metrics",
    action: "Suggest running a real end-to-end or live runtime check instead of stopping at mock-only checks",
    textPattern:
      /\b(?:real\s+(?:e2e|end-to-end|runtime|run)|verify\s+end-to-end|end-to-end\s+(?:verification|check|test)|don'?t\s+(?:fake|mock\s+everything)|beyond\s+mocks?|not\s+just\s+mocks?)\b|真实运行验证|端到端验证|真跑一遍|别只用\s*mock|不要只\s*mock|真实环境(?:跑|验|测)|真实结果/i,
  },
  {
    id: "rule_verify_state_and_premise_first",
    section: "continuation_style",
    slot: "continuation.premise_and_state_check",
    appliesWhen: "Before implementing a new change or acting on an unverified assumption",
    judgment: "Inspect current state and existing capabilities first and challenge flawed premises before coding",
    action: "Suggest checking existing code, state, or premises before writing new code",
    textPattern:
      /\b(?:check\s+existing(?:\s+\w+)?\s+first|inspect\s+(?:current\s+state|existing)\s+first|challenge\s+the\s+premise|question\s+the\s+premise|verify\s+the\s+premise|before\s+(?:coding|writing\s+code).{0,25}(?:check|inspect|verify))\b|先查现状|先看现有|先确认前提|质疑前提|前提(?:对不对|有问题|不成立)|别急着写代码|先看清现状/i,
  },
  {
    id: "rule_clean_rewrite_no_compat_shim",
    section: "code_quality",
    slot: "code_quality.clean_rewrite",
    appliesWhen: "Refactoring greenfield or clean-slate modules where dead paths or compatibility wrappers accumulate",
    judgment: "Prefer deleting dead code and simplifying cleanly over keeping unnecessary backward-compatibility shims",
    action: "Suggest deleting obsolete paths or shims cleanly instead of adding compatibility wrappers",
    textPattern:
      /\b(?:delete\s+dead\s+code|remove\s+dead\s+code|no\s+backward-?compat(?:ibility)?\s+shims?|no\s+compat(?:ibility)?\s+(?:shim|layer|wrapper)|drop\s+the\s+(?:compat|legacy)\s+(?:shim|wrapper)|clean\s+rewrite\s+over\s+shims?)\b|直接删掉重写|不要兼容层|别留兼容层|删掉死代码|清理死代码|不要包一层|别写兼容垫片/i,
  },
];

export interface SoulCalibratorOptions {
  soulStore: SoulStore;
  historyStore: HistoryStore;
  predictionStore: PredictionStore;
  /** Optional repo/project names to block from ever entering global SOUL.md. */
  forbiddenTerms?: readonly string[];
  /** Minimum distinct evidence points before promoting a rule (default 2). */
  minEvidenceCount?: number;
}

export class SoulCalibrator {
  private readonly soulStore: SoulStore;
  private readonly historyStore: HistoryStore;
  private readonly predictionStore: PredictionStore;
  private readonly forbiddenTerms: readonly string[];
  private readonly minEvidenceCount: number;

  constructor(options: SoulCalibratorOptions) {
    this.soulStore = options.soulStore;
    this.historyStore = options.historyStore;
    this.predictionStore = options.predictionStore;
    this.forbiddenTerms = options.forbiddenTerms ?? [];
    this.minEvidenceCount = Math.max(2, options.minEvidenceCount ?? 2);
  }

  /**
   * Process the next real user turn in `(agent, sessionId)`:
   * 1. Match any pending prediction and record passive calibration feedback.
   * 2. Enforce provenance so verbatim adoption (`human_adopted_suggestion`) or
   *    non-human turns never pollute preference learning.
   * 3. Ingest into `HistoryStore` (redacted, paste-filtered).
   * 4. Promote recurring preference rules to `SOUL.md` ONLY once >= `minEvidenceCount`
   *    distinct session/turn evidence points exist.
   */
  observeNextUserTurn(input: ObserveNextUserTurnInput): ObserveNextUserTurnOutcome {
    const timestamp = input.timestamp ?? new Date().toISOString();
    const redactedText = redactSecrets(input.text).trim();

    // Non-human provenances never match calibration or feed preference learning
    if (
      input.explicitProvenance === "ai_auto_injected" ||
      input.explicitProvenance === "system_synthetic" ||
      input.explicitProvenance === "unknown"
    ) {
      return {
        matchedPrediction: null,
        comparison: null,
        calibrationRecord: null,
        resolvedProvenance: input.explicitProvenance,
        ingested: false,
        promotedRules: [],
      };
    }

    // Anti-self-pollution: check scoped generated_digests BEFORE matching pending predictions
    // so a V2 auto-injected prompt echoed into the transcript can NEVER pollute
    // calibration as adopted_verbatim or reset V2 consecutive auto-turn counters,
    // while never misclassifying a human typing a common phrase in another session/project.
    const digestScope = {
      agent: input.agent,
      projectKey: input.projectKey,
      sessionId: input.sessionId,
    };
    const preDigestMatch = this.historyStore.lookupGeneratedDigest(redactedText, digestScope);
    if (preDigestMatch.matched && preDigestMatch.kind === "v2_injected") {
      return {
        matchedPrediction: null,
        comparison: null,
        calibrationRecord: null,
        resolvedProvenance: "ai_auto_injected",
        ingested: false,
        promotedRules: [],
      };
    }

    const pending = this.predictionStore.findPendingPredictionForNextTurn(
      input.agent,
      input.sessionId,
      timestamp,
      { projectKey: input.projectKey },
    );

    let comparison: FeedbackComparisonResult | null = null;
    let calibrationRecord: CalibrationRecord | null = null;
    let resolvedProvenance: MessageProvenance = input.explicitProvenance ?? "human_direct";

    if (pending) {
      comparison = compareFeedback({
        predictedDecision: pending.decision,
        predictedText: pending.suggestion,
        actualUserText: redactedText,
        category: pending.category,
      });

      calibrationRecord = {
        id: `cal_${randomUUID().slice(0, 12)}`,
        predictionId: pending.id,
        agent: input.agent,
        sessionId: input.sessionId,
        projectKey: input.projectKey,
        predictedDecision: pending.decision,
        predictedText: pending.suggestion,
        actualUserText: redactedText,
        classification: comparison.classification,
        editDistance: comparison.editDistance,
        rawEditDistance: comparison.rawEditDistance,
        substantiveAgreement: comparison.substantiveAgreement,
        unnecessaryContinuation: comparison.unnecessaryContinuation,
        overreach: comparison.overreach,
        editInsight: comparison.editInsight,
        category: pending.category,
        recordedAt: timestamp,
      };

      // Programmatically lock provenance based on real match
      if (comparison.classification === "adopted_verbatim") {
        resolvedProvenance = "human_adopted_suggestion";
      } else if (comparison.classification === "adopted_edited") {
        resolvedProvenance = "human_edited_suggestion";
      } else {
        resolvedProvenance = "human_direct";
      }
    } else {
      // Even without a pending prediction in this turn, check scoped generated_digests ring buffer
      const digestMatch = this.historyStore.lookupGeneratedDigest(redactedText, digestScope);
      if (digestMatch.matched) {
        resolvedProvenance =
          digestMatch.kind === "v2_injected" ? "ai_auto_injected" : "human_adopted_suggestion";
      }
    }

    const ingestRes = this.historyStore.ingestMessage({
      agent: input.agent,
      sessionId: input.sessionId,
      projectKey: input.projectKey,
      projectRoot: input.projectRoot,
      sourceMessageId: input.sourceMessageId,
      messageIndex: input.messageIndex,
      role: "user",
      text: redactedText,
      provenance: resolvedProvenance,
      timestamp,
      title: input.title,
    });

    // Deduplicate: if this sourceMessageId was already ingested, return early BEFORE
    // persisting a spurious calibration record or triggering preference calibration.
    if (!ingestRes.inserted) {
      return {
        matchedPrediction: null,
        comparison: null,
        calibrationRecord: null,
        resolvedProvenance,
        ingested: false,
        promotedRules: [],
      };
    }

    if (calibrationRecord) {
      this.predictionStore.saveCalibration(calibrationRecord);
    }

    // Strict anti-self-pollution gate: NEVER trigger rule promotion from verbatim adoption
    // or ineligible/pasted inputs!
    if (
      !isEligibleForPreferenceLearning(resolvedProvenance) ||
      !classifyUserInputForLearning(redactedText, { title: input.title }).eligible
    ) {
      return {
        matchedPrediction: pending,
        comparison,
        calibrationRecord,
        resolvedProvenance,
        ingested: ingestRes.inserted,
        promotedRules: [],
      };
    }

    const batch = this.calibrateFromHistory({
      minEvidenceCount: this.minEvidenceCount,
      beforeTimestamp: undefined,
    });

    return {
      matchedPrediction: pending,
      comparison,
      calibrationRecord,
      resolvedProvenance,
      ingested: ingestRes.inserted,
      promotedRules: batch.promotedRules,
    };
  }

  /**
   * Mark any unmatched pending prediction for `(agent, sessionId)` as `unobserved`
   * when a session closes without a follow-up human turn. Never counts as hit or miss.
   */
  recordUnobservedPending(
    agent: AgentId,
    sessionId: string,
    recordedAt = new Date().toISOString(),
    projectKey?: string,
  ): CalibrationRecord | null {
    const pending = this.predictionStore.findPendingPredictionForNextTurn(
      agent,
      sessionId,
      undefined,
      projectKey ? { projectKey } : {},
    );
    if (!pending) return null;
    return this.recordUnobservedForPrediction(pending, recordedAt);
  }

  private recordUnobservedForPrediction(
    pending: PredictionRecord,
    recordedAt = new Date().toISOString(),
  ): CalibrationRecord {
    const comparison = compareFeedback({
      predictedDecision: pending.decision,
      predictedText: pending.suggestion,
      actualUserText: null,
      category: pending.category,
    });

    const record: CalibrationRecord = {
      id: `cal_${randomUUID().slice(0, 12)}`,
      predictionId: pending.id,
      agent: pending.agent,
      sessionId: pending.sessionId,
      projectKey: pending.projectKey,
      predictedDecision: pending.decision,
      predictedText: pending.suggestion,
      actualUserText: null,
      classification: comparison.classification, // strictly "unobserved"
      editDistance: null,
      rawEditDistance: null,
      substantiveAgreement: null,
      unnecessaryContinuation: false,
      overreach: false,
      editInsight: null,
      category: pending.category,
      recordedAt,
    };

    this.predictionStore.saveCalibration(record);
    return record;
  }

  /**
   * Sweep unmatched pending predictions older than `idleTtlMs` (default 2 hours)
   * and mark them `unobserved` so abandoned sessions never linger indefinitely.
   */
  sweepIdlePendingPredictions(options: IdlePendingSweepOptions = {}): CalibrationRecord[] {
    const nowMs = options.now ? Date.parse(options.now) : Date.now();
    const safeNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
    const recordedAt = new Date(safeNowMs).toISOString();
    const ttlMs = Math.max(1_000, options.idleTtlMs ?? DEFAULT_IDLE_PENDING_TTL_MS);
    const olderThanIso = new Date(safeNowMs - ttlMs).toISOString();

    const idlePending = this.predictionStore.listIdlePendingPredictions(olderThanIso, {
      limit: options.limit ?? 200,
      excludeSession: options.excludeSession,
    });

    const recorded: CalibrationRecord[] = [];
    for (const pending of idlePending) {
      recorded.push(this.recordUnobservedForPrediction(pending, recordedAt));
    }
    return recorded;
  }

  /**
   * Deterministically aggregate recurring evidence across eligible historical
   * `human_direct` messages and `adopted_edited` / `different_input` calibration
   * edit deltas, paginating past any row cap via keyset cursors.
   *
   * - In live mode (`!beforeTimestamp && !dryRun`), persists keyset cursors and
   *   evidence buckets in SQLite so subsequent runs scan only newly arrived rows.
   * - In isolated mode (`beforeTimestamp` or `dryRun`), scans from scratch in
   *   memory without mutating cursors or DB evidence buckets (strictly leak-free).
   * - Promotes portable recurring edit-delta clusters (>= minEvidence distinct
   *   sessions passing `validateSoulRuleIsolation`) to global `SOUL.md` (`emerging`)
   *   and stores project-specific patterns in `project_preferences`.
   *
   * Zero AI calls.
   */
  calibrateFromHistory(options: CalibrationBatchOptions = {}): CalibrationBatchResult {
    const minEvidence = Math.max(2, options.minEvidenceCount ?? this.minEvidenceCount);
    const useCursor = !options.beforeTimestamp && !options.dryRun;

    const messages: StoredMessage[] = [];
    let nextMessagesCursor: { lastTimestamp: string; lastId: string } | null = null;
    {
      const savedCursor = useCursor
        ? this.predictionStore.getCalibrationCursor(CURSOR_MESSAGES_LEARNING)
        : null;
      let afterTimestamp = useCursor ? undefined : savedCursor?.lastTimestamp;
      let afterId = savedCursor ? Number.parseInt(savedCursor.lastId, 10) : undefined;
      if (afterId !== undefined && !Number.isFinite(afterId)) afterId = undefined;

      while (true) {
        const page = this.historyStore.listLearningCandidates(
          useCursor
            ? {
                afterId,
                orderBy: "id",
                limit: CALIBRATION_PAGE_SIZE,
              }
            : {
                beforeTimestamp: options.beforeTimestamp,
                afterTimestamp,
                afterId,
                orderBy: "timestamp",
                limit: CALIBRATION_PAGE_SIZE,
              },
        );
        if (page.length === 0) break;
        messages.push(...page);
        const last = page[page.length - 1]!;
        if (!useCursor) {
          afterTimestamp = last.timestamp;
        }
        afterId = last.id;
        if (page.length < CALIBRATION_PAGE_SIZE) break;
      }

      if (useCursor && messages.length > 0) {
        const last = messages[messages.length - 1]!;
        nextMessagesCursor = { lastTimestamp: last.timestamp, lastId: String(last.id) };
      }
    }

    const calibrations: CalibrationRecord[] = [];
    let nextCalibrationsCursor: { lastTimestamp: string; lastId: string } | null = null;
    {
      const savedCursor = useCursor
        ? this.predictionStore.getCalibrationCursor(CURSOR_CALIBRATIONS_LEARNING)
        : null;
      let afterTimestamp = useCursor ? undefined : savedCursor?.lastTimestamp;
      let afterId = useCursor ? undefined : savedCursor?.lastId;
      let afterRowId: number | undefined;
      if (useCursor && savedCursor) {
        if (/^\d+$/.test(savedCursor.lastId)) {
          const parsed = Number.parseInt(savedCursor.lastId, 10);
          if (Number.isFinite(parsed)) afterRowId = parsed;
        } else {
          // Legacy `cal_*` cursor migration: resolve to its SQLite rowid if still present;
          // otherwise fall back to undefined so no calibration records are skipped.
          const resolvedRowId = this.predictionStore.getCalibrationRowId(savedCursor.lastId);
          if (resolvedRowId !== null) {
            afterRowId = resolvedRowId;
          }
        }
      }

      while (true) {
        const page = this.predictionStore.listCalibrations(
          useCursor
            ? {
                afterRowId,
                orderBy: "rowid",
                order: "asc",
                limit: CALIBRATION_PAGE_SIZE,
              }
            : {
                beforeTimestamp: options.beforeTimestamp,
                afterTimestamp,
                afterId,
                orderBy: "recorded_at",
                order: "asc",
                limit: CALIBRATION_PAGE_SIZE,
              },
        );
        if (page.length === 0) break;
        calibrations.push(...page);
        const last = page[page.length - 1]!;
        if (useCursor) {
          if (last.rowId !== undefined) {
            afterRowId = last.rowId;
          } else {
            break;
          }
        } else {
          afterTimestamp = last.recordedAt;
          afterId = last.id;
        }
        if (page.length < CALIBRATION_PAGE_SIZE) break;
      }

      if (useCursor && calibrations.length > 0) {
        const last = calibrations[calibrations.length - 1]!;
        if (last.rowId !== undefined) {
          nextCalibrationsCursor = { lastTimestamp: last.recordedAt, lastId: String(last.rowId) };
        }
      }
    }

    // Fast-path: in incremental live mode with zero new rows, avoid touching
    // calibration_evidence_buckets or writing cursors at all.
    if (useCursor && messages.length === 0 && calibrations.length === 0) {
      return {
        candidatesScanned: 0,
        patternsMatched: 0,
        promotedRules: [],
        promotedProjectPreferences: [],
        skippedBelowThreshold: [],
      };
    }

    // Collect newly observed candidate evidence in memory first so we know the
    // exact set of touched bucket keys before hydrating persisted buckets (O(K)
    // targeted query instead of O(N) full-table reload).
    interface CandidateBucketObservation {
      kind: "template" | "delta";
      bucketKey: string;
      templateId?: string;
      phrase?: string;
      scope: "global" | "project";
      projectKey: string;
      ref: EvidenceRef;
      refKey: string;
      turnKey: string;
    }

    const candidateObservations: CandidateBucketObservation[] = [];
    const touchedBucketKeys = new Set<string>();

    const queueTemplateCandidate = (
      templateId: string,
      ref: EvidenceRef,
      rawTurnText: string,
    ): void => {
      const bucketKey = `tpl:${templateId}`;
      const turnKey = `${ref.agent}:${ref.sessionId}:${sha256(rawTurnText.trim())}`;
      const refKey = `${ref.agent}:${ref.sessionId}#${ref.messageIndex}`;
      touchedBucketKeys.add(bucketKey);
      candidateObservations.push({
        kind: "template",
        bucketKey,
        templateId,
        scope: "global",
        projectKey: ref.projectKey ?? "",
        ref,
        refKey,
        turnKey,
      });
    };

    const queueDeltaCandidate = (
      phrase: string,
      ref: EvidenceRef,
      rawTurnText: string,
    ): void => {
      const normalized = normalizePhraseForCluster(phrase);
      if (!normalized) return;

      const isProjectSpecific =
        PROJECT_SPECIFIC_PHRASE_RE.test(phrase) ||
        !validateSoulRuleIsolation(
          {
            appliesWhen: "Recurring user edit delta in coding sessions",
            judgment: `User consistently adds or prefers: ${phrase}`,
            action: `Include or follow "${phrase}" when predicting the next user prompt`,
          },
          { forbiddenTerms: this.forbiddenTerms },
        ).ok;

      const phraseHash = sha256(normalized).slice(0, 12);
      const turnKey = `${ref.agent}:${ref.sessionId}:${sha256(rawTurnText.trim())}`;
      const refKey = `${ref.agent}:${ref.sessionId}#${ref.messageIndex}`;
      const hasValidProjectKey =
        Boolean(ref.projectKey) && ref.projectKey !== UNATTRIBUTED_PROJECT_KEY;

      // Default ALL free-text edit-delta preferences to project scope (`scope = "project"`).
      if (hasValidProjectKey) {
        const projectBucketKey = `delta:project:${ref.projectKey}:${phraseHash}`;
        touchedBucketKeys.add(projectBucketKey);
        candidateObservations.push({
          kind: "delta",
          bucketKey: projectBucketKey,
          phrase,
          scope: "project",
          projectKey: ref.projectKey,
          ref,
          refKey,
          turnKey,
        });
      }

      // Also track cross-project global candidate ONLY when phrase is non-project-specific;
      // promotion to global SOUL.md is strictly gated on >= 2 distinct real projectKeys below.
      if (!isProjectSpecific && hasValidProjectKey) {
        const globalBucketKey = `delta:global:${phraseHash}`;
        touchedBucketKeys.add(globalBucketKey);
        candidateObservations.push({
          kind: "delta",
          bucketKey: globalBucketKey,
          phrase,
          scope: "global",
          projectKey: "",
          ref,
          refKey,
          turnKey,
        });
      }
    };

    // 1. Scan strictly eligible messages (`human_direct` and `human_edited_suggestion`)
    const eligibleMessages: StoredMessage[] = messages.filter((m) =>
      isEligibleForPreferenceLearning(m.provenance),
    );

    for (const msg of eligibleMessages) {
      for (const tpl of SIGNAL_TEMPLATES) {
        if (matchesTemplateWithoutNegation(tpl, msg.text)) {
          queueTemplateCandidate(
            tpl.id,
            {
              agent: msg.agent,
              sessionId: msg.sessionId,
              messageIndex: msg.messageIndex,
              projectKey: msg.projectKey,
              timestamp: msg.timestamp,
              excerpt: msg.text.slice(0, 140),
            },
            msg.text,
          );
        }
      }
    }

    // 2. Scan calibration edit deltas (ONLY `adopted_edited` or `different_input` — NEVER `adopted_verbatim`!)
    // Use an immutable numeric key derived from `cal.id` so inserting new calibrations
    // never shifts prior evidence keys or creates duplicate evidence / soul_revisions.
    const stableCalibrationMessageIndex = (calId: string): number =>
      1_000_000 + (Number.parseInt(sha256(`cal:${calId}`).slice(0, 8), 16) % 1_000_000_000);

    for (const cal of calibrations) {
      if (
        cal.classification === "adopted_verbatim" ||
        cal.classification === "unobserved" ||
        !cal.actualUserText
      ) {
        continue;
      }

      // Skip pasted/noisy text even in calibration
      if (!classifyUserInputForLearning(cal.actualUserText).eligible) {
        continue;
      }

      const calMessageIndex = stableCalibrationMessageIndex(cal.id);
      let matchedTemplate = false;
      for (const tpl of SIGNAL_TEMPLATES) {
        const insightMatch =
          Boolean(tpl.editInsightPrefix && cal.editInsight?.startsWith(tpl.editInsightPrefix));
        if (insightMatch && !hasAnyNegatedTemplateMatch(tpl, cal.actualUserText)) {
          matchedTemplate = true;
          queueTemplateCandidate(
            tpl.id,
            {
              agent: cal.agent,
              sessionId: cal.sessionId,
              messageIndex: calMessageIndex,
              projectKey: cal.projectKey,
              timestamp: cal.recordedAt,
              excerpt: cal.actualUserText.slice(0, 140),
            },
            cal.actualUserText,
          );
        }
      }

      // Real edit-delta clustering for recurring phrases beyond the 7 fixed templates
      if (!matchedTemplate) {
        const phrases = extractEditDeltaPhrases(cal.predictedText, cal.actualUserText);
        for (const phrase of phrases) {
          queueDeltaCandidate(
            phrase,
            {
              agent: cal.agent,
              sessionId: cal.sessionId,
              messageIndex: calMessageIndex,
              projectKey: cal.projectKey,
              timestamp: cal.recordedAt,
              excerpt: cal.actualUserText.slice(0, 140),
            },
            cal.actualUserText,
          );
        }
      }
    }

    // Map templateId -> distinct evidence keyed by `agent:sessionId#msgIdx`,
    // plus a per-template turn-content dedup set so a single turn matching both
    // `messages` (textPattern) and `calibration_records` (editInsight) counts ONCE.
    const evidenceByTemplate = new Map<string, Map<string, EvidenceRef>>();
    const seenTurnKeysByTemplate = new Map<string, Set<string>>();

    interface DeltaClusterBucket {
      bucketKey: string;
      phrase: string;
      scope: "global" | "project";
      projectKey: string;
      evidence: Map<string, EvidenceRef>;
      seenTurns: Set<string>;
    }
    const deltaClusters = new Map<string, DeltaClusterBucket>();

    // In live incremental mode, hydrate ONLY the persisted buckets touched by
    // the newly scanned rows (O(K) indexed lookup via `WHERE bucket_key IN (...)`).
    if (useCursor && touchedBucketKeys.size > 0) {
      const existingBuckets = this.predictionStore.listCalibrationEvidenceBuckets({
        bucketKeys: [...touchedBucketKeys],
      });
      for (const row of existingBuckets) {
        const ref: EvidenceRef = {
          agent: row.agent,
          sessionId: row.sessionId,
          messageIndex: row.messageIndex,
          projectKey: row.projectKey,
          timestamp: row.timestamp,
          excerpt: row.excerpt,
        };
        if (row.bucketKey.startsWith("tpl:")) {
          const tplId = row.bucketKey.slice(4);
          let bucket = evidenceByTemplate.get(tplId);
          if (!bucket) {
            bucket = new Map();
            evidenceByTemplate.set(tplId, bucket);
          }
          let seen = seenTurnKeysByTemplate.get(tplId);
          if (!seen) {
            seen = new Set();
            seenTurnKeysByTemplate.set(tplId, seen);
          }
          seen.add(row.turnHash);
          bucket.set(row.evidenceKey, ref);
        } else if (row.bucketKey.startsWith("delta:")) {
          let cluster = deltaClusters.get(row.bucketKey);
          if (!cluster) {
            cluster = {
              bucketKey: row.bucketKey,
              phrase: row.templateOrPhrase,
              scope: row.scope,
              projectKey: row.projectKey,
              evidence: new Map(),
              seenTurns: new Set(),
            };
            deltaClusters.set(row.bucketKey, cluster);
          }
          cluster.seenTurns.add(row.turnHash);
          cluster.evidence.set(row.evidenceKey, ref);
        }
      }
    }

    // Merge newly observed candidates into hydrated buckets and buffer DB inserts
    // so they are committed atomically with the keyset cursors at the end.
    const pendingBucketInserts: Array<{
      bucketKey: string;
      scope: "global" | "project";
      projectKey: string;
      templateOrPhrase: string;
      evidenceKey: string;
      agent: AgentId;
      sessionId: string;
      messageIndex: number;
      timestamp: string;
      excerpt: string;
      turnHash: string;
    }> = [];

    for (const obs of candidateObservations) {
      if (obs.kind === "template" && obs.templateId) {
        let bucket = evidenceByTemplate.get(obs.templateId);
        if (!bucket) {
          bucket = new Map();
          evidenceByTemplate.set(obs.templateId, bucket);
        }
        let seenTurns = seenTurnKeysByTemplate.get(obs.templateId);
        if (!seenTurns) {
          seenTurns = new Set();
          seenTurnKeysByTemplate.set(obs.templateId, seenTurns);
        }
        if (seenTurns.has(obs.turnKey) || bucket.has(obs.refKey)) continue;
        seenTurns.add(obs.turnKey);
        bucket.set(obs.refKey, obs.ref);
        if (useCursor) {
          pendingBucketInserts.push({
            bucketKey: obs.bucketKey,
            scope: "global",
            projectKey: obs.ref.projectKey ?? "",
            templateOrPhrase: obs.templateId,
            evidenceKey: obs.refKey,
            agent: obs.ref.agent,
            sessionId: obs.ref.sessionId,
            messageIndex: obs.ref.messageIndex,
            timestamp: obs.ref.timestamp ?? "",
            excerpt: obs.ref.excerpt ?? "",
            turnHash: obs.turnKey,
          });
        }
      } else if (obs.kind === "delta" && obs.phrase) {
        let cluster = deltaClusters.get(obs.bucketKey);
        if (!cluster) {
          cluster = {
            bucketKey: obs.bucketKey,
            phrase: obs.phrase,
            scope: obs.scope,
            projectKey: obs.projectKey,
            evidence: new Map(),
            seenTurns: new Set(),
          };
          deltaClusters.set(obs.bucketKey, cluster);
        }
        if (cluster.seenTurns.has(obs.turnKey) || cluster.evidence.has(obs.refKey)) continue;
        cluster.seenTurns.add(obs.turnKey);
        cluster.evidence.set(obs.refKey, obs.ref);
        if (useCursor) {
          pendingBucketInserts.push({
            bucketKey: obs.bucketKey,
            scope: obs.scope,
            projectKey: obs.ref.projectKey ?? "",
            templateOrPhrase: obs.phrase,
            evidenceKey: obs.refKey,
            agent: obs.ref.agent,
            sessionId: obs.ref.sessionId,
            messageIndex: obs.ref.messageIndex,
            timestamp: obs.ref.timestamp ?? "",
            excerpt: obs.ref.excerpt ?? "",
            turnHash: obs.turnKey,
          });
        }
      }
    }

    const promotedRules: SoulMutationResult[] = [];
    const promotedProjectPreferences: ProjectPreferenceRecord[] = [];
    const pendingProjectPrefUpserts: Array<{
      projectKey: string;
      preferenceKey: string;
      judgment: string;
      action: string;
      evidence: EvidenceRef[];
    }> = [];
    const skippedBelowThreshold: Array<{ ruleId: string; evidenceCount: number; required: number }> = [];
    let patternsMatched = 0;

    for (const tpl of SIGNAL_TEMPLATES) {
      const bucket = evidenceByTemplate.get(tpl.id);
      if (!bucket || bucket.size === 0) continue;
      patternsMatched++;

      const evidence = [...bucket.values()];

      // Require >= minEvidence distinct evidence turns before promoting a rule to global SOUL.md
      if (evidence.length < minEvidence) {
        skippedBelowThreshold.push({
          ruleId: tpl.id,
          evidenceCount: evidence.length,
          required: minEvidence,
        });
        continue;
      }

      // Skip redundant write if rule already has identical evidence set
      const existing = this.soulStore.getRule(tpl.id);
      if (existing && existing.evidenceCount >= evidence.length) {
        const existingKeys = new Set(
          existing.evidence.map((e) => `${e.agent}:${e.sessionId}#${e.messageIndex}`),
        );
        const allPresent = evidence.every((e) =>
          existingKeys.has(`${e.agent}:${e.sessionId}#${e.messageIndex}`),
        );
        if (allPresent) continue;
      }

      const proposal: ProposeSoulRuleInput = {
        id: tpl.id,
        section: tpl.section,
        slot: tpl.slot,
        appliesWhen: tpl.appliesWhen,
        judgment: tpl.judgment,
        action: tpl.action,
        exceptions: tpl.exceptions,
        evidence,
        timestamp: options.beforeTimestamp,
      };

      const res = this.soulStore.proposeOrApplyRule(proposal, {
        dryRun: options.dryRun,
        forbiddenTerms: this.forbiddenTerms,
      });
      if (res.applied || res.action === "dry_run") {
        promotedRules.push(res);
      }
    }

    // 3. Promote recurring edit-delta clusters (>= minEvidence distinct sessions)
    for (const cluster of deltaClusters.values()) {
      const evidence = [...cluster.evidence.values()];
      if (evidence.length === 0) continue;
      patternsMatched++;

      const distinctSessions = new Set(evidence.map((e) => `${e.agent}:${e.sessionId}`));
      if (distinctSessions.size < minEvidence) {
        skippedBelowThreshold.push({
          ruleId: cluster.bucketKey,
          evidenceCount: distinctSessions.size,
          required: minEvidence,
        });
        continue;
      }

      const judgment = `Consistently adds or prefers "${cluster.phrase}" in follow-up prompts`;
      const action = `Incorporate "${cluster.phrase}" when predicting similar follow-up steps`;

      if (cluster.scope === "global") {
        const distinctProjects = new Set(
          evidence
            .map((e) => e.projectKey)
            .filter((pk): pk is string => Boolean(pk) && pk !== UNATTRIBUTED_PROJECT_KEY),
        );
        if (distinctProjects.size < 2) {
          skippedBelowThreshold.push({
            ruleId: cluster.bucketKey,
            evidenceCount: distinctProjects.size,
            required: 2,
          });
          continue;
        }
        const ruleId = `rule_delta_${sha256(normalizePhraseForCluster(cluster.phrase)).slice(0, 10)}`;
        const existing = this.soulStore.getRule(ruleId);
        if (existing && existing.evidenceCount >= evidence.length) {
          const existingKeys = new Set(
            existing.evidence.map((e) => `${e.agent}:${e.sessionId}#${e.messageIndex}`),
          );
          const allPresent = evidence.every((e) =>
            existingKeys.has(`${e.agent}:${e.sessionId}#${e.messageIndex}`),
          );
          if (allPresent) continue;
        }

        const proposal: ProposeSoulRuleInput = {
          id: ruleId,
          section: "continuation_style",
          slot: `continuation.${ruleId}`,
          appliesWhen: "Following up on recurring coding workflow turns",
          judgment,
          action,
          evidence,
          timestamp: options.beforeTimestamp,
        };
        const res = this.soulStore.proposeOrApplyRule(proposal, {
          dryRun: options.dryRun,
          forbiddenTerms: this.forbiddenTerms,
        });
        if (res.applied || res.action === "dry_run") {
          promotedRules.push(res);
        }
      } else if (cluster.scope === "project" && cluster.projectKey) {
        if (!options.dryRun && !options.beforeTimestamp) {
          const prefKey = `delta_${sha256(normalizePhraseForCluster(cluster.phrase)).slice(0, 12)}`;
          pendingProjectPrefUpserts.push({
            projectKey: cluster.projectKey,
            preferenceKey: prefKey,
            judgment,
            action,
            evidence,
          });
        }
      }
    }

    // 4. Commit evidence buckets, project preferences, and keyset cursors atomically
    //    ONLY AFTER all SOUL.md / distilled updates have succeeded so a crash or
    //    write failure can never advance cursors past unprocessed rows.
    if (useCursor) {
      this.predictionStore.transaction(() => {
        for (const entry of pendingBucketInserts) {
          this.predictionStore.recordCalibrationEvidenceBucket(entry);
        }
        for (const pref of pendingProjectPrefUpserts) {
          promotedProjectPreferences.push(this.predictionStore.upsertProjectPreference(pref));
        }
        if (nextMessagesCursor) {
          this.predictionStore.setCalibrationCursor(
            CURSOR_MESSAGES_LEARNING,
            nextMessagesCursor.lastTimestamp,
            nextMessagesCursor.lastId,
          );
        }
        if (nextCalibrationsCursor) {
          this.predictionStore.setCalibrationCursor(
            CURSOR_CALIBRATIONS_LEARNING,
            nextCalibrationsCursor.lastTimestamp,
            nextCalibrationsCursor.lastId,
          );
        }
      });
    }

    return {
      candidatesScanned: eligibleMessages.length + calibrations.length,
      patternsMatched,
      promotedRules,
      promotedProjectPreferences,
      skippedBelowThreshold,
    };
  }
}
