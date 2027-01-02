/**
 * Claude Code local JSONL transcript parser and discovery utilities.
 *
 * Implements empirical parsing rules for `~/.claude/projects/<encoded-cwd>/<session-id>.jsonl`:
 * 1. Deduplicate replay lines by `uuid` (keeping first appearance order, merging later
 *    non-empty fields EXCEPT keeping the FIRST `promptId` seen).
 * 2. Deduplicate token usage strictly by `message.id` (falling back to `requestId`),
 *    never by `uuid`, to prevent multi-chunk streaming overcounts.
 * 3. Filter `type === "user"` strictly excluding `isMeta: true`, `isSidechain: true`,
 *    and `tool_result`-only records; collapse multi-record `promptId` submissions while
 *    preserving pre-2.1.8x records that lack `promptId`.
 * 4. Handle polymorphic `message.content` (string | ContentBlock[]) and `toolUseResult`
 *    (object | string) defensively without dropping valid records.
 * 5. Extract assistant visible text blocks only (never `thinking` blocks) while
 *    capturing compact tool-call summaries from `tool_use` blocks.
 * 6. Slice active turns after the latest `type === "system" && subtype === "compact_boundary"`
 *    while preserving a reference to the initial human task goal (`initialGoal`).
 */

import { existsSync, readdirSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import {
  deriveProjectIdentity,
  readJsonlFromByteOffset,
  scanJsonlHeadLines,
  scanJsonlTailRecords,
  sha256,
  type ProjectIdentity,
  type VisibleTurn,
} from "../../core/index.ts";
import type { TranscriptParseOptions, TranscriptParseResult } from "../types.ts";

export interface ClaudeTranscriptUsageSummary {
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  ephemeral5mInputTokens: number;
  ephemeral1hInputTokens: number;
  distinctReplies: number;
}

export interface ClaudeTranscriptParseResult extends TranscriptParseResult {
  usageSummary: ClaudeTranscriptUsageSummary;
  /** Initial human task goal preserved even when `turns` is sliced after compaction. */
  initialGoal?: VisibleTurn;
  /** Latest non-empty `promptId` seen in the session. */
  lastPromptId?: string;
  /** Latest assistant Anthropic `message.id` seen in the session. */
  latestMessageId?: string;
}

export interface ClaudeTranscriptDiscoveryOptions {
  projectRoot?: string;
  limit?: number;
  claudeConfigDir?: string;
  env?: NodeJS.ProcessEnv;
}

interface RawClaudeRecord {
  type?: unknown;
  subtype?: unknown;
  uuid?: unknown;
  parentUuid?: unknown;
  sessionId?: unknown;
  cwd?: unknown;
  gitBranch?: unknown;
  version?: unknown;
  timestamp?: unknown;
  isMeta?: unknown;
  isSidechain?: unknown;
  promptId?: unknown;
  requestId?: unknown;
  toolUseResult?: unknown;
  message?: unknown;
  [key: string]: unknown;
}

interface DeduplicatedRecord {
  key: string;
  firstLineIndex: number;
  record: RawClaudeRecord;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/**
 * Resolve the Claude Code configuration directory (`CLAUDE_CONFIG_DIR` or `~/.claude`).
 */
export function getClaudeConfigDir(
  env: NodeJS.ProcessEnv = process.env,
  explicitDir?: string,
): string {
  if (explicitDir?.trim()) return resolve(explicitDir.trim());
  const fromEnv = env.CLAUDE_CONFIG_DIR?.trim();
  if (fromEnv) return resolve(fromEnv);
  const home = env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
  return join(resolve(home), ".claude");
}

/**
 * Encode an absolute working directory into Claude Code's `<project>` folder name:
 * replaces every non-alphanumeric character with `-`, truncating paths over 200 chars
 * with a deterministic hash suffix.
 */
export function encodeClaudeProjectDir(cwd: string): string {
  const mangled = resolve(cwd).replace(/[^A-Za-z0-9]/g, "-");
  if (mangled.length <= 200) return mangled;
  const hash = sha256(resolve(cwd)).slice(0, 8);
  return `${mangled.slice(0, 200)}-${hash}`;
}

function isNonEmptyFieldValue(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === "string") return value.length > 0;
  if (Array.isArray(value)) return value.length > 0;
  return true;
}

/**
 * Merge a replayed copy of an existing `uuid` record into its first-seen entry.
 *
 * Critical empirical rule: later copies fill in missing fields, EXCEPT `promptId`
 * which MUST retain the first non-empty value because session resumes re-stamp
 * replayed historical lines with the resuming prompt's `promptId`.
 */
function mergeReplayedRecord(target: RawClaudeRecord, incoming: RawClaudeRecord): void {
  const existingPromptId = asNonEmptyString(target.promptId);
  for (const [key, value] of Object.entries(incoming)) {
    if (key === "promptId") {
      if (!existingPromptId && asNonEmptyString(value)) {
        target.promptId = value;
      }
      continue;
    }
    if (isNonEmptyFieldValue(value)) {
      target[key] = value;
    }
  }
}

/**
 * Extract human-visible text from a `user` message's polymorphic `content` field.
 * Returns `null` for `tool_result`-only user records or empty content.
 */
function extractUserVisibleText(content: unknown): string | null {
  if (typeof content === "string") {
    const trimmed = content.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (!Array.isArray(content)) return null;

  const textParts: string[] = [];
  for (const block of content) {
    if (!isRecord(block)) continue;
    // Tool results are stored as `type: "user"` records; skip them completely.
    if (block.type === "tool_result") continue;
    if (block.type === "text" && typeof block.text === "string") {
      const trimmed = block.text.trim();
      if (trimmed.length > 0) {
        textParts.push(trimmed);
      }
    }
  }

  if (textParts.length === 0) return null;
  return textParts.join("\n\n");
}

function formatCompactToolSummary(name: string, input: unknown): string {
  if (!isRecord(input)) return name;
  const pathCandidate =
    asNonEmptyString(input.file_path) ??
    asNonEmptyString(input.path) ??
    asNonEmptyString(input.pattern);
  if (pathCandidate) {
    return `${name} ${pathCandidate.slice(0, 80)}`;
  }
  const cmdCandidate = asNonEmptyString(input.command);
  if (cmdCandidate) {
    const firstLine = cmdCandidate.split(/\r?\n/, 1)[0] ?? cmdCandidate;
    return `${name} ${firstLine.slice(0, 80)}`;
  }
  const descCandidate = asNonEmptyString(input.description);
  if (descCandidate) {
    return `${name}: ${descCandidate.slice(0, 80)}`;
  }
  return name;
}

/**
 * Extract visible assistant text (excluding `thinking` blocks) and compact `tool_use`
 * summaries from an assistant message's polymorphic `content` field.
 */
function extractAssistantContent(content: unknown): {
  textParts: string[];
  toolSummaries: string[];
} {
  const textParts: string[] = [];
  const toolSummaries: string[] = [];

  if (typeof content === "string") {
    const trimmed = content.trim();
    if (trimmed.length > 0) textParts.push(trimmed);
    return { textParts, toolSummaries };
  }
  if (!Array.isArray(content)) {
    return { textParts, toolSummaries };
  }

  for (const block of content) {
    if (!isRecord(block)) continue;
    if (block.type === "text" && typeof block.text === "string") {
      const trimmed = block.text.trim();
      if (trimmed.length > 0) textParts.push(trimmed);
    } else if (block.type === "tool_use" && typeof block.name === "string") {
      toolSummaries.push(formatCompactToolSummary(block.name, block.input));
    }
    // Explicitly ignore `thinking` and `redacted_thinking` blocks.
  }

  return { textParts, toolSummaries };
}

interface ReplyUsageAccumulator {
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  ephemeral5mInputTokens: number;
  ephemeral1hInputTokens: number;
}

function recordAssistantUsage(
  usageByReply: Map<string, ReplyUsageAccumulator>,
  replyKey: string,
  rawUsage: unknown,
): void {
  if (!isRecord(rawUsage)) return;
  const inputTokens = asFiniteNumber(rawUsage.input_tokens) ?? 0;
  const outputTokens = asFiniteNumber(rawUsage.output_tokens) ?? 0;
  const cacheReadInputTokens = asFiniteNumber(rawUsage.cache_read_input_tokens) ?? 0;
  const cacheCreationInputTokens = asFiniteNumber(rawUsage.cache_creation_input_tokens) ?? 0;

  let ephemeral5m = 0;
  let ephemeral1h = 0;
  if (isRecord(rawUsage.cache_creation)) {
    ephemeral5m = asFiniteNumber(rawUsage.cache_creation.ephemeral_5m_input_tokens) ?? 0;
    ephemeral1h = asFiniteNumber(rawUsage.cache_creation.ephemeral_1h_input_tokens) ?? 0;
  }

  const prev = usageByReply.get(replyKey);
  if (!prev) {
    usageByReply.set(replyKey, {
      inputTokens,
      outputTokens,
      cacheReadInputTokens,
      cacheCreationInputTokens,
      ephemeral5mInputTokens: ephemeral5m,
      ephemeral1hInputTokens: ephemeral1h,
    });
    return;
  }

  // Later streaming chunks under the same message.id carry equal or updated totals; take max.
  prev.inputTokens = Math.max(prev.inputTokens, inputTokens);
  prev.outputTokens = Math.max(prev.outputTokens, outputTokens);
  prev.cacheReadInputTokens = Math.max(prev.cacheReadInputTokens, cacheReadInputTokens);
  prev.cacheCreationInputTokens = Math.max(prev.cacheCreationInputTokens, cacheCreationInputTokens);
  prev.ephemeral5mInputTokens = Math.max(prev.ephemeral5mInputTokens, ephemeral5m);
  prev.ephemeral1hInputTokens = Math.max(prev.ephemeral1hInputTokens, ephemeral1h);
}

/**
 * Pure parser for Claude Code JSONL transcript content.
 */
export function parseClaudeTranscriptContent(
  content: string,
  fallbackSessionId: string,
  options: TranscriptParseOptions = {},
): ClaudeTranscriptParseResult {
  const afterLastCompaction = options.afterLastCompaction ?? true;
  const warnings: string[] = [];
  const lines = content.split(/\r?\n/);

  // Pass 1: parse JSONL & deduplicate replay lines by `uuid` (keeping first `promptId`).
  const dedupOrder: DeduplicatedRecord[] = [];
  const byUuid = new Map<string, DeduplicatedRecord>();
  let totalRecordsParsed = 0;

  for (let idx = 0; idx < lines.length; idx++) {
    const rawLine = lines[idx]?.trim();
    if (!rawLine) continue;

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawLine);
    } catch {
      warnings.push(`Skipped malformed JSONL line ${idx + 1}`);
      continue;
    }
    if (!isRecord(parsed)) {
      warnings.push(`Skipped non-object JSONL line ${idx + 1}`);
      continue;
    }

    totalRecordsParsed++;
    const record = parsed as RawClaudeRecord;
    const uuid = asNonEmptyString(record.uuid);

    if (uuid) {
      const existing = byUuid.get(uuid);
      if (existing) {
        mergeReplayedRecord(existing.record, record);
        continue;
      }
      const entry: DeduplicatedRecord = {
        key: uuid,
        firstLineIndex: idx,
        record: { ...record },
      };
      byUuid.set(uuid, entry);
      dedupOrder.push(entry);
    } else {
      dedupOrder.push({
        key: `__line_${idx}`,
        firstLineIndex: idx,
        record: { ...record },
      });
    }
  }

  // Locate latest `compact_boundary` system marker & extract metadata + deduplicated usage.
  let sessionId = fallbackSessionId;
  const inheritedCwd = asNonEmptyString(options.inheritedCwd);
  let cwd: string | undefined = inheritedCwd;
  let model: string | undefined;
  let lastRecordId: string | undefined;
  let lastPromptId: string | undefined;
  let latestMessageId: string | undefined;
  let lastCompactIdx = -1;

  const usageByReply = new Map<string, ReplyUsageAccumulator>();
  let latestActiveReplyKey: string | undefined;

  for (let i = 0; i < dedupOrder.length; i++) {
    const entry = dedupOrder[i]!;
    const rec = entry.record;

    const recSessionId = asNonEmptyString(rec.sessionId);
    if (recSessionId) sessionId = recSessionId;

    const recCwd = asNonEmptyString(rec.cwd);
    if (recCwd) cwd = recCwd;

    const recUuid = asNonEmptyString(rec.uuid);
    if (recUuid) lastRecordId = recUuid;

    const recPromptId = asNonEmptyString(rec.promptId);
    if (recPromptId) lastPromptId = recPromptId;

    if (rec.type === "system" && rec.subtype === "compact_boundary") {
      lastCompactIdx = i;
      if (afterLastCompaction) {
        latestActiveReplyKey = undefined;
      }
    }

    if (rec.type === "assistant" && rec.isSidechain !== true && isRecord(rec.message)) {
      const msgModel = asNonEmptyString(rec.message.model);
      if (msgModel) model = msgModel;

      const msgId = asNonEmptyString(rec.message.id);
      if (msgId) latestMessageId = msgId;

      const replyKey = msgId ?? asNonEmptyString(rec.requestId) ?? entry.key;
      recordAssistantUsage(usageByReply, replyKey, rec.message.usage);
      if (usageByReply.has(replyKey)) {
        latestActiveReplyKey = replyKey;
      }
    }
  }

  // Pass 2: build deterministic visible turns across the full session so we can capture
  // `initialGoal` cleanly, and track where the compaction boundary falls.
  const allVisibleTurns: Array<{ turn: VisibleTurn; recordOrderIndex: number; replyId?: string }> =
    [];
  const seenPromptIds = new Set<string>();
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
  let runningCwd: string | undefined = inheritedCwd;

  for (let i = 0; i < dedupOrder.length; i++) {
    const entry = dedupOrder[i]!;
    const rec = entry.record;
    const timestamp = asNonEmptyString(rec.timestamp);
    const recUuid = asNonEmptyString(rec.uuid);
    const recCwd = asNonEmptyString(rec.cwd);
    if (recCwd) runningCwd = recCwd;
    const turnProject = resolveTurnProject(recCwd ?? runningCwd);

    if (rec.type === "user") {
      if (rec.isMeta === true || rec.isSidechain === true) continue;
      if (!isRecord(rec.message)) continue;
      if (rec.message.role !== undefined && rec.message.role !== "user") continue;

      const text = extractUserVisibleText(rec.message.content);
      if (!text) continue;

      // Collapse multi-record submissions sharing the same `promptId` (e.g., skill injection
      // records), while leaving pre-2.1.8x records without `promptId` uncollapsed.
      const promptId = asNonEmptyString(rec.promptId);
      if (promptId) {
        if (seenPromptIds.has(promptId)) continue;
        seenPromptIds.add(promptId);
      }

      allVisibleTurns.push({
        recordOrderIndex: i,
        turn: {
          turnIndex: 0,
          messageIndex: entry.firstLineIndex,
          ...(recUuid ? { recordId: recUuid } : {}),
          role: "user",
          text,
          provenance: "human_direct",
          ...(timestamp ? { timestamp } : {}),
          ...turnProject,
        },
      });
      continue;
    }

    if (rec.type === "assistant") {
      if (rec.isSidechain === true) continue;
      if (!isRecord(rec.message)) continue;

      const { textParts, toolSummaries } = extractAssistantContent(rec.message.content);
      if (textParts.length === 0 && toolSummaries.length === 0) continue;

      const msgId = asNonEmptyString(rec.message.id);
      const prevEntry = allVisibleTurns[allVisibleTurns.length - 1];

      // Collapse streaming chunks belonging to the same assistant `message.id`.
      if (msgId && prevEntry && prevEntry.turn.role === "assistant" && prevEntry.replyId === msgId) {
        for (const part of textParts) {
          if (!prevEntry.turn.text.includes(part)) {
            prevEntry.turn.text = prevEntry.turn.text
              ? `${prevEntry.turn.text}\n\n${part}`
              : part;
          }
        }
        if (toolSummaries.length > 0) {
          const existingTools = prevEntry.turn.toolSummaries ?? [];
          for (const tool of toolSummaries) {
            if (!existingTools.includes(tool)) existingTools.push(tool);
          }
          prevEntry.turn.toolSummaries = existingTools;
        }
        if (recUuid) prevEntry.turn.recordId = recUuid;
        if (timestamp) prevEntry.turn.timestamp = timestamp;
        continue;
      }

      // Only emit visible assistant turns that have visible text (tool-only steps are
      // skipped as standalone turns so visible dialogue remains clean).
      if (textParts.length === 0) {
        continue;
      }

      allVisibleTurns.push({
        recordOrderIndex: i,
        ...(msgId ? { replyId: msgId } : {}),
        turn: {
          turnIndex: 0,
          messageIndex: entry.firstLineIndex,
          ...(recUuid ? { recordId: recUuid } : {}),
          role: "assistant",
          text: textParts.join("\n\n"),
          provenance: "unknown",
          ...(timestamp ? { timestamp } : {}),
          ...(toolSummaries.length > 0 ? { toolSummaries } : {}),
          ...turnProject,
        },
      });
    }
  }

  const firstHumanEntry = allVisibleTurns.find((item) => item.turn.role === "user");
  const initialGoal: VisibleTurn | undefined = firstHumanEntry
    ? { ...firstHumanEntry.turn, turnIndex: 0 }
    : undefined;

  const compacted = lastCompactIdx >= 0;
  let activeItems =
    compacted && afterLastCompaction
      ? allVisibleTurns.filter((item) => item.recordOrderIndex > lastCompactIdx)
      : allVisibleTurns;

  if (options.maxTurns !== undefined && options.maxTurns > 0 && activeItems.length > options.maxTurns) {
    activeItems = activeItems.slice(-options.maxTurns);
  }

  const turns: VisibleTurn[] = activeItems.map((item, idx) => ({
    ...item.turn,
    turnIndex: idx,
  }));

  let lastAssistantReply: string | null = null;
  for (let i = turns.length - 1; i >= 0; i--) {
    const turn = turns[i];
    if (turn?.role === "assistant" && turn.text.trim().length > 0) {
      lastAssistantReply = turn.text;
      break;
    }
  }

  const usageSummary: ClaudeTranscriptUsageSummary = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadInputTokens: 0,
    cacheCreationInputTokens: 0,
    ephemeral5mInputTokens: 0,
    ephemeral1hInputTokens: 0,
    distinctReplies: usageByReply.size,
  };
  for (const u of usageByReply.values()) {
    usageSummary.inputTokens += u.inputTokens;
    usageSummary.outputTokens += u.outputTokens;
    usageSummary.cacheReadInputTokens += u.cacheReadInputTokens;
    usageSummary.cacheCreationInputTokens += u.cacheCreationInputTokens;
    usageSummary.ephemeral5mInputTokens += u.ephemeral5mInputTokens;
    usageSummary.ephemeral1hInputTokens += u.ephemeral1hInputTokens;
  }

  let contextWindow: ClaudeTranscriptParseResult["contextWindow"];
  if (latestActiveReplyKey) {
    const latestUsage = usageByReply.get(latestActiveReplyKey);
    if (latestUsage) {
      const usedTokens =
        latestUsage.inputTokens +
        latestUsage.cacheReadInputTokens +
        latestUsage.cacheCreationInputTokens;
      if (Number.isFinite(usedTokens) && usedTokens > 0) {
        contextWindow = { usedTokens };
      }
    }
  }

  return {
    agent: "claude",
    sessionId,
    ...(cwd ? { cwd } : {}),
    ...(model ? { model } : {}),
    turns,
    lastAssistantReply,
    ...(lastRecordId ? { lastRecordId } : {}),
    totalRecordsParsed,
    compacted,
    ...(contextWindow ? { contextWindow } : {}),
    warnings,
    usageSummary,
    ...(initialGoal ? { initialGoal } : {}),
    ...(lastPromptId ? { lastPromptId } : {}),
    ...(latestMessageId ? { latestMessageId } : {}),
  };
}

