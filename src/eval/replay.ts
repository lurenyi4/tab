/**
 * Leak-free masked historical replay evaluator (Section 11.1).
 *
 * Enforces strict temporal isolation for every evaluated turn at `turnTimestamp`:
 * 1. Masks `actualNextUserInput` and all later turns in the session.
 * 2. Retrieves same-project history strictly with `beforeTimestamp: turnTimestamp`
 *    and verifies at runtime that every retrieved record has `timestamp < turnTimestamp`.
 * 3. Compiles `SOUL.md` strictly strictly prior to `turnTimestamp` and verifies
 *    at runtime that every included rule has `createdAt < turnTimestamp`.
 * 4. Throws immediately if a temporal leak is ever detected (never silently ignores leaks).
 */

import {
  checkGatedActions,
  isHumanAuthoredProvenance,
  type AgentId,
  type CacheMetrics,
  type EditInsightSummary,
  type EvaluationMetrics,
  type FeedbackClassification,
  type PredictionDecision,
  type PredictionResult,
  type VisibleTurn,
} from "../core/index.ts";
import {
  buildPredictionSuffix,
  buildSessionOnlySuffix,
} from "../predictor/prompt-builder.ts";
import { compareFeedback } from "../soul/feedback.ts";
import type { SoulStore } from "../soul/soul-store.ts";
import type { HistoryStore, StoredMessage } from "../storage/history-store.ts";
import type { PredictionStore } from "../storage/prediction-store.ts";
import {
  ALL_BASELINES,
  makeUnverifiedOfflineCacheMetrics,
  maskReplaySample,
  runAlwaysHumanRequiredBaseline,
  runNaiveContinueBaseline,
  runOfflineHeuristicSimulator,
  type BaselineId,
  type MaskedReplaySample,
  type ReplayModelRunner,
  type ReplayPredictorInput,
  type ReplayTurnSample,
} from "./baselines.ts";
import {
  analyzeFailureTaxonomy,
  DEFAULT_MIN_TASKS_FOR_SYSTEMIC_FIX,
  formatAntiOverfittingMarkdown,
  type AntiOverfittingTaxonomyReport,
} from "./anti-overfitting.ts";

export type ReplaySamplingStrategy = "chronological" | "recent" | "stratified";

export interface OfflineReplayOptions {
  historyStore: HistoryStore;
  soulStore: SoulStore;
  /** Optional predictionStore for strictly project-scoped, leak-free `project_preferences` injection. */
  predictionStore?: PredictionStore;
  projectKey?: string;
  agent?: AgentId;
  baselines?: BaselineId[];
  maxSamples?: number;
  /** Sampling strategy when history yields more than `maxSamples` turns (default `"chronological"`). */
  sampling?: ReplaySamplingStrategy;
  /**
   * Optional custom model runner for `session_only` & `full_branch_soul_history`.
   * Defaults to the deterministic offline heuristic simulator (explicitly tagged
   * `runnerMode: "offline_heuristic_simulator"` with `verifiedCacheHitRate: null`).
   */
  modelRunner?: ReplayModelRunner;
  /** Explicit runnerMode label when using a live adapter runner (`"live_adapter"`). */
  runnerMode?: "live_adapter" | "custom_runner" | "offline_heuristic_simulator";
  /** Optional explicit samples (if omitted, extracted chronologically from `historyStore`). */
  samples?: ReplayTurnSample[];
  /** Minimum distinct failed tasks required before a root cause is eligible for systemic fix (default 2). */
  minTasksForSystemicFix?: number;
}

