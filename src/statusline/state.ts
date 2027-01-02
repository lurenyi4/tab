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

import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  redactSecrets,
  sanitizeQueueItem,
  writeFileAtomic,
  type AgentId,
  type CacheMetrics,
  type CacheVerificationStatus,
  type ClipboardBackend,
  type ClipboardWriteStatus,
  type PredictionDecision,
  type PredictionDeliveryStatus,
  type SuggestionKind,
  type SuggestionQueueItem,
  type TabPaths,
} from "../core/index.ts";

export const STATUSLINE_STATE_VERSION = 1 as const;
const MAX_TRACKED_ENTRIES = 20;
const STATUSLINE_LOCK_STALE_MS = 10_000;
const STATUSLINE_LOCK_TIMEOUT_MS = 500;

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
  token?: string | null;
  ownerPid?: number;
  reason?: string;
  writtenAt?: string;
}

export interface ActiveClipboardOwnership {
  predictionId: string;
  sessionId: string;
  backend?: ClipboardBackend;
  token?: string | null;
  ownerPid?: number;
  predictionSequence?: number;
  writtenAt: string;
}

export interface StatuslinePredictionSnapshot {
  predictionId: string;
  predictionSequence?: number;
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
  activeClipboard?: ActiveClipboardOwnership | null;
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
  activeClipboard?: ActiveClipboardOwnership | null;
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
    ...(typeof raw.predictionSequence === "number" && Number.isFinite(raw.predictionSequence)
      ? { predictionSequence: raw.predictionSequence }
      : {}),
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
      ...(typeof clip.token === "string" || clip.token === null ? { token: clip.token } : {}),
      ...(typeof clip.ownerPid === "number" && Number.isFinite(clip.ownerPid)
        ? { ownerPid: clip.ownerPid }
        : {}),
      ...(typeof clip.reason === "string" ? { reason: clip.reason } : {}),
      ...(typeof clip.writtenAt === "string" ? { writtenAt: clip.writtenAt } : {}),
    },
    stale: raw.stale === true,
    createdAt: raw.createdAt,
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : raw.createdAt,
  };
}

function parseActiveClipboard(raw: unknown): ActiveClipboardOwnership | null {
  if (!isRecord(raw)) return null;
  if (
    typeof raw.predictionId !== "string" ||
    typeof raw.sessionId !== "string" ||
    typeof raw.writtenAt !== "string"
  ) {
    return null;
  }
  return {
    predictionId: raw.predictionId,
    sessionId: raw.sessionId,
    ...(typeof raw.backend === "string" ? { backend: raw.backend as ClipboardBackend } : {}),
    ...(typeof raw.token === "string" || raw.token === null ? { token: raw.token } : {}),
    ...(typeof raw.ownerPid === "number" && Number.isFinite(raw.ownerPid)
      ? { ownerPid: raw.ownerPid }
      : {}),
    ...(typeof raw.predictionSequence === "number" && Number.isFinite(raw.predictionSequence)
      ? { predictionSequence: raw.predictionSequence }
      : {}),
    writtenAt: raw.writtenAt,
  };
}

function shouldAcceptIncomingOrder(
  incoming: { predictionId?: string; predictionSequence?: number; createdAt: string },
  existing: { predictionId?: string; predictionSequence?: number; createdAt: string } | null | undefined,
): boolean {
  if (!existing) return true;
  if (incoming.predictionId && existing.predictionId && incoming.predictionId === existing.predictionId) {
    return true;
  }
  if (
    typeof incoming.predictionSequence === "number" &&
    Number.isFinite(incoming.predictionSequence) &&
    typeof existing.predictionSequence === "number" &&
    Number.isFinite(existing.predictionSequence)
  ) {
    return incoming.predictionSequence >= existing.predictionSequence;
  }
  const incMs = Date.parse(incoming.createdAt);
  const extMs = Date.parse(existing.createdAt);
  if (Number.isFinite(incMs) && Number.isFinite(extMs)) {
    return incMs >= extMs;
  }
  return incoming.createdAt >= existing.createdAt;
}

