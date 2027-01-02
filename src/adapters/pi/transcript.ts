/**
 * Pi v3 tree JSONL session parser and local session discovery.
 *
 * Verified against `earendil-works/pi` (`packages/coding-agent/docs/session-format.md`,
 * `sessions.md`, `message-types.md`):
 * - Default path: `~/.pi/agent/sessions/--<encoded-cwd>--/<timestamp>_<session-id>.jsonl`
 *   (overridden by `PI_CODING_AGENT_SESSION_DIR`).
 * - Sessions form an append-only tree linked via `id` / `parentId`. We walk
 *   strictly along the active leaf lineage, ignoring abandoned branches.
 * - `compaction` entries slice prior history starting at `firstKeptEntryId`.
 * - `context_edit` entries apply append-only edits to earlier targets on the
 *   active branch (`replacement: null` omits target; latest edit wins).
 * - Strict real-human filter: ONLY `entry.type === "message" && entry.message.role === "user"`
 *   is treated as `human_direct` (excluding `custom_message`, `custom`,
 *   `bashExecution`, `compactionSummary`, `branchSummary`, `toolResult`, `system`).
 * - Assistant visible text comes exclusively from `type === "text"` blocks
 *   (excluding `thinking` and `toolCall` blocks and `pending`/`error`/`aborted` replies).
 */

