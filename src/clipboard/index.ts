/**
 * Safe Write-Only Cross-Platform Clipboard Manager (Section 8.2 / Section 9).
 *
 * Enforces:
 * - Zero clipboard content reads (strictly write-only + content-free change tokens)
 * - Zero simulated keyboard input / paste / Enter
 * - Pre-prediction `captureClipboardState()` + pre-write race & staleness guards:
 *   (a) Late stale prediction guard (prediction timestamp/sequence must be newer than last write)
 *   (b) Session mutation guard (`!sessionMutated`)
 *   (c) Content-free changeToken guard (aborts if user copied something during prediction)
 *   (d) Ownership guard in `mode: "guard"` (aborts if user took clipboard ownership since last write)
 * - Graceful SSH / headless fallback (`status: "fallback_queue"`)
 * - Never throws unhandled errors or disrupts the host coding agent
 */

import { readFileSync } from "node:fs";
import {
  DEFAULT_CLIPBOARD_CONFIG,
  writeFileAtomic,
  type ClipboardBackend,
  type ClipboardConfig,
  type ClipboardWriteStatus,
} from "../core/index.ts";
import type { TabDatabase } from "../storage/db.ts";
import {
  createDefaultClipboardDeps,
  detectClipboardBackend,
  readClipboardChangeToken,
  writeOsc52Clipboard,
  writeToClipboardBackend,
  type ClipboardRuntimeDeps,
} from "./backends.ts";

export * from "./backends.ts";

export type ClipboardManagerStatus =
  | "written"
  | "fallback_queue"
  | "skipped_stale"
  | "skipped_session_mutated"
  | "skipped_clipboard_changed"
  | "skipped_user_owns_clipboard"
  | "skipped_disabled"
  | "failed";

export interface ClipboardStateSnapshot {
  backend: ClipboardBackend;
  isRemoteSsh: boolean;
  isHeadless: boolean;
  /** Content-free change token captured before prediction (macOS changeCount or Windows sequence number). */
  changeToken: string | null;
  capturedAtMs: number;
}

export interface ClipboardOwnershipState {
  backend: ClipboardBackend;
  token: string | null;
  ownerPid?: number;
  predictionId?: string;
  writtenAtMs: number;
  predictionTimestampMs: number;
  predictionSequence: number | null;
}

export interface ClipboardWriteRequest {
  /** Single-line prompt suggestion text to copy. */
  text: string;
  predictionId?: string;
  /** Timestamp (ms) when this prediction started / was triggered. */
  predictionTimestampMs: number;
  /** Optional strictly increasing sequence number for tie-breaking concurrent predictions. */
  predictionSequence?: number;
  /** Snapshot captured via `captureClipboardState()` BEFORE prediction began. */
  stateBefore?: ClipboardStateSnapshot | null;
  /** True when the host session mutated while prediction was in flight. */
  sessionMutated?: boolean;
  /** True for explicit user-triggered copy commands (`tab clip`), bypassing guard-mode ownership checks. */
  manual?: boolean;
}

export interface ClipboardDeliveryResult {
  /** High-level delivery status (includes `"fallback_queue"` and race-guard skip reasons). */
  status: ClipboardManagerStatus;
  /** Core `ClipboardWriteStatus` mapped cleanly for `SuggestionQueueItem.clipboardStatus`. */
  clipboardStatus: ClipboardWriteStatus;
  backend: ClipboardBackend;
  ownershipToken?: string;
  changeTokenBefore?: string | null;
  changeTokenAfter?: string | null;
  reason?: string;
  /** True when system clipboard was NOT updated and the local suggestion queue should be used. */
  queuedOnly: boolean;
}

export interface ClipboardManagerOptions {
  config?: Partial<ClipboardConfig>;
  deps?: ClipboardRuntimeDeps;
  /** Optional SQLite database for transactional cross-process ownership state. */
  db?: TabDatabase;
  /** Optional file fallback path to persist `clipboard-owner.json` (`0600`, atomic write) when `db` is omitted. */
  ownerStatePath?: string;
}

