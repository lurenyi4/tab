/**
 * Privacy-Preserving Prompt Fingerprint Diffing & First-Changed Pinpointing.
 *
 * Operates exclusively on HMAC-SHA256 `PromptPrefixFingerprint` objects — never
 * accesses raw prompt text — and pinpoints exact changed byte ranges such as
 * `system[0] @ bytes 512..576`.
 */

import {
  VOLATILE_SYSTEM_NEAR_END_THRESHOLD,
  type ByteRange,
  type FirstChangedSegment,
  type MessageBlockFingerprint,
  type PromptPrefixFingerprint,
  type SystemBlockFingerprint,
  type ToolDefFingerprint,
} from "./prefixwise-fingerprint.ts";
import type { PrefixSectionName } from "./prefixwise-specs.ts";

export interface SystemDiffResult {
  status: "unchanged" | "whitespace_only" | "volatile_tail" | "changed";
  relativeOffset: number | null;
  firstChanged: FirstChangedSegment | null;
  volatilePatternNames: string[];
}

export interface ToolsDiffResult {
  status: "unchanged" | "whitespace_only" | "reserialized" | "changed";
  firstChanged: FirstChangedSegment | null;
  reordered: boolean;
}

export interface MessagesDiffResult {
  status: "unchanged" | "whitespace_only" | "edited" | "truncated";
  firstChanged: FirstChangedSegment | null;
  prevCount: number;
  curCount: number;
}

export interface BreakpointDiffResult {
  misplaced: boolean;
  reasons: string[];
  firstChanged: FirstChangedSegment | null;
}

export interface PromptFingerprintDiff {
  saltMismatch: boolean;
  system: SystemDiffResult;
  tools: ToolsDiffResult;
  messages: MessagesDiffResult;
  breakpoints: BreakpointDiffResult;
}

function formatLocation(section: PrefixSectionName, blockIndex: number, range: ByteRange): string {
  return `${section}[${blockIndex}] @ bytes ${range.start}..${range.end}`;
}

function findFirstDifferingChunk(
  prevChunks: readonly string[],
  curChunks: readonly string[],
  chunkSize: number,
  prevBytes: number,
  curBytes: number,
): { byteRange: ByteRange; prevDigest: string | null; curDigest: string | null } {
  const maxLen = Math.max(prevChunks.length, curChunks.length);
  for (let i = 0; i < maxLen; i++) {
    if (prevChunks[i] !== curChunks[i]) {
      const start = i * chunkSize;
      const end = Math.min(Math.max(prevBytes, curBytes), start + chunkSize);
      return {
        byteRange: { start, end: Math.max(start, end) },
        prevDigest: prevChunks[i] ?? null,
        curDigest: curChunks[i] ?? null,
      };
    }
  }
  return {
    byteRange: { start: Math.min(prevBytes, curBytes), end: Math.max(prevBytes, curBytes) },
    prevDigest: null,
    curDigest: null,
  };
}