/**
 * Parse a Claude Code `.jsonl` transcript file from disk.
 */
export async function parseClaudeTranscript(
  transcriptPath: string,
  options: TranscriptParseOptions = {},
): Promise<ClaudeTranscriptParseResult> {
  const absPath = resolve(transcriptPath);
  const fallbackSessionId = basename(absPath, ".jsonl");
  if (options.fromByteOffset !== undefined && options.fromByteOffset > 0) {
    const slice = await readJsonlFromByteOffset(absPath, options.fromByteOffset);
    const parsed = parseClaudeTranscriptContent(slice.content, fallbackSessionId, options);
    return {
      ...parsed,
      nextByteOffset: slice.nextByteOffset,
    };
  }
  const content = await readFile(absPath, "utf8");
  const parsed = parseClaudeTranscriptContent(content, fallbackSessionId, options);
  return {
    ...parsed,
    nextByteOffset: Buffer.byteLength(content, "utf8"),
  };
}

async function peekClaudeTranscriptCwd(filePath: string): Promise<string | null> {
  let foundCwd: string | null = null;
  await scanJsonlHeadLines(filePath, (trimmed) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return false;
    }
    if (!isRecord(parsed)) return false;
    if (typeof parsed.cwd === "string" && parsed.cwd.trim().length > 0) {
      foundCwd = parsed.cwd;
      return true;
    }
    return false;
  });
  return foundCwd;
}