function loadOwnerState(filePath: string): ClipboardOwnershipState | null {
  try {
    const raw = readFileSync(filePath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    const rec = parsed as Record<string, unknown>;
    if (
      typeof rec.backend !== "string" ||
      typeof rec.writtenAtMs !== "number" ||
      typeof rec.predictionTimestampMs !== "number"
    ) {
      return null;
    }
    const state: ClipboardOwnershipState = {
      backend: rec.backend as ClipboardBackend,
      token: typeof rec.token === "string" ? rec.token : null,
      writtenAtMs: rec.writtenAtMs,
      predictionTimestampMs: rec.predictionTimestampMs,
      predictionSequence:
        typeof rec.predictionSequence === "number" ? rec.predictionSequence : null,
    };
    if (typeof rec.ownerPid === "number") state.ownerPid = rec.ownerPid;
    if (typeof rec.predictionId === "string") state.predictionId = rec.predictionId;
    return state;
  } catch {
    return null;
  }
}

function saveOwnerState(filePath: string, state: ClipboardOwnershipState): void {
  try {
    writeFileAtomic(filePath, `${JSON.stringify(state, null, 2)}\n`, 0o600);
  } catch {
    // Non-fatal: never disrupt host agent if state file cannot be persisted.
  }
}

function loadOwnerStateFromDb(db: TabDatabase): ClipboardOwnershipState | null {
  try {
    const row = db.get<{
      backend: string;
      token: string | null;
      owner_pid: number | null;
      prediction_id: string | null;
      written_at_ms: number;
      prediction_timestamp_ms: number;
      prediction_sequence: number | null;
    }>("SELECT * FROM clipboard_ownership WHERE singleton_id = 1");
    if (!row) return null;
    const state: ClipboardOwnershipState = {
      backend: row.backend as ClipboardBackend,
      token: row.token,
      writtenAtMs: row.written_at_ms,
      predictionTimestampMs: row.prediction_timestamp_ms,
      predictionSequence: row.prediction_sequence,
    };
    if (typeof row.owner_pid === "number") state.ownerPid = row.owner_pid;
    if (typeof row.prediction_id === "string") state.predictionId = row.prediction_id;
    return state;
  } catch {
    return null;
  }
}

function saveOwnerStateToDb(db: TabDatabase, state: ClipboardOwnershipState): void {
  try {
    db.transaction(() => {
      db.run(
        `INSERT INTO clipboard_ownership (
          singleton_id, backend, token, owner_pid, prediction_id,
          written_at_ms, prediction_timestamp_ms, prediction_sequence
        ) VALUES (1, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(singleton_id) DO UPDATE SET
          backend = excluded.backend,
          token = excluded.token,
          owner_pid = excluded.owner_pid,
          prediction_id = excluded.prediction_id,
          written_at_ms = excluded.written_at_ms,
          prediction_timestamp_ms = excluded.prediction_timestamp_ms,
          prediction_sequence = excluded.prediction_sequence`,
        [
          state.backend,
          state.token,
          state.ownerPid ?? null,
          state.predictionId ?? null,
          state.writtenAtMs,
          state.predictionTimestampMs,
          state.predictionSequence,
        ],
      );
    });
  } catch {
    // Non-fatal: never disrupt host agent if SQLite write fails.
  }
}

export class ClipboardManager {
  private readonly config: ClipboardConfig;
  private readonly deps: ClipboardRuntimeDeps;
  private readonly db?: TabDatabase;
  private readonly ownerStatePath?: string;
  private lastOwnership: ClipboardOwnershipState | null;

  constructor(options: ClipboardManagerOptions = {}) {
    this.config = {
      ...DEFAULT_CLIPBOARD_CONFIG,
      ...options.config,
    };
    this.deps = options.deps ?? createDefaultClipboardDeps();
    this.db = options.db;
    this.ownerStatePath = options.ownerStatePath;
    this.lastOwnership = this.reloadOwnership();
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  private reloadOwnership(): ClipboardOwnershipState | null {
    if (this.db) {
      const loaded = loadOwnerStateFromDb(this.db);
      this.lastOwnership = loaded;
      return loaded;
    }
    if (this.ownerStatePath) {
      const loaded = loadOwnerState(this.ownerStatePath);
      this.lastOwnership = loaded;
      return loaded;
    }
    return this.lastOwnership;
  }

  private persistOwnership(state: ClipboardOwnershipState): void {
    this.lastOwnership = state;
    if (this.db) {
      saveOwnerStateToDb(this.db, state);
      return;
    }
    if (this.ownerStatePath) {
      saveOwnerState(this.ownerStatePath, state);
    }
  }

  /** Inspect last recorded write-only ownership metadata (never contains clipboard text). */
  getLastOwnership(): ClipboardOwnershipState | null {
    const current = this.reloadOwnership();
    return current ? { ...current } : null;
  }

  /** Clear ownership tracking (useful in tests or after explicit reset). */
  reset(): void {
    this.lastOwnership = null;
    if (this.db) {
      try {
        this.db.run("DELETE FROM clipboard_ownership WHERE singleton_id = 1");
      } catch {
        // Ignore
      }
    }
  }

  /**
   * Capture content-free clipboard metadata BEFORE prediction starts.
   * Safe across all platforms and never throws.
   */
  async captureClipboardState(): Promise<ClipboardStateSnapshot> {
    const capturedAtMs = this.now();
    try {
      const detected = detectClipboardBackend(this.deps, this.config);
      if (detected.backend === "none") {
        return {
          backend: "none",
          isRemoteSsh: detected.isRemoteSsh,
          isHeadless: detected.isHeadless,
          changeToken: null,
          capturedAtMs,
        };
      }

      const changeToken = detected.supportsChangeToken
        ? await readClipboardChangeToken(detected.backend, this.deps)
        : null;

      return {
        backend: detected.backend,
        isRemoteSsh: false,
        isHeadless: false,
        changeToken,
        capturedAtMs,
      };
    } catch {
      return {
        backend: "none",
        isRemoteSsh: false,
        isHeadless: true,
        changeToken: null,
        capturedAtMs,
      };
    }
  }

  private isStaleComparedToLastWrite(request: ClipboardWriteRequest): boolean {
    if (!this.lastOwnership) return false;

    if (
      request.predictionSequence !== undefined &&
      this.lastOwnership.predictionSequence !== null
    ) {
      return request.predictionSequence <= this.lastOwnership.predictionSequence;
    }

    return request.predictionTimestampMs <= this.lastOwnership.predictionTimestampMs;
  }

  /**
   * Write a validated prediction suggestion to the host clipboard with full
   * staleness, session-mutation, and content-free change-token guards.
   *
   * NEVER throws unhandled errors.
   */
  async writeSuggestion(request: ClipboardWriteRequest): Promise<ClipboardDeliveryResult> {
    try {
      const manual = request.manual === true;

      // 0. Disabled mode (manual `tab clip` still permitted)
      if (!manual && this.config.mode === "off") {
        return {
          status: "skipped_disabled",
          clipboardStatus: "skipped_disabled",
          backend: "none",
          reason: "Clipboard auto-write disabled (mode=off)",
          queuedOnly: true,
        };
      }

      // 1. Non-empty text check
      if (!request.text || !request.text.trim()) {
        return {
          status: "failed",
          clipboardStatus: "failed",
          backend: "none",
          reason: "Refused to write empty text to clipboard",
          queuedOnly: true,
        };
      }

      // 2. Session mutation guard
      if (!manual && request.sessionMutated === true) {
        return {
          status: "skipped_session_mutated",
          clipboardStatus: "skipped_disabled",
          backend: "none",
          reason: "Session mutated while prediction was running",
          queuedOnly: true,
        };
      }

      // Reload latest cross-process ownership metadata before staleness & guard checks
      this.reloadOwnership();

      // 3. Late / stale prediction guard (older predictions never overwrite newer writes)
      if (!manual && this.isStaleComparedToLastWrite(request)) {
        return {
          status: "skipped_stale",
          clipboardStatus: "skipped_disabled",
          backend: this.lastOwnership?.backend ?? "none",
          reason: "Late stale prediction superseded by a newer clipboard recommendation",
          queuedOnly: true,
        };
      }

      // 4. Platform / SSH / headless detection
      const detected = detectClipboardBackend(this.deps, this.config);
      if (detected.backend === "none") {
        return {
          status: "fallback_queue",
          clipboardStatus: detected.isRemoteSsh ? "skipped_remote_ssh" : "skipped_headless",
          backend: "none",
          reason: detected.reason ?? "System clipboard unavailable; falling back to local queue",
          queuedOnly: true,
        };
      }

      // 5. Content-free changeToken & ownership checks (zero clipboard reads!)
      const changeTokenBefore = request.stateBefore?.changeToken ?? null;
      const currentToken = detected.supportsChangeToken
        ? await readClipboardChangeToken(detected.backend, this.deps)
        : null;

      if (!manual) {
        // 5a. Did the user copy something WHILE prediction was running?
        if (
          changeTokenBefore !== null &&
          currentToken !== null &&
          currentToken !== changeTokenBefore
        ) {
          return {
            status: "skipped_clipboard_changed",
            clipboardStatus: "skipped_user_owns_clipboard",
            backend: detected.backend,
            changeTokenBefore,
            changeTokenAfter: currentToken,
            reason: "Clipboard change count advanced while prediction was in flight",
            queuedOnly: true,
          };
        }

        // 5b. Guard-mode ownership check against our previous write
        if (this.config.mode === "guard" && this.lastOwnership) {
          if (
            detected.supportsChangeToken &&
            this.lastOwnership.token !== null &&
            currentToken !== null &&
            currentToken !== this.lastOwnership.token
          ) {
            return {
              status: "skipped_user_owns_clipboard",
              clipboardStatus: "skipped_user_owns_clipboard",
              backend: detected.backend,
              changeTokenBefore,
              changeTokenAfter: currentToken,
              reason: "User modified clipboard since last tab write",
              queuedOnly: true,
            };
          }

          if (
            !detected.supportsChangeToken &&
            this.lastOwnership.backend === detected.backend
          ) {
            const ownerPid = this.lastOwnership.ownerPid;
            const stillOwned =
              ownerPid !== undefined &&
              this.deps.isOwnerProcessAlive !== undefined &&
              this.deps.isOwnerProcessAlive(ownerPid, detected.backend);
            if (!stillOwned) {
              return {
                status: "skipped_user_owns_clipboard",
                clipboardStatus: "skipped_user_owns_clipboard",
                backend: detected.backend,
                reason:
                  ownerPid === undefined
                    ? "Previous Linux clipboard owner PID is absent; failing closed in guard mode"
                    : "Previous Linux clipboard owner process exited (another app claimed clipboard)",
                queuedOnly: true,
              };
            }
          }
        }
      }

      // 6. Execute write-only backend command
      const writeOutcome = await writeToClipboardBackend(detected.backend, request.text, this.deps);
      if (!writeOutcome.ok) {
        return {
          status: "failed",
          clipboardStatus: "failed",
          backend: detected.backend,
          changeTokenBefore,
          reason: writeOutcome.errorMessage ?? `Clipboard write via ${detected.backend} failed`,
          queuedOnly: true,
        };
      }

      // 7. Capture post-write content-free ownership token
      let tokenAfter: string | null = null;
      if (detected.supportsChangeToken) {
        tokenAfter = await readClipboardChangeToken(detected.backend, this.deps);
      } else if (writeOutcome.ownerPid !== undefined) {
        tokenAfter = `linux:${detected.backend}:${writeOutcome.ownerPid}`;
      }

      const nextOwnership: ClipboardOwnershipState = {
        backend: detected.backend,
        token: tokenAfter,
        writtenAtMs: this.now(),
        predictionTimestampMs: request.predictionTimestampMs,
        predictionSequence: request.predictionSequence ?? null,
      };
      if (writeOutcome.ownerPid !== undefined) {
        nextOwnership.ownerPid = writeOutcome.ownerPid;
      }
      if (request.predictionId !== undefined) {
        nextOwnership.predictionId = request.predictionId;
      }

      this.persistOwnership(nextOwnership);

      const result: ClipboardDeliveryResult = {
        status: "written",
        clipboardStatus: "written",
        backend: detected.backend,
        changeTokenBefore,
        changeTokenAfter: tokenAfter,
        queuedOnly: false,
      };
      if (tokenAfter !== null) {
        result.ownershipToken = tokenAfter;
      }
      return result;
    } catch (err) {
      return {
        status: "failed",
        clipboardStatus: "failed",
        backend: "none",
        reason: err instanceof Error ? err.message : String(err),
        queuedOnly: true,
      };
    }
  }

  /**
   * Explicit manual clipboard copy (`tab clip [id]`), supporting optional
   * opt-in OSC 52 fallback over SSH terminals. Never throws.
   */
  async writeManual(
    text: string,
    options: { osc52?: boolean; predictionId?: string } = {},
  ): Promise<ClipboardDeliveryResult> {
    try {
      if (options.osc52 === true) {
        const oscRes = writeOsc52Clipboard(text, this.deps, {
          osc52: this.config.osc52 || options.osc52,
        });
        return {
          status: oscRes.status === "written" ? "written" : "failed",
          clipboardStatus: oscRes.status,
          backend: "osc52",
          reason: oscRes.reason,
          queuedOnly: oscRes.status !== "written",
        };
      }

      return await this.writeSuggestion({
        text,
        predictionId: options.predictionId,
        predictionTimestampMs: this.now(),
        manual: true,
      });
    } catch (err) {
      return {
        status: "failed",
        clipboardStatus: "failed",
        backend: "none",
        reason: err instanceof Error ? err.message : String(err),
        queuedOnly: true,
      };
    }
  }
}

export function createClipboardManager(options?: ClipboardManagerOptions): ClipboardManager {
  return new ClipboardManager(options);
}
