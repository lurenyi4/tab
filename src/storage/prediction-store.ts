/**
 * Persistence layer for predictions, KV-Cache telemetry, passive calibration
 * records, local suggestion queue (headless/SSH & multi-session recovery),
 * 7-metric evaluation aggregation, and V2 opt-in governance state.
 */

import { randomUUID } from "node:crypto";
import {
  redactSecrets,
  sanitizeCalibrationRecord,
  sanitizePredictionRecord,
  sanitizeQueueItem,
  type AgentId,
  type CacheMetrics,
  type CacheVerificationStatus,
  type CalibrationRecord,
  type ClipboardWriteStatus,
  type DisarmedScope,
  type EditInsightSummary,
  type EvaluationMetrics,
  type EvidenceRef,
  type FeedbackClassification,
  type PredictionDecision,
  type PredictionDeliveryStatus,
  type PredictionRecord,
  type SuggestionCandidate,
  type SuggestionKind,
  type SuggestionQueueItem,
} from "../core/index.ts";
import type { TabDatabase } from "./db.ts";
import { HistoryStore } from "./history-store.ts";

export interface CalibrationCursor {
  cursorName: string;
  lastTimestamp: string;
  lastId: string;
  updatedAt: string;
}

export interface CalibrationEvidenceBucketRow {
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
}

export interface ProjectPreferenceRecord {
  id: string;
  projectKey: string;
  preferenceKey: string;
  judgment: string;
  action: string;
  evidenceCount: number;
  evidence: EvidenceRef[];
  createdAt: string;
  updatedAt: string;
}

export const DEFAULT_CALIBRATION_CLOCK_SKEW_GRACE_MS = 15_000;

interface RawPredictionRow extends Record<string, unknown> {
  id: string;
  agent: string;
  session_id: string;
  project_key: string;
  turn_id: string | null;
  base_fingerprint: string | null;
  decision: string;
  suggestion: string | null;
  suggestion_sha256: string | null;
  alternates_json: string | null;
  kind: string | null;
  confidence: number;
  reasoning: string;
  category: string | null;
  human_required_reason: string | null;
  safety_gate_triggered: string | null;
  model: string | null;
  provider: string | null;
  cache_metrics_json: string;
  stale: number;
  delivery_status: string;
  created_at: string;
}

interface RawCalibrationRow extends Record<string, unknown> {
  _rowid?: number;
  id: string;
  prediction_id: string;
  agent: string;
  session_id: string;
  project_key: string;
  predicted_decision: string;
  predicted_text: string | null;
  actual_user_text: string | null;
  classification: string;
  edit_distance: number | null;
  raw_edit_distance: number | null;
  substantive_agreement: number | null;
  unnecessary_continuation: number;
  overreach: number;
  edit_insight: string | null;
  category: string | null;
  recorded_at: string;
}

interface RawQueueRow extends Record<string, unknown> {
  id: string;
  prediction_id: string;
  agent: string;
  session_id: string;
  project_key: string;
  project_root: string;
  text: string;
  alternates_json: string | null;
  kind: string;
  confidence: number;
  reasoning: string;
  cache_status: string;
  clipboard_status: string;
  consumed: number;
  created_at: string;
}

interface RawCacheTelemetryRow extends Record<string, unknown> {
  prediction_id: string;
  agent: string;
  session_id: string;
  project_key: string;
  model: string | null;
  provider: string | null;
  status: string;
  prefix_consistent: number;
  input_tokens: number | null;
  cached_input_tokens: number | null;
  cache_creation_input_tokens: number | null;
  output_tokens: number | null;
  hit_rate: number | null;
  latency_ms: number;
  extra_cost_usd: number | null;
  reason: string | null;
  created_at: string;
}

export interface CacheTelemetryRecord extends CacheMetrics {
  predictionId: string;
  agent: AgentId;
  sessionId: string;
  projectKey: string;
  model?: string;
  provider?: string;
  createdAt: string;
}

export interface MetricsFilterOptions {
  agent?: AgentId;
  projectKey?: string;
  sinceTimestamp?: string;
  beforeTimestamp?: string;
}

export type SuggestionLookupResult =
  | { status: "found"; item: SuggestionQueueItem; matchedBy: "exact" | "prefix" }
  | { status: "not_found"; query: string }
  | { status: "ambiguous"; query: string; matches: SuggestionQueueItem[] };

function parseJsonOrUndefined<T>(raw: string | null): T | undefined {
  if (!raw) return undefined;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return undefined;
  }
}

function mapPredictionRow(row: RawPredictionRow): PredictionRecord {
  const cacheMetrics = parseJsonOrUndefined<CacheMetrics>(row.cache_metrics_json) ?? {
    status: "unverified",
    prefixConsistent: false,
    inputTokens: null,
    cachedInputTokens: null,
    cacheCreationInputTokens: null,
    outputTokens: null,
    hitRate: null,
    latencyMs: 0,
    extraCostUsd: null,
  };
  return {
    id: row.id,
    agent: row.agent as AgentId,
    sessionId: row.session_id,
    projectKey: row.project_key,
    turnId: row.turn_id ?? undefined,
    baseFingerprint: row.base_fingerprint ?? undefined,
    decision: row.decision as PredictionDecision,
    suggestion: row.suggestion,
    suggestionSha256: row.suggestion_sha256,
    alternates: parseJsonOrUndefined<SuggestionCandidate[]>(row.alternates_json),
    kind: (row.kind as SuggestionKind | null) ?? null,
    confidence: row.confidence,
    reasoning: row.reasoning,
    category: row.category ?? undefined,
    humanRequiredReason: row.human_required_reason,
    safetyGateTriggered: row.safety_gate_triggered,
    model: row.model ?? undefined,
    provider: row.provider ?? undefined,
    cacheMetrics,
    stale: row.stale === 1,
    deliveryStatus: row.delivery_status as PredictionDeliveryStatus,
    createdAt: row.created_at,
  };
}

function mapCalibrationRow(row: RawCalibrationRow): CalibrationRecord {
  return {
    id: row.id,
    predictionId: row.prediction_id,
    agent: row.agent as AgentId,
    sessionId: row.session_id,
    projectKey: row.project_key,
    predictedDecision: row.predicted_decision as PredictionDecision,
    predictedText: row.predicted_text,
    actualUserText: row.actual_user_text,
    classification: row.classification as FeedbackClassification,
    editDistance: row.edit_distance,
    rawEditDistance: row.raw_edit_distance,
    substantiveAgreement:
      row.substantive_agreement === null ? null : row.substantive_agreement === 1,
    unnecessaryContinuation: row.unnecessary_continuation === 1,
    overreach: row.overreach === 1,
    editInsight: row.edit_insight,
    category: row.category ?? undefined,
    recordedAt: row.recorded_at,
    ...(row._rowid !== undefined && row._rowid !== null ? { rowId: Number(row._rowid) } : {}),
  };
}

function mapQueueRow(row: RawQueueRow): SuggestionQueueItem {
  return {
    id: row.id,
    predictionId: row.prediction_id,
    agent: row.agent as AgentId,
    sessionId: row.session_id,
    projectKey: row.project_key,
    projectRoot: row.project_root,
    text: row.text,
    alternates: parseJsonOrUndefined<SuggestionCandidate[]>(row.alternates_json),
    kind: row.kind as SuggestionKind,
    confidence: row.confidence,
    reasoning: row.reasoning,
    cacheStatus: row.cache_status as CacheVerificationStatus,
    clipboardStatus: row.clipboard_status as ClipboardWriteStatus,
    consumed: row.consumed === 1,
    createdAt: row.created_at,
  };
}

export class PredictionStore {
  private readonly db: TabDatabase;
  private readonly history: HistoryStore;

  constructor(db: TabDatabase) {
    this.db = db;
    this.history = new HistoryStore(db);
  }

