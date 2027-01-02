/**
 * Structural & Breakpoint Cache-Miss Cause Extraction.
 *
 * Maps privacy-preserving `PromptFingerprintDiff` results into typed
 * `DetectedCauseDetail` records without ever accessing raw prompt text.
 */

import {
  CACHE_MISS_CAUSE_METADATA,
  type CacheMissCauseCode,
  type CacheMissCauseSeverity,
} from "./prefixwise-causes.ts";
import { diffPromptFingerprints } from "./prefixwise-diff.ts";
import type { FirstChangedSegment, PromptPrefixFingerprint } from "./prefixwise-fingerprint.ts";
import type { PrefixSectionName, ProviderPrefixSpec } from "./prefixwise-specs.ts";

export interface DetectedCauseDetail {
  cause: CacheMissCauseCode;
  severity: CacheMissCauseSeverity;
  section?: PrefixSectionName;
  summary: string;
  remediation: string;
  firstChanged: FirstChangedSegment | null;
  evidence: Record<string, string | number | boolean | null>;
}

export function makeCauseDetail(
  cause: CacheMissCauseCode,
  summary: string,
  evidence: Record<string, string | number | boolean | null>,
  options: { section?: PrefixSectionName; firstChanged?: FirstChangedSegment | null } = {},
): DetectedCauseDetail {
  const meta = CACHE_MISS_CAUSE_METADATA[cause];
  return {
    cause,
    severity: meta.severity,
    section: options.section,
    summary,
    remediation: meta.remediation,
    firstChanged: options.firstChanged ?? null,
    evidence,
  };
}

/**
 * Extract all structural & breakpoint invalidation causes between two
 * privacy-preserving `PromptPrefixFingerprint` snapshots.
 */
