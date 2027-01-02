/**
 * Privacy-Preserving Prompt/Prefix Section Fingerprinting (HMAC-SHA256).
 *
 * Security & privacy invariant:
 * - NEVER stores or persists raw prompt text, tool schemas, or message bodies.
 * - Uses salted HMAC-SHA256 digests (`node:crypto`) over sections, blocks, and
 *   fixed-size byte chunks so diffs can pinpoint `section[i] @ bytes start..end`
 *   without ever retaining prompt content.
 */

import { createHash, createHmac, randomBytes } from "node:crypto";
import { estimateTokens } from "../core/index.ts";
import { detectVolatilePrefixLeaks } from "../predictor/prompt-builder.ts";
import type { PrefixSectionName } from "./prefixwise-specs.ts";

export const DEFAULT_FINGERPRINT_CHUNK_BYTES = 64;
export const VOLATILE_SYSTEM_NEAR_END_THRESHOLD = 0.9;

export interface ByteRange {
  start: number;
  end: number;
}

export interface FirstChangedSegment {
  section: PrefixSectionName;
  blockIndex: number;
  byteRange: ByteRange;
  /** Fraction of the previous section byte length before the first diff, in [0, 1]. */
  relativeOffset: number;
  prevDigest: string | null;
  curDigest: string | null;
  /** Human-readable privacy-safe location (e.g., `system[0] @ bytes 512..576`). */
  location: string;
}

export interface SystemBlockFingerprint {
  blockIndex: number;
  byteLength: number;
  normalizedByteLength: number;
  hmac: string;
  normalizedHmac: string;
  chunkSize: number;
  chunkHmacs: string[];
  hasVolatilePatterns: boolean;
  volatilePatternNames: string[];
  firstVolatileByteOffset: number | null;
  hasCacheBreakpoint: boolean;
}

export interface ToolDefFingerprint {
  toolIndex: number;
  nameHmac: string;
  rawHmac: string;
  canonicalHmac: string;
  whitespaceNormalizedHmac: string;
  byteLength: number;
  chunkSize: number;
  chunkHmacs: string[];
  hasCacheBreakpoint: boolean;
}

export interface MessageBlockFingerprint {
  messageIndex: number;
  role: string;
  rawHmac: string;
  whitespaceNormalizedHmac: string;
  byteLength: number;
  chunkSize: number;
  chunkHmacs: string[];
  hasCacheBreakpoint: boolean;
}

export interface CacheBreakpointMarker {
  section: PrefixSectionName;
  blockIndex: number;
  cumulativeBytesBefore: number;
  estimatedTokensBefore: number;
}

export interface PromptPrefixFingerprint {
  version: 1;
  /** Non-secret truncated hash identifying which ephemeral salt produced these digests. */
  saltId: string;
  totalPrefixBytes: number;
  estimatedPrefixTokens: number;
  system: SystemBlockFingerprint[];
  tools: ToolDefFingerprint[];
  messages: MessageBlockFingerprint[];
  breakpoints: CacheBreakpointMarker[];
}

export interface RawSystemBlockInput {
  text: string;
  cacheControl?: boolean;
}

export interface RawToolDefInput {
  name?: string;
  rawSerialized?: string;
  definition?: unknown;
  cacheControl?: boolean;
}

export interface RawMessageBlockInput {
  role: string;
  content: string;
  cacheControl?: boolean;
}

export interface RawPromptSectionsInput {
  system?: string | readonly (string | RawSystemBlockInput)[];
  tools?: readonly (RawToolDefInput | Record<string, unknown>)[];
  messages?: readonly RawMessageBlockInput[];
}

export interface FingerprintOptions {
  salt?: string;
  chunkSize?: number;
}

/** Generate a fresh 256-bit ephemeral salt for HMAC-SHA256 section digests. */
export function createEphemeralSalt(): string {
  return randomBytes(32).toString("hex");
}

function hmacHex(salt: string, data: string | Buffer): string {
  return createHmac("sha256", salt).update(data).digest("hex");
}

