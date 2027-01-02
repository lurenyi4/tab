/**
 * Anti-self-pollution local conversation history index with project-isolated
 * FTS5 retrieval and provenance enforcement.
 *
 * Security & Epistemic Invariants:
 * 1. Only real user inputs and final assistant replies are persisted — NEVER
 *    hidden reasoning, tool calls, tool results, or raw system prompts.
 * 2. Every stored text passes through `redactSecrets()` before persistence.
 * 3. `generated_digests` ring buffer prevents AI-suggested or V2-injected text
 *    from ever re-entering `SOUL.md` learning as independent human evidence.
 * 4. `searchProjectHistory()` is strictly scoped by `projectKey` (never leaks
 *    another project's proprietary messages) and supports `beforeTimestamp`
 *    for leak-free offline historical replay.
 */

import {
  UNATTRIBUTED_PROJECT_KEY,
  classifyUserInputForLearning,
  containsNoAiMarker,
  isEligibleForPreferenceLearning,
  redactSecrets,
  sanitizeSingleLine,
  sha256,
  type AgentId,
  type MessageProvenance,
  type SessionRef,
  type VisibleTurn,
} from "../core/index.ts";
import { buildFtsQuery, normalizeForFts, type TabDatabase } from "./db.ts";

export type GeneratedDigestKind = "suggestion" | "alternate" | "v2_injected";

export interface GeneratedDigestScope {
  agent?: AgentId;
  projectKey?: string;
  sessionId?: string;
  turnId?: string;
}

export interface TranscriptCursorRecord {
  agent: AgentId;
  sessionId: string;
  transcriptPath: string;
  fileSize: number;
  byteOffset: number;
  lastRecordId: string | null;
  lastTurnCount: number;
  cwd?: string | null;
  model?: string | null;
  provider?: string | null;
  contextUsedTokens?: number | null;
  contextMaxTokens?: number | null;
  updatedAt: string;
}

export interface IngestMessageInput {
  agent: AgentId;
  sessionId: string;
  projectKey: string;
  projectRoot: string;
  sourceMessageId: string;
  messageIndex: number;
  role: "user" | "assistant";
  text: string;
  provenance?: MessageProvenance;
  timestamp?: string;
  /** Optional session title for artifact screening. */
  title?: string;
  /** Explicitly rejects tool/system/thinking entries when true. */
  isToolOrSystem?: boolean;
}

export interface StoredMessage {
  id: number;
  agent: AgentId;
  sessionId: string;
  projectKey: string;
  projectRoot: string;
  sourceMessageId: string;
  messageIndex: number;
  role: "user" | "assistant";
  text: string;
  textSha256: string;
  provenance: MessageProvenance;
  learningEligible: boolean;
  learningReason: string;
  timestamp: string;
  ingestedAt: string;
}

export interface IngestMessageResult {
  inserted: boolean;
  skippedReason?: string;
  message?: StoredMessage;
}

export interface ProjectHistorySearchOptions {
  limit?: number;
  /** Strictly exclude messages at or after this ISO timestamp (leak-free offline replay). */
  beforeTimestamp?: string;
  role?: "user" | "assistant" | "all";
  excludeSessionId?: string;
}

export interface ProjectHistoryMatch extends StoredMessage {
  score: number;
  snippet: string;
}

export interface ListLearningCandidatesOptions {
  agent?: AgentId;
  sinceTimestamp?: string;
  /** Strictly exclude messages at or after this ISO timestamp (leak-free offline replay). */
  beforeTimestamp?: string;
  /** Keyset cursor: resume strictly after `(afterTimestamp, afterId)` when `orderBy === "timestamp"`, or `id > afterId` when `orderBy === "id"`. */
  afterTimestamp?: string;
  afterId?: number;
  /** Ordering strategy: `"id"` for monotonic live incremental calibration, `"timestamp"` (default) for chronological replay. */
  orderBy?: "timestamp" | "id";
  limit?: number;
}