export function collectStructuralCauses(
  prevFingerprint: PromptPrefixFingerprint | null | undefined,
  curFingerprint: PromptPrefixFingerprint | null | undefined,
  providerSpec: ProviderPrefixSpec,
  detected: DetectedCauseDetail[],
  caveats: string[],
): { structuralDiffFound: boolean; fingerprintConfirmedUnchanged: boolean } {
  let structuralDiffFound = false;
  let fingerprintConfirmedUnchanged = false;

  if (prevFingerprint && curFingerprint) {
    const diff = diffPromptFingerprints(prevFingerprint, curFingerprint, {
      minPrefixTokens: providerSpec.minPrefixVerified ? providerSpec.minPrefixTokens : null,
      supportsExplicitBreakpoints: providerSpec.supportsExplicitBreakpoints,
    });
    if (diff.saltMismatch) {
      caveats.push(
        "Previous and current turn fingerprints used different HMAC salts; structural diff skipped.",
      );
      return { structuralDiffFound, fingerprintConfirmedUnchanged };
    }

    if (diff.tools.status === "reserialized") {
      structuralDiffFound = true;
      detected.push(
        makeCauseDetail(
          "TOOL_RESERIALIZE",
          diff.tools.reordered
            ? "Semantically identical tool definitions were reordered in the request array."
            : "Semantically identical tool definitions serialized with different JSON key order.",
          { reordered: diff.tools.reordered },
          { section: "tools", firstChanged: diff.tools.firstChanged },
        ),
      );
    } else if (diff.tools.status === "changed") {
      structuralDiffFound = true;
      detected.push(
        makeCauseDetail(
          "TOOL_CHANGED",
          "Tool definitions semantically changed (added, removed, or schema modified).",
          { location: diff.tools.firstChanged?.location ?? null },
          { section: "tools", firstChanged: diff.tools.firstChanged },
        ),
      );
    } else if (diff.tools.status === "whitespace_only") {
      structuralDiffFound = true;
      detected.push(
        makeCauseDetail(
          "WHITESPACE_ONLY",
          "Tool definitions changed only in whitespace/formatting.",
          { section: "tools" },
          { section: "tools", firstChanged: diff.tools.firstChanged },
        ),
      );
    }

    if (diff.system.status === "volatile_tail") {
      structuralDiffFound = true;
      detected.push(
        makeCauseDetail(
          "VOLATILE_SYSTEM",
          `System prompt mutated near its tail (near_end=${diff.system.relativeOffset ?? 1} >= 0.9).`,
          {
            relativeOffset: diff.system.relativeOffset,
            nearEnd: true,
            volatilePatterns: diff.system.volatilePatternNames.join(",") || null,
          },
          { section: "system", firstChanged: diff.system.firstChanged },
        ),
      );
    } else if (diff.system.status === "changed") {
      structuralDiffFound = true;
      detected.push(
        makeCauseDetail(
          "SYSTEM_CHANGED",
          `System prompt changed structurally at relative offset ${diff.system.relativeOffset ?? 0}.`,
          { relativeOffset: diff.system.relativeOffset, nearEnd: false },
          { section: "system", firstChanged: diff.system.firstChanged },
        ),
      );
    } else if (diff.system.status === "whitespace_only") {
      structuralDiffFound = true;
      detected.push(
        makeCauseDetail(
          "WHITESPACE_ONLY",
          "System prompt changed only in whitespace or line endings (CRLF/LF/trailing spaces).",
          { section: "system", relativeOffset: diff.system.relativeOffset },
          { section: "system", firstChanged: diff.system.firstChanged },
        ),
      );
    }

    if (diff.messages.status === "truncated") {
      structuralDiffFound = true;
      detected.push(
        makeCauseDetail(
          "HISTORY_TRUNCATED",
          `Conversation history truncated/compacted (${diff.messages.prevCount} -> ${diff.messages.curCount} messages).`,
          { prevCount: diff.messages.prevCount, curCount: diff.messages.curCount },
          { section: "messages", firstChanged: diff.messages.firstChanged },
        ),
      );
    } else if (diff.messages.status === "edited") {
      structuralDiffFound = true;
      detected.push(
        makeCauseDetail(
          "HISTORY_EDIT",
          "Earlier conversation history message was mutated in place.",
          { location: diff.messages.firstChanged?.location ?? null },
          { section: "messages", firstChanged: diff.messages.firstChanged },
        ),
      );
    } else if (diff.messages.status === "whitespace_only") {
      structuralDiffFound = true;
      detected.push(
        makeCauseDetail(
          "WHITESPACE_ONLY",
          "Prior conversation message changed only in whitespace.",
          { section: "messages" },
          { section: "messages", firstChanged: diff.messages.firstChanged },
        ),
      );
    }

    if (diff.breakpoints.misplaced) {
      structuralDiffFound = true;
      detected.push(
        makeCauseDetail(
          "BREAKPOINT_MISPLACED",
          diff.breakpoints.reasons.join(" "),
          { reasonCount: diff.breakpoints.reasons.length },
          {
            section: diff.breakpoints.firstChanged?.section,
            firstChanged: diff.breakpoints.firstChanged,
          },
        ),
      );
    }

    if (!structuralDiffFound) fingerprintConfirmedUnchanged = true;
  } else if (curFingerprint && providerSpec.supportsExplicitBreakpoints) {
    const minP = providerSpec.minPrefixVerified ? providerSpec.minPrefixTokens : null;
    const hasVolatileSys = curFingerprint.system.some((s) => s.hasVolatilePatterns);
    const bpReasons: string[] = [];
    for (const bp of curFingerprint.breakpoints) {
      if (minP !== null && bp.estimatedTokensBefore < minP) {
        bpReasons.push(
          `Breakpoint at ${bp.section}[${bp.blockIndex}] covers ~${bp.estimatedTokensBefore} tokens (< min_prefix ${minP}).`,
        );
      }
      if (hasVolatileSys && bp.section === "messages") {
        bpReasons.push(`Breakpoint at messages[${bp.blockIndex}] sits after a volatile system block.`);
      }
    }
    if (bpReasons.length > 0) {
      detected.push(
        makeCauseDetail("BREAKPOINT_MISPLACED", bpReasons.join(" "), {
          reasonCount: bpReasons.length,
        }),
      );
    }
  }

  return { structuralDiffFound, fingerprintConfirmedUnchanged };
}