import { existsSync, readdirSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import type { ProjectIdentity, VisibleTurn } from "../../core/index.ts";
import { deriveProjectIdentity, readJsonlFromByteOffset, scanJsonlHeadLines } from "../../core/index.ts";
import type { TranscriptParseOptions, TranscriptParseResult } from "../types.ts";

export interface PiTranscriptParseOptions extends TranscriptParseOptions {
  /** Optional specific leaf entry ID to trace instead of the file's latest entry. */
  leafId?: string;
}

export interface PiDiscoverOptions {
  sessionsDir?: string;
  env?: NodeJS.ProcessEnv;
  projectRoot?: string;
  limit?: number;
}

interface PiSessionEntryRecord {
  lineIndex: number;
  type: string;
  id?: string;
  parentId?: string | null;
  timestamp?: string;
  raw: Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Encode a working directory path into Pi's session subdirectory name:
 * strip leading separator, replace `/`, `\`, and `:` with `-`, wrap in `--...--`.
 */
export function encodePiSessionDirName(cwd: string): string {
  const stripped = cwd.replace(/^[/\\]+/, "");
  const encoded = stripped.replace(/[/\\:]/g, "-");
  return `--${encoded}--`;
}

function resolveHomeDir(env: NodeJS.ProcessEnv): string {
  return env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
}

/** Resolve Pi's sessions directory (`PI_CODING_AGENT_SESSION_DIR`, `PI_AGENT_DIR`, or `~/.pi/agent/sessions`). */
export function resolvePiSessionsDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.PI_CODING_AGENT_SESSION_DIR?.trim();
  if (override) {
    return resolve(override);
  }
  const agentDir = env.PI_AGENT_DIR?.trim();
  if (agentDir) {
    return join(resolve(agentDir), "sessions");
  }
  return join(resolveHomeDir(env), ".pi", "agent", "sessions");
}

function extractTextBlocksOnly(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block === "string") {
      parts.push(block);
      continue;
    }
    if (!isRecord(block)) continue;
    // Strictly keep only visible text blocks; exclude `thinking`, `toolCall`, `image`.
    if (block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    }
  }
  return parts.join("");
}

function extractSessionIdFromFilename(filePath: string): string {
  const base = basename(filePath).replace(/\.jsonl$/, "");
  const underscoreIdx = base.indexOf("_");
  if (underscoreIdx > 0 && underscoreIdx < base.length - 1) {
    return base.slice(underscoreIdx + 1);
  }
  return base;
}

/**
 * Walk the active branch lineage from `leafId` back to the root (`parentId === null`),
 * returning entries in chronological root -> leaf order. Falls back to linear order
 * for v1 legacy files without `id`/`parentId`.
 */
function resolveActiveBranchEntries(
  entries: PiSessionEntryRecord[],
  explicitLeafId?: string,
): { branch: PiSessionEntryRecord[]; leafId: string | undefined } {
  const byId = new Map<string, PiSessionEntryRecord>();
  let latestTreeEntry: PiSessionEntryRecord | undefined;

  for (const entry of entries) {
    if (entry.id) {
      byId.set(entry.id, entry);
      latestTreeEntry = entry;
    }
  }

  // Legacy v1 files have no tree IDs: preserve linear order.
  if (byId.size === 0) {
    return { branch: entries, leafId: undefined };
  }

  const startEntry =
    (explicitLeafId ? byId.get(explicitLeafId) : undefined) ?? latestTreeEntry;
  if (!startEntry) {
    return { branch: [], leafId: undefined };
  }

  const reversed: PiSessionEntryRecord[] = [];
  const visited = new Set<string>();
  let cursor: PiSessionEntryRecord | undefined = startEntry;

  while (cursor) {
    if (cursor.id) {
      if (visited.has(cursor.id)) break; // Cycle safety guard
      visited.add(cursor.id);
    }
    reversed.push(cursor);
    if (!cursor.parentId) break;
    cursor = byId.get(cursor.parentId);
  }

  reversed.reverse();
  return { branch: reversed, leafId: startEntry.id };
}

/**
 * Parse a Pi v3 JSONL session file into deterministic visible turns along its
 * active branch lineage, honoring compaction and `context_edit` overlays.
 */
export async function parsePiTranscript(
  transcriptPath: string,
  options: PiTranscriptParseOptions = {},
): Promise<TranscriptParseResult> {
  const warnings: string[] = [];
  const afterLastCompaction = options.afterLastCompaction ?? true;
  let sessionId = extractSessionIdFromFilename(transcriptPath);
  const inheritedCwd =
    typeof options.inheritedCwd === "string" && options.inheritedCwd.trim()
      ? options.inheritedCwd.trim()
      : undefined;
  let cwd: string | undefined = inheritedCwd;
  let model: string | undefined;
  let provider: string | undefined;

  let rawContent: string;
  let nextByteOffset: number | undefined;
  try {
    if (options.fromByteOffset !== undefined && options.fromByteOffset > 0) {
      const slice = await readJsonlFromByteOffset(transcriptPath, options.fromByteOffset);
      rawContent = slice.content;
      nextByteOffset = slice.nextByteOffset;
    } else {
      rawContent = await readFile(transcriptPath, "utf8");
      nextByteOffset = Buffer.byteLength(rawContent, "utf8");
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    warnings.push(`Failed to read Pi session file: ${msg}`);
    return {
      agent: "pi",
      sessionId,
      turns: [],
      lastAssistantReply: null,
      totalRecordsParsed: 0,
      compacted: false,
      warnings,
    };
  }

  const lines = rawContent.split(/\r?\n/);
  const entries: PiSessionEntryRecord[] = [];
  let totalRecordsParsed = 0;

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]?.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      warnings.push(`Skipped malformed JSONL line ${i + 1}`);
      continue;
    }
    if (!isRecord(parsed) || typeof parsed.type !== "string") continue;
    totalRecordsParsed++;

    if (parsed.type === "session") {
      if (typeof parsed.id === "string" && parsed.id) {
        sessionId = parsed.id;
      }
      if (typeof parsed.cwd === "string" && parsed.cwd) {
        cwd = parsed.cwd;
      }
      continue;
    }

    entries.push({
      lineIndex: i,
      type: parsed.type,
      id: typeof parsed.id === "string" ? parsed.id : undefined,
      parentId:
        typeof parsed.parentId === "string"
          ? parsed.parentId
          : parsed.parentId === null
            ? null
            : undefined,
      timestamp: typeof parsed.timestamp === "string" ? parsed.timestamp : undefined,
      raw: parsed,
    });
  }

  // When reading incrementally (`fromByteOffset > 0`), any `context_edit`, `branch_summary`,
  // `compaction`, or non-linear `parentId` branch switch invalidates incremental offsets —
  // fall back to a full-file parse from byte 0 and mark `requiresFullSync: true`.
  if (options.fromByteOffset !== undefined && options.fromByteOffset > 0) {
    let invalidatedIncremental = false;
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]!;
      if (
        entry.type === "context_edit" ||
        entry.type === "branch_summary" ||
        entry.type === "compaction"
      ) {
        invalidatedIncremental = true;
        break;
      }
      if (i === 0) {
        if (
          options.lastRecordId &&
          entry.parentId !== undefined &&
          entry.parentId !== options.lastRecordId
        ) {
          invalidatedIncremental = true;
          break;
        }
      } else {
        const prev = entries[i - 1];
        if (entry.parentId !== undefined && prev?.id !== undefined && entry.parentId !== prev.id) {
          invalidatedIncremental = true;
          break;
        }
      }
    }
    if (invalidatedIncremental) {
      const fullResult = await parsePiTranscript(transcriptPath, {
        ...options,
        fromByteOffset: undefined,
        lastRecordId: undefined,
      });
      return {
        ...fullResult,
        requiresFullSync: true,
      };
    }
  }

  const { branch, leafId } = resolveActiveBranchEntries(entries, options.leafId);

  // Extract latest model & provider across the full active branch path.
  for (const entry of branch) {
    if (entry.type === "model_change") {
      if (typeof entry.raw.provider === "string") provider = entry.raw.provider;
      if (typeof entry.raw.modelId === "string") model = entry.raw.modelId;
    } else if (entry.type === "message" && isRecord(entry.raw.message)) {
      const msg = entry.raw.message;
      if (msg.role === "assistant") {
        if (typeof msg.provider === "string") provider = msg.provider;
        if (typeof msg.responseModel === "string") {
          model = msg.responseModel;
        } else if (typeof msg.model === "string") {
          model = msg.model;
        }
      }
    }
  }

  // Locate latest compaction entry on active branch and build retained slice.
  let lastCompactionIdx = -1;
  for (let i = 0; i < branch.length; i++) {
    if (branch[i]?.type === "compaction") {
      lastCompactionIdx = i;
    }
  }

  const compacted = lastCompactionIdx >= 0;
  let selectedEntries = branch;
  if (afterLastCompaction && compacted) {
    const compactionEntry = branch[lastCompactionIdx];
    const firstKeptId =
      compactionEntry && typeof compactionEntry.raw.firstKeptEntryId === "string"
        ? compactionEntry.raw.firstKeptEntryId
        : undefined;
    if (firstKeptId && compactionEntry?.id && firstKeptId === compactionEntry.id) {
      // Retain-none compaction: keep only entries strictly after compaction.
      selectedEntries = branch.slice(lastCompactionIdx + 1);
    } else if (firstKeptId) {
      const keptIdx = branch.findIndex((e) => e.id === firstKeptId);
      if (keptIdx >= 0 && keptIdx < lastCompactionIdx) {
        selectedEntries = [
          ...branch.slice(keptIdx, lastCompactionIdx),
          ...branch.slice(lastCompactionIdx + 1),
        ];
      } else {
        selectedEntries = branch.slice(lastCompactionIdx + 1);
      }
    } else {
      selectedEntries = branch.slice(lastCompactionIdx + 1);
    }
  }

  // Apply latest `context_edit` per targetId on the selected active branch.
  const contextEdits = new Map<string, unknown>();
  for (const entry of selectedEntries) {
    if (entry.type === "context_edit" && typeof entry.raw.targetId === "string") {
      contextEdits.set(entry.raw.targetId, entry.raw.replacement);
    }
  }

  const turns: VisibleTurn[] = [];
  let lastAssistantReply: string | null = null;
  let lastStoppedAssistantReply: string | null = null;
  let latestUsedTokens: number | undefined;
  const projectCache = new Map<string, ProjectIdentity>();
  const resolveTurnProject = (
    turnCwd: string | undefined,
  ): Pick<VisibleTurn, "cwd" | "projectKey" | "projectRoot" | "projectUnattributed"> => {
    if (!turnCwd) return { projectUnattributed: true };
    let identity = projectCache.get(turnCwd);
    if (!identity) {
      identity = deriveProjectIdentity(turnCwd);
      projectCache.set(turnCwd, identity);
    }
    return {
      cwd: identity.cwd,
      projectKey: identity.projectKey,
      projectRoot: identity.projectRoot,
    };
  };
  let activeCwd = cwd;

  for (const entry of selectedEntries) {
    if (typeof entry.raw.cwd === "string" && entry.raw.cwd.trim()) {
      activeCwd = entry.raw.cwd.trim();
      cwd = activeCwd;
    }
    // Strictly ignore `custom_message`, `custom`, `usage`, `label`, `session_info`,
    // `compaction`, `branch_summary`, `context_edit`, `model_change`, `thinking_level_change`.
    if (entry.type !== "message" || !isRecord(entry.raw.message)) continue;
    const msg = entry.raw.message;
    const role = msg.role;
    const entryCwd =
      typeof msg.cwd === "string" && msg.cwd.trim() ? msg.cwd.trim() : activeCwd;
    const turnProject = resolveTurnProject(entryCwd);

    // Check context_edit override for this entry ID
    let effectiveContent: unknown = msg.content;
    if (entry.id && contextEdits.has(entry.id)) {
      const replacement = contextEdits.get(entry.id);
      if (replacement === null) {
        continue; // Omitted from active model context
      }
      effectiveContent = replacement;
    }

    // Real human input: ONLY `role === "user"` (never `custom`, `bashExecution`,
    // `compactionSummary`, `branchSummary`, `toolResult`, `system`).
    if (role === "user") {
      const text = extractTextBlocksOnly(effectiveContent).trim();
      if (text.length === 0) continue;
      turns.push({
        turnIndex: turns.length,
        messageIndex: entry.lineIndex,
        recordId: entry.id,
        role: "user",
        text,
        provenance: "human_direct",
        timestamp: entry.timestamp,
        ...turnProject,
      });
      continue;
    }

    if (role === "assistant") {
      if (isRecord(msg.usage)) {
        const u = msg.usage;
        const input = typeof u.input === "number" && Number.isFinite(u.input) ? u.input : undefined;
        const cacheRead =
          typeof u.cacheRead === "number" && Number.isFinite(u.cacheRead) ? u.cacheRead : 0;
        const cacheWrite =
          typeof u.cacheWrite === "number" && Number.isFinite(u.cacheWrite) ? u.cacheWrite : 0;
        if (input !== undefined && input >= 0) {
          latestUsedTokens = input + Math.max(0, cacheRead) + Math.max(0, cacheWrite);
        } else if (
          typeof u.totalTokens === "number" &&
          Number.isFinite(u.totalTokens) &&
          u.totalTokens >= 0
        ) {
          latestUsedTokens = u.totalTokens;
        }
      }
      const stopReason = typeof msg.stopReason === "string" ? msg.stopReason : undefined;
      if (
        stopReason === "pending" ||
        stopReason === "error" ||
        stopReason === "aborted"
      ) {
        continue;
      }
      const text = extractTextBlocksOnly(effectiveContent).trim();
      if (text.length === 0) continue;
      turns.push({
        turnIndex: turns.length,
        messageIndex: entry.lineIndex,
        recordId: entry.id,
        role: "assistant",
        text,
        provenance: "system_synthetic",
        timestamp: entry.timestamp,
        ...turnProject,
      });
      lastAssistantReply = text;
      if (stopReason === "stop" || stopReason === undefined) {
        lastStoppedAssistantReply = text;
      }
    }
  }

  let slicedTurns = turns;
  if (
    options.maxTurns !== undefined &&
    options.maxTurns >= 0 &&
    turns.length > options.maxTurns
  ) {
    slicedTurns = turns
      .slice(turns.length - options.maxTurns)
      .map((turn, idx) => ({ ...turn, turnIndex: idx }));
  }

  return {
    agent: "pi",
    sessionId,
    cwd,
    model,
    provider,
    turns: slicedTurns,
    lastAssistantReply: lastStoppedAssistantReply ?? lastAssistantReply,
    lastRecordId: leafId,
    totalRecordsParsed,
    compacted,
    ...(latestUsedTokens !== undefined
      ? { contextWindow: { usedTokens: latestUsedTokens } }
      : {}),
    ...(nextByteOffset !== undefined ? { nextByteOffset } : {}),
    warnings,
  };
}

async function peekPiSessionCwd(filePath: string): Promise<string | null> {
  let foundCwd: string | null = null;
  await scanJsonlHeadLines(filePath, (firstLine) => {
    try {
      const parsed: unknown = JSON.parse(firstLine);
      if (isRecord(parsed) && parsed.type === "session" && typeof parsed.cwd === "string") {
        foundCwd = parsed.cwd;
      }
    } catch {
      // Malformed header line -> fail closed (return null)
    }
    // Always inspect only the first non-empty line for Pi session headers.
    return true;
  });
  return foundCwd;
}

function collectJsonlFiles(dir: string, acc: Array<{ path: string; mtimeMs: number }>): void {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = join(dir, entry);
    let stat;
    try {
      stat = statSync(full);
    } catch {
      continue;
    }
    if (stat.isDirectory()) {
      collectJsonlFiles(full, acc);
    } else if (stat.isFile() && entry.endsWith(".jsonl")) {
      acc.push({ path: full, mtimeMs: stat.mtimeMs });
    }
  }
}

/**
 * Discover Pi session `.jsonl` files under `~/.pi/agent/sessions/`, sorted
 * newest-first, optionally filtered to a canonical `projectRoot`.
 */
export async function discoverPiTranscripts(
  options: PiDiscoverOptions = {},
): Promise<string[]> {
  const sessionsDir = options.sessionsDir
    ? resolve(options.sessionsDir)
    : resolvePiSessionsDir(options.env);
  if (!existsSync(sessionsDir)) return [];

  const found: Array<{ path: string; mtimeMs: number }> = [];
  collectJsonlFiles(sessionsDir, found);
  found.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const targetProjectKey = options.projectRoot
    ? deriveProjectIdentity(options.projectRoot).projectKey
    : null;

  const limit = options.limit ?? 100;
  if (limit <= 0) return [];

  const results: string[] = [];

  for (const item of found) {
    if (targetProjectKey) {
      const fileCwd = await peekPiSessionCwd(item.path);
      if (!fileCwd) continue;
      const key = deriveProjectIdentity(fileCwd).projectKey;
      if (key !== targetProjectKey) continue;
    }
    results.push(item.path);
    if (results.length >= limit) break;
  }

  return results;
}