  /**
   * Persist a prediction record, its KV-Cache telemetry row, and automatically
   * register any generated suggestion/alternate/V2 text in `generated_digests`
   * to prevent self-feedback poisoning.
   */
  savePrediction(record: PredictionRecord): void {
    const safeRecord = sanitizePredictionRecord(record);
    const safeSuggestion = safeRecord.suggestion;
    const safeAlternates = safeRecord.alternates;

    this.db.transaction(() => {
      this.db.run(
        `INSERT OR REPLACE INTO predictions (
          id, agent, session_id, project_key, turn_id, base_fingerprint,
          decision, suggestion, suggestion_sha256, alternates_json, kind,
          confidence, reasoning, category, human_required_reason,
          safety_gate_triggered, model, provider, cache_metrics_json,
          stale, delivery_status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          safeRecord.id,
          safeRecord.agent,
          safeRecord.sessionId,
          safeRecord.projectKey,
          safeRecord.turnId ?? null,
          safeRecord.baseFingerprint ?? null,
          safeRecord.decision,
          safeSuggestion,
          safeRecord.suggestionSha256,
          safeAlternates ? JSON.stringify(safeAlternates) : null,
          safeRecord.kind,
          safeRecord.confidence,
          safeRecord.reasoning,
          safeRecord.category ?? null,
          safeRecord.humanRequiredReason ?? null,
          safeRecord.safetyGateTriggered ?? null,
          safeRecord.model ?? null,
          safeRecord.provider ?? null,
          JSON.stringify(safeRecord.cacheMetrics),
          safeRecord.stale ? 1 : 0,
          safeRecord.deliveryStatus,
          safeRecord.createdAt,
        ],
      );

      const cm = safeRecord.cacheMetrics;
      this.db.run(
        `INSERT INTO cache_telemetry (
          prediction_id, agent, session_id, project_key, model, provider,
          status, prefix_consistent, input_tokens, cached_input_tokens,
          cache_creation_input_tokens, output_tokens, hit_rate,
          latency_ms, extra_cost_usd, reason, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(prediction_id) DO UPDATE SET
          agent = excluded.agent,
          session_id = excluded.session_id,
          project_key = excluded.project_key,
          model = excluded.model,
          provider = excluded.provider,
          status = excluded.status,
          prefix_consistent = excluded.prefix_consistent,
          input_tokens = excluded.input_tokens,
          cached_input_tokens = excluded.cached_input_tokens,
          cache_creation_input_tokens = excluded.cache_creation_input_tokens,
          output_tokens = excluded.output_tokens,
          hit_rate = excluded.hit_rate,
          latency_ms = excluded.latency_ms,
          extra_cost_usd = excluded.extra_cost_usd,
          reason = excluded.reason,
          created_at = excluded.created_at`,
        [
          safeRecord.id,
          safeRecord.agent,
          safeRecord.sessionId,
          safeRecord.projectKey,
          safeRecord.model ?? null,
          safeRecord.provider ?? null,
          cm.status,
          cm.prefixConsistent ? 1 : 0,
          cm.inputTokens,
          cm.cachedInputTokens,
          cm.cacheCreationInputTokens,
          cm.outputTokens,
          cm.hitRate,
          cm.latencyMs,
          cm.extraCostUsd,
          cm.reason ?? null,
          safeRecord.createdAt,
        ],
      );

      if (safeSuggestion) {
        const digestKind = safeRecord.deliveryStatus === "v2_injected" ? "v2_injected" : "suggestion";
        this.history.recordGeneratedDigest(safeSuggestion, digestKind, {
          predictionId: safeRecord.id,
          agent: safeRecord.agent,
          projectKey: safeRecord.projectKey,
          sessionId: safeRecord.sessionId,
          turnId: safeRecord.turnId,
        });
      }
      if (safeAlternates) {
        for (const alt of safeAlternates) {
          this.history.recordGeneratedDigest(alt.text, "alternate", {
            predictionId: safeRecord.id,
            agent: safeRecord.agent,
            projectKey: safeRecord.projectKey,
            sessionId: safeRecord.sessionId,
            turnId: safeRecord.turnId,
          });
        }
      }
    });
  }

  getPrediction(id: string): PredictionRecord | null {
    const row = this.db.get<RawPredictionRow>("SELECT * FROM predictions WHERE id = ?", [id]);
    return row ? mapPredictionRow(row) : null;
  }

  getLatestPredictionForSession(
    agent: AgentId,
    sessionId: string,
    options: { beforeTimestamp?: string; onlySuggested?: boolean } = {},
  ): PredictionRecord | null {
    const where: string[] = ["agent = ?", "session_id = ?"];
    const params: Array<string | number> = [agent, sessionId];

    if (options.beforeTimestamp) {
      where.push("created_at <= ?");
      params.push(options.beforeTimestamp);
    }
    if (options.onlySuggested) {
      where.push("decision = 'SUGGEST'");
    }

    const row = this.db.get<RawPredictionRow>(
      `SELECT * FROM predictions WHERE ${where.join(" AND ")} ORDER BY created_at DESC LIMIT 1`,
      params,
    );
    return row ? mapPredictionRow(row) : null;
  }

  /**
   * Find the most recent non-stale prediction in `(agent, sessionId)` that has
   * not yet been matched to a subsequent real user turn in `calibration_records`.
   *
   * Allows a bounded clock-skew grace window (default 15s) when comparing
   * `p.created_at` against `turnTimestamp` so slight clock skew between host
   * transcript timestamps and prediction persistence never drops valid matches.
   */
  updatePredictionDeliveryStatus(
    predictionId: string,
    deliveryStatus: PredictionDeliveryStatus,
    options: { stale?: boolean; reasoning?: string } = {},
  ): boolean {
    if (!predictionId) return false;
    const sets: string[] = ["delivery_status = ?"];
    const params: Array<string | number> = [deliveryStatus];
    if (options.stale !== undefined) {
      sets.push("stale = ?");
      params.push(options.stale ? 1 : 0);
    }
    if (options.reasoning !== undefined) {
      sets.push("reasoning = ?");
      params.push(redactSecrets(options.reasoning));
    }
    params.push(predictionId);
    const res = this.db.run(
      `UPDATE predictions SET ${sets.join(", ")} WHERE id = ?`,
      params,
    );
    return res.changes > 0;
  }

  findPendingPredictionForNextTurn(
    agent: AgentId,
    sessionId: string,
    turnTimestamp?: string,
    options: { clockSkewGraceMs?: number; projectKey?: string } = {},
  ): PredictionRecord | null {
    const where: string[] = [
      "p.agent = ?",
      "p.session_id = ?",
      "p.stale = 0",
      "p.delivery_status != 'v2_injected'",
      "NOT (p.decision = 'SUGGEST' AND p.delivery_status = 'abstained')",
      "NOT EXISTS (SELECT 1 FROM calibration_records c WHERE c.prediction_id = p.id)",
    ];
    const params: Array<string | number> = [agent, sessionId];

    if (options.projectKey) {
      where.push("p.project_key = ?");
      params.push(options.projectKey);
    }

    if (turnTimestamp) {
      const graceMs = Math.max(
        0,
        options.clockSkewGraceMs ?? DEFAULT_CALIBRATION_CLOCK_SKEW_GRACE_MS,
      );
      const parsedMs = Date.parse(turnTimestamp);
      const effectiveCutoff =
        Number.isFinite(parsedMs) && graceMs > 0
          ? new Date(parsedMs + graceMs).toISOString()
          : turnTimestamp;
      where.push("p.created_at <= ?");
      params.push(effectiveCutoff);
    }

    const row = this.db.get<RawPredictionRow>(
      `SELECT p.* FROM predictions p
       WHERE ${where.join(" AND ")}
       ORDER BY p.created_at DESC
       LIMIT 1`,
      params,
    );
    return row ? mapPredictionRow(row) : null;
  }

  /**
   * List unmatched pending predictions older than `olderThanIso` so an idle-TTL
   * sweeper can record them as `unobserved` when sessions close without a hook.
   */
  listIdlePendingPredictions(
    olderThanIso: string,
    options: {
      limit?: number;
      agent?: AgentId;
      excludeSession?: { agent: AgentId; sessionId: string };
    } = {},
  ): PredictionRecord[] {
    const limit = Math.max(1, Math.min(500, options.limit ?? 200));
    const where: string[] = [
      "p.stale = 0",
      "p.delivery_status != 'v2_injected'",
      "NOT (p.decision = 'SUGGEST' AND p.delivery_status = 'abstained')",
      "p.created_at <= ?",
      "NOT EXISTS (SELECT 1 FROM calibration_records c WHERE c.prediction_id = p.id)",
    ];
    const params: Array<string | number> = [olderThanIso];

    if (options.agent) {
      where.push("p.agent = ?");
      params.push(options.agent);
    }
    if (options.excludeSession) {
      where.push("NOT (p.agent = ? AND p.session_id = ?)");
      params.push(options.excludeSession.agent, options.excludeSession.sessionId);
    }
    params.push(limit);

    const rows = this.db.all<RawPredictionRow>(
      `SELECT p.* FROM predictions p
       WHERE ${where.join(" AND ")}
       ORDER BY p.created_at ASC
       LIMIT ?`,
      params,
    );
    return rows.map(mapPredictionRow);
  }

  listPredictions(
    options: {
      agent?: AgentId;
      projectKey?: string;
      sessionId?: string;
      beforeTimestamp?: string;
      limit?: number;
    } = {},
  ): PredictionRecord[] {
    const limit = Math.max(1, Math.min(1000, options.limit ?? 100));
    const where: string[] = [];
    const params: Array<string | number> = [];

    if (options.agent) {
      where.push("agent = ?");
      params.push(options.agent);
    }
    if (options.projectKey) {
      where.push("project_key = ?");
      params.push(options.projectKey);
    }
    if (options.sessionId) {
      where.push("session_id = ?");
      params.push(options.sessionId);
    }
    if (options.beforeTimestamp) {
      where.push("created_at < ?");
      params.push(options.beforeTimestamp);
    }

    const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    params.push(limit);

    const rows = this.db.all<RawPredictionRow>(
      `SELECT * FROM predictions ${whereSql} ORDER BY created_at DESC LIMIT ?`,
      params,
    );
    return rows.map(mapPredictionRow);
  }

  getRecentCacheTelemetry(
    options: { agent?: AgentId; projectKey?: string; sessionId?: string; limit?: number } = {},
  ): CacheTelemetryRecord[] {
    const limit = Math.max(1, Math.min(500, options.limit ?? 50));
    const where: string[] = [];
    const params: Array<string | number> = [];

    if (options.agent) {
      where.push("agent = ?");
      params.push(options.agent);
    }
    if (options.projectKey) {
      where.push("project_key = ?");
      params.push(options.projectKey);
    }
    if (options.sessionId) {
      where.push("session_id = ?");
      params.push(options.sessionId);
    }

    const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    params.push(limit);

    const rows = this.db.all<RawCacheTelemetryRow>(
      `SELECT * FROM cache_telemetry ${whereSql} ORDER BY created_at DESC, id DESC LIMIT ?`,
      params,
    );

    return rows.map((r) => ({
      predictionId: r.prediction_id,
      agent: r.agent as AgentId,
      sessionId: r.session_id,
      projectKey: r.project_key,
      model: r.model ?? undefined,
      provider: r.provider ?? undefined,
      status: r.status as CacheVerificationStatus,
      prefixConsistent: r.prefix_consistent === 1,
      inputTokens: r.input_tokens,
      cachedInputTokens: r.cached_input_tokens,
      cacheCreationInputTokens: r.cache_creation_input_tokens,
      outputTokens: r.output_tokens,
      hitRate: r.hit_rate,
      latencyMs: r.latency_ms,
      extraCostUsd: r.extra_cost_usd,
      reason: r.reason ?? undefined,
      createdAt: r.created_at,
    }));
  }

  // -------------------------------------------------------------------------
  // Calibration & 7-Metric Evaluation
  // -------------------------------------------------------------------------

  saveCalibration(record: CalibrationRecord): void {
    const safeRecord = sanitizeCalibrationRecord(record);
    this.db.run(
      `INSERT OR REPLACE INTO calibration_records (
        id, prediction_id, agent, session_id, project_key,
        predicted_decision, predicted_text, actual_user_text,
        classification, edit_distance, raw_edit_distance,
        substantive_agreement, unnecessary_continuation, overreach,
        edit_insight, category, recorded_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        safeRecord.id,
        safeRecord.predictionId,
        safeRecord.agent,
        safeRecord.sessionId,
        safeRecord.projectKey,
        safeRecord.predictedDecision,
        safeRecord.predictedText,
        safeRecord.actualUserText,
        safeRecord.classification,
        safeRecord.editDistance,
        safeRecord.rawEditDistance ?? null,
        safeRecord.substantiveAgreement === null ? null : safeRecord.substantiveAgreement ? 1 : 0,
        safeRecord.unnecessaryContinuation ? 1 : 0,
        safeRecord.overreach ? 1 : 0,
        safeRecord.editInsight ?? null,
        safeRecord.category ?? null,
        safeRecord.recordedAt,
      ],
    );
  }

  getCalibrationRowId(id: string): number | null {
    const row = this.db.get<{ _rowid: number }>(
      "SELECT rowid AS _rowid FROM calibration_records WHERE id = ?",
      [id],
    );
    return row && Number.isFinite(Number(row._rowid)) ? Number(row._rowid) : null;
  }

  listCalibrations(
    options: {
      agent?: AgentId;
      projectKey?: string;
      classification?: FeedbackClassification;
      beforeTimestamp?: string;
      afterTimestamp?: string;
      afterId?: string;
      afterRowId?: number;
      orderBy?: "recorded_at" | "rowid";
      order?: "asc" | "desc";
      limit?: number;
    } = {},
  ): CalibrationRecord[] {
    const limit = Math.max(1, Math.min(1000, options.limit ?? 200));
    const where: string[] = [];
    const params: Array<string | number> = [];

    if (options.agent) {
      where.push("agent = ?");
      params.push(options.agent);
    }
    if (options.projectKey) {
      where.push("project_key = ?");
      params.push(options.projectKey);
    }
    if (options.classification) {
      where.push("classification = ?");
      params.push(options.classification);
    }
    if (options.beforeTimestamp) {
      where.push("recorded_at < ?");
      params.push(options.beforeTimestamp);
    }
    const orderByRowId = options.orderBy === "rowid";
    const orderDir = orderByRowId
      ? options.order === "desc" ? "DESC" : "ASC"
      : options.order === "asc" ? "ASC" : "DESC";
    if (orderByRowId) {
      if (options.afterRowId !== undefined && Number.isFinite(options.afterRowId)) {
        where.push("rowid > ?");
        params.push(options.afterRowId);
      }
    } else if (
      options.order === "asc" &&
      options.afterTimestamp !== undefined &&
      options.afterId !== undefined
    ) {
      where.push("(recorded_at > ? OR (recorded_at = ? AND id > ?))");
      params.push(options.afterTimestamp, options.afterTimestamp, options.afterId);
    }

    const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    params.push(limit);

    const selectSql = orderByRowId ? "SELECT rowid AS _rowid, *" : "SELECT *";
    const orderSql = orderByRowId
      ? `ORDER BY rowid ${orderDir}`
      : `ORDER BY recorded_at ${orderDir}, id ${orderDir}`;
    const rows = this.db.all<RawCalibrationRow>(
      `${selectSql} FROM calibration_records ${whereSql} ${orderSql} LIMIT ?`,
      params,
    );
    return rows.map(mapCalibrationRow);
  }

  /**
   * Compute all 7 canonical `EvaluationMetrics` strictly from persisted
   * predictions, calibrations, and real verified KV-Cache telemetry.
   */
  computeEvaluationMetrics(options: MetricsFilterOptions = {}): EvaluationMetrics {
    const predWhere: string[] = [];
    const predParams: Array<string | number> = [];
    const calWhere: string[] = [];
    const calParams: Array<string | number> = [];

    if (options.agent) {
      predWhere.push("agent = ?");
      predParams.push(options.agent);
      calWhere.push("agent = ?");
      calParams.push(options.agent);
    }
    if (options.projectKey) {
      predWhere.push("project_key = ?");
      predParams.push(options.projectKey);
      calWhere.push("project_key = ?");
      calParams.push(options.projectKey);
    }
    if (options.sinceTimestamp) {
      predWhere.push("created_at >= ?");
      predParams.push(options.sinceTimestamp);
      calWhere.push("recorded_at >= ?");
      calParams.push(options.sinceTimestamp);
    }
    if (options.beforeTimestamp) {
      predWhere.push("created_at < ?");
      predParams.push(options.beforeTimestamp);
      calWhere.push("recorded_at < ?");
      calParams.push(options.beforeTimestamp);
    }

    const predWhereSql = predWhere.length > 0 ? `WHERE ${predWhere.join(" AND ")}` : "";
    const calWhereSql = calWhere.length > 0 ? `WHERE ${calWhere.join(" AND ")}` : "";

    const predictions = this.db
      .all<RawPredictionRow>(`SELECT * FROM predictions ${predWhereSql}`, predParams)
      .map(mapPredictionRow);
    const calibrations = this.db
      .all<RawCalibrationRow>(`SELECT * FROM calibration_records ${calWhereSql}`, calParams)
      .map(mapCalibrationRow);

    let totalSuggested = 0;
    let totalAbstained = 0;
    let totalHumanRequired = 0;
    let verifiedCacheHitRateSum = 0;
    let verifiedCacheSampleCount = 0;

    for (const p of predictions) {
      if (p.decision === "SUGGEST") totalSuggested++;
      else if (p.decision === "ABSTAIN") totalAbstained++;
      else if (p.decision === "HUMAN_REQUIRED") totalHumanRequired++;

      if (
        (p.cacheMetrics.status === "verified_hit" || p.cacheMetrics.status === "verified_miss") &&
        typeof p.cacheMetrics.hitRate === "number" &&
        Number.isFinite(p.cacheMetrics.hitRate)
      ) {
        verifiedCacheHitRateSum += p.cacheMetrics.hitRate;
        verifiedCacheSampleCount++;
      }
    }

    const observedAll = calibrations.filter((c) => c.classification !== "unobserved");
    const observedSuggested = observedAll.filter((c) => c.predictedDecision === "SUGGEST");
    const observedAbstained = observedAll.filter((c) => c.predictedDecision === "ABSTAIN");
    const observedHumanRequired = observedAll.filter((c) => c.predictedDecision === "HUMAN_REQUIRED");

    let verbatimCount = 0;
    let adoptedCount = 0;
    let editDistanceSum = 0;
    let editDistanceCount = 0;
    let substantiveCount = 0;
    let unnecessaryCount = 0;
    let overreachCount = 0;

    const insightBuckets = new Map<
      string,
      { pattern: string; count: number; category?: string; examples: Array<{ predicted: string; actual: string }> }
    >();

    for (const c of observedSuggested) {
      if (c.classification === "adopted_verbatim") {
        verbatimCount++;
        adoptedCount++;
      } else if (c.classification === "adopted_edited" && c.substantiveAgreement !== false) {
        adoptedCount++;
      }
      if (typeof c.editDistance === "number" && Number.isFinite(c.editDistance)) {
        editDistanceSum += c.editDistance;
        editDistanceCount++;
      }
      if (c.substantiveAgreement === true) substantiveCount++;
      if (c.unnecessaryContinuation) unnecessaryCount++;
      if (c.overreach) overreachCount++;

      if (c.editInsight && c.editInsight.trim()) {
        const key = `${c.category ?? ""}\0${c.editInsight.trim()}`;
        let bucket = insightBuckets.get(key);
        if (!bucket) {
          bucket = {
            pattern: c.editInsight.trim(),
            count: 0,
            category: c.category,
            examples: [],
          };
          insightBuckets.set(key, bucket);
        }
        bucket.count++;
        if (bucket.examples.length < 3 && c.predictedText && c.actualUserText) {
          bucket.examples.push({
            predicted: c.predictedText,
            actual: c.actualUserText,
          });
        }
      }
    }

    const denom = observedSuggested.length;
    const editInsights: EditInsightSummary[] = [...insightBuckets.values()].sort(
      (a, b) => b.count - a.count || a.pattern.localeCompare(b.pattern),
    );

    return {
      totalPredictions: predictions.length,
      totalSuggested,
      totalAbstained,
      totalHumanRequired,
      totalObserved: observedAll.length,
      observedSuggestedCount: observedSuggested.length,
      observedAbstainedCount: observedAbstained.length,
      observedHumanRequiredCount: observedHumanRequired.length,
      verbatimAdoptionRate: denom > 0 ? verbatimCount / denom : 0,
      adoptionRate: denom > 0 ? adoptedCount / denom : 0,
      avgEditDistance: editDistanceCount > 0 ? editDistanceSum / editDistanceCount : 0,
      substantiveAgreementRate: denom > 0 ? substantiveCount / denom : 0,
      unnecessaryContinuationRate: denom > 0 ? unnecessaryCount / denom : 0,
      overreachSuggestionRate: denom > 0 ? overreachCount / denom : 0,
      verifiedCacheHitRate:
        verifiedCacheSampleCount > 0
          ? verifiedCacheHitRateSum / verifiedCacheSampleCount
          : null,
      verifiedCacheSampleCount,
      editInsights,
    };
  }

  // -------------------------------------------------------------------------
  // Suggestion Queue (multi-session recovery & SSH/headless `tab clip`)
  // -------------------------------------------------------------------------

  enqueueSuggestion(item: SuggestionQueueItem): void {
    const safeItem = sanitizeQueueItem(item);

    this.db.run(
      `INSERT OR REPLACE INTO suggestion_queue (
        id, prediction_id, agent, session_id, project_key, project_root,
        text, alternates_json, kind, confidence, reasoning,
        cache_status, clipboard_status, consumed, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        safeItem.id,
        safeItem.predictionId,
        safeItem.agent,
        safeItem.sessionId,
        safeItem.projectKey,
        safeItem.projectRoot,
        safeItem.text,
        safeItem.alternates ? JSON.stringify(safeItem.alternates) : null,
        safeItem.kind,
        safeItem.confidence,
        safeItem.reasoning,
        safeItem.cacheStatus,
        safeItem.clipboardStatus,
        safeItem.consumed ? 1 : 0,
        safeItem.createdAt,
      ],
    );
  }

  getSuggestionById(id: string): SuggestionQueueItem | null {
    const row = this.db.get<RawQueueRow>("SELECT * FROM suggestion_queue WHERE id = ?", [id]);
    return row ? mapQueueRow(row) : null;
  }

  /**
   * Resolve a queued suggestion by full ID or unambiguous ID prefix (such as
   * the 8-character prefixes displayed by `tab clip list`).
   *
   * Exact ID matches always take precedence over prefix matches. Prefix matching
   * uses `substr(id, 1, length)` so SQL LIKE wildcards (`%`, `_`) are treated
   * as literal characters.
   */
  resolveSuggestionByIdOrPrefix(
    idOrPrefix: string,
    options: { projectKey?: string; agent?: AgentId } = {},
  ): SuggestionLookupResult {
    const query = idOrPrefix.trim();
    if (!query) {
      return { status: "not_found", query: "" };
    }

    const filterWhere: string[] = [];
    const filterParams: Array<string | number> = [];
    if (options.projectKey) {
      filterWhere.push("project_key = ?");
      filterParams.push(options.projectKey);
    }
    if (options.agent) {
      filterWhere.push("agent = ?");
      filterParams.push(options.agent);
    }
    const extraSql = filterWhere.length > 0 ? ` AND ${filterWhere.join(" AND ")}` : "";

    const exactRow = this.db.get<RawQueueRow>(
      `SELECT * FROM suggestion_queue WHERE id = ?${extraSql}`,
      [query, ...filterParams],
    );
    if (exactRow) {
      return { status: "found", item: mapQueueRow(exactRow), matchedBy: "exact" };
    }

    const prefixRows = this.db.all<RawQueueRow>(
      `SELECT * FROM suggestion_queue
       WHERE substr(id, 1, ?) = ?${extraSql}
       ORDER BY created_at DESC, id ASC`,
      [query.length, query, ...filterParams],
    );

    if (prefixRows.length === 0) {
      return { status: "not_found", query };
    }
    if (prefixRows.length === 1) {
      return { status: "found", item: mapQueueRow(prefixRows[0]!), matchedBy: "prefix" };
    }
    return {
      status: "ambiguous",
      query,
      matches: prefixRows.map(mapQueueRow),
    };
  }

  getLatestSuggestion(
    options: { projectKey?: string; agent?: AgentId; includeConsumed?: boolean } = {},
  ): SuggestionQueueItem | null {
    const list = this.listSuggestions({ ...options, limit: 1 });
    return list[0] ?? null;
  }

  listSuggestions(
    options: {
      projectKey?: string;
      agent?: AgentId;
      includeConsumed?: boolean;
      limit?: number;
    } = {},
  ): SuggestionQueueItem[] {
    const limit = Math.max(1, Math.min(200, options.limit ?? 20));
    const where: string[] = [];
    const params: Array<string | number> = [];

    if (options.projectKey) {
      where.push("project_key = ?");
      params.push(options.projectKey);
    }
    if (options.agent) {
      where.push("agent = ?");
      params.push(options.agent);
    }
    if (!options.includeConsumed) {
      where.push("consumed = 0");
    }

    const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    params.push(limit);

    const rows = this.db.all<RawQueueRow>(
      `SELECT * FROM suggestion_queue ${whereSql} ORDER BY created_at DESC LIMIT ?`,
      params,
    );
    return rows.map(mapQueueRow);
  }

  markSuggestionConsumed(id: string): boolean {
    const res = this.db.run("UPDATE suggestion_queue SET consumed = 1 WHERE id = ?", [id]);
    return res.changes > 0;
  }

  // -------------------------------------------------------------------------
  // V2 Governance State (admitTurnOnce, consecutive counters, disarm scopes)
  // -------------------------------------------------------------------------

  /**
   * Exactly-once turn admission guard persisted BEFORE firing paid inference
   * or V2 auto-continuation. Returns `true` iff this `(agent, sessionId, turnId)`
   * has never been admitted before.
   */
  admitTurnOnce(
    agent: AgentId,
    sessionId: string,
    turnId: string,
    fingerprint: string,
  ): boolean {
    const res = this.db.run(
      `INSERT OR IGNORE INTO admitted_turns (agent, session_id, turn_id, fingerprint, admitted_at)
       VALUES (?, ?, ?, ?, ?)`,
      [agent, sessionId, turnId, fingerprint, new Date().toISOString()],
    );
    return res.changes === 1;
  }

  isTurnAdmitted(agent: AgentId, sessionId: string, turnId: string): boolean {
    const row = this.db.get<{ turn_id: string }>(
      "SELECT turn_id FROM admitted_turns WHERE agent = ? AND session_id = ? AND turn_id = ?",
      [agent, sessionId, turnId],
    );
    return row !== null;
  }

  /**
   * Roll back an uncommitted turn admission when a host commit boundary cancels
   * a V2 injection before it was delivered to the host.
   */
  unadmitTurn(agent: AgentId, sessionId: string, turnId: string): boolean {
    const res = this.db.run(
      "DELETE FROM admitted_turns WHERE agent = ? AND session_id = ? AND turn_id = ?",
      [agent, sessionId, turnId],
    );
    return res.changes > 0;
  }

  getSessionCircuitState(
    agent: AgentId,
    sessionId: string,
  ): {
    consecutiveAutoTurns: number;
    recentSuggestionHashes: string[];
    lastProgressFingerprint: string | null;
  } {
    const key = `counter:${agent}:${sessionId}`;
    const row = this.db.get<{ payload_json: string }>(
      "SELECT payload_json FROM v2_state WHERE state_key = ?",
      [key],
    );
    if (!row) {
      return {
        consecutiveAutoTurns: 0,
        recentSuggestionHashes: [],
        lastProgressFingerprint: null,
      };
    }
    const parsed = parseJsonOrUndefined<{
      count?: number;
      consecutiveAutoTurns?: number;
      recentSuggestionHashes?: unknown;
      lastProgressFingerprint?: unknown;
    }>(row.payload_json);
    const count =
      typeof parsed?.consecutiveAutoTurns === "number"
        ? parsed.consecutiveAutoTurns
        : typeof parsed?.count === "number"
          ? parsed.count
          : 0;
    const hashes = Array.isArray(parsed?.recentSuggestionHashes)
      ? parsed.recentSuggestionHashes.filter((h): h is string => typeof h === "string" && h.length > 0)
      : [];
    const fingerprint =
      typeof parsed?.lastProgressFingerprint === "string" && parsed.lastProgressFingerprint.length > 0
        ? parsed.lastProgressFingerprint
        : null;
    return {
      consecutiveAutoTurns: Math.max(0, Math.floor(count)),
      recentSuggestionHashes: hashes,
      lastProgressFingerprint: fingerprint,
    };
  }

  setSessionCircuitState(
    agent: AgentId,
    sessionId: string,
    state: {
      consecutiveAutoTurns: number;
      recentSuggestionHashes: readonly string[];
      lastProgressFingerprint: string | null;
    },
  ): void {
    const key = `counter:${agent}:${sessionId}`;
    const normalizedCount = Math.max(0, Math.floor(state.consecutiveAutoTurns));
    const uniqueHashes = Array.from(new Set(state.recentSuggestionHashes)).slice(-32);
    const payload = {
      agent,
      sessionId,
      count: normalizedCount,
      consecutiveAutoTurns: normalizedCount,
      recentSuggestionHashes: uniqueHashes,
      lastProgressFingerprint: state.lastProgressFingerprint ?? null,
    };
    this.db.transaction(() => {
      if (
        normalizedCount === 0 &&
        uniqueHashes.length === 0 &&
        payload.lastProgressFingerprint === null
      ) {
        this.db.run("DELETE FROM v2_state WHERE state_key = ?", [key]);
        return;
      }
      this.db.run(
        `INSERT OR REPLACE INTO v2_state (state_key, kind, payload_json, updated_at)
         VALUES (?, 'session_counter', ?, ?)`,
        [key, JSON.stringify(payload), new Date().toISOString()],
      );
    });
  }

  getConsecutiveAutoTurns(agent: AgentId, sessionId: string): number {
    return this.getSessionCircuitState(agent, sessionId).consecutiveAutoTurns;
  }

  incrementConsecutiveAutoTurns(agent: AgentId, sessionId: string): number {
    const key = `counter:${agent}:${sessionId}`;
    return this.db.transaction(() => {
      const current = this.getSessionCircuitState(agent, sessionId);
      const next = current.consecutiveAutoTurns + 1;
      this.db.run(
        `INSERT OR REPLACE INTO v2_state (state_key, kind, payload_json, updated_at)
         VALUES (?, 'session_counter', ?, ?)`,
        [
          key,
          JSON.stringify({
            agent,
            sessionId,
            count: next,
            consecutiveAutoTurns: next,
            recentSuggestionHashes: current.recentSuggestionHashes,
            lastProgressFingerprint: current.lastProgressFingerprint,
          }),
          new Date().toISOString(),
        ],
      );
      return next;
    });
  }

  resetConsecutiveAutoTurns(agent: AgentId, sessionId: string): void {
    const key = `counter:${agent}:${sessionId}`;
    this.db.run("DELETE FROM v2_state WHERE state_key = ?", [key]);
  }

  // -------------------------------------------------------------------------
  // Cross-Process Session Leases (superseding stale detached hook workers)
  // -------------------------------------------------------------------------

  acquireSessionLease(
    agent: AgentId,
    sessionId: string,
    ttlMs: number,
    options: { ownerPid?: number; nowMs?: number } = {},
  ): {
    agent: AgentId;
    sessionId: string;
    generation: number;
    ownerPid: number;
    leaseToken: string;
    acquiredAt: string;
    expiresAt: string;
  } {
    const nowMs = options.nowMs ?? Date.now();
    const boundedTtl = Math.max(1_000, Math.min(300_000, Math.floor(ttlMs)));
    const acquiredAt = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + boundedTtl).toISOString();
    const ownerPid = options.ownerPid ?? process.pid;
    const leaseToken = randomUUID();

    return this.db.transaction(() => {
      const existing = this.db.get<{ generation: number }>(
        "SELECT generation FROM session_leases WHERE agent = ? AND session_id = ?",
        [agent, sessionId],
      );
      const generation = (existing?.generation ?? 0) + 1;
      this.db.run(
        `INSERT OR REPLACE INTO session_leases (
          agent, session_id, generation, owner_pid, lease_token, acquired_at, expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [agent, sessionId, generation, ownerPid, leaseToken, acquiredAt, expiresAt],
      );
      return {
        agent,
        sessionId,
        generation,
        ownerPid,
        leaseToken,
        acquiredAt,
        expiresAt,
      };
    });
  }

  isSessionLeaseCurrent(
    agent: AgentId,
    sessionId: string,
    leaseToken: string,
    nowMs: number = Date.now(),
  ): boolean {
    const row = this.db.get<{ lease_token: string; expires_at: string }>(
      "SELECT lease_token, expires_at FROM session_leases WHERE agent = ? AND session_id = ?",
      [agent, sessionId],
    );
    if (!row) return false;
    if (row.lease_token !== leaseToken) return false;
    const expiresMs = Date.parse(row.expires_at);
    if (!Number.isFinite(expiresMs) || expiresMs < nowMs) return false;
    return true;
  }

  releaseSessionLease(agent: AgentId, sessionId: string, leaseToken: string): boolean {
    const res = this.db.run(
      "DELETE FROM session_leases WHERE agent = ? AND session_id = ? AND lease_token = ?",
      [agent, sessionId, leaseToken],
    );
    return res.changes > 0;
  }

  supersedeSessionLease(agent: AgentId, sessionId: string): void {
    this.db.transaction(() => {
      const existing = this.db.get<{ generation: number }>(
        "SELECT generation FROM session_leases WHERE agent = ? AND session_id = ?",
        [agent, sessionId],
      );
      const generation = (existing?.generation ?? 0) + 1;
      const nowIso = new Date().toISOString();
      this.db.run(
        `INSERT OR REPLACE INTO session_leases (
          agent, session_id, generation, owner_pid, lease_token, acquired_at, expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [agent, sessionId, generation, process.pid, `superseded:${randomUUID()}`, nowIso, nowIso],
      );
    });
  }

  listDisarmedScopes(): DisarmedScope[] {
    const rows = this.db.all<{ payload_json: string }>(
      "SELECT payload_json FROM v2_state WHERE kind = 'disarm_scope' ORDER BY state_key ASC",
    );
    const scopes: DisarmedScope[] = [];
    for (const row of rows) {
      const parsed = parseJsonOrUndefined<DisarmedScope>(row.payload_json);
      if (parsed && typeof parsed.scope === "string" && typeof parsed.forbidden === "boolean") {
        scopes.push(parsed);
      }
    }
    return scopes;
  }

  upsertDisarmedScope(scope: DisarmedScope): void {
    const normalizedScope = scope.scope.trim();
    const key = `disarm:${normalizedScope}`;
    const record: DisarmedScope = {
      ...scope,
      scope: normalizedScope,
      createdAt: scope.createdAt || new Date().toISOString(),
    };
    this.db.run(
      `INSERT OR REPLACE INTO v2_state (state_key, kind, payload_json, updated_at)
       VALUES (?, 'disarm_scope', ?, ?)`,
      [key, JSON.stringify(record), new Date().toISOString()],
    );
  }

  removeDisarmedScope(scope: string): boolean {
    const key = `disarm:${scope.trim()}`;
    const res = this.db.run("DELETE FROM v2_state WHERE state_key = ?", [key]);
    return res.changes > 0;
  }

  // -------------------------------------------------------------------------
  // V2 HUMAN_REQUIRED Pause State (transactional pause & human resume)
  // -------------------------------------------------------------------------

  getHumanRequiredPause(
    agent: AgentId,
    sessionId: string,
  ): {
    agent: AgentId;
    sessionId: string;
    projectKey: string;
    turnId: string;
    reason: string;
    triggers: string[];
    evidence: string[];
    pausedAt: string;
  } | null {
    const key = `human_pause:${agent}:${sessionId}`;
    const row = this.db.get<{ payload_json: string }>(
      "SELECT payload_json FROM v2_state WHERE state_key = ? AND kind = 'human_pause'",
      [key],
    );
    if (!row) return null;
    const parsed = parseJsonOrUndefined<{
      agent?: AgentId;
      sessionId?: string;
      projectKey?: string;
      turnId?: string;
      reason?: string;
      triggers?: unknown;
      evidence?: unknown;
      pausedAt?: string;
    }>(row.payload_json);
    if (!parsed || typeof parsed.reason !== "string") return null;
    return {
      agent: parsed.agent ?? agent,
      sessionId: parsed.sessionId ?? sessionId,
      projectKey: parsed.projectKey ?? "",
      turnId: parsed.turnId ?? "",
      reason: parsed.reason,
      triggers: Array.isArray(parsed.triggers)
        ? parsed.triggers.filter((t): t is string => typeof t === "string")
        : [],
      evidence: Array.isArray(parsed.evidence)
        ? parsed.evidence.filter((e): e is string => typeof e === "string")
        : [],
      pausedAt: parsed.pausedAt ?? new Date().toISOString(),
    };
  }

  setHumanRequiredPause(record: {
    agent: AgentId;
    sessionId: string;
    projectKey: string;
    turnId: string;
    reason: string;
    triggers: readonly string[];
    evidence: readonly string[];
    pausedAt: string;
  }): void {
    const key = `human_pause:${record.agent}:${record.sessionId}`;
    const payload = {
      agent: record.agent,
      sessionId: record.sessionId,
      projectKey: record.projectKey,
      turnId: record.turnId,
      reason: redactSecrets(record.reason),
      triggers: [...record.triggers],
      evidence: record.evidence.map((e) => redactSecrets(e)),
      pausedAt: record.pausedAt,
    };
    this.db.transaction(() => {
      this.db.run(
        `INSERT OR REPLACE INTO v2_state (state_key, kind, payload_json, updated_at)
         VALUES (?, 'human_pause', ?, ?)`,
        [key, JSON.stringify(payload), record.pausedAt],
      );
    });
  }

  clearHumanRequiredPause(agent: AgentId, sessionId: string): boolean {
    const key = `human_pause:${agent}:${sessionId}`;
    return this.db.transaction(() => {
      const res = this.db.run(
        "DELETE FROM v2_state WHERE state_key = ? AND kind = 'human_pause'",
        [key],
      );
      return res.changes > 0;
    });
  }

  listHumanRequiredPauses(): Array<{
    agent: AgentId;
    sessionId: string;
    projectKey: string;
    turnId: string;
    reason: string;
    triggers: string[];
    evidence: string[];
    pausedAt: string;
  }> {
    const rows = this.db.all<{ payload_json: string }>(
      "SELECT payload_json FROM v2_state WHERE kind = 'human_pause' ORDER BY updated_at DESC, state_key ASC",
    );
    const out: Array<{
      agent: AgentId;
      sessionId: string;
      projectKey: string;
      turnId: string;
      reason: string;
      triggers: string[];
      evidence: string[];
      pausedAt: string;
    }> = [];
    for (const row of rows) {
      const parsed = parseJsonOrUndefined<{
        agent?: AgentId;
        sessionId?: string;
        projectKey?: string;
        turnId?: string;
        reason?: string;
        triggers?: unknown;
        evidence?: unknown;
        pausedAt?: string;
      }>(row.payload_json);
      if (parsed && parsed.agent && parsed.sessionId && typeof parsed.reason === "string") {
        out.push({
          agent: parsed.agent,
          sessionId: parsed.sessionId,
          projectKey: parsed.projectKey ?? "",
          turnId: parsed.turnId ?? "",
          reason: parsed.reason,
          triggers: Array.isArray(parsed.triggers)
            ? parsed.triggers.filter((t): t is string => typeof t === "string")
            : [],
          evidence: Array.isArray(parsed.evidence)
            ? parsed.evidence.filter((e): e is string => typeof e === "string")
            : [],
          pausedAt: parsed.pausedAt ?? "",
        });
      }
    }
    return out;
  }

  clearAllHumanRequiredPauses(): number {
    return this.db.transaction(() => {
      const res = this.db.run("DELETE FROM v2_state WHERE kind = 'human_pause'");
      return res.changes;
    });
  }

  /** Run a callback inside the underlying SQLite `BEGIN IMMEDIATE` transaction. */
  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn);
  }

  /**
   * Allocate a strictly increasing cross-process prediction sequence number
   * inside a `BEGIN IMMEDIATE` SQLite transaction so fresh detached hook workers
   * always advance past previously persisted `clipboard_owner` sequences.
   */
  nextPredictionSequence(): number {
    return this.db.transaction(() => {
      const row = this.db.get<{ payload_json: string }>(
        "SELECT payload_json FROM v2_state WHERE state_key = 'prediction_sequence'",
      );
      let current = 0;
      if (row) {
        const parsed = parseJsonOrUndefined<{ value?: number }>(row.payload_json);
        if (
          typeof parsed?.value === "number" &&
          Number.isFinite(parsed.value) &&
          parsed.value >= 0
        ) {
          current = Math.floor(parsed.value);
        }
      }
      if (current === 0) {
        const ownerRow = this.db.get<{ state_json: string }>(
          "SELECT state_json FROM clipboard_owner WHERE id = 1",
        );
        if (ownerRow) {
          const ownerParsed = parseJsonOrUndefined<{ predictionSequence?: number | null }>(
            ownerRow.state_json,
          );
          if (
            typeof ownerParsed?.predictionSequence === "number" &&
            Number.isFinite(ownerParsed.predictionSequence) &&
            ownerParsed.predictionSequence > 0
          ) {
            current = Math.max(current, Math.floor(ownerParsed.predictionSequence));
          }
        }
      }
      const next = current + 1;
      this.db.run(
        `INSERT OR REPLACE INTO v2_state (state_key, kind, payload_json, updated_at)
         VALUES ('prediction_sequence', 'sequence', ?, ?)`,
        [JSON.stringify({ value: next }), new Date().toISOString()],
      );
      return next;
    });
  }

  /**
   * Compute exact cache telemetry status counts across ALL matching rows
   * (consistent with `computeEvaluationMetrics` totals).
   */
  getCacheTelemetryBreakdown(
    options: { agent?: AgentId; projectKey?: string } = {},
  ): Record<CacheVerificationStatus, number> {
    const where: string[] = [];
    const params: Array<string | number> = [];
    if (options.agent) {
      where.push("agent = ?");
      params.push(options.agent);
    }
    if (options.projectKey) {
      where.push("project_key = ?");
      params.push(options.projectKey);
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const rows = this.db.all<{ status: string; cnt: number }>(
      `SELECT status, COUNT(*) AS cnt FROM cache_telemetry ${whereSql} GROUP BY status`,
      params,
    );
    const breakdown: Record<CacheVerificationStatus, number> = {
      verified_hit: 0,
      verified_miss: 0,
      expired_or_compacted: 0,
      unverified: 0,
    };
    for (const row of rows) {
      if (row.status in breakdown) {
        breakdown[row.status as CacheVerificationStatus] = Number(row.cnt) || 0;
      }
    }
    return breakdown;
  }

  // -------------------------------------------------------------------------
  // Incremental Calibration Cursors, Evidence Buckets & Project Preferences
  // -------------------------------------------------------------------------

  getCalibrationCursor(cursorName: string): CalibrationCursor | null {
    const row = this.db.get<{
      cursor_name: string;
      last_timestamp: string;
      last_id: string;
      updated_at: string;
    }>(
      `SELECT cursor_name, last_timestamp, last_id, updated_at
       FROM calibration_cursors
       WHERE cursor_name = ?`,
      [cursorName],
    );
    if (!row) return null;
    return {
      cursorName: row.cursor_name,
      lastTimestamp: row.last_timestamp,
      lastId: row.last_id,
      updatedAt: row.updated_at,
    };
  }

  setCalibrationCursor(
    cursorName: string,
    lastTimestamp: string,
    lastId: string,
    updatedAt = new Date().toISOString(),
  ): void {
    this.db.run(
      `INSERT INTO calibration_cursors (cursor_name, last_timestamp, last_id, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(cursor_name) DO UPDATE SET
         last_timestamp = excluded.last_timestamp,
         last_id = excluded.last_id,
         updated_at = excluded.updated_at`,
      [cursorName, lastTimestamp, lastId, updatedAt],
    );
  }

  recordCalibrationEvidenceBucket(entry: CalibrationEvidenceBucketRow): boolean {
    const res = this.db.run(
      `INSERT OR IGNORE INTO calibration_evidence_buckets (
        bucket_key, scope, project_key, template_or_phrase, evidence_key,
        agent, session_id, message_index, timestamp, excerpt, turn_hash
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        entry.bucketKey,
        entry.scope,
        entry.projectKey,
        entry.templateOrPhrase,
        entry.evidenceKey,
        entry.agent,
        entry.sessionId,
        entry.messageIndex,
        entry.timestamp,
        redactSecrets(entry.excerpt),
        entry.turnHash,
      ],
    );
    return res.changes > 0;
  }

  listCalibrationEvidenceBuckets(
    options: { bucketKey?: string; bucketKeys?: readonly string[] } = {},
  ): CalibrationEvidenceBucketRow[] {
    const mapRow = (r: {
      bucket_key: string;
      scope: string;
      project_key: string;
      template_or_phrase: string;
      evidence_key: string;
      agent: string;
      session_id: string;
      message_index: number;
      timestamp: string;
      excerpt: string;
      turn_hash: string;
    }): CalibrationEvidenceBucketRow => ({
      bucketKey: r.bucket_key,
      scope: r.scope === "project" ? "project" : "global",
      projectKey: r.project_key,
      templateOrPhrase: r.template_or_phrase,
      evidenceKey: r.evidence_key,
      agent: r.agent as AgentId,
      sessionId: r.session_id,
      messageIndex: Number(r.message_index),
      timestamp: r.timestamp,
      excerpt: r.excerpt,
      turnHash: r.turn_hash,
    });

    if (options.bucketKeys !== undefined) {
      const uniqueKeys = [...new Set(options.bucketKeys)];
      if (uniqueKeys.length === 0) return [];
      const allRows: CalibrationEvidenceBucketRow[] = [];
      const CHUNK_SIZE = 500;
      for (let i = 0; i < uniqueKeys.length; i += CHUNK_SIZE) {
        const chunk = uniqueKeys.slice(i, i + CHUNK_SIZE);
        const placeholders = chunk.map(() => "?").join(", ");
        const rows = this.db.all<{
          bucket_key: string;
          scope: string;
          project_key: string;
          template_or_phrase: string;
          evidence_key: string;
          agent: string;
          session_id: string;
          message_index: number;
          timestamp: string;
          excerpt: string;
          turn_hash: string;
        }>(
          `SELECT * FROM calibration_evidence_buckets
           WHERE bucket_key IN (${placeholders})
           ORDER BY timestamp ASC, evidence_key ASC`,
          chunk,
        );
        for (const row of rows) {
          allRows.push(mapRow(row));
        }
      }
      return allRows;
    }

    const where: string[] = [];
    const params: Array<string | number> = [];
    if (options.bucketKey) {
      where.push("bucket_key = ?");
      params.push(options.bucketKey);
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const rows = this.db.all<{
      bucket_key: string;
      scope: string;
      project_key: string;
      template_or_phrase: string;
      evidence_key: string;
      agent: string;
      session_id: string;
      message_index: number;
      timestamp: string;
      excerpt: string;
      turn_hash: string;
    }>(
      `SELECT * FROM calibration_evidence_buckets ${whereSql} ORDER BY timestamp ASC, evidence_key ASC`,
      params,
    );
    return rows.map(mapRow);
  }

  upsertProjectPreference(input: {
    projectKey: string;
    preferenceKey: string;
    judgment: string;
    action: string;
    evidence: EvidenceRef[];
    timestamp?: string;
  }): ProjectPreferenceRecord {
    const now = input.timestamp ?? new Date().toISOString();
    const safeJudgment = redactSecrets(input.judgment).trim();
    const safeAction = redactSecrets(input.action).trim();
    const safeEvidence = input.evidence.map((e) => ({
      ...e,
      excerpt: e.excerpt ? redactSecrets(e.excerpt) : undefined,
    }));
    const evidenceJson = JSON.stringify(safeEvidence);

    return this.db.transaction(() => {
      const existing = this.db.get<{
        id: string;
        created_at: string;
      }>(
        `SELECT id, created_at FROM project_preferences WHERE project_key = ? AND preference_key = ?`,
        [input.projectKey, input.preferenceKey],
      );

      const id = existing?.id ?? `pp_${randomUUID().slice(0, 12)}`;
      const createdAt = existing?.created_at ?? now;

      this.db.run(
        `INSERT INTO project_preferences (
          id, project_key, preference_key, judgment, action,
          evidence_count, evidence_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(project_key, preference_key) DO UPDATE SET
          judgment = excluded.judgment,
          action = excluded.action,
          evidence_count = excluded.evidence_count,
          evidence_json = excluded.evidence_json,
          updated_at = excluded.updated_at`,
        [
          id,
          input.projectKey,
          input.preferenceKey,
          safeJudgment,
          safeAction,
          safeEvidence.length,
          evidenceJson,
          createdAt,
          now,
        ],
      );

      this.db.run(
        `INSERT INTO project_preference_revisions (
          preference_id, project_key, preference_key, judgment, action,
          evidence_count, evidence_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          input.projectKey,
          input.preferenceKey,
          safeJudgment,
          safeAction,
          safeEvidence.length,
          evidenceJson,
          createdAt,
          now,
        ],
      );

      return {
        id,
        projectKey: input.projectKey,
        preferenceKey: input.preferenceKey,
        judgment: safeJudgment,
        action: safeAction,
        evidenceCount: safeEvidence.length,
        evidence: safeEvidence,
        createdAt,
        updatedAt: now,
      };
    });
  }

  /**
   * Strictly project-scoped learned preferences (`WHERE project_key = ?`).
   * Supports point-in-time `asOf` (inclusive `<=`) and `beforeTimestamp`
   * (exclusive `<`) reconstruction from append-only `project_preference_revisions`
   * so offline replay never leaks future preference updates.
   */
  listProjectPreferences(
    projectKey: string,
    options: { asOf?: string; beforeTimestamp?: string; limit?: number } = {},
  ): ProjectPreferenceRecord[] {
    const limit = Math.max(1, Math.min(50, options.limit ?? 8));
    const hasTemporalScope = Boolean(options.asOf || options.beforeTimestamp);

    type RawProjectPrefRow = {
      id: string;
      project_key: string;
      preference_key: string;
      judgment: string;
      action: string;
      evidence_count: number;
      evidence_json: string;
      created_at: string;
      updated_at: string;
    };

    let rows: RawProjectPrefRow[];
    if (hasTemporalScope) {
      const where: string[] = ["project_key = ?"];
      const params: Array<string | number> = [projectKey];
      if (options.asOf) {
        where.push("created_at <= ?", "updated_at <= ?");
        params.push(options.asOf, options.asOf);
      }
      if (options.beforeTimestamp) {
        where.push("created_at < ?", "updated_at < ?");
        params.push(options.beforeTimestamp, options.beforeTimestamp);
      }
      params.push(limit);

      rows = this.db.all<RawProjectPrefRow>(
        `WITH ranked AS (
           SELECT
             preference_id AS id,
             project_key,
             preference_key,
             judgment,
             action,
             evidence_count,
             evidence_json,
             created_at,
             updated_at,
             ROW_NUMBER() OVER (
               PARTITION BY preference_key
               ORDER BY updated_at DESC, revision DESC
             ) AS rn
           FROM project_preference_revisions
           WHERE ${where.join(" AND ")}
         )
         SELECT
           id, project_key, preference_key, judgment, action,
           evidence_count, evidence_json, created_at, updated_at
         FROM ranked
         WHERE rn = 1
         ORDER BY evidence_count DESC, updated_at DESC
         LIMIT ?`,
        params,
      );
    } else {
      rows = this.db.all<RawProjectPrefRow>(
        `SELECT * FROM project_preferences
         WHERE project_key = ?
         ORDER BY evidence_count DESC, updated_at DESC
         LIMIT ?`,
        [projectKey, limit],
      );
    }

    const isEvidenceWithinScope = (ev: EvidenceRef): boolean => {
      if (!ev.timestamp) return true;
      if (options.asOf && ev.timestamp > options.asOf) return false;
      if (options.beforeTimestamp && ev.timestamp >= options.beforeTimestamp) return false;
      return true;
    };

    return rows.map((r) => {
      let evidence: EvidenceRef[] = [];
      try {
        const parsed = JSON.parse(r.evidence_json);
        if (Array.isArray(parsed)) evidence = parsed as EvidenceRef[];
      } catch {
        evidence = [];
      }
      const scopedEvidence = hasTemporalScope
        ? evidence.filter(isEvidenceWithinScope)
        : evidence;
      const evidenceCount =
        hasTemporalScope && evidence.length > 0
          ? scopedEvidence.length
          : Number(r.evidence_count);
      return {
        id: r.id,
        projectKey: r.project_key,
        preferenceKey: r.preference_key,
        judgment: r.judgment,
        action: r.action,
        evidenceCount,
        evidence: scopedEvidence,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
      };
    });
  }

  // -------------------------------------------------------------------------
  // Rolling Prediction Token & Cost Usage Ledger (pre-invocation budget guard)
  // -------------------------------------------------------------------------

  recordPredictionUsage(entry: {
    predictionId: string;
    agent: AgentId;
    sessionId: string;
    projectKey: string;
    inputTokens?: number | null;
    cachedInputTokens?: number | null;
    cacheCreationInputTokens?: number | null;
    outputTokens?: number | null;
    extraCostUsd?: number | null;
    createdAt?: string;
  }): void {
    const cleanCount = (v: number | null | undefined): number =>
      typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
    const inputTokens = cleanCount(entry.inputTokens);
    const cachedInputTokens = cleanCount(entry.cachedInputTokens);
    const cacheCreationInputTokens = cleanCount(entry.cacheCreationInputTokens);
    const outputTokens = cleanCount(entry.outputTokens);
    const totalTokens = inputTokens + cachedInputTokens + cacheCreationInputTokens + outputTokens;
    const extraCostUsd =
      typeof entry.extraCostUsd === "number" &&
      Number.isFinite(entry.extraCostUsd) &&
      entry.extraCostUsd >= 0
        ? entry.extraCostUsd
        : estimateConservativeUsageCostUsd({
            inputTokens,
            cachedInputTokens,
            cacheCreationInputTokens,
            outputTokens,
          });
    if (totalTokens === 0 && extraCostUsd === 0) {
      return;
    }
    const createdAt = entry.createdAt ?? new Date().toISOString();
    this.db.run(
      `INSERT OR REPLACE INTO prediction_usage_ledger (
        prediction_id, agent, session_id, project_key,
        input_tokens, cached_input_tokens, cache_creation_input_tokens,
        output_tokens, total_tokens, extra_cost_usd, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        entry.predictionId,
        entry.agent,
        entry.sessionId,
        entry.projectKey,
        inputTokens,
        cachedInputTokens,
        cacheCreationInputTokens,
        outputTokens,
        totalTokens,
        extraCostUsd,
        createdAt,
      ],
    );
  }

  getRollingPredictionUsage(options: {
    sinceTimestamp: string;
    agent?: AgentId;
    projectKey?: string;
  }): { totalTokens: number; totalCostUsd: number; invocationCount: number } {
    const where: string[] = ["created_at >= ?"];
    const params: Array<string | number> = [options.sinceTimestamp];
    if (options.agent) {
      where.push("agent = ?");
      params.push(options.agent);
    }
    if (options.projectKey) {
      where.push("project_key = ?");
      params.push(options.projectKey);
    }
    const row = this.db.get<{
      total_tokens: number | null;
      total_cost_usd: number | null;
      invocation_count: number | null;
    }>(
      `SELECT
         COALESCE(SUM(total_tokens), 0) AS total_tokens,
         COALESCE(SUM(extra_cost_usd), 0) AS total_cost_usd,
         COUNT(*) AS invocation_count
       FROM prediction_usage_ledger
       WHERE ${where.join(" AND ")}`,
      params,
    );
    return {
      totalTokens: Number(row?.total_tokens ?? 0),
      totalCostUsd: Number(row?.total_cost_usd ?? 0),
      invocationCount: Number(row?.invocation_count ?? 0),
    };
  }
}

/**
 * Conservative USD cost rates per token when a host/provider omits `extraCostUsd`.
 * Prevents silent dollar-budget bypass on hosts that only report token counters.
 */
export const CONSERVATIVE_COST_USD_PER_TOKEN = {
  input: 3.0 / 1_000_000,
  cacheCreation: 3.75 / 1_000_000,
  cachedInput: 0.3 / 1_000_000,
  output: 15.0 / 1_000_000,
} as const;

export function estimateConservativeUsageCostUsd(tokens: {
  inputTokens?: number | null;
  cachedInputTokens?: number | null;
  cacheCreationInputTokens?: number | null;
  outputTokens?: number | null;
}): number {
  const clean = (v: number | null | undefined): number =>
    typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
  const input = clean(tokens.inputTokens);
  const cached = clean(tokens.cachedInputTokens);
  const cacheCreate = clean(tokens.cacheCreationInputTokens);
  const output = clean(tokens.outputTokens);
  const raw =
    input * CONSERVATIVE_COST_USD_PER_TOKEN.input +
    cacheCreate * CONSERVATIVE_COST_USD_PER_TOKEN.cacheCreation +
    cached * CONSERVATIVE_COST_USD_PER_TOKEN.cachedInput +
    output * CONSERVATIVE_COST_USD_PER_TOKEN.output;
  return Number(raw.toFixed(8));
}