function diffSystemBlocks(
  prev: readonly SystemBlockFingerprint[],
  cur: readonly SystemBlockFingerprint[],
): SystemDiffResult {
  const prevTotalBytes = prev.reduce((sum, b) => sum + b.byteLength, 0);
  const volatileNames = [...new Set(cur.flatMap((b) => b.volatilePatternNames))];

  if (prev.length === cur.length && prev.every((b, i) => b.hmac === cur[i]!.hmac)) {
    return {
      status: "unchanged",
      relativeOffset: null,
      firstChanged: null,
      volatilePatternNames: volatileNames,
    };
  }

  if (
    prev.length === cur.length &&
    prev.every((b, i) => b.normalizedHmac === cur[i]!.normalizedHmac)
  ) {
    let blockIdx = 0;
    let offsetBefore = 0;
    for (let i = 0; i < prev.length; i++) {
      if (prev[i]!.hmac !== cur[i]!.hmac) {
        blockIdx = i;
        break;
      }
      offsetBefore += prev[i]!.byteLength;
    }
    const p = prev[blockIdx]!;
    const c = cur[blockIdx]!;
    const chunkDiff = findFirstDifferingChunk(
      p.chunkHmacs,
      c.chunkHmacs,
      p.chunkSize,
      p.byteLength,
      c.byteLength,
    );
    const relOffset =
      prevTotalBytes > 0
        ? Number(Math.min(1, (offsetBefore + chunkDiff.byteRange.start) / prevTotalBytes).toFixed(4))
        : 0;
    return {
      status: "whitespace_only",
      relativeOffset: relOffset,
      firstChanged: {
        section: "system",
        blockIndex: blockIdx,
        byteRange: chunkDiff.byteRange,
        relativeOffset: relOffset,
        prevDigest: chunkDiff.prevDigest ?? p.hmac.slice(0, 16),
        curDigest: chunkDiff.curDigest ?? c.hmac.slice(0, 16),
        location: formatLocation("system", blockIdx, chunkDiff.byteRange),
      },
      volatilePatternNames: volatileNames,
    };
  }

  let bytesBefore = 0;
  const minCount = Math.min(prev.length, cur.length);
  for (let i = 0; i < minCount; i++) {
    const p = prev[i]!;
    const c = cur[i]!;
    if (p.hmac !== c.hmac) {
      const chunkDiff = findFirstDifferingChunk(
        p.chunkHmacs,
        c.chunkHmacs,
        p.chunkSize,
        p.byteLength,
        c.byteLength,
      );
      const relOffset =
        prevTotalBytes > 0
          ? Number(Math.min(1, (bytesBefore + chunkDiff.byteRange.start) / prevTotalBytes).toFixed(4))
          : 0;
      const isTailVolatile = relOffset >= VOLATILE_SYSTEM_NEAR_END_THRESHOLD;
      return {
        status: isTailVolatile ? "volatile_tail" : "changed",
        relativeOffset: relOffset,
        firstChanged: {
          section: "system",
          blockIndex: i,
          byteRange: chunkDiff.byteRange,
          relativeOffset: relOffset,
          prevDigest: chunkDiff.prevDigest ?? p.hmac.slice(0, 16),
          curDigest: chunkDiff.curDigest ?? c.hmac.slice(0, 16),
          location: formatLocation("system", i, chunkDiff.byteRange),
        },
        volatilePatternNames: volatileNames,
      };
    }
    bytesBefore += p.byteLength;
  }

  const blockIdx = minCount;
  const targetBytes =
    cur.length > prev.length
      ? (cur[blockIdx]?.byteLength ?? 0)
      : (prev[blockIdx]?.byteLength ?? 0);
  const relOffset =
    prevTotalBytes > 0 ? Number(Math.min(1, bytesBefore / prevTotalBytes).toFixed(4)) : 0;
  const isTailVolatile =
    relOffset >= VOLATILE_SYSTEM_NEAR_END_THRESHOLD &&
    (prev.length > 0 || cur[blockIdx]?.hasVolatilePatterns === true);
  const range: ByteRange = { start: 0, end: targetBytes };
  return {
    status: isTailVolatile ? "volatile_tail" : "changed",
    relativeOffset: relOffset,
    firstChanged: {
      section: "system",
      blockIndex: blockIdx,
      byteRange: range,
      relativeOffset: relOffset,
      prevDigest: prev[blockIdx]?.hmac.slice(0, 16) ?? null,
      curDigest: cur[blockIdx]?.hmac.slice(0, 16) ?? null,
      location: formatLocation("system", blockIdx, range),
    },
    volatilePatternNames: volatileNames,
  };
}