interface RawMessageRow extends Record<string, unknown> {
  id: number;
  agent: string;
  session_id: string;
  project_key: string;
  project_root: string;
  source_message_id: string;
  message_index: number;
  role: string;
  text: string;
  text_sha256: string;
  provenance: string;
  learning_eligible: number;
  learning_reason: string;
  timestamp: string;
  ingested_at: string;
}

const HIDDEN_OR_TOOL_PREFIX_RE =
  /^\s*<(?:thinking|tool_use|tool_result|function_calls?|function_result|system-reminder|SYSTEM_MESSAGE|INSTRUCTIONS|local-command-stdout)\b/i;

const DEFAULT_MAX_GENERATED_DIGESTS = 1024;
const MAX_STORED_MESSAGE_CHARS = 8_000;

function mapMessageRow(row: RawMessageRow): StoredMessage {
  return {
    id: row.id,
    agent: row.agent as AgentId,
    sessionId: row.session_id,
    projectKey: row.project_key,
    projectRoot: row.project_root,
    sourceMessageId: row.source_message_id,
    messageIndex: row.message_index,
    role: row.role as "user" | "assistant",
    text: row.text,
    textSha256: row.text_sha256,
    provenance: row.provenance as MessageProvenance,
    learningEligible: row.learning_eligible === 1,
    learningReason: row.learning_reason,
    timestamp: row.timestamp,
    ingestedAt: row.ingested_at,
  };
}

export class HistoryStore {
  private readonly db: TabDatabase;

  constructor(db: TabDatabase) {
    this.db = db;
  }

  /**
   * Record SHA-256 digests of a generated suggestion, alternate, or V2-injected
   * continuation into the bounded ring buffer scoped by `(agent, projectKey, sessionId)`
   * so future ingestion can never misclassify `tab`'s own outputs as independent human
   * preferences, while never contaminating unrelated sessions or projects.
   */
  recordGeneratedDigest(
    text: string,
    kind: GeneratedDigestKind,
    meta: {
      predictionId?: string;
      agent?: AgentId;
      projectKey?: string;
      sessionId?: string;
      turnId?: string;
      maxEntries?: number;
    } = {},
  ): string[] {
    const redacted = redactSecrets(text).trim();
    if (!redacted) return [];

    const normalized = sanitizeSingleLine(redacted, 2000);
    const digests = Array.from(new Set([sha256(redacted), sha256(normalized)]));
    const now = new Date().toISOString();
    const maxEntries = meta.maxEntries ?? DEFAULT_MAX_GENERATED_DIGESTS;
    const scopeAgent = meta.agent ?? "";
    const scopeProjectKey = meta.projectKey ?? "";
    const scopeSessionId = meta.sessionId ?? "";

    this.db.transaction(() => {
      for (const digest of digests) {
        this.db.run(
          `INSERT INTO generated_digests (digest, kind, prediction_id, agent, project_key, session_id, turn_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(digest, agent, project_key, session_id) DO UPDATE SET
             kind = CASE
               WHEN excluded.kind = 'v2_injected' THEN 'v2_injected'
               ELSE generated_digests.kind
             END,
             prediction_id = COALESCE(excluded.prediction_id, generated_digests.prediction_id),
             turn_id = COALESCE(excluded.turn_id, generated_digests.turn_id),
             created_at = excluded.created_at`,
          [
            digest,
            kind,
            meta.predictionId ?? null,
            scopeAgent,
            scopeProjectKey,
            scopeSessionId,
            meta.turnId ?? null,
            now,
          ],
        );
      }

      // Enforce ring-buffer cap
      this.db.run(
        `DELETE FROM generated_digests
         WHERE rowid NOT IN (
           SELECT rowid FROM generated_digests
           ORDER BY created_at DESC, rowid DESC
           LIMIT ?
         )`,
        [maxEntries],
      );
    });

    return digests;
  }

  /**
   * Remove uncommitted generated digest entries associated with a cancelled/aborted
   * prediction (e.g. when a host commit boundary cancels an uncommitted `v2_injected` turn).
   */
  deleteGeneratedDigestByPredictionId(
    predictionId: string,
    kind?: GeneratedDigestKind,
  ): number {
    if (!predictionId) return 0;
    const res = kind
      ? this.db.run(
          `DELETE FROM generated_digests WHERE prediction_id = ? AND kind = ?`,
          [predictionId, kind],
        )
      : this.db.run(`DELETE FROM generated_digests WHERE prediction_id = ?`, [predictionId]);
    return res.changes;
  }

