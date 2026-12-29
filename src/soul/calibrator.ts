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
import type { PredictionStore } from "../storage/prediction-store.ts";
import { compareFeedback, type FeedbackComparisonResult } from "./feedback.ts";
import {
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
  skippedBelowThreshold: Array<{ ruleId: string; evidenceCount: number; required: number }>;
}

interface DeterministicSignalTemplate {
  id: string;
  section: SoulSectionId;
  appliesWhen: string;
  judgment: string;
  action: string;
  exceptions?: string;
  /** Matches `editInsight` prefix on `adopted_edited` / `different_input` calibrations. */
  editInsightPrefix?: string;
  /** Matches raw human_direct or human_edited_suggestion text. */
  textPattern: RegExp;
}

/**
 * Curated, strictly project-agnostic behavioral preference templates.
 * Every template is guaranteed free of paths, repo names, branches, and secrets.
 */
const SIGNAL_TEMPLATES: readonly DeterministicSignalTemplate[] = [
  {
    id: "rule_verify_tests_before_finish",
    section: "testing_verification",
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
    appliesWhen: "Investigating a bug or verifying a local read-only hypothesis",
    judgment: "Prefer running local read-only checks and tests directly without asking permission",
    action: "Suggest concrete local diagnostic or verification commands directly",
    textPattern:
      /\b(?:just\s+run|go\s+ahead\s+and\s+(?:run|check|test)|don'?t\s+ask\s+to\s+run\s+tests?)\b|直接跑(?:就行|吧)|不用问我直接查/i,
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

    // Anti-self-pollution: check generated_digests BEFORE matching pending predictions
    // so a V2 auto-injected prompt echoed into the transcript can NEVER pollute
    // calibration as adopted_verbatim or reset V2 consecutive auto-turn counters.
    const preDigestMatch = this.historyStore.lookupGeneratedDigest(redactedText);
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
      this.predictionStore.saveCalibration(calibrationRecord);

      // Programmatically lock provenance based on real match
      if (comparison.classification === "adopted_verbatim") {
        resolvedProvenance = "human_adopted_suggestion";
      } else if (comparison.classification === "adopted_edited") {
        resolvedProvenance = "human_edited_suggestion";
      } else {
        resolvedProvenance = "human_direct";
      }
    } else {
      // Even without a pending prediction in this turn, check generated_digests ring buffer
      const digestMatch = this.historyStore.lookupGeneratedDigest(redactedText);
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
  ): CalibrationRecord | null {
    const pending = this.predictionStore.findPendingPredictionForNextTurn(agent, sessionId);
    if (!pending) return null;

    const comparison = compareFeedback({
      predictedDecision: pending.decision,
      predictedText: pending.suggestion,
      actualUserText: null,
      category: pending.category,
    });

    const record: CalibrationRecord = {
      id: `cal_${randomUUID().slice(0, 12)}`,
      predictionId: pending.id,
      agent,
      sessionId,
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
   * Deterministically aggregate recurring evidence across eligible historical
   * `human_direct` messages and `adopted_edited` / `different_input` calibration
   * edit deltas, promoting rules to `SOUL.md` ONLY once `>= minEvidenceCount`
   * distinct session/turn evidence points corroborate the pattern.
   *
   * Zero AI calls. Supports `beforeTimestamp` for leak-free offline replay.
   */
  calibrateFromHistory(options: CalibrationBatchOptions = {}): CalibrationBatchResult {
    const minEvidence = Math.max(2, options.minEvidenceCount ?? this.minEvidenceCount);
    const messages = this.historyStore.listLearningCandidates({
      beforeTimestamp: options.beforeTimestamp,
      limit: 1000,
    });
    const calibrations = this.predictionStore.listCalibrations({
      beforeTimestamp: options.beforeTimestamp,
      limit: 1000,
    });

    // Map templateId -> distinct evidence keyed by `agent:sessionId#msgIdx`,
    // plus a per-template turn-content dedup set so a single turn matching both
    // `messages` (textPattern) and `calibration_records` (editInsight) counts ONCE.
    const evidenceByTemplate = new Map<string, Map<string, EvidenceRef>>();
    const seenTurnKeysByTemplate = new Map<string, Set<string>>();

    const addEvidence = (templateId: string, ref: EvidenceRef, rawTurnText: string): void => {
      let bucket = evidenceByTemplate.get(templateId);
      if (!bucket) {
        bucket = new Map();
        evidenceByTemplate.set(templateId, bucket);
      }
      let seenTurns = seenTurnKeysByTemplate.get(templateId);
      if (!seenTurns) {
        seenTurns = new Set();
        seenTurnKeysByTemplate.set(templateId, seenTurns);
      }

      const turnKey = `${ref.agent}:${ref.sessionId}:${sha256(rawTurnText.trim())}`;
      if (seenTurns.has(turnKey)) return;

      const refKey = `${ref.agent}:${ref.sessionId}#${ref.messageIndex}`;
      if (!bucket.has(refKey)) {
        seenTurns.add(turnKey);
        bucket.set(refKey, ref);
      }
    };

    // 1. Scan strictly eligible messages (`human_direct` and `human_edited_suggestion`)
    const eligibleMessages: StoredMessage[] = messages.filter((m) =>
      isEligibleForPreferenceLearning(m.provenance),
    );

    for (const msg of eligibleMessages) {
      for (const tpl of SIGNAL_TEMPLATES) {
        if (tpl.textPattern.test(msg.text)) {
          addEvidence(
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
      for (const tpl of SIGNAL_TEMPLATES) {
        const insightMatch =
          Boolean(tpl.editInsightPrefix && cal.editInsight?.startsWith(tpl.editInsightPrefix));
        if (insightMatch) {
          addEvidence(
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
    }

    const promotedRules: SoulMutationResult[] = [];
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

    return {
      candidatesScanned: eligibleMessages.length + calibrations.length,
      patternsMatched,
      promotedRules,
      skippedBelowThreshold,
    };
  }
}