/**
 * Discover top-level `*.jsonl` session transcripts under `~/.claude/projects/<project>/`.
 * Never descends recursively into `<session-id>/subagents/` or `memory/`.
 */
export async function discoverClaudeTranscripts(
  options: ClaudeTranscriptDiscoveryOptions = {},
): Promise<string[]> {
  if (options.limit !== undefined && options.limit <= 0) {
    return [];
  }

  const configDir = getClaudeConfigDir(options.env, options.claudeConfigDir);
  const projectsDir = join(configDir, "projects");
  if (!existsSync(projectsDir)) return [];

  const targetProjectKey = options.projectRoot
    ? deriveProjectIdentity(options.projectRoot).projectKey
    : undefined;

  const candidates: Array<{ filePath: string; mtimeMs: number }> = [];
  let projectEntries;
  try {
    projectEntries = readdirSync(projectsDir, { withFileTypes: true });
  } catch {
    return [];
  }

  for (const dirEntry of projectEntries) {
    if (!dirEntry.isDirectory()) continue;
    const projectSubdir = join(projectsDir, dirEntry.name);
    let files;
    try {
      files = readdirSync(projectSubdir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const fileEntry of files) {
      // Strictly top-level *.jsonl only (skip memory/, subagents/, etc.)
      if (!fileEntry.isFile() || !fileEntry.name.endsWith(".jsonl")) continue;
      const fullPath = join(projectSubdir, fileEntry.name);
      try {
        const st = statSync(fullPath);
        candidates.push({ filePath: fullPath, mtimeMs: st.mtimeMs });
      } catch {
        continue;
      }
    }
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const limit = options.limit ?? candidates.length;
  if (limit <= 0) return [];

  const results: string[] = [];
  for (const candidate of candidates) {
    if (targetProjectKey) {
      // Never short-circuit on directory-name prefix alone (sibling projects like
      // `-work-app` and `-work-app-secret` collide). Always verify JSON-parsed `cwd`
      // fail-closed against `targetProjectKey`.
      const parsedCwd = await peekClaudeTranscriptCwd(candidate.filePath);
      if (!parsedCwd) continue;
      if (deriveProjectIdentity(parsedCwd).projectKey !== targetProjectKey) {
        continue;
      }
    }
    results.push(candidate.filePath);
    if (results.length >= limit) break;
  }

  return results;
}

/**
 * Capture a lightweight staleness fingerprint for a Claude Code session transcript
 * combining file size, mtime, and the trailing record's `uuid`/`promptId`.
 */
export async function snapshotClaudeSessionFingerprint(
  transcriptPath: string,
): Promise<string | null> {
  const absPath = resolve(transcriptPath);
  let tailUuid = "";
  let tailPromptId = "";

  const tail = await scanJsonlTailRecords(absPath, {
    onWindowStart: () => {
      tailUuid = "";
      tailPromptId = "";
    },
    onRecord: (parsed) => {
      if (!tailUuid && typeof parsed.uuid === "string") tailUuid = parsed.uuid;
      if (!tailPromptId && typeof parsed.promptId === "string") tailPromptId = parsed.promptId;
      return Boolean(tailUuid && tailPromptId);
    },
    isSatisfied: () => Boolean(tailUuid || tailPromptId),
  });

  if (!tail) return null;
  return `claude:${tail.size}:${Math.trunc(tail.mtimeMs)}:${tailUuid}:${tailPromptId}`;
}
