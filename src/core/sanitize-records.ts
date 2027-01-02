/**
 * Canonical secret-redaction sanitizers for all prediction persistence exits.
 *
 * Ensures SQLite (`predictions`, `cache_telemetry`, `suggestion_queue`,
 * `calibration_records`), `latest.json`, `statusline.json`, Pi UI, and
 * temporary hook payload files never persist unredacted secrets, and that
 * `suggestionSha256` is always computed from the redacted suggestion text.
 */

import { redactSecrets, sha256 } from "./security.ts";
import type {
  CacheMetrics,
  CalibrationRecord,
  PredictionRecord,
  SuggestionCandidate,
  SuggestionQueueItem,
} from "./types.ts";

/** Redact secrets from suggestion alternate candidates. */
export function sanitizeSuggestionAlternates(
  alternates: readonly SuggestionCandidate[] | undefined,
): SuggestionCandidate[] | undefined {
  if (!alternates) return undefined;
  return alternates.map((alt) => ({
    ...alt,
    text: redactSecrets(alt.text),
    rationale: redactSecrets(alt.rationale),
  }));
}

/** Redact secrets from `CacheMetrics.reason`. */
export function sanitizeCacheMetrics(metrics: CacheMetrics): CacheMetrics {
  if (typeof metrics.reason !== "string") {
    return { ...metrics };
  }
  return {
    ...metrics,
    reason: redactSecrets(metrics.reason),
  };
}

/**
 * Canonically sanitize a `PredictionRecord` before persistence or UI delivery.
 * Always recomputes `suggestionSha256` from the redacted suggestion text.
 */
export function sanitizePredictionRecord(record: PredictionRecord): PredictionRecord {
  const safeSuggestion = record.suggestion !== null ? redactSecrets(record.suggestion) : null;
  const safeAlternates = sanitizeSuggestionAlternates(record.alternates);
  const safeHumanRequiredReason =
    typeof record.humanRequiredReason === "string"
      ? redactSecrets(record.humanRequiredReason)
      : record.humanRequiredReason;

  return {
    ...record,
    suggestion: safeSuggestion,
    suggestionSha256: safeSuggestion ? sha256(safeSuggestion) : null,
    ...(safeAlternates !== undefined ? { alternates: safeAlternates } : {}),
    reasoning: redactSecrets(record.reasoning),
    humanRequiredReason: safeHumanRequiredReason ?? null,
    cacheMetrics: sanitizeCacheMetrics(record.cacheMetrics),
  };
}

/** Canonically sanitize a `SuggestionQueueItem` before SQLite or `latest.json` persistence. */
export function sanitizeQueueItem(item: SuggestionQueueItem): SuggestionQueueItem {
  const safeAlternates = sanitizeSuggestionAlternates(item.alternates);
  return {
    ...item,
    text: redactSecrets(item.text),
    ...(safeAlternates !== undefined ? { alternates: safeAlternates } : {}),
    reasoning: redactSecrets(item.reasoning),
  };
}

/** Canonically sanitize a `CalibrationRecord` before SQLite persistence. */
export function sanitizeCalibrationRecord(record: CalibrationRecord): CalibrationRecord {
  return {
    ...record,
    predictedText: record.predictedText !== null ? redactSecrets(record.predictedText) : null,
    actualUserText: record.actualUserText !== null ? redactSecrets(record.actualUserText) : null,
    editInsight:
      typeof record.editInsight === "string"
        ? redactSecrets(record.editInsight)
        : record.editInsight ?? null,
  };
}

/**
 * Recursively redact secret patterns inside JSON-compatible values while
 * preserving structural types (used for temporary hook payload files).
 */
export function redactSecretsDeep(value: unknown): unknown {
  if (typeof value === "string") {
    return redactSecrets(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactSecretsDeep(item));
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = redactSecretsDeep(v);
    }
    return out;
  }
  return value;
}

/** Redact secrets in a serialized JSON payload string without breaking JSON validity. */
export function redactJsonPayloadString(rawText: string): string {
  try {
    const parsed: unknown = JSON.parse(rawText);
    return JSON.stringify(redactSecretsDeep(parsed));
  } catch {
    return redactSecrets(rawText);
  }
}