  /**
   * Check whether `text` matches a previously generated suggestion or V2 injection,
   * strictly scoped by `(agent, projectKey, sessionId)` (and optional `turnId`) when supplied
   * so a human typing a common phrase in another session or project is never misclassified.
   */
  lookupGeneratedDigest(
    text: string,
    scope?: GeneratedDigestScope,
  ): { matched: boolean; kind?: GeneratedDigestKind; predictionId?: string | null } {
    const redacted = redactSecrets(text).trim();
    if (!redacted) return { matched: false };

    const d1 = sha256(redacted);
    const d2 = sha256(sanitizeSingleLine(redacted, 2000));
    const where: string[] = ["(digest = ? OR digest = ?)"];
    const params: Array<string | number> = [d1, d2];

    if (scope?.agent !== undefined) {
      where.push("agent = ?");
      params.push(scope.agent);
    }
    if (scope?.projectKey !== undefined) {
      where.push("(project_key = ? OR project_key = '')");
      params.push(scope.projectKey);
    }
    if (scope?.sessionId !== undefined) {
      where.push("session_id = ?");
      params.push(scope.sessionId);
    }
    if (scope?.turnId !== undefined) {
      where.push("(turn_id IS NULL OR turn_id = ?)");
      params.push(scope.turnId);
    }

    const row = this.db.get<{ kind: string; prediction_id: string | null }>(
      `SELECT kind, prediction_id FROM generated_digests
       WHERE ${where.join(" AND ")}
       ORDER BY CASE WHEN kind = 'v2_injected' THEN 0 ELSE 1 END, created_at DESC
       LIMIT 1`,
      params,
    );
    if (!row) return { matched: false };
    return {
      matched: true,
      kind: row.kind as GeneratedDigestKind,
      predictionId: row.prediction_id,
    };
  }

  /** Return tracked generated digests (optionally scoped by `(agent, projectKey, sessionId)`). */
  getGeneratedDigestSet(scope?: GeneratedDigestScope): Set<string> {
    if (!scope || (scope.agent === undefined && scope.projectKey === undefined && scope.sessionId === undefined)) {
      const rows = this.db.all<{ digest: string }>("SELECT digest FROM generated_digests");
      return new Set(rows.map((r) => r.digest));
    }
    const where: string[] = [];
    const params: Array<string | number> = [];
    if (scope.agent !== undefined) {
      where.push("agent = ?");
      params.push(scope.agent);
    }
    if (scope.projectKey !== undefined) {
      where.push("(project_key = ? OR project_key = '')");
      params.push(scope.projectKey);
    }
    if (scope.sessionId !== undefined) {
      where.push("session_id = ?");
      params.push(scope.sessionId);
    }
    const rows = this.db.all<{ digest: string }>(
      `SELECT digest FROM generated_digests WHERE ${where.join(" AND ")}`,
      params,
    );
    return new Set(rows.map((r) => r.digest));
  }

