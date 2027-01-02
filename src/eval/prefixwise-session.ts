/**
 * Session-Level Cache-Miss Aggregation & Privacy-Safe Markdown Diagnostics.
 */

import { CACHE_MISS_CAUSE_METADATA, type CacheMissCauseCode } from "./prefixwise-causes.ts";
import {
  classifyCacheTurn,
  type CacheMissClassification,
  type CacheTurnObservation,
  type CacheTurnOutcome,
  type ClassifyCacheTurnOptions,
} from "./prefixwise-classifier.ts";

export interface CacheSessionDiagnosticsReport {
  turnsClassified: number;
  sessionsEvaluated: number;
  primaryCauseCounts: Partial<Record<CacheMissCauseCode, number>>;
  allCauseCounts: Partial<Record<CacheMissCauseCode, number>>;
  multiCauseTurns: number;
  unverifiedProviderTurns: number;
  topRemediations: Array<{ cause: CacheMissCauseCode; count: number; remediation: string }>;
  turnClassifications: Array<{
    turnIndex: number;
    sessionId: string;
    primary: CacheMissCauseCode;
    secondary: CacheMissCauseCode[];
    cacheAgeSeconds: number | null;
    firstChangedLocation: string | null;
    cacheOutcome: CacheTurnOutcome;
  }>;
}

/**
 * Classify a sequence of turns (grouped per `sessionId`) and aggregate
 * primary + secondary cause distributions, per-turn results, and remediations.
 */
export function classifyCacheSession(
  turns: readonly CacheTurnObservation[],
  options: ClassifyCacheTurnOptions = {},
): { report: CacheSessionDiagnosticsReport; perTurn: CacheMissClassification[] } {
  const prevBySession = new Map<string, CacheTurnObservation>();
  const primaryCauseCounts: Partial<Record<CacheMissCauseCode, number>> = {};
  const allCauseCounts: Partial<Record<CacheMissCauseCode, number>> = {};
  const turnClassifications: CacheSessionDiagnosticsReport["turnClassifications"] = [];
  const perTurn: CacheMissClassification[] = [];
  let multiCauseTurns = 0;
  let unverifiedProviderTurns = 0;

  for (let i = 0; i < turns.length; i++) {
    const cur = turns[i]!;
    const sessionId = cur.sessionId?.trim() || "__default__";
    const prev = prevBySession.get(sessionId) ?? null;
    const result = classifyCacheTurn(cur, prev, options);
    prevBySession.set(sessionId, cur);
    perTurn.push(result);

    primaryCauseCounts[result.primary] = (primaryCauseCounts[result.primary] ?? 0) + 1;
    allCauseCounts[result.primary] = (allCauseCounts[result.primary] ?? 0) + 1;
    for (const sec of result.secondary) allCauseCounts[sec] = (allCauseCounts[sec] ?? 0) + 1;
    if (result.secondary.length > 0) multiCauseTurns++;
    if (!result.providerSpec.prefixOrderVerified) unverifiedProviderTurns++;

    turnClassifications.push({
      turnIndex: cur.turnIndex ?? i,
      sessionId,
      primary: result.primary,
      secondary: result.secondary,
      cacheAgeSeconds: result.cacheAgeSeconds,
      firstChangedLocation: result.firstChanged?.location ?? null,
      cacheOutcome: result.cacheOutcome,
    });
  }

  const topRemediations = (Object.entries(allCauseCounts) as Array<[CacheMissCauseCode, number]>)
    .filter(([code]) => CACHE_MISS_CAUSE_METADATA[code].severity === "miss")
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([cause, count]) => ({
      cause,
      count,
      remediation: CACHE_MISS_CAUSE_METADATA[cause].remediation,
    }));

  return {
    report: {
      turnsClassified: turns.length,
      sessionsEvaluated: prevBySession.size,
      primaryCauseCounts,
      allCauseCounts,
      multiCauseTurns,
      unverifiedProviderTurns,
      topRemediations,
      turnClassifications,
    },
    perTurn,
  };
}

/** Format a `CacheSessionDiagnosticsReport` as concise privacy-safe Markdown. */
export function formatCacheDiagnosticsMarkdown(report: CacheSessionDiagnosticsReport): string {
  const lines: string[] = [
    "## Cache Miss Attribution & Diagnostics (19-Cause Classifier)",
    "",
    `- **Turns Classified:** ${report.turnsClassified} across ${report.sessionsEvaluated} session(s) (multi-cause turns=${report.multiCauseTurns}, unverified-provider turns=${report.unverifiedProviderTurns})`,
  ];
  const primarySummary = Object.entries(report.primaryCauseCounts)
    .sort((a, b) => (b[1] ?? 0) - (a[1] ?? 0))
    .map(([k, v]) => `${k}=${v}`)
    .join(", ");
  lines.push(`- **Primary Causes:** ${primarySummary || "none"}`);
  if (report.topRemediations.length > 0) {
    lines.push("- **Top Remediations:**");
    for (const item of report.topRemediations) {
      lines.push(`  - \`${item.cause}\` (${item.count}x): ${item.remediation}`);
    }
  }
  return lines.join("\n");
}
