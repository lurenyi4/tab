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
  classifyUserInputForLearning,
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
   * continuation into the bounded ring buffer so future ingestion can never
   * misclassify `tab`'s own outputs as independent human preferences.
   */
  recordGeneratedDigest(
    text: string,
    kind: GeneratedDigestKind,
    meta: { predictionId?: string; agent?: AgentId; sessionId?: string; maxEntries?: number } = {},
  ): string[] {
    const redacted = redactSecrets(text).trim();
    if (!redacted) return [];

    const normalized = sanitizeSingleLine(redacted, 2000);
    const digests = Array.from(new Set([sha256(redacted), sha256(normalized)]));
    const now = new Date().toISOString();
    const maxEntries = meta.maxEntries ?? DEFAULT_MAX_GENERATED_DIGESTS;

    this.db.transaction(() => {
      for (const digest of digests) {
        this.db.run(
          `INSERT INTO generated_digests (digest, kind, prediction_id, agent, session_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(digest) DO UPDATE SET
             kind = CASE
               WHEN excluded.kind = 'v2_injected' THEN 'v2_injected'
               ELSE generated_digests.kind
             END,
             prediction_id = COALESCE(excluded.prediction_id, generated_digests.prediction_id),
             created_at = excluded.created_at`,
          [
            digest,
            kind,
            meta.predictionId ?? null,
            meta.agent ?? null,
            meta.sessionId ?? null,
            now,
          ],
        );
      }

      // Enforce ring-buffer cap
      this.db.run(
        `DELETE FROM generated_digests
         WHERE digest NOT IN (
           SELECT digest FROM generated_digests
           ORDER BY created_at DESC
           LIMIT ?
         )`,
        [maxEntries],
      );
    });

    return digests;
  }

  /** Check whether `text` matches a previously generated suggestion or V2 injection. */
  lookupGeneratedDigest(text: string): { matched: boolean; kind?: GeneratedDigestKind } {
    const redacted = redactSecrets(text).trim();
    if (!redacted) return { matched: false };

    const d1 = sha256(redacted);
    const d2 = sha256(sanitizeSingleLine(redacted, 2000));
    const row = this.db.get<{ kind: string }>(
      "SELECT kind FROM generated_digests WHERE digest = ? OR digest = ? LIMIT 1",
      [d1, d2],
    );
    if (!row) return { matched: false };
    return { matched: true, kind: row.kind as GeneratedDigestKind };
  }

  /** Return all currently tracked generated digests for batch contamination checks. */
  getGeneratedDigestSet(): Set<string> {
    const rows = this.db.all<{ digest: string }>("SELECT digest FROM generated_digests");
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
      // Anti-self-pollution: check generated_digests before accepting user provenance
      const generatedMatch = this.lookupGeneratedDigest(redacted);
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

      const generatedSet = options?.generatedDigests ?? this.getGeneratedDigestSet();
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
   * inside a single atomic SQLite transaction with one generated-digest snapshot.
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
      const generatedDigests = this.getGeneratedDigestSet();

      for (const turn of turns) {
        const msgIndex = turn.messageIndex ?? turn.turnIndex;
        const sourceId = turn.recordId ?? `${turn.role}:${msgIndex}:${sha256(turn.text).slice(0, 12)}`;
        const res = this.ingestMessage(
          {
            agent: session.agent,
            sessionId: session.sessionId,
            projectKey: session.projectKey,
            projectRoot: session.projectRoot,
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
        if (res.inserted) inserted++;
        else skipped++;
      }

      return { inserted, skipped };
    });
  }

  /**
   * Strictly project-isolated FTS5 search (`WHERE m.project_key = ?`).
   * Never leaks messages belonging to any other project.
   * Supports `beforeTimestamp` for leak-free historical offline replay.
   */
  searchProjectHistory(
    projectKey: string,
    query: string,
    options: ProjectHistorySearchOptions = {},
  ): ProjectHistoryMatch[] {
    const ftsQuery = buildFtsQuery(query, "OR");
    if (!ftsQuery) return [];

    const limit = Math.max(1, Math.min(100, options.limit ?? 8));
    const whereClauses: string[] = ["messages_fts MATCH ?", "m.project_key = ?"];
    const params: Array<string | number> = [ftsQuery, projectKey];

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

    return rows.map((row) => ({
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
    return rows.map(mapMessageRow);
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
    return rows.map(mapMessageRow);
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
    return rows.map(mapMessageRow);
  }

  /** Return the most recently ingested user message for a specific `(agent, sessionId)`. */
  getLatestSessionUserMessage(agent: AgentId, sessionId: string): StoredMessage | null {
    const row = this.db.get<RawMessageRow>(
      `SELECT * FROM messages
       WHERE agent = ? AND session_id = ? AND role = 'user'
       ORDER BY id DESC
       LIMIT 1`,
      [agent, sessionId],
    );
    return row ? mapMessageRow(row) : null;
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