function diffToolBlocks(
  prev: readonly ToolDefFingerprint[],
  cur: readonly ToolDefFingerprint[],
): ToolsDiffResult {
  if (prev.length === cur.length && prev.every((t, i) => t.rawHmac === cur[i]!.rawHmac)) {
    return { status: "unchanged", firstChanged: null, reordered: false };
  }

  let firstDiffIdx = Math.min(prev.length, cur.length);
  for (let i = 0; i < firstDiffIdx; i++) {
    if (prev[i]!.rawHmac !== cur[i]!.rawHmac) {
      firstDiffIdx = i;
      break;
    }
  }

  const p = prev[firstDiffIdx];
  const c = cur[firstDiffIdx];
  const chunkDiff =
    p && c
      ? findFirstDifferingChunk(p.chunkHmacs, c.chunkHmacs, p.chunkSize, p.byteLength, c.byteLength)
      : {
          byteRange: { start: 0, end: p?.byteLength ?? c?.byteLength ?? 0 },
          prevDigest: p?.rawHmac.slice(0, 16) ?? null,
          curDigest: c?.rawHmac.slice(0, 16) ?? null,
        };
  const prevTotalBytes = prev.reduce((sum, t) => sum + t.byteLength, 0);
  const bytesBefore = prev.slice(0, firstDiffIdx).reduce((sum, t) => sum + t.byteLength, 0);
  const relOffset =
    prevTotalBytes > 0
      ? Number(Math.min(1, (bytesBefore + chunkDiff.byteRange.start) / prevTotalBytes).toFixed(4))
      : 0;
  const firstChanged: FirstChangedSegment = {
    section: "tools",
    blockIndex: firstDiffIdx,
    byteRange: chunkDiff.byteRange,
    relativeOffset: relOffset,
    prevDigest: chunkDiff.prevDigest ?? p?.rawHmac.slice(0, 16) ?? null,
    curDigest: chunkDiff.curDigest ?? c?.rawHmac.slice(0, 16) ?? null,
    location: formatLocation("tools", firstDiffIdx, chunkDiff.byteRange),
  };

  if (
    prev.length === cur.length &&
    prev.every((t, i) => t.whitespaceNormalizedHmac === cur[i]!.whitespaceNormalizedHmac)
  ) {
    return { status: "whitespace_only", firstChanged, reordered: false };
  }

  if (prev.length === cur.length) {
    const prevSorted = prev.map((t) => t.canonicalHmac).sort();
    const curSorted = cur.map((t) => t.canonicalHmac).sort();
    if (prevSorted.every((h, i) => h === curSorted[i])) {
      const reordered = !prev.every((t, i) => t.canonicalHmac === cur[i]!.canonicalHmac);
      return { status: "reserialized", firstChanged, reordered };
    }
  }

  return { status: "changed", firstChanged, reordered: false };
}

function diffMessageBlocks(
  prev: readonly MessageBlockFingerprint[],
  cur: readonly MessageBlockFingerprint[],
): MessagesDiffResult {
  if (prev.length === 0) {
    return { status: "unchanged", firstChanged: null, prevCount: 0, curCount: cur.length };
  }

  if (
    cur.length < prev.length ||
    (prev.length >= 2 &&
      cur[0]!.rawHmac !== prev[0]!.rawHmac &&
      prev.slice(1).some((m) => m.rawHmac === cur[0]!.rawHmac))
  ) {
    const range: ByteRange = { start: 0, end: prev[0]?.byteLength ?? 0 };
    return {
      status: "truncated",
      firstChanged: {
        section: "messages",
        blockIndex: 0,
        byteRange: range,
        relativeOffset: 0,
        prevDigest: prev[0]?.rawHmac.slice(0, 16) ?? null,
        curDigest: cur[0]?.rawHmac.slice(0, 16) ?? null,
        location: formatLocation("messages", 0, range),
      },
      prevCount: prev.length,
      curCount: cur.length,
    };
  }

  let bytesBefore = 0;
  const prevTotalBytes = prev.reduce((sum, m) => sum + m.byteLength, 0);
  let whitespaceOnlyDiff: FirstChangedSegment | null = null;

  for (let i = 0; i < prev.length; i++) {
    const p = prev[i]!;
    const c = cur[i]!;
    if (p.rawHmac !== c.rawHmac) {
      const chunkDiff = findFirstDifferingChunk(
        p.chunkHmacs,
        c.chunkHmacs,
        p.chunkSize,
        p.byteLength,
        c.byteLength,
      );
      const relOffset =
        prevTotalBytes > 0
          ? Number(Math.min(1, (bytesBefore + chunkDiff.byteRange.start) / prevTotalBytes).toFixed(4))
          : 0;
      const seg: FirstChangedSegment = {
        section: "messages",
        blockIndex: i,
        byteRange: chunkDiff.byteRange,
        relativeOffset: relOffset,
        prevDigest: chunkDiff.prevDigest ?? p.rawHmac.slice(0, 16),
        curDigest: chunkDiff.curDigest ?? c.rawHmac.slice(0, 16),
        location: formatLocation("messages", i, chunkDiff.byteRange),
      };
      if (p.whitespaceNormalizedHmac === c.whitespaceNormalizedHmac) {
        if (!whitespaceOnlyDiff) whitespaceOnlyDiff = seg;
      } else {
        return { status: "edited", firstChanged: seg, prevCount: prev.length, curCount: cur.length };
      }
    }
    bytesBefore += p.byteLength;
  }

  if (whitespaceOnlyDiff) {
    return {
      status: "whitespace_only",
      firstChanged: whitespaceOnlyDiff,
      prevCount: prev.length,
      curCount: cur.length,
    };
  }

  return { status: "unchanged", firstChanged: null, prevCount: prev.length, curCount: cur.length };
}