function deriveSaltId(salt: string): string {
  return createHash("sha256").update(`salt-id:${salt}`, "utf8").digest("hex").slice(0, 12);
}

/** Collapse line endings and whitespace runs to detect whitespace-only micro-perturbations. */
export function normalizeWhitespaceForCache(text: string): string {
  return text.replace(/\r\n?/g, "\n").replace(/[ \t]+/g, " ").replace(/\n+/g, "\n").trim();
}

function sortJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJsonValue);
  if (value !== null && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(obj).sort()) {
      const v = obj[key];
      if (v !== undefined) sorted[key] = sortJsonValue(v);
    }
    return sorted;
  }
  return value;
}

/** Deterministic deep key-sorted JSON serialization for semantic tool equality checks. */
export function canonicalizeJsonForCache(value: unknown): string {
  return JSON.stringify(sortJsonValue(value));
}

function chunkBufferHmacs(buf: Buffer, salt: string, chunkSize: number): string[] {
  if (buf.length === 0) return [];
  const hashes: string[] = [];
  for (let offset = 0; offset < buf.length; offset += chunkSize) {
    const end = Math.min(buf.length, offset + chunkSize);
    hashes.push(hmacHex(salt, buf.subarray(offset, end)).slice(0, 24));
  }
  return hashes;
}

