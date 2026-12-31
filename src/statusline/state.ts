/**
 * Fast, non-blocking statusline state persistence and read-only lookup.
 *
 * Writes a compact atomic JSON snapshot (`~/.tab/state/statusline.json`, 0600)
 * on prediction completion and manual clipboard copies so `tab statusline` can
 * read the active prediction, KV-Cache telemetry, and truthful clipboard state
 * in <5ms without acquiring SQLite write locks or mutating DB state.
 *
 * When `statusline.json` is absent or misses the queried session/project, falls
 * back to read-only SQLite queries ONLY if `tab.db` already exists on disk.
 */

import { existsSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import {
  redactSecrets,
  writeFileAtomic,
  type AgentId,
  type CacheMetrics,
  type CacheVerificationStatus,
  type ClipboardBackend,
  type ClipboardWriteStatus,
  type PredictionDecision,
  type PredictionDeliveryStatus,
  type SuggestionKind,
  type TabPaths,
} from "../core/index.ts";

export const STATUSLINE_STATE_VERSION = 1 as const;
const MAX_TRACKED_ENTRIES = 20;

export interface StatuslineCacheSnapshot {
  status: CacheVerificationStatus;
  hitRate: number | null;
  inputTokens: number | null;
  cachedInputTokens: number | null;
  cacheCreationInputTokens: number | null;
  outputTokens: number | null;
  latencyMs: number;
  prefixConsistent: boolean;
}

export interface StatuslineClipboardSnapshot {
  written: boolean;
  status: ClipboardWriteStatus;
  managerStatus?: string;
  backend?: ClipboardBackend;
  reason?: string;
  writtenAt?: string;
}

export interface StatuslinePredictionSnapshot {
  predictionId: string;
  agent: AgentId;
  sessionId: string;
  projectKey: string;
  projectRoot?: string;
  cwd?: string;
  decision: PredictionDecision;
  deliveryStatus: PredictionDeliveryStatus;
  suggestion: string | null;
  kind: SuggestionKind | null;
  confidence: number;
  model?: string;
  provider?: string;
  cacheMetrics: StatuslineCacheSnapshot;
  clipboard: StatuslineClipboardSnapshot;
  stale: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface StatuslineStateFile {
  version: typeof STATUSLINE_STATE_VERSION;
  updatedAt: string;
  latest: StatuslinePredictionSnapshot | null;
  bySession: Record<string, StatuslinePredictionSnapshot>;
  byProject: Record<string, StatuslinePredictionSnapshot>;
}

export interface StatuslineLookupQuery {
  sessionId?: string;
  projectKey?: string;
  agent?: AgentId;
  /**
   * When true and `sessionId` is provided, only return a snapshot matching that
   * exact session (do not cross-contaminate with another session's prediction).
   */
  strictSession?: boolean;
}

export interface StatuslineLookupResult {
  snapshot: StatuslinePredictionSnapshot | null;
  source: "state_file" | "sqlite_readonly" | "none";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function pruneBoundedMap(
  entries: Record<string, StatuslinePredictionSnapshot>,
  maxSize: number,
): Record<string, StatuslinePredictionSnapshot> {
  const keys = Object.keys(entries);
  if (keys.length <= maxSize) return entries;
  const sorted = keys.sort((a, b) => {
    const ta = Date.parse(entries[a]?.updatedAt ?? entries[a]?.createdAt ?? "") || 0;
    const tb = Date.parse(entries[b]?.updatedAt ?? entries[b]?.createdAt ?? "") || 0;
    return tb - ta;
  });
  const pruned: Record<string, StatuslinePredictionSnapshot> = {};
  for (const key of sorted.slice(0, maxSize)) {
    const val = entries[key];
    if (val) pruned[key] = val;
  }
  return pruned;
}

function parseSnapshot(raw: unknown): StatuslinePredictionSnapshot | null {
  if (!isRecord(raw)) return null;
  if (
    typeof raw.predictionId !== "string" ||
    typeof raw.agent !== "string" ||
    typeof raw.sessionId !== "string" ||
    typeof raw.projectKey !== "string" ||
    typeof raw.decision !== "string" ||
    typeof raw.deliveryStatus !== "string" ||
    typeof raw.createdAt !== "string"
  ) {
    return null;
  }
  const cm = isRecord(raw.cacheMetrics) ? raw.cacheMetrics : {};
  const clip = isRecord(raw.clipboard) ? raw.clipboard : {};
  return {
    predictionId: raw.predictionId,
    agent: raw.agent as AgentId,
    sessionId: raw.sessionId,
    projectKey: raw.projectKey,
    ...(typeof raw.projectRoot === "string" ? { projectRoot: raw.projectRoot } : {}),
    ...(typeof raw.cwd === "string" ? { cwd: raw.cwd } : {}),
    decision: raw.decision as PredictionDecision,
    deliveryStatus: raw.deliveryStatus as PredictionDeliveryStatus,
    suggestion: typeof raw.suggestion === "string" ? raw.suggestion : null,
    kind: (typeof raw.kind === "string" ? raw.kind : null) as SuggestionKind | null,
    confidence: typeof raw.confidence === "number" && Number.isFinite(raw.confidence) ? raw.confidence : 0,
    ...(typeof raw.model === "string" ? { model: raw.model } : {}),
    ...(typeof raw.provider === "string" ? { provider: raw.provider } : {}),
    cacheMetrics: {
      status: (typeof cm.status === "string" ? cm.status : "unverified") as CacheVerificationStatus,
      hitRate: typeof cm.hitRate === "number" && Number.isFinite(cm.hitRate) ? cm.hitRate : null,
      inputTokens: typeof cm.inputTokens === "number" && Number.isFinite(cm.inputTokens) ? cm.inputTokens : null,
      cachedInputTokens:
        typeof cm.cachedInputTokens === "number" && Number.isFinite(cm.cachedInputTokens)
          ? cm.cachedInputTokens
          : null,
      cacheCreationInputTokens:
        typeof cm.cacheCreationInputTokens === "number" && Number.isFinite(cm.cacheCreationInputTokens)
          ? cm.cacheCreationInputTokens
          : null,
      outputTokens:
        typeof cm.outputTokens === "number" && Number.isFinite(cm.outputTokens) ? cm.outputTokens : null,
      latencyMs: typeof cm.latencyMs === "number" && Number.isFinite(cm.latencyMs) ? cm.latencyMs : 0,
      prefixConsistent: cm.prefixConsistent === true,
    },
    clipboard: {
      written: clip.written === true,
      status: (typeof clip.status === "string" ? clip.status : "skipped_disabled") as ClipboardWriteStatus,
      ...(typeof clip.managerStatus === "string" ? { managerStatus: clip.managerStatus } : {}),
      ...(typeof clip.backend === "string" ? { backend: clip.backend as ClipboardBackend } : {}),
      ...(typeof clip.reason === "string" ? { reason: clip.reason } : {}),
      ...(typeof clip.writtenAt === "string" ? { writtenAt: clip.writtenAt } : {}),
    },
    stale: raw.stale === true,
    createdAt: raw.createdAt,
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : raw.createdAt,
  };
}

/** Read and parse `statusline.json` cleanly; returns `null` if absent or malformed. */
export function readStatuslineStateFile(filePath: string): StatuslineStateFile | null {
  if (!existsSync(filePath)) return null;
  try {
    const raw = readFileSync(filePath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || parsed.version !== STATUSLINE_STATE_VERSION) return null;

    const bySession: Record<string, StatuslinePredictionSnapshot> = {};
    if (isRecord(parsed.bySession)) {
      for (const [k, v] of Object.entries(parsed.bySession)) {
        const snap = parseSnapshot(v);
        if (snap) bySession[k] = snap;
      }
    }
    const byProject: Record<string, StatuslinePredictionSnapshot> = {};
    if (isRecord(parsed.byProject)) {
      for (const [k, v] of Object.entries(parsed.byProject)) {
        const snap = parseSnapshot(v);
        if (snap) byProject[k] = snap;
      }
    }

    return {
      version: STATUSLINE_STATE_VERSION,
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : new Date().toISOString(),
      latest: parseSnapshot(parsed.latest),
      bySession,
      byProject,
    };
  } catch {
    return null;
  }
}

/** Atomically record a prediction/clipboard snapshot into `statusline.json`. Non-fatal. */
export function recordStatuslineSnapshot(
  paths: Pick<TabPaths, "statuslineStatePath">,
  snapshot: StatuslinePredictionSnapshot,
): void {
  try {
    const existing = readStatuslineStateFile(paths.statuslineStatePath);
    const safeSnapshot: StatuslinePredictionSnapshot = {
      ...snapshot,
      suggestion: snapshot.suggestion ? redactSecrets(snapshot.suggestion) : null,
      updatedAt: snapshot.updatedAt || new Date().toISOString(),
    };
    const bySession: Record<string, StatuslinePredictionSnapshot> = {
      ...(existing?.bySession ?? {}),
      [safeSnapshot.sessionId]: safeSnapshot,
    };
    const byProject: Record<string, StatuslinePredictionSnapshot> = {
      ...(existing?.byProject ?? {}),
      [safeSnapshot.projectKey]: safeSnapshot,
    };
    const nextState: StatuslineStateFile = {
      version: STATUSLINE_STATE_VERSION,
      updatedAt: safeSnapshot.updatedAt,
      latest: safeSnapshot,
      bySession: pruneBoundedMap(bySession, MAX_TRACKED_ENTRIES),
      byProject: pruneBoundedMap(byProject, MAX_TRACKED_ENTRIES),
    };
    writeFileAtomic(paths.statuslineStatePath, `${JSON.stringify(nextState, null, 2)}\n`, 0o600);
  } catch {
    // Non-fatal: statusline telemetry must never disrupt host hooks or orchestrator.
  }
}

interface RawPredJoinRow {
  id: string;
  agent: string;
  session_id: string;
  project_key: string;
  decision: string;
  suggestion: string | null;
  kind: string | null;
  confidence: number;
  model: string | null;
  provider: string | null;
  cache_metrics_json: string;
  stale: number;
  delivery_status: string;
  created_at: string;
  queue_clipboard_status: string | null;
  queue_project_root: string | null;
}

function readSnapshotFromSqliteReadOnly(
  dbPath: string,
  query: StatuslineLookupQuery,
): StatuslinePredictionSnapshot | null {
  if (!existsSync(dbPath)) return null;
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const where: string[] = [];
    const params: Array<string> = [];

    if (query.sessionId) {
      where.push("p.session_id = ?");
      params.push(query.sessionId);
    } else if (query.projectKey) {
      where.push("p.project_key = ?");
      params.push(query.projectKey);
    }
    if (query.agent) {
      where.push("p.agent = ?");
      params.push(query.agent);
    }

    const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const row = db
      .prepare(
        `SELECT p.id, p.agent, p.session_id, p.project_key, p.decision, p.suggestion,
                p.kind, p.confidence, p.model, p.provider, p.cache_metrics_json,
                p.stale, p.delivery_status, p.created_at,
                q.clipboard_status AS queue_clipboard_status,
                q.project_root AS queue_project_root
         FROM predictions p
         LEFT JOIN suggestion_queue q ON q.prediction_id = p.id
         ${whereSql}
         ORDER BY p.created_at DESC
         LIMIT 1`,
      )
      .get(...params) as RawPredJoinRow | undefined;

    if (!row) return null;

    let cm: Partial<CacheMetrics> = {};
    try {
      cm = JSON.parse(row.cache_metrics_json) as Partial<CacheMetrics>;
    } catch {
      cm = {};
    }

    const deliveryStatus = row.delivery_status as PredictionDeliveryStatus;
    const clipStatus: ClipboardWriteStatus =
      (row.queue_clipboard_status as ClipboardWriteStatus | null) ??
      (deliveryStatus === "clipboard" ? "written" : "skipped_disabled");
    const clipboardWritten = deliveryStatus === "clipboard" && clipStatus === "written";

    return {
      predictionId: row.id,
      agent: row.agent as AgentId,
      sessionId: row.session_id,
      projectKey: row.project_key,
      ...(row.queue_project_root ? { projectRoot: row.queue_project_root } : {}),
      decision: row.decision as PredictionDecision,
      deliveryStatus,
      suggestion: row.suggestion,
      kind: (row.kind as SuggestionKind | null) ?? null,
      confidence: Number(row.confidence) || 0,
      ...(row.model ? { model: row.model } : {}),
      ...(row.provider ? { provider: row.provider } : {}),
      cacheMetrics: {
        status: (cm.status ?? "unverified") as CacheVerificationStatus,
        hitRate: typeof cm.hitRate === "number" && Number.isFinite(cm.hitRate) ? cm.hitRate : null,
        inputTokens: typeof cm.inputTokens === "number" ? cm.inputTokens : null,
        cachedInputTokens: typeof cm.cachedInputTokens === "number" ? cm.cachedInputTokens : null,
        cacheCreationInputTokens:
          typeof cm.cacheCreationInputTokens === "number" ? cm.cacheCreationInputTokens : null,
        outputTokens: typeof cm.outputTokens === "number" ? cm.outputTokens : null,
        latencyMs: typeof cm.latencyMs === "number" ? cm.latencyMs : 0,
        prefixConsistent: cm.prefixConsistent === true,
      },
      clipboard: {
        written: clipboardWritten,
        status: clipStatus,
        ...(clipboardWritten ? { writtenAt: row.created_at } : {}),
      },
      stale: row.stale === 1 || deliveryStatus === "stale",
      createdAt: row.created_at,
      updatedAt: row.created_at,
    };
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close error
    }
  }
}

/**
 * Fast-path read of the active prediction snapshot for the statusline.
 * Reads `statusline.json` first (<5ms), falling back to read-only SQLite
 * only if `tab.db` already exists and the JSON file lacked a match.
 */
export function readStatuslineSnapshot(
  paths: Pick<TabPaths, "statuslineStatePath" | "dbPath">,
  query: StatuslineLookupQuery = {},
): StatuslineLookupResult {
  const state = readStatuslineStateFile(paths.statuslineStatePath);

  if (state) {
    if (query.sessionId) {
      const bySession = state.bySession[query.sessionId];
      if (bySession && (!query.agent || bySession.agent === query.agent)) {
        return { snapshot: bySession, source: "state_file" };
      }
      if (query.strictSession) {
        const sqlSession = readSnapshotFromSqliteReadOnly(paths.dbPath, {
          sessionId: query.sessionId,
          agent: query.agent,
        });
        return sqlSession
          ? { snapshot: sqlSession, source: "sqlite_readonly" }
          : { snapshot: null, source: "none" };
      }
    }

    if (query.projectKey) {
      const byProject = state.byProject[query.projectKey];
      if (byProject && (!query.agent || byProject.agent === query.agent)) {
        return { snapshot: byProject, source: "state_file" };
      }
    }

    if (!query.sessionId && !query.projectKey && state.latest) {
      if (!query.agent || state.latest.agent === query.agent) {
        return { snapshot: state.latest, source: "state_file" };
      }
    }
  }

  const fromDb = readSnapshotFromSqliteReadOnly(paths.dbPath, query);
  if (fromDb) {
    return { snapshot: fromDb, source: "sqlite_readonly" };
  }

  return { snapshot: null, source: "none" };
}