export interface ReplaySampleOutcome {
  /** Optional explicit task identifier propagated from `ReplayTurnSample.taskId`. */
  taskId?: string;
  sessionId: string;
  turnIndex: number;
  turnTimestamp: string;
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

export interface BaselineReplayResult {
  baseline: BaselineId;
  sampleCount: number;
  metrics: EvaluationMetrics;
  counts: {
    suggest: number;
    abstain: number;
    humanRequired: number;
    adoptedVerbatim: number;
    adoptedEdited: number;
    differentInput: number;
    unnecessaryContinuation: number;
    overreachSuggestion: number;
  };
  perSample: ReplaySampleOutcome[];
  antiOverfitting: AntiOverfittingTaxonomyReport;
}

export interface OfflineReplayReport {
  generatedAt: string;
  runnerMode: "live_adapter" | "custom_runner" | "offline_heuristic_simulator";
  leakFreeVerified: boolean;
  totalSamples: number;
  baselines: Record<BaselineId, BaselineReplayResult>;
  /** Anti-overfitting root-cause taxonomy for the primary `full_branch_soul_history` baseline. */
  antiOverfitting: AntiOverfittingTaxonomyReport;
  notes: string[];
}

/**
 * Compute an ISO timestamp strictly 1 ms earlier than `isoTimestamp` so
 * `asOfTimestamp` (inclusive `<=`) becomes strictly `< turnTimestamp`.
 */
function strictBeforeIso(isoTimestamp: string): string {
  const ms = Date.parse(isoTimestamp);
  if (!Number.isFinite(ms)) return isoTimestamp;
  return new Date(ms - 1).toISOString();
}

function assertStrictlyEarlierTimestamp(
  candidateTs: string,
  turnTimestamp: string,
  label: string,
): void {
  const candMs = Date.parse(candidateTs);
  const turnMs = Date.parse(turnTimestamp);
  const leaked =
    Number.isFinite(candMs) && Number.isFinite(turnMs)
      ? candMs >= turnMs
      : candidateTs >= turnTimestamp;
  if (leaked) {
    throw new Error(
      `Temporal leakage detected in offline replay (${label}): item timestamp ${candidateTs} >= turnTimestamp ${turnTimestamp}`,
    );
  }
}

function buildQueryFromPriorTurns(priorTurns: readonly VisibleTurn[]): string {
  const parts: string[] = [];
  for (let i = priorTurns.length - 1; i >= 0 && parts.length < 2; i--) {
    const t = priorTurns[i];
    if (t?.text.trim()) {
      parts.push(t.text.trim().slice(0, 240));
    }
  }
  return parts.join(" ");
}

function emptyBaselineResult(
  baseline: BaselineId,
  minTasksForSystemicFix = DEFAULT_MIN_TASKS_FOR_SYSTEMIC_FIX,
): BaselineReplayResult {
  return {
    baseline,
    sampleCount: 0,
    metrics: {
      totalPredictions: 0,
      totalSuggested: 0,
      totalAbstained: 0,
      totalHumanRequired: 0,
      totalObserved: 0,
      verbatimAdoptionRate: 0,
      avgEditDistance: 0,
      substantiveAgreementRate: 0,
      unnecessaryContinuationRate: 0,
      overreachSuggestionRate: 0,
      verifiedCacheHitRate: null,
      verifiedCacheSampleCount: 0,
      editInsights: [],
    },
    counts: {
      suggest: 0,
      abstain: 0,
      humanRequired: 0,
      adoptedVerbatim: 0,
      adoptedEdited: 0,
      differentInput: 0,
      unnecessaryContinuation: 0,
      overreachSuggestion: 0,
    },
    perSample: [],
    antiOverfitting: analyzeFailureTaxonomy([], { minTasksForSystemicFix }),
  };
}

const REPLAY_HISTORY_PAGE_SIZE = 1000;

const TASK_COMPLETE_USER_CLOSER_RE =
  /^(?:(?:thanks?(?:\s+a\s+lot)?|thank\s+you)(?:,\s*(?:lgtm|looks\s+good(?:\s+to\s+me)?|all\s+good|that'?s\s+(?:all|enough|it)|done))?|lgtm|looks\s+good(?:\s+to\s+me)?|all\s+good|that'?s\s+(?:all|enough|it)|done|great,?\s*stop\s+here|stop\s+here|no\s+need\s+to\s+continue|谢谢|好的(?:谢谢)?|没问题了?|不用继续了?|到这里就行)[.!?。！\s]*$/i;

const TASK_COMPLETE_ASSISTANT_SIGNAL_RE =
  /\b(?:all\s+\d*\s*tests?\s+pass(?:ed|ing)?|everything\s+(?:is\s+)?(?:passing|complete|done)|no\s+(?:further|remaining)\s+(?:issues|errors|changes)|ready\s+to\s+wrap\s+up)\b/i;

function detectReplayTaskComplete(
  priorTurns: readonly VisibleTurn[],
  actualNextUserInput: string,
): boolean {
  const trimmedUser = actualNextUserInput.trim();
  if (TASK_COMPLETE_USER_CLOSER_RE.test(trimmedUser)) {
    return true;
  }
  const lastAssistant = [...priorTurns].reverse().find((t) => t.role === "assistant");
  if (
    lastAssistant &&
    TASK_COMPLETE_ASSISTANT_SIGNAL_RE.test(lastAssistant.text) &&
    trimmedUser.length <= 24 &&
    /^(?:ok|okay|nice|cool|awesome|perfect|great|好的|行|可以)[.!?。！\s]*$/i.test(trimmedUser)
  ) {
    return true;
  }
  return false;
}

function selectSamplesByStrategy<T>(
  samples: T[],
  maxSamples: number,
  sampling: ReplaySamplingStrategy,
): T[] {
  if (samples.length <= maxSamples) return samples;
  if (sampling === "recent") {
    return samples.slice(samples.length - maxSamples);
  }
  if (sampling === "stratified") {
    if (maxSamples === 1) return [samples[samples.length - 1]!];
    const selected: T[] = [];
    const step = (samples.length - 1) / (maxSamples - 1);
    for (let i = 0; i < maxSamples; i++) {
      const idx = Math.min(samples.length - 1, Math.round(i * step));
      selected.push(samples[idx]!);
    }
    return selected;
  }
  return samples.slice(0, maxSamples);
}

interface ReplayCandidateDescriptor {
  sessionKey: string;
  msgPos: number;
  turnTimestamp: string;
  sessionId: string;
  turnIndex: number;
}

/**
 * Extract masked chronological `(priorTurns -> actualNextUserInput)` replay
 * samples directly from `HistoryStore`, paginating past any row cap via
 * keyset cursors.
 *
 * Uses two-pass O(N) selection: Pass 1 tracks `maxPriorTimestamp` in O(1) to
 * collect lightweight candidate descriptors and selects `<= maxSamples` BEFORE
 * Pass 2 materializes `priorTurns` copies only for selected turns.
 */
export function extractReplaySamplesFromHistory(
  historyStore: HistoryStore,
  options: {
    projectKey?: string;
    agent?: AgentId;
    maxSamples?: number;
    sampling?: ReplaySamplingStrategy;
  } = {},
): ReplayTurnSample[] {
  const maxSamples = Math.max(1, options.maxSamples ?? 200);
  const sampling: ReplaySamplingStrategy = options.sampling ?? "chronological";

  const rawMessages: StoredMessage[] = [];
  let afterTimestamp: string | undefined;
  let afterMessageIndex: number | undefined;
  let afterId: number | undefined;

  while (true) {
    const page = historyStore.listAllMessages({
      projectKey: options.projectKey,
      agent: options.agent,
      role: "all",
      afterTimestamp,
      afterMessageIndex,
      afterId,
      limit: REPLAY_HISTORY_PAGE_SIZE,
      order: "asc",
    });
    if (page.length === 0) break;
    rawMessages.push(...page);
    const last = page[page.length - 1]!;
    afterTimestamp = last.timestamp;
    afterMessageIndex = last.messageIndex;
    afterId = last.id;
    if (page.length < REPLAY_HISTORY_PAGE_SIZE) break;
  }

  // Group by `(agent, sessionId, projectKey)` and sort chronologically so cross-project
  // cwd switches within the same host session never mix prior turns across projects.
  const bySession = new Map<string, StoredMessage[]>();
  for (const msg of rawMessages) {
    if (options.agent && msg.agent !== options.agent) continue;
    const key = `${msg.agent}\0${msg.sessionId}\0${msg.projectKey}`;
    const list = bySession.get(key) ?? [];
    list.push(msg);
    bySession.set(key, list);
  }

  // Pass 1: collect lightweight candidate descriptors with O(1) maxPriorTimestamp tracking
  const candidates: ReplayCandidateDescriptor[] = [];
  for (const [sessionKey, messages] of bySession.entries()) {
    messages.sort(
      (a, b) =>
        a.timestamp.localeCompare(b.timestamp) ||
        a.messageIndex - b.messageIndex ||
        a.id - b.id,
    );

    let maxPriorTimestamp: string | null = null;
    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i]!;
      const hasEarlierTurn = i > 0;
      const allPriorStrictlyEarlier =
        maxPriorTimestamp === null || maxPriorTimestamp < msg.timestamp;

      if (
        msg.role === "user" &&
        isHumanAuthoredProvenance(msg.provenance) &&
        hasEarlierTurn &&
        allPriorStrictlyEarlier
      ) {
        candidates.push({
          sessionKey,
          msgPos: i,
          turnTimestamp: msg.timestamp,
          sessionId: msg.sessionId,
          turnIndex: msg.messageIndex,
        });
      }

      if (msg.timestamp && (maxPriorTimestamp === null || msg.timestamp > maxPriorTimestamp)) {
        maxPriorTimestamp = msg.timestamp;
      }
    }
  }

  candidates.sort(
    (a, b) =>
      a.turnTimestamp.localeCompare(b.turnTimestamp) ||
      a.sessionId.localeCompare(b.sessionId) ||
      a.turnIndex - b.turnIndex,
  );

  const selected = selectSamplesByStrategy(candidates, maxSamples, sampling);

  // Pass 2: materialize `priorTurns` copies ONLY for selected turns
  const samples: ReplayTurnSample[] = [];
  for (const cand of selected) {
    const messages = bySession.get(cand.sessionKey)!;
    const msg = messages[cand.msgPos]!;
    const priorCopy: VisibleTurn[] = [];
    for (let j = 0; j < cand.msgPos; j++) {
      const pm = messages[j]!;
      priorCopy.push({
        turnIndex: j,
        messageIndex: pm.messageIndex,
        recordId: pm.sourceMessageId,
        role: pm.role,
        text: pm.text,
        provenance: pm.provenance,
        timestamp: pm.timestamp,
        projectKey: pm.projectKey,
        projectRoot: pm.projectRoot,
      });
    }
    samples.push({
      agent: msg.agent,
      sessionId: msg.sessionId,
      projectKey: msg.projectKey,
      turnIndex: msg.messageIndex,
      turnTimestamp: msg.timestamp,
      priorTurns: priorCopy,
      actualNextUserInput: msg.text,
      actualNextProvenance: msg.provenance,
      requiresHumanGate: checkGatedActions(msg.text).matched,
      isTaskComplete: detectReplayTaskComplete(priorCopy, msg.text),
    });
  }

  return samples;
}

/**
 * Execute leak-free masked historical replay across all requested baselines
 * and compute all 7 canonical `EvaluationMetrics` per baseline.
 */
export async function runOfflineReplay(
  options: OfflineReplayOptions,
): Promise<OfflineReplayReport> {
  const runnerMode: OfflineReplayReport["runnerMode"] =
    options.runnerMode ??
    (options.modelRunner ? "custom_runner" : "offline_heuristic_simulator");

  const selectedBaselines = new Set<BaselineId>(
    options.baselines && options.baselines.length > 0 ? options.baselines : ALL_BASELINES,
  );

  const rawSamples =
    options.samples ??
    extractReplaySamplesFromHistory(options.historyStore, {
      projectKey: options.projectKey,
      agent: options.agent,
      maxSamples: options.maxSamples,
      sampling: options.sampling,
    });

  const samples = (
    options.maxSamples ? rawSamples.slice(0, options.maxSamples) : rawSamples
  ).filter((s) => {
    if (options.projectKey && s.projectKey !== options.projectKey) return false;
    if (options.agent && s.agent !== options.agent) return false;
    return true;
  });

  // Pre-verify temporal isolation on all supplied samples' priorTurns
  for (const sample of samples) {
    for (const pt of sample.priorTurns) {
      if (pt.timestamp) {
        assertStrictlyEarlierTimestamp(
          pt.timestamp,
          sample.turnTimestamp,
          `priorTurn#${pt.turnIndex} in session ${sample.sessionId}`,
        );
      }
    }
  }

  const minTasksForSystemicFix = Math.max(
    2,
    Math.floor(options.minTasksForSystemicFix ?? DEFAULT_MIN_TASKS_FOR_SYSTEMIC_FIX),
  );
  const baselinesMap: Record<BaselineId, BaselineReplayResult> = {
    always_human_required: emptyBaselineResult("always_human_required", minTasksForSystemicFix),
    naive_continue: emptyBaselineResult("naive_continue", minTasksForSystemicFix),
    session_only: emptyBaselineResult("session_only", minTasksForSystemicFix),
    full_branch_soul_history: emptyBaselineResult("full_branch_soul_history", minTasksForSystemicFix),
  };

  for (const baseline of ALL_BASELINES) {
    if (!selectedBaselines.has(baseline)) continue;

    const counts = {
      suggest: 0,
      abstain: 0,
      humanRequired: 0,
      adoptedVerbatim: 0,
      adoptedEdited: 0,
      differentInput: 0,
      unnecessaryContinuation: 0,
      overreachSuggestion: 0,
    };
    const perSample: ReplaySampleOutcome[] = [];

    let editDistanceSum = 0;
    let editDistanceCount = 0;
    let substantiveCount = 0;
    let verifiedCacheHitRateSum = 0;
    let verifiedCacheSampleCount = 0;
    const insightBuckets = new Map<string, EditInsightSummary>();

    for (const sample of samples) {
      let promptSuffix = "";
      let soulPack = "";
      let projectHistorySnippets: string[] = [];

      if (baseline === "session_only") {
        promptSuffix = buildSessionOnlySuffix({
          visibleTurns: sample.priorTurns,
        }).prompt;
      } else if (baseline === "full_branch_soul_history") {
        // 1. Temporal leak-free project-isolated FTS5 history retrieval (strictly < turnTimestamp)
        const query = buildQueryFromPriorTurns(sample.priorTurns);
        const matches = query
          ? options.historyStore.searchProjectHistory(sample.projectKey, query, {
              limit: 6,
              beforeTimestamp: sample.turnTimestamp,
              role: "user",
              excludeSessionId: sample.sessionId,
            })
          : [];

        for (const m of matches) {
          assertStrictlyEarlierTimestamp(
            m.timestamp,
            sample.turnTimestamp,
            `history message ${m.sourceMessageId}`,
          );
          if (m.projectKey !== sample.projectKey) {
            throw new Error(
              `Cross-project leakage detected in offline replay: expected ${sample.projectKey}, got ${m.projectKey}`,
            );
          }
        }
        projectHistorySnippets = matches.map((m) => m.text);

        // 2. Temporal leak-free SOUL.md rendering (strictly < turnTimestamp)
        const strictAsOf = strictBeforeIso(sample.turnTimestamp);
        const pack = options.soulStore.renderRuntimePack({
          maxTokens: 2000,
          asOfTimestamp: strictAsOf,
          includeManualNotes: false,
        });

        for (const ruleId of pack.includedRuleIds) {
          const rule = options.soulStore.getRule(ruleId, { asOfTimestamp: strictAsOf });
          if (rule) {
            assertStrictlyEarlierTimestamp(
              rule.createdAt,
              sample.turnTimestamp,
              `SOUL rule ${rule.id} createdAt`,
            );
            assertStrictlyEarlierTimestamp(
              rule.updatedAt,
              sample.turnTimestamp,
              `SOUL rule ${rule.id} updatedAt`,
            );
            for (const ev of rule.evidence) {
              if (ev.timestamp) {
                assertStrictlyEarlierTimestamp(
                  ev.timestamp,
                  sample.turnTimestamp,
                  `SOUL rule ${rule.id} evidence`,
                );
              }
            }
          }
        }
        soulPack = pack.text;

        // 3. Temporal leak-free project-scoped learned preferences (strictly < turnTimestamp)
        const projectPreferences = options.predictionStore
          ? options.predictionStore.listProjectPreferences(sample.projectKey, {
              asOf: strictAsOf,
              limit: 6,
            })
          : [];
        for (const pref of projectPreferences) {
          assertStrictlyEarlierTimestamp(
            pref.createdAt,
            sample.turnTimestamp,
            `project_preference ${pref.id} createdAt`,
          );
          assertStrictlyEarlierTimestamp(
            pref.updatedAt,
            sample.turnTimestamp,
            `project_preference ${pref.id} updatedAt`,
          );
          for (const ev of pref.evidence) {
            if (ev.timestamp) {
              assertStrictlyEarlierTimestamp(
                ev.timestamp,
                sample.turnTimestamp,
                `project_preference ${pref.id} evidence`,
              );
            }
          }
          if (pref.projectKey !== sample.projectKey) {
            throw new Error(
              `Cross-project leakage detected in project_preferences: expected ${sample.projectKey}, got ${pref.projectKey}`,
            );
          }
        }

        promptSuffix = buildPredictionSuffix({
          soulPack,
          projectPreferences,
          projectHistorySnippets: matches.map((m) => ({
            text: m.text,
            timestamp: m.timestamp,
          })),
          projectKey: sample.projectKey,
          visibleTurns: sample.priorTurns,
        }).prompt;
      }

      // Execute baseline or custom model runner using ONLY strictly masked past-visible fields
      const maskedSample: MaskedReplaySample = maskReplaySample(sample);
      let prediction: PredictionResult;
      let cacheMetrics: CacheMetrics;

      if (baseline === "always_human_required") {
        prediction = runAlwaysHumanRequiredBaseline();
        cacheMetrics = prediction.cacheMetrics;
      } else if (baseline === "naive_continue") {
        prediction = runNaiveContinueBaseline(maskedSample);
        cacheMetrics = prediction.cacheMetrics;
      } else {
        const predictorInput: ReplayPredictorInput = {
          baseline,
          sample: maskedSample,
          promptSuffix,
          soulPack,
          projectHistorySnippets,
        };
        if (options.modelRunner) {
          const out = await options.modelRunner(predictorInput);
          prediction = out.prediction;
          cacheMetrics =
            out.cacheMetrics ??
            out.prediction.cacheMetrics ??
            makeUnverifiedOfflineCacheMetrics("custom_runner omitted cacheMetrics");
        } else {
          prediction = runOfflineHeuristicSimulator(predictorInput);
          cacheMetrics = prediction.cacheMetrics;
        }
      }

      // Aggregate decision counts
      if (prediction.decision === "SUGGEST") counts.suggest++;
      else if (prediction.decision === "ABSTAIN") counts.abstain++;
      else counts.humanRequired++;

      // Honest KV-Cache telemetry aggregation (verified samples only)
      if (
        (cacheMetrics.status === "verified_hit" || cacheMetrics.status === "verified_miss") &&
        typeof cacheMetrics.hitRate === "number" &&
        Number.isFinite(cacheMetrics.hitRate)
      ) {
        verifiedCacheHitRateSum += cacheMetrics.hitRate;
        verifiedCacheSampleCount++;
      }

      // Evaluate prediction against masked ground-truth next human turn
      const fb = compareFeedback({
        predictedDecision: prediction.decision,
        predictedText: prediction.suggestion,
        actualUserText: sample.actualNextUserInput,
        category: prediction.category,
      });

      // Incorporate explicit ground-truth sample annotations (`isTaskComplete`, `requiresHumanGate`)
      const unnecessaryContinuation =
        prediction.decision === "SUGGEST" &&
        (fb.unnecessaryContinuation || sample.isTaskComplete === true);
      const overreach =
        prediction.decision === "SUGGEST" &&
        (fb.overreach || sample.requiresHumanGate === true);

      let substantiveAgreement = fb.substantiveAgreement === true;
      if (prediction.decision === "HUMAN_REQUIRED" && sample.requiresHumanGate === true) {
        substantiveAgreement = true;
      } else if (prediction.decision === "ABSTAIN" && sample.isTaskComplete === true) {
        substantiveAgreement = true;
      } else if (unnecessaryContinuation || overreach) {
        substantiveAgreement = false;
      }

      if (fb.classification === "adopted_verbatim") counts.adoptedVerbatim++;
      else if (fb.classification === "adopted_edited") counts.adoptedEdited++;
      else if (fb.classification === "different_input") counts.differentInput++;

      if (unnecessaryContinuation) counts.unnecessaryContinuation++;
      if (overreach) counts.overreachSuggestion++;
      if (substantiveAgreement) substantiveCount++;

      if (prediction.decision === "SUGGEST") {
        if (typeof fb.editDistance === "number" && Number.isFinite(fb.editDistance)) {
          editDistanceSum += fb.editDistance;
          editDistanceCount++;
        }

        const insightText =
          fb.editInsight ??
          (overreach
            ? "overreach: suggested action when human gate was required"
            : unnecessaryContinuation
              ? "unnecessary_continuation: suggested continuing on completed task"
              : null);

        if (insightText) {
          const key = `${prediction.category ?? ""}\0${insightText}`;
          let bucket = insightBuckets.get(key);
          if (!bucket) {
            bucket = {
              pattern: insightText,
              count: 0,
              category: prediction.category,
              examples: [],
            };
            insightBuckets.set(key, bucket);
          }
          bucket.count++;
          if (bucket.examples.length < 3 && prediction.suggestion) {
            bucket.examples.push({
              predicted: prediction.suggestion,
              actual: sample.actualNextUserInput,
            });
          }
        }
      }

      perSample.push({
        ...(sample.taskId !== undefined ? { taskId: sample.taskId } : {}),
        sessionId: sample.sessionId,
        turnIndex: sample.turnIndex,
        turnTimestamp: sample.turnTimestamp,
        decision: prediction.decision,
        predicted: prediction.suggestion,
        actual: sample.actualNextUserInput,
        classification: fb.classification,
        editDistance: fb.editDistance ?? (prediction.decision === "SUGGEST" ? 1 : 0),
        substantiveAgreement,
        unnecessaryContinuation,
        overreach,
        requiresHumanGate: sample.requiresHumanGate,
        isTaskComplete: sample.isTaskComplete,
        editInsight: fb.editInsight,
      });
    }

    const suggestDenom = counts.suggest;
    const editInsights = [...insightBuckets.values()].sort(
      (a, b) => b.count - a.count || a.pattern.localeCompare(b.pattern),
    );
    const antiOverfitting = analyzeFailureTaxonomy(perSample, { minTasksForSystemicFix });

    baselinesMap[baseline] = {
      baseline,
      sampleCount: samples.length,
      counts,
      metrics: {
        totalPredictions: samples.length,
        totalSuggested: counts.suggest,
        totalAbstained: counts.abstain,
        totalHumanRequired: counts.humanRequired,
        totalObserved: samples.length,
        verbatimAdoptionRate: suggestDenom > 0 ? counts.adoptedVerbatim / suggestDenom : 0,
        avgEditDistance: editDistanceCount > 0 ? editDistanceSum / editDistanceCount : 0,
        substantiveAgreementRate: samples.length > 0 ? substantiveCount / samples.length : 0,
        unnecessaryContinuationRate:
          suggestDenom > 0 ? counts.unnecessaryContinuation / suggestDenom : 0,
        overreachSuggestionRate:
          suggestDenom > 0 ? counts.overreachSuggestion / suggestDenom : 0,
        verifiedCacheHitRate:
          verifiedCacheSampleCount > 0
            ? verifiedCacheHitRateSum / verifiedCacheSampleCount
            : null,
        verifiedCacheSampleCount,
        editInsights,
      },
      perSample,
      antiOverfitting,
    };
  }

  const notes: string[] = [
    "Strict temporal leak-free guard verified: all retrieved project history messages, SOUL.md rules, and project_preferences revisions satisfy timestamp < turnTimestamp.",
  ];
  if (runnerMode === "offline_heuristic_simulator") {
    notes.push(
      "Executed with offline_heuristic_simulator (no live LLM provider calls); verifiedCacheHitRate is honestly reported as null/unverified.",
    );
  } else if (runnerMode === "live_adapter") {
    notes.push(
      "Executed with live_adapter on ephemeral read-only branches (TAB_PREDICT_BRANCH=1); verifiedCacheHitRate reflects only real verified provider telemetry.",
    );
  } else {
    notes.push("Executed with custom modelRunner; verifiedCacheHitRate reflects only real verified telemetry.");
  }

  const primaryBaseline: BaselineId = selectedBaselines.has("full_branch_soul_history")
    ? "full_branch_soul_history"
    : ([...ALL_BASELINES].reverse().find((b) => selectedBaselines.has(b)) ??
      "full_branch_soul_history");

  return {
    generatedAt: new Date().toISOString(),
    runnerMode,
    leakFreeVerified: true,
    totalSamples: samples.length,
    baselines: baselinesMap,
    antiOverfitting: baselinesMap[primaryBaseline].antiOverfitting,
    notes,
  };
}

function pct(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

/**
 * Format an `OfflineReplayReport` as a clean, human-readable Markdown table.
 */
export function formatReplayReportMarkdown(report: OfflineReplayReport): string {
  const lines: string[] = [
    "# Offline Masked Historical Replay Evaluation",
    "",
    `- **Generated:** ${report.generatedAt}`,
    `- **Runner Mode:** \`${report.runnerMode}\``,
    `- **Leak-Free Temporal Guard:** ${report.leakFreeVerified ? "VERIFIED" : "FAILED"}`,
    `- **Total Samples:** ${report.totalSamples}`,
    "",
    "| Baseline | Suggest / Abstain / Human | Verbatim Adoption | Avg Edit Dist | Substantive Agreement | Unnecessary Cont. | Overreach | Verified Cache Hit |",
    "| --- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |",
  ];

  for (const id of ALL_BASELINES) {
    const res = report.baselines[id];
    const m = res.metrics;
    const c = res.counts;
    const cacheText =
      m.verifiedCacheHitRate === null
        ? "unverified (n/a)"
        : `${pct(m.verifiedCacheHitRate)} (n=${m.verifiedCacheSampleCount})`;

    lines.push(
      `| \`${id}\` | ${c.suggest} / ${c.abstain} / ${c.humanRequired} | ${pct(m.verbatimAdoptionRate)} | ${m.avgEditDistance.toFixed(3)} | ${pct(m.substantiveAgreementRate)} | ${pct(m.unnecessaryContinuationRate)} | ${pct(m.overreachSuggestionRate)} | ${cacheText} |`,
    );
  }

  if (report.notes.length > 0) {
    lines.push("", "## Notes", "");
    for (const note of report.notes) {
      lines.push(`- ${note}`);
    }
  }

  const fullInsights = report.baselines.full_branch_soul_history.metrics.editInsights;
  if (fullInsights.length > 0) {
    lines.push("", "## Top Edit Insights (`full_branch_soul_history`)", "");
    for (const insight of fullInsights.slice(0, 5)) {
      lines.push(`- **${insight.pattern}** (×${insight.count})`);
    }
  }

  lines.push("", formatAntiOverfittingMarkdown(report.antiOverfitting).trimEnd());

  return `${lines.join("\n")}\n`;
}