function diffBreakpoints(
  prev: PromptPrefixFingerprint,
  cur: PromptPrefixFingerprint,
  minPrefixTokens: number | null,
  supportsExplicitBreakpoints: boolean,
): BreakpointDiffResult {
  if (!supportsExplicitBreakpoints) return { misplaced: false, reasons: [], firstChanged: null };
  const reasons: string[] = [];
  let firstChanged: FirstChangedSegment | null = null;

  if (prev.breakpoints.length > 0 && cur.breakpoints.length === 0) {
    const bp = prev.breakpoints[0]!;
    reasons.push(`Cache breakpoint removed from ${bp.section}[${bp.blockIndex}].`);
    firstChanged = {
      section: bp.section,
      blockIndex: bp.blockIndex,
      byteRange: { start: bp.cumulativeBytesBefore, end: bp.cumulativeBytesBefore },
      relativeOffset: 0,
      prevDigest: "breakpoint_present",
      curDigest: "breakpoint_absent",
      location: `${bp.section}[${bp.blockIndex}] @ bytes ${bp.cumulativeBytesBefore}..${bp.cumulativeBytesBefore}`,
    };
  } else if (prev.breakpoints.length > 0 && cur.breakpoints.length > 0) {
    const minBp = Math.min(prev.breakpoints.length, cur.breakpoints.length);
    for (let i = 0; i < minBp; i++) {
      const pBp = prev.breakpoints[i]!;
      const cBp = cur.breakpoints[i]!;
      if (pBp.section !== cBp.section || pBp.blockIndex !== cBp.blockIndex) {
        reasons.push(
          `Cache breakpoint #${i} moved from ${pBp.section}[${pBp.blockIndex}] to ${cBp.section}[${cBp.blockIndex}].`,
        );
        firstChanged = {
          section: cBp.section,
          blockIndex: cBp.blockIndex,
          byteRange: { start: cBp.cumulativeBytesBefore, end: cBp.cumulativeBytesBefore },
          relativeOffset: 0,
          prevDigest: `${pBp.section}[${pBp.blockIndex}]`,
          curDigest: `${cBp.section}[${cBp.blockIndex}]`,
          location: `${cBp.section}[${cBp.blockIndex}] @ bytes ${cBp.cumulativeBytesBefore}..${cBp.cumulativeBytesBefore}`,
        };
        break;
      }
    }
  }

  const hasVolatileSystem = cur.system.some((s) => s.hasVolatilePatterns);
  for (const bp of cur.breakpoints) {
    if (minPrefixTokens !== null && bp.estimatedTokensBefore < minPrefixTokens) {
      reasons.push(
        `Breakpoint at ${bp.section}[${bp.blockIndex}] covers ~${bp.estimatedTokensBefore} tokens (< min_prefix ${minPrefixTokens}).`,
      );
    }
    if (hasVolatileSystem && bp.section === "messages") {
      reasons.push(`Breakpoint at messages[${bp.blockIndex}] is placed after a volatile system block.`);
    }
  }

  return { misplaced: reasons.length > 0, reasons, firstChanged };
}

/** Diff two privacy-preserving `PromptPrefixFingerprint` snapshots without touching raw text. */
export function diffPromptFingerprints(
  prev: PromptPrefixFingerprint,
  cur: PromptPrefixFingerprint,
  options: { minPrefixTokens?: number | null; supportsExplicitBreakpoints?: boolean } = {},
): PromptFingerprintDiff {
  if (prev.saltId !== cur.saltId) {
    return {
      saltMismatch: true,
      system: { status: "unchanged", relativeOffset: null, firstChanged: null, volatilePatternNames: [] },
      tools: { status: "unchanged", firstChanged: null, reordered: false },
      messages: {
        status: "unchanged",
        firstChanged: null,
        prevCount: prev.messages.length,
        curCount: cur.messages.length,
      },
      breakpoints: { misplaced: false, reasons: [], firstChanged: null },
    };
  }

  return {
    saltMismatch: false,
    system: diffSystemBlocks(prev.system, cur.system),
    tools: diffToolBlocks(prev.tools, cur.tools),
    messages: diffMessageBlocks(prev.messages, cur.messages),
    breakpoints: diffBreakpoints(
      prev,
      cur,
      options.minPrefixTokens ?? null,
      options.supportsExplicitBreakpoints === true,
    ),
  };
}