function withSyncFileLock<T>(targetPath: string, fn: () => T): T {
  const lockPath = `${targetPath}.lock`;
  mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + STATUSLINE_LOCK_TIMEOUT_MS;
  let fd: number | null = null;

  while (fd === null) {
    try {
      fd = openSync(lockPath, "wx", 0o600);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") {
        // Fallback without lock if filesystem disallows exclusive lockfile creation
        return fn();
      }
      try {
        const st = statSync(lockPath);
        if (Date.now() - st.mtimeMs > STATUSLINE_LOCK_STALE_MS) {
          unlinkSync(lockPath);
          continue;
        }
      } catch {
        // Lock was removed concurrently; retry immediately
        continue;
      }
      if (Date.now() >= deadline) {
        // Best-effort proceed after bounded timeout to preserve <500ms non-fatal SLA
        return fn();
      }
      // Short spin wait (~5ms)
      const waitUntil = Date.now() + 5;
      while (Date.now() < waitUntil) {
        // busy wait
      }
    }
  }

  try {
    return fn();
  } finally {
    try {
      closeSync(fd);
    } catch {
      // ignore
    }
    try {
      unlinkSync(lockPath);
    } catch {
      // ignore
    }
  }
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

    const activeClipboard = parseActiveClipboard(parsed.activeClipboard);

    return {
      version: STATUSLINE_STATE_VERSION,
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : new Date().toISOString(),
      ...(activeClipboard ? { activeClipboard } : {}),
      latest: parseSnapshot(parsed.latest),
      bySession,
      byProject,
    };
  } catch {
    return null;
  }
}

/** Atomically record a prediction/clipboard snapshot into `statusline.json` with lockfile + monotonic sequence guard. Non-fatal. */
export function recordStatuslineSnapshot(
  paths: Pick<TabPaths, "statuslineStatePath">,
  snapshot: StatuslinePredictionSnapshot,
): void {
  try {
    withSyncFileLock(paths.statuslineStatePath, () => {
      const existing = readStatuslineStateFile(paths.statuslineStatePath);
      const safeSnapshot: StatuslinePredictionSnapshot = {
        ...snapshot,
        suggestion: snapshot.suggestion ? redactSecrets(snapshot.suggestion) : null,
        clipboard: {
          ...snapshot.clipboard,
          ...(typeof snapshot.clipboard.reason === "string"
            ? { reason: redactSecrets(snapshot.clipboard.reason) }
            : {}),
        },
        updatedAt: snapshot.updatedAt || new Date().toISOString(),
      };

      const prevSession = existing?.bySession[safeSnapshot.sessionId];
      const bySession: Record<string, StatuslinePredictionSnapshot> = {
        ...(existing?.bySession ?? {}),
      };
      if (shouldAcceptIncomingOrder(safeSnapshot, prevSession)) {
        bySession[safeSnapshot.sessionId] = safeSnapshot;
      }

      const prevProject = existing?.byProject[safeSnapshot.projectKey];
      const byProject: Record<string, StatuslinePredictionSnapshot> = {
        ...(existing?.byProject ?? {}),
      };
      if (shouldAcceptIncomingOrder(safeSnapshot, prevProject)) {
        byProject[safeSnapshot.projectKey] = safeSnapshot;
      }

      const nextLatest = shouldAcceptIncomingOrder(safeSnapshot, existing?.latest)
        ? safeSnapshot
        : existing?.latest ?? safeSnapshot;

      let nextActiveClipboard = existing?.activeClipboard ?? null;
      if (safeSnapshot.clipboard.written && safeSnapshot.clipboard.status === "written") {
        const candidateOwnership: ActiveClipboardOwnership = {
          predictionId: safeSnapshot.predictionId,
          sessionId: safeSnapshot.sessionId,
          ...(safeSnapshot.clipboard.backend ? { backend: safeSnapshot.clipboard.backend } : {}),
          ...(safeSnapshot.clipboard.token !== undefined
            ? { token: safeSnapshot.clipboard.token }
            : {}),
          ...(safeSnapshot.clipboard.ownerPid !== undefined
            ? { ownerPid: safeSnapshot.clipboard.ownerPid }
            : {}),
          ...(safeSnapshot.predictionSequence !== undefined
            ? { predictionSequence: safeSnapshot.predictionSequence }
            : {}),
          writtenAt: safeSnapshot.clipboard.writtenAt ?? safeSnapshot.updatedAt,
        };
        const existingOrder = existing?.activeClipboard
          ? {
              predictionId: existing.activeClipboard.predictionId,
              predictionSequence: existing.activeClipboard.predictionSequence,
              createdAt: existing.activeClipboard.writtenAt,
            }
          : null;
        const incomingOrder = {
          predictionId: candidateOwnership.predictionId,
          predictionSequence: candidateOwnership.predictionSequence,
          createdAt: candidateOwnership.writtenAt,
        };
        if (shouldAcceptIncomingOrder(incomingOrder, existingOrder)) {
          nextActiveClipboard = candidateOwnership;
        }
      }

      const nextState: StatuslineStateFile = {
        version: STATUSLINE_STATE_VERSION,
        updatedAt: safeSnapshot.updatedAt,
        ...(nextActiveClipboard ? { activeClipboard: nextActiveClipboard } : {}),
        latest: nextLatest,
        bySession: pruneBoundedMap(bySession, MAX_TRACKED_ENTRIES),
        byProject: pruneBoundedMap(byProject, MAX_TRACKED_ENTRIES),
      };
      writeFileAtomic(paths.statuslineStatePath, `${JSON.stringify(nextState, null, 2)}\n`, 0o600);
    });
  } catch {
    // Non-fatal: statusline telemetry must never disrupt host hooks or orchestrator.
  }
}

