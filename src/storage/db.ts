/**
 * Local SQLite + FTS5 database wrapper built strictly on Node.js's built-in
 * `node:sqlite` (`DatabaseSync`) with zero native addon dependencies.
 *
 * Verified runtime invariants (Node v22.23.5 / SQLite 3.54.1):
 * - Single-quoted SQL string literals only (`DQS=0`).
 * - Null-prototype row objects converted cleanly via `toPlainRow()`.
 * - WAL mode + `busy_timeout = 3000` for safe concurrent hook/CLI access.
 * - Bilingual CJK + English FTS5 indexing via CJK character-spacing + `unicode61`
 *   so 2-character CJK queries (e.g. `重构`) and English words both rank via `bm25()`.
 */

import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { resolveTabPaths } from "../core/index.ts";

// CJK Unified Ideographs (+ Ext A, Compatibility), Hiragana, Katakana, Hangul Syllables
const CJK_CHAR_RE = /([\u3040-\u309F\u30A0-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF])/g;
const CJK_RUN_RE = /[\u3040-\u309F\u30A0-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF]+/g;
const ASCII_TOKEN_RE = /[A-Za-z0-9][A-Za-z0-9_./-]*/g;

/**
 * Normalize bilingual EN + CJK text for SQLite FTS5 `unicode61` indexing.
 *
 * Inserts spaces around each CJK codepoint so 1-char, 2-char (`重构`), and
 * multi-char CJK sequences become individually indexable tokens while preserving
 * English words intact.
 */
