/**
 * Dual-Citizen Architecture: clean separation between the human-oriented
 * surface and the sanitized machine-readable JSON/CLI contract for agents.
 *
 * Guarantees:
 * - Zero raw credential leakage across all `--json` CLI outputs.
 * - Strict `noAI` / `no_ai` / `[noAI]` redaction so agents never ingest
 *   user-excluded content.
 * - Explicit permission boundaries and human override/interrupt/rollback
 *   parity metadata for machine callers.
 */

import { redactSecrets } from "../core/index.ts";

export type MachinePermissionBoundary =
  | "read_only"
  | "local_state_write"
  | "host_config_write";

export interface MachineContractMetadata {
  readonly schemaVersion: 1;
  readonly surface: "machine";
  readonly sanitized: true;
  readonly permissionBoundary: MachinePermissionBoundary;
  readonly humanControl: {
    readonly override: string;
    readonly interrupt: string;
    readonly rollback: string;
  };
}

const SENSITIVE_FIELD_KEY_RE =
  /^(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|bearer[_-]?token|secret(?:[_-]?key)?|password|passwd|private[_-]?key|client[_-]?secret|authorization|cookie|set[_-]?cookie|session[_-]?secret|credential(?:s)?)$/i;

const NO_AI_INLINE_RE = /(?:\[noai\]|<!--\s*noai\s*-->|#noai\b)/i;

const NO_AI_CONTENT_KEYS = new Set([
  "text",
  "content",
  "suggestion",
  "copiedText",
  "rawResponse",
  "snippet",
  "markdown",
  "reasoning",
  "excerpt",
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasNoAiMarker(record: Record<string, unknown>): boolean {
  if (record.noAI === true || record.noAi === true || record.no_ai === true) {
    return true;
  }
  if (Array.isArray(record.tags)) {
    return record.tags.some(
      (tag) => typeof tag === "string" && tag.trim().toLowerCase() === "noai",
    );
  }
  return false;
}

function sanitizeStringValue(value: string, respectNoAi: boolean): string {
  if (!value) return value;
  if (respectNoAi && NO_AI_INLINE_RE.test(value)) {
    return "[REDACTED_NO_AI]";
  }
  return redactSecrets(value);
}

/**
 * Recursively sanitize any JSON-serializable machine payload before emitting it
 * over stdout:
 * 1. Redacts credentials/secrets inside strings via `redactSecrets()`.
 * 2. Redacts values stored under sensitive credential field names.
 * 3. Redacts content marked with `noAI` / `no_ai` / `[noAI]` opt-out markers.
 * 4. Drops raw `stack` trace strings from serialized objects.
 */
export function sanitizeMachinePayload<T>(
  payload: T,
  options: { respectNoAi?: boolean } = {},
): T {
  const respectNoAi = options.respectNoAi !== false;
  const ancestors = new WeakSet<object>();

  const walk = (value: unknown, parentNoAi: boolean): unknown => {
    if (typeof value === "string") {
      return parentNoAi ? "[REDACTED_NO_AI]" : sanitizeStringValue(value, respectNoAi);
    }
    if (value === null || typeof value !== "object") {
      return value;
    }
    if (ancestors.has(value)) {
      return "[Circular]";
    }
    ancestors.add(value);
    try {
      if (Array.isArray(value)) {
        return value.map((item) => walk(item, parentNoAi));
      }

      if (!isPlainRecord(value)) {
        return value;
      }

      const recordNoAi = parentNoAi || (respectNoAi && hasNoAiMarker(value));
      const out: Record<string, unknown> = {};
      for (const [key, entryVal] of Object.entries(value)) {
        if (key === "stack" && typeof entryVal === "string") {
          continue;
        }
        if (SENSITIVE_FIELD_KEY_RE.test(key) && typeof entryVal === "string" && entryVal.length > 0) {
          out[key] = "[REDACTED_SENSITIVE_FIELD]";
          continue;
        }
        if (recordNoAi && NO_AI_CONTENT_KEYS.has(key) && typeof entryVal === "string") {
          out[key] = "[REDACTED_NO_AI]";
          continue;
        }
        out[key] = walk(entryVal, recordNoAi && NO_AI_CONTENT_KEYS.has(key));
      }
      return out;
    } finally {
      ancestors.delete(value);
    }
  };

  return walk(payload, false) as T;
}

/**
 * Build explicit machine-readable contract metadata declaring permission
 * boundaries and human override/interrupt/rollback parity.
 */
export function buildMachineContract(options: {
  permissionBoundary: MachinePermissionBoundary;
  override?: string;
  interrupt?: string;
  rollback?: string;
}): MachineContractMetadata {
  return {
    schemaVersion: 1,
    surface: "machine",
    sanitized: true,
    permissionBoundary: options.permissionBoundary,
    humanControl: {
      override: options.override ?? "tab clip latest",
      interrupt: options.interrupt ?? 'tab v2 disarm --scope "*"',
      rollback: options.rollback ?? "tab soul undo",
    },
  };
}