/**
 * Atomically write `latest.json` with secret redaction, lockfile serialization,
 * and monotonic `predictionSequence` (falling back to `createdAt`) fencing.
 * Returns `true` if written, `false` if skipped because a newer item exists.
 */
export function writeLatestSuggestionMonotonic(
  latestSuggestionPath: string,
  item: SuggestionQueueItem,
): boolean {
  const safeItem = sanitizeQueueItem(item);
  return withSyncFileLock(latestSuggestionPath, () => {
    let existing: { predictionId?: string; predictionSequence?: number; createdAt: string } | null =
      null;
    if (existsSync(latestSuggestionPath)) {
      try {
        const parsed: unknown = JSON.parse(readFileSync(latestSuggestionPath, "utf8"));
        if (isRecord(parsed) && typeof parsed.createdAt === "string") {
          existing = {
            ...(typeof parsed.predictionId === "string"
              ? { predictionId: parsed.predictionId }
              : {}),
            ...(typeof parsed.predictionSequence === "number" &&
            Number.isFinite(parsed.predictionSequence)
              ? { predictionSequence: parsed.predictionSequence }
              : {}),
            createdAt: parsed.createdAt,
          };
        }
      } catch {
        existing = null;
      }
    }

    if (
      !shouldAcceptIncomingOrder(
        {
          predictionId: safeItem.predictionId,
          predictionSequence: safeItem.predictionSequence,
          createdAt: safeItem.createdAt,
        },
        existing,
      )
    ) {
      return false;
    }

    writeFileAtomic(latestSuggestionPath, `${JSON.stringify(safeItem, null, 2)}\n`, 0o600);
    return true;
  });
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
  const activeClipboard = state ? (state.activeClipboard ?? null) : undefined;

  if (state) {
    if (query.sessionId) {
      const bySession = state.bySession[query.sessionId];
      if (bySession && (!query.agent || bySession.agent === query.agent)) {
        return { snapshot: bySession, source: "state_file", activeClipboard };
      }
      if (query.strictSession) {
        const sqlSession = readSnapshotFromSqliteReadOnly(paths.dbPath, {
          sessionId: query.sessionId,
          agent: query.agent,
        });
        return sqlSession
          ? { snapshot: sqlSession, source: "sqlite_readonly", activeClipboard }
          : { snapshot: null, source: "none", activeClipboard };
      }
    }

    if (query.projectKey) {
      const byProject = state.byProject[query.projectKey];
      if (byProject && (!query.agent || byProject.agent === query.agent)) {
        return { snapshot: byProject, source: "state_file", activeClipboard };
      }
    }

    if (!query.sessionId && !query.projectKey && state.latest) {
      if (!query.agent || state.latest.agent === query.agent) {
        return { snapshot: state.latest, source: "state_file", activeClipboard };
      }
    }
  }

  const fromDb = readSnapshotFromSqliteReadOnly(paths.dbPath, query);
  if (fromDb) {
    return {
      snapshot: fromDb,
      source: "sqlite_readonly",
      ...(activeClipboard !== undefined ? { activeClipboard } : {}),
    };
  }

  return {
    snapshot: null,
    source: "none",
    ...(activeClipboard !== undefined ? { activeClipboard } : {}),
  };
}