export function normalizeForFts(text: string): string {
  if (!text) return "";
  return text
    .replace(CJK_CHAR_RE, " $1 ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

/**
 * Build a syntax-safe FTS5 `MATCH` query string from arbitrary user/session
 * text (including punctuation, symbols, and mixed EN/CJK).
 *
 * - Contiguous CJK runs become quoted exact phrases of spaced characters
 *   (e.g., `重构` -> `"重 构"`).
 * - ASCII/Latin identifiers become quoted tokens (e.g., `auth-middleware` -> `"auth-middleware"`).
 * - Returns empty string when no searchable terms exist.
 */
export function buildFtsQuery(rawQuery: string, operator: "OR" | "AND" = "OR"): string {
  if (!rawQuery.trim()) return "";

  const terms: string[] = [];
  const seen = new Set<string>();

  const pushTerm = (term: string): void => {
    if (!term || seen.has(term)) return;
    seen.add(term);
    terms.push(term);
  };

  for (const match of rawQuery.matchAll(CJK_RUN_RE)) {
    const run = match[0];
    const spaced = run.split("").join(" ");
    pushTerm(`"${spaced}"`);
  }

  // Strip CJK before extracting ASCII words so adjacent CJK+ASCII splits cleanly
  const asciiOnly = rawQuery.replace(CJK_CHAR_RE, " ");
  for (const match of asciiOnly.matchAll(ASCII_TOKEN_RE)) {
    const token = match[0].toLowerCase().replace(/"/g, "");
    if (token.length >= 2 || /^\d+$/.test(token)) {
      pushTerm(`"${token}"`);
    }
  }

  return terms.slice(0, 16).join(` ${operator} `);
}

/**
 * Convert a `node:sqlite` null-prototype row object into a standard plain object.
 */
export function toPlainRow<T extends Record<string, unknown>>(row: unknown): T {
  const plain: Record<string, unknown> = {};
  if (row && typeof row === "object") {
    for (const [key, value] of Object.entries(row)) {
      plain[key] = value;
    }
  }
  return plain as T;
}

export function toPlainRows<T extends Record<string, unknown>>(rows: readonly unknown[]): T[] {
  return rows.map((row) => toPlainRow<T>(row));
}

interface Migration {
  version: number;
  name: string;
  sql: string;
}

const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: "initial_schema",
    sql: `
      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        agent TEXT NOT NULL,
        session_id TEXT NOT NULL,
        project_key TEXT NOT NULL,
        project_root TEXT NOT NULL,
        source_message_id TEXT NOT NULL,
        message_index INTEGER NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
        text TEXT NOT NULL,
        fts_text TEXT NOT NULL,
        text_sha256 TEXT NOT NULL,
        provenance TEXT NOT NULL,
        learning_eligible INTEGER NOT NULL DEFAULT 0,
        learning_reason TEXT NOT NULL DEFAULT '',
        timestamp TEXT NOT NULL,
        ingested_at TEXT NOT NULL,
        UNIQUE(agent, session_id, source_message_id)
      );

      CREATE INDEX IF NOT EXISTS idx_messages_project_ts
        ON messages(project_key, timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_messages_session_idx
        ON messages(agent, session_id, message_index);
      CREATE INDEX IF NOT EXISTS idx_messages_learning
        ON messages(learning_eligible, timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_messages_sha256
        ON messages(text_sha256);

      CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
        fts_text,
        content='messages',
        content_rowid='id',
        tokenize='unicode61'
      );

      CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
        INSERT INTO messages_fts(rowid, fts_text) VALUES (new.id, new.fts_text);
      END;

      CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
        INSERT INTO messages_fts(messages_fts, rowid, fts_text)
        VALUES ('delete', old.id, old.fts_text);
      END;

      CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE ON messages BEGIN
        INSERT INTO messages_fts(messages_fts, rowid, fts_text)
        VALUES ('delete', old.id, old.fts_text);
        INSERT INTO messages_fts(rowid, fts_text) VALUES (new.id, new.fts_text);
      END;

      CREATE TABLE IF NOT EXISTS generated_digests (
        digest TEXT PRIMARY KEY,
        kind TEXT NOT NULL CHECK (kind IN ('suggestion', 'alternate', 'v2_injected')),
        prediction_id TEXT,
        agent TEXT,
        session_id TEXT,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_generated_digests_created
        ON generated_digests(created_at DESC);

      CREATE TABLE IF NOT EXISTS predictions (
        id TEXT PRIMARY KEY,
        agent TEXT NOT NULL,
        session_id TEXT NOT NULL,
        project_key TEXT NOT NULL,
        turn_id TEXT,
        base_fingerprint TEXT,
        decision TEXT NOT NULL,
        suggestion TEXT,
        suggestion_sha256 TEXT,
        alternates_json TEXT,
        kind TEXT,
        confidence REAL NOT NULL,
        reasoning TEXT NOT NULL,
        category TEXT,
        human_required_reason TEXT,
        safety_gate_triggered TEXT,
        model TEXT,
        provider TEXT,
        cache_metrics_json TEXT NOT NULL,
        stale INTEGER NOT NULL DEFAULT 0,
        delivery_status TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_predictions_session_ts
        ON predictions(agent, session_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_predictions_project_ts
        ON predictions(project_key, created_at DESC);

      CREATE TABLE IF NOT EXISTS cache_telemetry (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        prediction_id TEXT NOT NULL,
        agent TEXT NOT NULL,
        session_id TEXT NOT NULL,
        project_key TEXT NOT NULL,
        model TEXT,
        provider TEXT,
        status TEXT NOT NULL,
        prefix_consistent INTEGER NOT NULL,
        input_tokens INTEGER,
        cached_input_tokens INTEGER,
        cache_creation_input_tokens INTEGER,
        output_tokens INTEGER,
        hit_rate REAL,
        latency_ms INTEGER NOT NULL,
        extra_cost_usd REAL,
        reason TEXT,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_cache_telemetry_prediction
        ON cache_telemetry(prediction_id);
      CREATE INDEX IF NOT EXISTS idx_cache_telemetry_agent_ts
        ON cache_telemetry(agent, created_at DESC);

      CREATE TABLE IF NOT EXISTS calibration_records (
        id TEXT PRIMARY KEY,
        prediction_id TEXT NOT NULL UNIQUE,
        agent TEXT NOT NULL,
        session_id TEXT NOT NULL,
        project_key TEXT NOT NULL,
        predicted_decision TEXT NOT NULL,
        predicted_text TEXT,
        actual_user_text TEXT,
        classification TEXT NOT NULL,
        edit_distance REAL,
        raw_edit_distance INTEGER,
        substantive_agreement INTEGER,
        unnecessary_continuation INTEGER NOT NULL DEFAULT 0,
        overreach INTEGER NOT NULL DEFAULT 0,
        edit_insight TEXT,
        category TEXT,
        recorded_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_calibration_project_ts
        ON calibration_records(project_key, recorded_at DESC);
      CREATE INDEX IF NOT EXISTS idx_calibration_classification
        ON calibration_records(classification);

      CREATE TABLE IF NOT EXISTS suggestion_queue (
        id TEXT PRIMARY KEY,
        prediction_id TEXT NOT NULL,
        agent TEXT NOT NULL,
        session_id TEXT NOT NULL,
        project_key TEXT NOT NULL,
        project_root TEXT NOT NULL,
        text TEXT NOT NULL,
        alternates_json TEXT,
        kind TEXT NOT NULL,
        confidence REAL NOT NULL,
        reasoning TEXT NOT NULL,
        cache_status TEXT NOT NULL,
        clipboard_status TEXT NOT NULL,
        consumed INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_queue_consumed_ts
        ON suggestion_queue(consumed, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_queue_project_ts
        ON suggestion_queue(project_key, created_at DESC);

      CREATE TABLE IF NOT EXISTS v2_state (
        state_key TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_v2_state_kind
        ON v2_state(kind);

      CREATE TABLE IF NOT EXISTS admitted_turns (
        agent TEXT NOT NULL,
        session_id TEXT NOT NULL,
        turn_id TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        admitted_at TEXT NOT NULL,
        PRIMARY KEY (agent, session_id, turn_id)
      );

      CREATE TABLE IF NOT EXISTS soul_revisions (
        revision INTEGER PRIMARY KEY AUTOINCREMENT,
        action TEXT NOT NULL,
        rule_id TEXT,
        summary TEXT NOT NULL,
        before_json TEXT,
        after_json TEXT,
        created_at TEXT NOT NULL
      );
    `,
  },
  {
    version: 2,
    name: "session_leases_soul_state_clipboard_owner_and_unique_telemetry",
    sql: `
      CREATE TABLE IF NOT EXISTS session_leases (
        agent TEXT NOT NULL,
        session_id TEXT NOT NULL,
        generation INTEGER NOT NULL,
        owner_pid INTEGER NOT NULL,
        lease_token TEXT NOT NULL,
        acquired_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        PRIMARY KEY (agent, session_id)
      );

      CREATE INDEX IF NOT EXISTS idx_session_leases_expires
        ON session_leases(expires_at);

      CREATE TABLE IF NOT EXISTS soul_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        revision INTEGER NOT NULL,
        rules_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS clipboard_owner (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        state_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      DELETE FROM cache_telemetry
      WHERE id NOT IN (
        SELECT MAX(id) FROM cache_telemetry GROUP BY prediction_id
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_cache_telemetry_prediction_id
        ON cache_telemetry(prediction_id);
    `,
  },
  {
    version: 3,
    name: "calibration_cursors_and_project_preferences",
    sql: `
      CREATE TABLE IF NOT EXISTS calibration_cursors (
        cursor_name TEXT PRIMARY KEY,
        last_timestamp TEXT NOT NULL,
        last_id TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS calibration_evidence_buckets (
        bucket_key TEXT NOT NULL,
        scope TEXT NOT NULL,
        project_key TEXT NOT NULL DEFAULT '',
        template_or_phrase TEXT NOT NULL,
        evidence_key TEXT NOT NULL,
        agent TEXT NOT NULL,
        session_id TEXT NOT NULL,
        message_index INTEGER NOT NULL,
        timestamp TEXT NOT NULL,
        excerpt TEXT NOT NULL,
        turn_hash TEXT NOT NULL,
        PRIMARY KEY (bucket_key, evidence_key)
      );

      CREATE INDEX IF NOT EXISTS idx_cal_evidence_bucket_scope
        ON calibration_evidence_buckets(scope, project_key, bucket_key);

      CREATE TABLE IF NOT EXISTS project_preferences (
        id TEXT PRIMARY KEY,
        project_key TEXT NOT NULL,
        preference_key TEXT NOT NULL,
        judgment TEXT NOT NULL,
        action TEXT NOT NULL,
        evidence_count INTEGER NOT NULL DEFAULT 1,
        evidence_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(project_key, preference_key)
      );

      CREATE INDEX IF NOT EXISTS idx_project_preferences_project_ts
        ON project_preferences(project_key, updated_at DESC);
    `,
  },
  {
    version: 4,
    name: "project_preference_revisions",
    sql: `
      CREATE TABLE IF NOT EXISTS project_preference_revisions (
        revision INTEGER PRIMARY KEY AUTOINCREMENT,
        preference_id TEXT NOT NULL,
        project_key TEXT NOT NULL,
        preference_key TEXT NOT NULL,
        judgment TEXT NOT NULL,
        action TEXT NOT NULL,
        evidence_count INTEGER NOT NULL DEFAULT 1,
        evidence_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_project_pref_revisions_lookup
        ON project_preference_revisions(project_key, preference_key, updated_at DESC, revision DESC);

      INSERT INTO project_preference_revisions (
        preference_id, project_key, preference_key, judgment, action,
        evidence_count, evidence_json, created_at, updated_at
      )
      SELECT
        id, project_key, preference_key, judgment, action,
        evidence_count, evidence_json, created_at, updated_at
      FROM project_preferences;
    `,
  },
  {
    version: 5,
    name: "scoped_generated_digests_usage_ledger_and_transcript_cursors",
    sql: `
      CREATE TABLE IF NOT EXISTS generated_digests_v2 (
        digest TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('suggestion', 'alternate', 'v2_injected')),
        prediction_id TEXT,
        agent TEXT NOT NULL DEFAULT '',
        project_key TEXT NOT NULL DEFAULT '',
        session_id TEXT NOT NULL DEFAULT '',
        turn_id TEXT,
        created_at TEXT NOT NULL,
        PRIMARY KEY (digest, agent, project_key, session_id)
      );

      INSERT OR IGNORE INTO generated_digests_v2 (
        digest, kind, prediction_id, agent, project_key, session_id, turn_id, created_at
      )
      SELECT
        digest,
        kind,
        prediction_id,
        COALESCE(agent, ''),
        '',
        COALESCE(session_id, ''),
        NULL,
        created_at
      FROM generated_digests;

      DROP TABLE generated_digests;
      ALTER TABLE generated_digests_v2 RENAME TO generated_digests;

      CREATE INDEX IF NOT EXISTS idx_generated_digests_created
        ON generated_digests(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_generated_digests_scope
        ON generated_digests(agent, project_key, session_id, digest);

      CREATE TABLE IF NOT EXISTS prediction_usage_ledger (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        prediction_id TEXT NOT NULL UNIQUE,
        agent TEXT NOT NULL,
        session_id TEXT NOT NULL,
        project_key TEXT NOT NULL,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        cached_input_tokens INTEGER NOT NULL DEFAULT 0,
        cache_creation_input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        total_tokens INTEGER NOT NULL DEFAULT 0,
        extra_cost_usd REAL NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_prediction_usage_ledger_ts
        ON prediction_usage_ledger(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_prediction_usage_ledger_agent_ts
        ON prediction_usage_ledger(agent, created_at DESC);

      CREATE TABLE IF NOT EXISTS transcript_cursors (
        agent TEXT NOT NULL,
        session_id TEXT NOT NULL,
        transcript_path TEXT NOT NULL,
        file_size INTEGER NOT NULL,
        byte_offset INTEGER NOT NULL,
        last_record_id TEXT,
        last_turn_count INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (agent, session_id)
      );
    `,
  },
  {
    version: 6,
    name: "transcript_cursor_metadata_columns",
    sql: `
      ALTER TABLE transcript_cursors ADD COLUMN model TEXT;
      ALTER TABLE transcript_cursors ADD COLUMN provider TEXT;
      ALTER TABLE transcript_cursors ADD COLUMN context_used_tokens INTEGER;
      ALTER TABLE transcript_cursors ADD COLUMN context_max_tokens INTEGER;
    `,
  },
  {
    version: 7,
    name: "transcript_cursor_cwd_column",
    sql: `
      ALTER TABLE transcript_cursors ADD COLUMN cwd TEXT;
    `,
  },
];

export class TabDatabase {
  readonly path: string;
  readonly db: DatabaseSync;
  private closed = false;
  private transactionDepth = 0;

  constructor(dbPath: string = resolveTabPaths().dbPath) {
    this.path = dbPath;
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA busy_timeout = 5000;");
    if (dbPath !== ":memory:") {
      try {
        chmodSync(dbPath, 0o600);
      } catch {
        // Best-effort on non-POSIX filesystems
      }
      this.db.exec("PRAGMA journal_mode = WAL;");
      this.db.exec("PRAGMA synchronous = NORMAL;");
    }
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.migrate();
  }

  private migrate(): void {
    this.transaction(() => {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS schema_migrations (
          version INTEGER PRIMARY KEY,
          name TEXT NOT NULL,
          applied_at TEXT NOT NULL
        );
      `);

      const appliedRows = this.all<{ version: number }>(
        "SELECT version FROM schema_migrations ORDER BY version ASC",
      );
      const applied = new Set<number>(appliedRows.map((r) => r.version));

      for (const migration of MIGRATIONS) {
        if (applied.has(migration.version)) continue;
        this.db.exec(migration.sql);
        this.run(
          "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)",
          [migration.version, migration.name, new Date().toISOString()],
        );
      }
    });
  }

  getSchemaVersion(): number {
    const row = this.get<{ version: number | null }>(
      "SELECT MAX(version) AS version FROM schema_migrations",
    );
    return row?.version ?? 0;
  }

  run(sql: string, params: readonly SQLInputValue[] = []): { changes: number; lastInsertRowid: number | bigint } {
    const stmt = this.db.prepare(sql);
    const result = stmt.run(...params);
    return {
      changes: Number(result.changes),
      lastInsertRowid: result.lastInsertRowid,
    };
  }

  get<T extends Record<string, unknown>>(
    sql: string,
    params: readonly SQLInputValue[] = [],
  ): T | null {
    const stmt = this.db.prepare(sql);
    const row = stmt.get(...params);
    return row ? toPlainRow<T>(row) : null;
  }

  all<T extends Record<string, unknown>>(
    sql: string,
    params: readonly SQLInputValue[] = [],
  ): T[] {
    const stmt = this.db.prepare(sql);
    const rows = stmt.all(...params);
    return toPlainRows<T>(rows);
  }

  transaction<T>(fn: () => T): T {
    const depth = this.transactionDepth;
    if (depth === 0) {
      this.db.exec("BEGIN IMMEDIATE");
    } else {
      this.db.exec(`SAVEPOINT tab_sp_${depth}`);
    }
    this.transactionDepth += 1;
    try {
      const value = fn();
      if (depth === 0) {
        this.db.exec("COMMIT");
      } else {
        this.db.exec(`RELEASE SAVEPOINT tab_sp_${depth}`);
      }
      return value;
    } catch (err) {
      try {
        if (depth === 0) {
          this.db.exec("ROLLBACK");
        } else {
          this.db.exec(`ROLLBACK TO SAVEPOINT tab_sp_${depth}`);
          this.db.exec(`RELEASE SAVEPOINT tab_sp_${depth}`);
        }
      } catch {
        // Ignore rollback failure when transaction is already aborted
      }
      throw err;
    } finally {
      this.transactionDepth = depth;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}

export function openTabDatabase(dbPath?: string): TabDatabase {
  return new TabDatabase(dbPath);
}