  /**
   * Incrementally ingest a single user or final assistant message with strict
   * secret redaction, deduplication, provenance enforcement, and paste firewall.
   */
  ingestMessage(
    input: IngestMessageInput,
    options?: { generatedDigests?: ReadonlySet<string> },
  ): IngestMessageResult {
    if (input.isToolOrSystem) {
      return { inserted: false, skippedReason: "tool_or_system_excluded" };
    }

    const rawTrimmed = input.text.trim();
    if (!rawTrimmed) {
      return { inserted: false, skippedReason: "empty_text" };
    }

    if (containsNoAiMarker(rawTrimmed)) {
      return { inserted: false, skippedReason: "no_ai_opt_out" };
    }

    if (HIDDEN_OR_TOOL_PREFIX_RE.test(rawTrimmed)) {
      return { inserted: false, skippedReason: "hidden_or_tool_wrapper" };
    }

    const redacted = redactSecrets(rawTrimmed).slice(0, MAX_STORED_MESSAGE_CHARS);
    const textHash = sha256(redacted);
    const timestamp = input.timestamp ?? new Date().toISOString();
    const ingestedAt = new Date().toISOString();

    let provenance: MessageProvenance =
      input.provenance ?? (input.role === "assistant" ? "system_synthetic" : "unknown");
    let learningEligible = false;
    let learningReason = input.role === "assistant" ? "assistant_turn" : "provenance_ineligible";

    if (input.role === "user") {
      // Anti-self-pollution: check scoped generated_digests before accepting user provenance
      const digestScope: GeneratedDigestScope = {
        agent: input.agent,
        projectKey: input.projectKey,
        sessionId: input.sessionId,
      };
      const generatedMatch = this.lookupGeneratedDigest(redacted, digestScope);
      if (generatedMatch.matched) {
        if (generatedMatch.kind === "v2_injected") {
          provenance = "ai_auto_injected";
        } else if (
          provenance !== "ai_auto_injected" &&
          provenance !== "human_edited_suggestion"
        ) {
          provenance = "human_adopted_suggestion";
        }
      }

      if (provenance === "system_synthetic" || provenance === "ai_auto_injected") {
        // Still allow tracking ai_auto_injected if needed? No — only persist real human inputs & final assistant replies!
        return {
          inserted: false,
          skippedReason: `excluded_provenance_${provenance}`,
        };
      }

      const generatedSet = options?.generatedDigests ?? this.getGeneratedDigestSet(digestScope);
      const classification = classifyUserInputForLearning(redacted, {
        title: input.title,
        generatedDigests: generatedSet,
      });

      if (!isEligibleForPreferenceLearning(provenance)) {
        learningEligible = false;
        learningReason = `provenance_${provenance}`;
      } else if (!classification.eligible) {
        learningEligible = false;
        learningReason = classification.reason;
      } else {
        learningEligible = true;
        learningReason = classification.reason;
      }
    }

    const ftsText = normalizeForFts(redacted);

    const res = this.db.run(
      `INSERT OR IGNORE INTO messages (
        agent, session_id, project_key, project_root, source_message_id,
        message_index, role, text, fts_text, text_sha256,
        provenance, learning_eligible, learning_reason, timestamp, ingested_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        input.agent,
        input.sessionId,
        input.projectKey,
        input.projectRoot,
        input.sourceMessageId,
        input.messageIndex,
        input.role,
        redacted,
        ftsText,
        textHash,
        provenance,
        learningEligible ? 1 : 0,
        learningReason,
        timestamp,
        ingestedAt,
      ],
    );

    if (res.changes === 0) {
      return { inserted: false, skippedReason: "duplicate_source_message" };
    }

    const row = this.db.get<RawMessageRow>("SELECT * FROM messages WHERE id = ?", [
      Number(res.lastInsertRowid),
    ]);

    return {
      inserted: true,
      message: row ? mapMessageRow(row) : undefined,
    };
  }

  /**
   * Bulk-ingest deterministic visible turns from a parsed native transcript
   * inside a single atomic SQLite transaction with pre-queried existing
   * `source_message_id` short-circuiting and per-turn project attribution.
   */
  ingestVisibleTurns(
    session: SessionRef,
    turns: readonly VisibleTurn[],
    options: { title?: string } = {},
  ): { inserted: number; skipped: number } {
    if (turns.length === 0) return { inserted: 0, skipped: 0 };

    return this.db.transaction(() => {
      let inserted = 0;
      let skipped = 0;
      const existingSourceIds = this.listSessionSourceMessageIds(session.agent, session.sessionId);
      const digestCacheByProject = new Map<string, Set<string>>();

      for (const turn of turns) {
        const msgIndex = turn.messageIndex ?? turn.turnIndex;
        const sourceId = turn.recordId ?? `${turn.role}:${msgIndex}:${sha256(turn.text).slice(0, 12)}`;
        // Short-circuit already-ingested turns BEFORE redactSecrets / lookupGeneratedDigest /
        // classifyUserInputForLearning / normalizeForFts to keep long sessions O(new turns).
        if (existingSourceIds.has(sourceId)) {
          skipped++;
          continue;
        }

        const turnProjectKey = turn.projectUnattributed
          ? UNATTRIBUTED_PROJECT_KEY
          : (turn.projectKey ?? session.projectKey);
        const turnProjectRoot = turn.projectUnattributed
          ? ""
          : (turn.projectRoot ?? turn.cwd ?? session.projectRoot);

        let generatedDigests = digestCacheByProject.get(turnProjectKey);
        if (!generatedDigests) {
          generatedDigests = this.getGeneratedDigestSet({
            agent: session.agent,
            projectKey: turnProjectKey,
            sessionId: session.sessionId,
          });
          digestCacheByProject.set(turnProjectKey, generatedDigests);
        }

        const res = this.ingestMessage(
          {
            agent: session.agent,
            sessionId: session.sessionId,
            projectKey: turnProjectKey,
            projectRoot: turnProjectRoot,
            sourceMessageId: sourceId,
            messageIndex: msgIndex,
            role: turn.role,
            text: turn.text,
            provenance: turn.provenance,
            timestamp: turn.timestamp,
            title: options.title,
          },
          { generatedDigests },
        );
        if (res.inserted) {
          existingSourceIds.add(sourceId);
          inserted++;
        } else {
          skipped++;
        }
      }

      return { inserted, skipped };
    });
  }

  /**
   * Strictly project-isolated FTS5 search (`WHERE m.project_key = ?`).
   * Never leaks messages belonging to any other project and strictly excludes
   * unattributed turns (`UNATTRIBUTED_PROJECT_KEY`).
   * Supports `beforeTimestamp` for leak-free historical offline replay.
   */
  searchProjectHistory(
    projectKey: string,
    query: string,
    options: ProjectHistorySearchOptions = {},
  ): ProjectHistoryMatch[] {
    if (!projectKey || projectKey === UNATTRIBUTED_PROJECT_KEY) return [];
    const ftsQuery = buildFtsQuery(query, "OR");
    if (!ftsQuery) return [];

    const limit = Math.max(1, Math.min(100, options.limit ?? 8));
    const whereClauses: string[] = [
      "messages_fts MATCH ?",
      "m.project_key = ?",
      "m.project_key != ?",
    ];
    const params: Array<string | number> = [ftsQuery, projectKey, UNATTRIBUTED_PROJECT_KEY];

    if (options.beforeTimestamp) {
      whereClauses.push("m.timestamp < ?");
      params.push(options.beforeTimestamp);
    }
    if (options.role && options.role !== "all") {
      whereClauses.push("m.role = ?");
      params.push(options.role);
    }
    if (options.excludeSessionId) {
      whereClauses.push("m.session_id != ?");
      params.push(options.excludeSessionId);
    }

    params.push(limit);

    const rows = this.db.all<RawMessageRow & { score: number; snippet: string }>(
      `SELECT m.*,
              bm25(messages_fts) AS score,
              snippet(messages_fts, 0, '[', ']', '...', 16) AS snippet
       FROM messages_fts
       JOIN messages m ON m.id = messages_fts.rowid
       WHERE ${whereClauses.join(" AND ")}
       ORDER BY score ASC, m.timestamp DESC
       LIMIT ?`,
      params,
    );

    return rows
      .filter((row) => !containsNoAiMarker(row.text))
      .map((row) => ({
        ...mapMessageRow(row),
        score: Number(row.score),
        snippet: String(row.snippet ?? ""),
      }));
  }

  /**
   * List recent project-scoped messages (chronological descending).
   */
  listProjectMessages(
    projectKey: string,
    options: { role?: "user" | "assistant" | "all"; beforeTimestamp?: string; limit?: number } = {},
  ): StoredMessage[] {
    const limit = Math.max(1, Math.min(500, options.limit ?? 50));
    const where: string[] = ["project_key = ?"];
    const params: Array<string | number> = [projectKey];

    if (options.role && options.role !== "all") {
      where.push("role = ?");
      params.push(options.role);
    }
    if (options.beforeTimestamp) {
      where.push("timestamp < ?");
      params.push(options.beforeTimestamp);
    }
    params.push(limit);

    const rows = this.db.all<RawMessageRow>(
      `SELECT * FROM messages WHERE ${where.join(" AND ")} ORDER BY timestamp DESC, id DESC LIMIT ?`,
      params,
    );
    return rows.filter((row) => !containsNoAiMarker(row.text)).map(mapMessageRow);
  }

  /**
   * List stored messages across projects (or filtered by `projectKey`/`agent`/`role`),
   * preserving both user and assistant turns for chronological replay & diagnostics.
   */
  listAllMessages(
    options: {
      agent?: AgentId;
      projectKey?: string;
      role?: "user" | "assistant" | "all";
      sinceTimestamp?: string;
      beforeTimestamp?: string;
      afterTimestamp?: string;
      afterMessageIndex?: number;
      afterId?: number;
      limit?: number;
      order?: "asc" | "desc";
    } = {},
  ): StoredMessage[] {
    const limit = Math.max(1, Math.min(5000, options.limit ?? 500));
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
    if (options.role && options.role !== "all") {
      where.push("role = ?");
      params.push(options.role);
    }
    if (options.sinceTimestamp) {
      where.push("timestamp >= ?");
      params.push(options.sinceTimestamp);
    }
    if (options.beforeTimestamp) {
      where.push("timestamp < ?");
      params.push(options.beforeTimestamp);
    }
    if (
      options.order === "asc" &&
      options.afterTimestamp !== undefined &&
      options.afterId !== undefined
    ) {
      if (options.afterMessageIndex !== undefined) {
        where.push(
          "(timestamp > ? OR (timestamp = ? AND message_index > ?) OR (timestamp = ? AND message_index = ? AND id > ?))",
        );
        params.push(
          options.afterTimestamp,
          options.afterTimestamp,
          options.afterMessageIndex,
          options.afterTimestamp,
          options.afterMessageIndex,
          options.afterId,
        );
      } else {
        where.push("(timestamp > ? OR (timestamp = ? AND id > ?))");
        params.push(options.afterTimestamp, options.afterTimestamp, options.afterId);
      }
    }

    const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const orderDir = options.order === "asc" ? "ASC" : "DESC";
    params.push(limit);

    const rows = this.db.all<RawMessageRow>(
      `SELECT * FROM messages ${whereSql} ORDER BY timestamp ${orderDir}, message_index ${orderDir}, id ${orderDir} LIMIT ?`,
      params,
    );
    return rows.filter((row) => !containsNoAiMarker(row.text)).map(mapMessageRow);
  }

  /**
   * Cross-project query explicitly restricted to safe, provenance-verified,
   * firewall-approved user messages eligible for global preference distillation.
   */
  listLearningCandidates(options: ListLearningCandidatesOptions = {}): StoredMessage[] {
    const limit = Math.max(1, Math.min(1000, options.limit ?? 200));
    const where: string[] = ["role = 'user'", "learning_eligible = 1"];
    const params: Array<string | number> = [];

    if (options.agent) {
      where.push("agent = ?");
      params.push(options.agent);
    }
    if (options.sinceTimestamp) {
      where.push("timestamp >= ?");
      params.push(options.sinceTimestamp);
    }
    if (options.beforeTimestamp) {
      where.push("timestamp < ?");
      params.push(options.beforeTimestamp);
    }
    const orderById = options.orderBy === "id";
    if (orderById) {
      if (options.afterId !== undefined) {
        where.push("id > ?");
        params.push(options.afterId);
      }
    } else if (options.afterTimestamp !== undefined && options.afterId !== undefined) {
      where.push("(timestamp > ? OR (timestamp = ? AND id > ?))");
      params.push(options.afterTimestamp, options.afterTimestamp, options.afterId);
    }
    params.push(limit);

    const orderSql = orderById ? "ORDER BY id ASC" : "ORDER BY timestamp ASC, id ASC";
    const rows = this.db.all<RawMessageRow>(
      `SELECT * FROM messages WHERE ${where.join(" AND ")} ${orderSql} LIMIT ?`,
      params,
    );
    return rows.filter((row) => !containsNoAiMarker(row.text)).map(mapMessageRow);
  }

  /** Return the most recently ingested user message for a specific `(agent, sessionId[, projectKey])`. */
  getLatestSessionUserMessage(
    agent: AgentId,
    sessionId: string,
    projectKey?: string,
  ): StoredMessage | null {
    const baseWhere = ["agent = ?", "session_id = ?", "role = 'user'"];
    const baseParams: Array<string | number> = [agent, sessionId];
    if (projectKey) {
      baseWhere.push("project_key = ?");
      baseParams.push(projectKey);
    }
    const batchSize = 16;
    let beforeId: number | null = null;
    for (;;) {
      const where: string[] = beforeId === null ? baseWhere : [...baseWhere, "id < ?"];
      const params: Array<string | number> =
        beforeId === null ? [...baseParams, batchSize] : [...baseParams, beforeId, batchSize];
      const rows: RawMessageRow[] = this.db.all<RawMessageRow>(
        `SELECT * FROM messages
         WHERE ${where.join(" AND ")}
         ORDER BY id DESC
         LIMIT ?`,
        params,
      );
      if (rows.length === 0) return null;
      for (const row of rows) {
        if (!containsNoAiMarker(row.text)) {
          return mapMessageRow(row);
        }
      }
      if (rows.length < batchSize) return null;
      beforeId = rows[rows.length - 1]!.id;
    }
  }

  /** Pre-query already-ingested `source_message_id` values for `(agent, sessionId)`. */
  listSessionSourceMessageIds(agent: AgentId, sessionId: string): Set<string> {
    const rows = this.db.all<{ source_message_id: string }>(
      `SELECT source_message_id FROM messages WHERE agent = ? AND session_id = ?`,
      [agent, sessionId],
    );
    return new Set(rows.map((r) => r.source_message_id));
  }

  /** Return the highest stored `message_index` for `(agent, sessionId)`, or `-1` if none exist. */
  getMaxSessionMessageIndex(agent: AgentId, sessionId: string): number {
    const row = this.db.get<{ max_idx: number | null }>(
      `SELECT MAX(message_index) AS max_idx FROM messages WHERE agent = ? AND session_id = ?`,
      [agent, sessionId],
    );
    return row?.max_idx !== null && row?.max_idx !== undefined ? Number(row.max_idx) : -1;
  }

  /**
   * Prune pre-compaction or pre-branch-switch rows for `(agent, sessionId)` whose
   * `source_message_id` is no longer present in the retained active transcript slice.
   */
  pruneSessionMessagesNotIn(
    agent: AgentId,
    sessionId: string,
    retainedSourceMessageIds: ReadonlySet<string>,
  ): number {
    if (retainedSourceMessageIds.size === 0) {
      const res = this.db.run(
        `DELETE FROM messages WHERE agent = ? AND session_id = ?`,
        [agent, sessionId],
      );
      return res.changes;
    }
    const ids = [...retainedSourceMessageIds];
    const placeholders = ids.map(() => "?").join(", ");
    const res = this.db.run(
      `DELETE FROM messages
       WHERE agent = ?
         AND session_id = ?
         AND source_message_id NOT IN (${placeholders})`,
      [agent, sessionId, ...ids],
    );
    return res.changes;
  }

  /** Retrieve recent stored turns for a session in chronological order (optionally scoped to a project). */
  listSessionMessages(
    agent: AgentId,
    sessionId: string,
    options: { limit?: number; projectKey?: string } = {},
  ): StoredMessage[] {
    const limit = Math.max(1, Math.min(200, options.limit ?? 24));
    const fetchLimit = Math.min(500, limit * 2);
    const where = ["agent = ?", "session_id = ?"];
    const params: Array<string | number> = [agent, sessionId];
    if (options.projectKey) {
      where.push("project_key = ?");
      params.push(options.projectKey);
    }
    params.push(fetchLimit);
    const descRows = this.db.all<RawMessageRow>(
      `SELECT * FROM messages
       WHERE ${where.join(" AND ")}
       ORDER BY message_index DESC, id DESC
       LIMIT ?`,
      params,
    );
    const cleanDesc = descRows.filter((row) => !containsNoAiMarker(row.text)).slice(0, limit);
    cleanDesc.reverse();
    return cleanDesc.map(mapMessageRow);
  }

  /** Read the incremental transcript ingestion cursor for `(agent, sessionId)`. */
  getTranscriptCursor(agent: AgentId, sessionId: string): TranscriptCursorRecord | null {
    const row = this.db.get<{
      agent: string;
      session_id: string;
      transcript_path: string;
      file_size: number;
      byte_offset: number;
      last_record_id: string | null;
      last_turn_count: number;
      cwd: string | null;
      model: string | null;
      provider: string | null;
      context_used_tokens: number | null;
      context_max_tokens: number | null;
      updated_at: string;
    }>(
      `SELECT * FROM transcript_cursors WHERE agent = ? AND session_id = ?`,
      [agent, sessionId],
    );
    if (!row) return null;
    return {
      agent: row.agent as AgentId,
      sessionId: row.session_id,
      transcriptPath: row.transcript_path,
      fileSize: Number(row.file_size),
      byteOffset: Number(row.byte_offset),
      lastRecordId: row.last_record_id,
      lastTurnCount: Number(row.last_turn_count),
      cwd: row.cwd ?? null,
      model: row.model ?? null,
      provider: row.provider ?? null,
      contextUsedTokens:
        row.context_used_tokens !== null && row.context_used_tokens !== undefined
          ? Number(row.context_used_tokens)
          : null,
      contextMaxTokens:
        row.context_max_tokens !== null && row.context_max_tokens !== undefined
          ? Number(row.context_max_tokens)
          : null,
      updatedAt: row.updated_at,
    };
  }

  /** Upsert the incremental transcript ingestion cursor for `(agent, sessionId)`. */
  setTranscriptCursor(cursor: Omit<TranscriptCursorRecord, "updatedAt"> & { updatedAt?: string }): void {
    const updatedAt = cursor.updatedAt ?? new Date().toISOString();
    this.db.run(
      `INSERT INTO transcript_cursors (
         agent, session_id, transcript_path, file_size, byte_offset,
         last_record_id, last_turn_count, cwd, model, provider,
         context_used_tokens, context_max_tokens, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(agent, session_id) DO UPDATE SET
         transcript_path = excluded.transcript_path,
         file_size = excluded.file_size,
         byte_offset = excluded.byte_offset,
         last_record_id = excluded.last_record_id,
         last_turn_count = excluded.last_turn_count,
         cwd = excluded.cwd,
         model = excluded.model,
         provider = excluded.provider,
         context_used_tokens = excluded.context_used_tokens,
         context_max_tokens = excluded.context_max_tokens,
         updated_at = excluded.updated_at`,
      [
        cursor.agent,
        cursor.sessionId,
        cursor.transcriptPath,
        cursor.fileSize,
        cursor.byteOffset,
        cursor.lastRecordId ?? null,
        cursor.lastTurnCount,
        cursor.cwd ?? null,
        cursor.model ?? null,
        cursor.provider ?? null,
        cursor.contextUsedTokens ?? null,
        cursor.contextMaxTokens ?? null,
        updatedAt,
      ],
    );
  }

  /** Delete the incremental transcript ingestion cursor for `(agent, sessionId)`. */
  deleteTranscriptCursor(agent: AgentId, sessionId: string): void {
    this.db.run(
      `DELETE FROM transcript_cursors WHERE agent = ? AND session_id = ?`,
      [agent, sessionId],
    );
  }

  /** Count messages stored for a project or globally. */
  countMessages(projectKey?: string): number {
    if (projectKey) {
      const row = this.db.get<{ cnt: number }>(
        "SELECT COUNT(*) AS cnt FROM messages WHERE project_key = ?",
        [projectKey],
      );
      return row?.cnt ?? 0;
    }
    const row = this.db.get<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM messages");
    return row?.cnt ?? 0;
  }
}