const VOLATILE_OFFSET_PATTERNS: readonly RegExp[] = [
  /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})\b/,
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/i,
  /\b1[6-9]\d{11}\b/,
  /(?:\/tmp\/|\/var\/folders\/|C:\\Temp\\)[^\s`'")]+/i,
];

function findFirstVolatileByteOffset(text: string): number | null {
  let earliestCharIdx: number | null = null;
  for (const re of VOLATILE_OFFSET_PATTERNS) {
    const match = re.exec(text);
    if (match && typeof match.index === "number") {
      if (earliestCharIdx === null || match.index < earliestCharIdx) {
        earliestCharIdx = match.index;
      }
    }
  }
  if (earliestCharIdx === null) return null;
  return Buffer.byteLength(text.slice(0, earliestCharIdx), "utf8");
}

function safeJsonParse(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return raw;
  }
}

/**
 * Compute a privacy-preserving `PromptPrefixFingerprint` from raw prompt sections.
 * Contains ZERO raw prompt text — only HMAC-SHA256 digests, byte lengths, and offsets.
 */
export function fingerprintPromptSections(
  input: RawPromptSectionsInput,
  options: FingerprintOptions = {},
): PromptPrefixFingerprint {
  const salt = options.salt ?? createEphemeralSalt();
  const chunkSize = Math.max(16, Math.min(1024, options.chunkSize ?? DEFAULT_FINGERPRINT_CHUNK_BYTES));

  const rawSystemList: RawSystemBlockInput[] =
    input.system === undefined
      ? []
      : typeof input.system === "string"
        ? [{ text: input.system }]
        : input.system.map((item) => (typeof item === "string" ? { text: item } : item));

  const system: SystemBlockFingerprint[] = rawSystemList.map((block, idx) => {
    const buf = Buffer.from(block.text, "utf8");
    const normBuf = Buffer.from(normalizeWhitespaceForCache(block.text), "utf8");
    const volatileNames = detectVolatilePrefixLeaks(block.text);
    return {
      blockIndex: idx,
      byteLength: buf.length,
      normalizedByteLength: normBuf.length,
      hmac: hmacHex(salt, buf),
      normalizedHmac: hmacHex(salt, normBuf),
      chunkSize,
      chunkHmacs: chunkBufferHmacs(buf, salt, chunkSize),
      hasVolatilePatterns: volatileNames.length > 0,
      volatilePatternNames: volatileNames,
      firstVolatileByteOffset: findFirstVolatileByteOffset(block.text),
      hasCacheBreakpoint: block.cacheControl === true,
    };
  });

  const tools: ToolDefFingerprint[] = (input.tools ?? []).map((entry, idx) => {
    const isWrapper =
      "rawSerialized" in entry || "definition" in entry || "cacheControl" in entry;
    const wrapper = entry as RawToolDefInput;
    const defObj = isWrapper
      ? wrapper.definition ??
        (wrapper.rawSerialized ? safeJsonParse(wrapper.rawSerialized) : entry)
      : entry;
    const rawStr =
      isWrapper && typeof wrapper.rawSerialized === "string"
        ? wrapper.rawSerialized
        : JSON.stringify(defObj);
    const canonicalStr = canonicalizeJsonForCache(defObj);
    const wsNormStr = normalizeWhitespaceForCache(rawStr);
    const nameStr =
      typeof wrapper.name === "string"
        ? wrapper.name
        : typeof (defObj as { name?: unknown })?.name === "string"
          ? ((defObj as { name: string }).name)
          : `tool_${idx}`;
    const buf = Buffer.from(rawStr, "utf8");
    return {
      toolIndex: idx,
      nameHmac: hmacHex(salt, nameStr).slice(0, 24),
      rawHmac: hmacHex(salt, buf),
      canonicalHmac: hmacHex(salt, canonicalStr),
      whitespaceNormalizedHmac: hmacHex(salt, wsNormStr),
      byteLength: buf.length,
      chunkSize,
      chunkHmacs: chunkBufferHmacs(buf, salt, chunkSize),
      hasCacheBreakpoint: isWrapper ? wrapper.cacheControl === true : false,
    };
  });

  const messages: MessageBlockFingerprint[] = (input.messages ?? []).map((msg, idx) => {
    const buf = Buffer.from(`${msg.role}:${msg.content}`, "utf8");
    const wsNorm = `${msg.role}:${normalizeWhitespaceForCache(msg.content)}`;
    return {
      messageIndex: idx,
      role: msg.role,
      rawHmac: hmacHex(salt, buf),
      whitespaceNormalizedHmac: hmacHex(salt, wsNorm),
      byteLength: buf.length,
      chunkSize,
      chunkHmacs: chunkBufferHmacs(buf, salt, chunkSize),
      hasCacheBreakpoint: msg.cacheControl === true,
    };
  });

  let cumulativeBytes = 0;
  let totalEstimatedTokens = 0;
  const breakpoints: CacheBreakpointMarker[] = [];

  for (const t of tools) {
    cumulativeBytes += t.byteLength;
    totalEstimatedTokens += Math.ceil(t.byteLength / 4);
    if (t.hasCacheBreakpoint) {
      breakpoints.push({
        section: "tools",
        blockIndex: t.toolIndex,
        cumulativeBytesBefore: cumulativeBytes,
        estimatedTokensBefore: totalEstimatedTokens,
      });
    }
  }
  for (const s of system) {
    cumulativeBytes += s.byteLength;
    totalEstimatedTokens += Math.ceil(s.byteLength / 4);
    if (s.hasCacheBreakpoint) {
      breakpoints.push({
        section: "system",
        blockIndex: s.blockIndex,
        cumulativeBytesBefore: cumulativeBytes,
        estimatedTokensBefore: totalEstimatedTokens,
      });
    }
  }
  for (const m of messages) {
    cumulativeBytes += m.byteLength;
    totalEstimatedTokens += Math.ceil(m.byteLength / 4);
    if (m.hasCacheBreakpoint) {
      breakpoints.push({
        section: "messages",
        blockIndex: m.messageIndex,
        cumulativeBytesBefore: cumulativeBytes,
        estimatedTokensBefore: totalEstimatedTokens,
      });
    }
  }

  return {
    version: 1,
    saltId: deriveSaltId(salt),
    totalPrefixBytes: cumulativeBytes,
    estimatedPrefixTokens:
      totalEstimatedTokens > 0 ? totalEstimatedTokens : estimateTokens("x".repeat(cumulativeBytes)),
    system,
    tools,
    messages,
    breakpoints,
  };
}
