/**
 * Antigravity CLI local transcript and prompt history parser.
 *
 * Strictly parses readable JSONL artifacts and NEVER couples to undocumented
 * protobuf blobs inside `~/.gemini/antigravity-cli/conversations/<uuid>.db`:
 * - Prefers untruncated `brain/<uuid>/.system_generated/logs/transcript_full.jsonl`
 *   when present beside the documented `transcript.jsonl`.
 * - Extracts human inputs strictly from `type === "USER_INPUT"` and assistant
 *   visible replies from `type === "PLANNER_RESPONSE"` (excluding `thinking` blocks,
 *   `SYSTEM_MESSAGE`, `ERROR_MESSAGE`, and `GENERIC` internal steps).
 * - Slices active turns after the latest `CHECKPOINT` boundary while preserving
 *   `initialGoal`.
 * - Supports reading `~/.gemini/antigravity-cli/history.jsonl` for lightweight
 *   cross-session prompt indexing (filtering out `type === "slash_command"`).
 */

import { existsSync, readdirSync, statSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  deriveProjectIdentity,
  readJsonlFromByteOffset,
  scanJsonlTailRecords,
  type ProjectIdentity,
  type SessionRef,
  type VisibleTurn,
} from "../../core/index.ts";
import type { TranscriptParseOptions, TranscriptParseResult } from "../types.ts";

export interface AntigravityStepUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
}

export interface AntigravityTranscriptParseResult extends TranscriptParseResult {
  /** Initial human task goal preserved even when `turns` is sliced after `CHECKPOINT`. */
  initialGoal?: VisibleTurn;
  /** Highest observed `step_index` in the transcript. */
  lastStepIndex?: number;
  /** Token usage reported on the most recent `PLANNER_RESPONSE` or `CHECKPOINT`. */
  lastUsage?: AntigravityStepUsage;
}

export interface AntigravityHistoryEntry {
  text: string;
  timestamp?: string;
  workspace?: string;
  conversationId?: string;
}

export interface AntigravityTranscriptDiscoveryOptions {
  projectRoot?: string;
  limit?: number;
  dataDir?: string;
  env?: NodeJS.ProcessEnv;
}

export interface AntigravityTranscriptParseOptions extends TranscriptParseOptions {
  dataDir?: string;
  env?: NodeJS.ProcessEnv;
}

function normalizeAntigravityWorkspacePath(raw: unknown): string | undefined {
  const str = asNonEmptyString(raw);
  if (!str) return undefined;
  if (/^file:\/\//i.test(str)) {
    try {
      return resolve(fileURLToPath(str));
    } catch {
      return undefined;
    }
  }
  return resolve(str);
}

function inferDataDirFromTranscriptPath(transcriptPath: string): string | undefined {
  // Expected layout: <dataDir>/brain/<conversation-uuid>/.system_generated/logs/transcript[_full].jsonl
  const abs = resolve(transcriptPath);
  const logsDir = dirname(abs);
  const sysGenDir = dirname(logsDir);
  if (basename(logsDir) === "logs" && basename(sysGenDir) === ".system_generated") {
    const convDir = dirname(sysGenDir);
    const brainDir = dirname(convDir);
    if (basename(brainDir) === "brain") {
      return dirname(brainDir);
    }
  }
  return undefined;
}

async function lookupWorkspaceForConversationInHistory(
  conversationId: string,
  candidateHistoryPaths: readonly string[],
): Promise<string | undefined> {
  const seen = new Set<string>();
  for (const rawPath of candidateHistoryPaths) {
    const historyPath = resolve(rawPath);
    if (seen.has(historyPath)) continue;
    seen.add(historyPath);
    if (!existsSync(historyPath)) continue;

    let content: string;
    try {
      content = await readFile(historyPath, "utf8");
    } catch {
      continue;
    }

    let matchedWorkspace: string | undefined;
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      if (!isRecord(parsed)) continue;
      if (asNonEmptyString(parsed.conversationId) !== conversationId) continue;
      const ws = normalizeAntigravityWorkspacePath(parsed.workspace);
      if (ws) {
        matchedWorkspace = ws;
      }
    }
    if (matchedWorkspace) {
      return matchedWorkspace;
    }
  }
  return undefined;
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
 * Resolve the Antigravity CLI local data directory (`~/.gemini/antigravity-cli`
 * unless overridden by `ANTIGRAVITY_CLI_DATA_DIR` or explicit option).
 */
export function getAntigravityCliDataDir(
  env: NodeJS.ProcessEnv = process.env,
  explicitDir?: string,
): string {
  if (explicitDir?.trim()) return resolve(explicitDir.trim());
  const fromEnv = env.ANTIGRAVITY_CLI_DATA_DIR?.trim();
  if (fromEnv) return resolve(fromEnv);
  const home = env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
  return join(resolve(home), ".gemini", "antigravity-cli");
}

/**
 * Resolve the readable transcript path, preferring the untruncated sibling
 * `transcript_full.jsonl` when `transcriptPath` points to `transcript.jsonl`.
 */
export function resolveAntigravityTranscriptFile(transcriptPath: string): string {
  const abs = resolve(transcriptPath);
  if (basename(abs) === "transcript.jsonl") {
    const fullSibling = join(dirname(abs), "transcript_full.jsonl");
    if (existsSync(fullSibling)) {
      return fullSibling;
    }
  }
  return abs;
}

function inferConversationIdFromTranscriptPath(transcriptPath: string): string {
  // Expected layout: .../brain/<conversation-uuid>/.system_generated/logs/transcript[_full].jsonl
  const abs = resolve(transcriptPath);
  const logsDir = dirname(abs);
  const sysGenDir = dirname(logsDir);
  if (basename(logsDir) === "logs" && basename(sysGenDir) === ".system_generated") {
    const convDir = basename(dirname(sysGenDir));
    if (convDir) return convDir;
  }
  return basename(abs).replace(/\.jsonl$/i, "");
}

function extractCompactToolSummaries(toolCalls: unknown): string[] {
  if (!Array.isArray(toolCalls)) return [];
  const summaries: string[] = [];
  for (const call of toolCalls) {
    if (typeof call === "string" && call.trim()) {
      summaries.push(call.trim().slice(0, 80));
      continue;
    }
    if (!isRecord(call)) continue;
    const name =
      asNonEmptyString(call.name) ??
      asNonEmptyString(call.tool_name) ??
      asNonEmptyString(call.toolName);
    if (!name) continue;
    const args = isRecord(call.arguments)
      ? call.arguments
      : isRecord(call.args)
        ? call.args
        : isRecord(call.input)
          ? call.input
          : null;
    const target = args
      ? asNonEmptyString(args.Path) ??
        asNonEmptyString(args.path) ??
        asNonEmptyString(args.CommandLine) ??
        asNonEmptyString(args.command)
      : undefined;
    summaries.push(target ? `${name} ${target.split(/\r?\n/, 1)[0]?.slice(0, 80) ?? ""}`.trim() : name);
  }
  return summaries;
}

/**
 * Pure parser for Antigravity CLI `transcript.jsonl` / `transcript_full.jsonl` content.
 */
export function parseAntigravityTranscriptContent(
  content: string,
  sessionId: string,
  options: TranscriptParseOptions = {},
): AntigravityTranscriptParseResult {
  const afterLastCompaction = options.afterLastCompaction ?? true;
  const warnings: string[] = [];
  const lines = content.split(/\r?\n/);

  interface ParsedEntry {
    lineIndex: number;
    stepIndex: number;
    turn: VisibleTurn;
  }

  const allEntries: ParsedEntry[] = [];
  let totalRecordsParsed = 0;
  const inheritedCwd = normalizeAntigravityWorkspacePath(options.inheritedCwd);
  let cwd: string | undefined = inheritedCwd;
  let runningCwd: string | undefined = inheritedCwd;
  let runningCwdAmbiguous = false;
  let model: string | undefined;
  let lastStepIndex: number | undefined;
  let lastRecordId: string | undefined;
  let lastUsage: AntigravityStepUsage | undefined;
  let lastCheckpointLineIndex = -1;
  const projectCache = new Map<string, ProjectIdentity>();
  const resolveTurnProject = (
    turnCwd: string | undefined,
    ambiguous: boolean,
  ): Pick<VisibleTurn, "cwd" | "projectKey" | "projectRoot" | "projectUnattributed"> => {
    if (ambiguous || !turnCwd) return { projectUnattributed: true };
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

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]?.trim();
    if (!raw) continue;

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      warnings.push(`Skipped malformed Antigravity JSONL line ${i + 1}`);
      continue;
    }
    if (!isRecord(parsed)) {
      warnings.push(`Skipped non-object Antigravity JSONL line ${i + 1}`);
      continue;
    }

    totalRecordsParsed++;
    const singularWs =
      normalizeAntigravityWorkspacePath(parsed.cwd) ??
      normalizeAntigravityWorkspacePath(parsed.workspace) ??
      normalizeAntigravityWorkspacePath(parsed.workspacePath) ??
      normalizeAntigravityWorkspacePath(parsed.workspace_path);
    let recordAmbiguous = false;
    let recordCwd = singularWs;
    if (!recordCwd && Array.isArray(parsed.workspacePaths)) {
      const normalizedPaths = Array.from(
        new Set(
          parsed.workspacePaths
            .map((p) => normalizeAntigravityWorkspacePath(p))
            .filter((p): p is string => Boolean(p)),
        ),
      );
      if (normalizedPaths.length === 1) {
        recordCwd = normalizedPaths[0];
      } else if (normalizedPaths.length > 1) {
        recordAmbiguous = true;
      }
    }
    if (recordCwd) {
      runningCwd = recordCwd;
      runningCwdAmbiguous = false;
      if (!cwd) cwd = recordCwd;
    } else if (recordAmbiguous) {
      runningCwd = undefined;
      runningCwdAmbiguous = true;
    }
    const turnProject = resolveTurnProject(recordCwd ?? runningCwd, recordAmbiguous || runningCwdAmbiguous);
    const recType = asNonEmptyString(parsed.type);
    const stepIndex = asFiniteNumber(parsed.step_index) ?? i;
    const timestamp = asNonEmptyString(parsed.created_at);

    if (lastStepIndex === undefined || stepIndex >= lastStepIndex) {
      lastStepIndex = stepIndex;
      lastRecordId = String(stepIndex);
    }

    const inputTokens = asFiniteNumber(parsed.input_tokens);
    const outputTokens = asFiniteNumber(parsed.output_tokens);
    const cacheReadTokens = asFiniteNumber(parsed.cache_read_tokens);
    if (inputTokens !== undefined || outputTokens !== undefined || cacheReadTokens !== undefined) {
      lastUsage = {
        ...(inputTokens !== undefined ? { inputTokens } : {}),
        ...(outputTokens !== undefined ? { outputTokens } : {}),
        ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
      };
    }

    if (recType === "CHECKPOINT") {
      lastCheckpointLineIndex = i;
      continue;
    }

    if (recType === "USER_INPUT") {
      const text = asNonEmptyString(parsed.content);
      if (!text) continue;
      allEntries.push({
        lineIndex: i,
        stepIndex,
        turn: {
          turnIndex: 0,
          messageIndex: stepIndex,
          recordId: String(stepIndex),
          role: "user",
          text,
          provenance: "human_direct",
          ...(timestamp ? { timestamp } : {}),
          ...turnProject,
        },
      });
      continue;
    }

    if (recType === "PLANNER_RESPONSE") {
      const recModel = asNonEmptyString(parsed.model);
      if (recModel) model = recModel;

      // Strictly extract visible `content`; exclude `thinking` and thinking/tool_calls-only lines.
      const text = asNonEmptyString(parsed.content);
      if (!text) continue;

      const toolSummaries = extractCompactToolSummaries(parsed.tool_calls);
      allEntries.push({
        lineIndex: i,
        stepIndex,
        turn: {
          turnIndex: 0,
          messageIndex: stepIndex,
          recordId: String(stepIndex),
          role: "assistant",
          text,
          provenance: "unknown",
          ...(timestamp ? { timestamp } : {}),
          ...(toolSummaries.length > 0 ? { toolSummaries } : {}),
          ...turnProject,
        },
      });
    }
    // Explicitly ignore SYSTEM_MESSAGE, ERROR_MESSAGE, GENERIC, CONVERSATION_HISTORY, etc.
  }

  const firstHuman = allEntries.find((e) => e.turn.role === "user");
  const initialGoal: VisibleTurn | undefined = firstHuman
    ? { ...firstHuman.turn, turnIndex: 0 }
    : undefined;

  const compacted = lastCheckpointLineIndex >= 0;
  let active =
    compacted && afterLastCompaction
      ? allEntries.filter((e) => e.lineIndex > lastCheckpointLineIndex)
      : allEntries;

  if (options.maxTurns !== undefined && options.maxTurns > 0 && active.length > options.maxTurns) {
    active = active.slice(-options.maxTurns);
  }

  const turns: VisibleTurn[] = active.map((entry, idx) => ({
    ...entry.turn,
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

  const contextWindow =
    lastUsage?.inputTokens !== undefined &&
    Number.isFinite(lastUsage.inputTokens) &&
    lastUsage.inputTokens > 0
      ? { usedTokens: lastUsage.inputTokens }
      : undefined;

  return {
    agent: "antigravity",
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
    ...(initialGoal ? { initialGoal } : {}),
    ...(lastStepIndex !== undefined ? { lastStepIndex } : {}),
    ...(lastUsage ? { lastUsage } : {}),
  };
}

/**
 * Parse an Antigravity CLI JSONL transcript file from disk (auto-preferring `transcript_full.jsonl`).
 */
export async function parseAntigravityTranscript(
  transcriptPath: string,
  options: AntigravityTranscriptParseOptions = {},
): Promise<AntigravityTranscriptParseResult> {
  const resolvedFile = resolveAntigravityTranscriptFile(transcriptPath);
  const sessionId = inferConversationIdFromTranscriptPath(resolvedFile);
  let content: string;
  let nextByteOffset: number;
  if (options.fromByteOffset !== undefined && options.fromByteOffset > 0) {
    const slice = await readJsonlFromByteOffset(resolvedFile, options.fromByteOffset);
    content = slice.content;
    nextByteOffset = slice.nextByteOffset;
  } else {
    content = await readFile(resolvedFile, "utf8");
    nextByteOffset = Buffer.byteLength(content, "utf8");
  }
  const result = parseAntigravityTranscriptContent(content, sessionId, options);
  result.nextByteOffset = nextByteOffset;

  if (!result.cwd) {
    const candidateHistoryPaths: string[] = [];
    if (options.dataDir?.trim()) {
      candidateHistoryPaths.push(join(resolve(options.dataDir.trim()), "history.jsonl"));
    }
    const inferredDataDir = inferDataDirFromTranscriptPath(resolvedFile);
    if (inferredDataDir) {
      candidateHistoryPaths.push(join(inferredDataDir, "history.jsonl"));
    }
    candidateHistoryPaths.push(join(getAntigravityCliDataDir(options.env), "history.jsonl"));

    const historyWorkspace = await lookupWorkspaceForConversationInHistory(
      sessionId,
      candidateHistoryPaths,
    );
    if (historyWorkspace) {
      result.cwd = historyWorkspace;
      const identity = deriveProjectIdentity(historyWorkspace);
      const backfillTurn = (turn: VisibleTurn): VisibleTurn => {
        if (!turn.projectUnattributed) return turn;
        const { projectUnattributed: _ignored, ...rest } = turn;
        return {
          ...rest,
          cwd: identity.cwd,
          projectKey: identity.projectKey,
          projectRoot: identity.projectRoot,
        };
      };
      result.turns = result.turns.map(backfillTurn);
      if (result.initialGoal) {
        result.initialGoal = backfillTurn(result.initialGoal);
      }
    }
  }

  return result;
}

/**
 * Parse `~/.gemini/antigravity-cli/history.jsonl` prompt recall entries, filtering
 * out slash commands (`type === "slash_command"`) and optionally scoping by project root.
 */
export async function parseAntigravityHistoryJsonl(
  historyPath: string,
  options: { projectRoot?: string; limit?: number } = {},
): Promise<AntigravityHistoryEntry[]> {
  const absPath = resolve(historyPath);
  if (!existsSync(absPath)) return [];

  const targetProjectKey = options.projectRoot
    ? deriveProjectIdentity(options.projectRoot).projectKey
    : undefined;

  const content = await readFile(absPath, "utf8");
  const lines = content.split(/\r?\n/);
  const entries: AntigravityHistoryEntry[] = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(parsed)) continue;
    if (parsed.type === "slash_command") continue;

    const text = asNonEmptyString(parsed.display);
    if (!text) continue;

    const workspace = normalizeAntigravityWorkspacePath(parsed.workspace);
    if (targetProjectKey) {
      if (!workspace) continue;
      if (deriveProjectIdentity(workspace).projectKey !== targetProjectKey) continue;
    }

    const tsNum = asFiniteNumber(parsed.timestamp);
    const timestamp =
      tsNum !== undefined
        ? new Date(tsNum).toISOString()
        : asNonEmptyString(parsed.timestamp);
    const conversationId = asNonEmptyString(parsed.conversationId);

    entries.push({
      text,
      ...(timestamp ? { timestamp } : {}),
      ...(workspace ? { workspace } : {}),
      ...(conversationId ? { conversationId } : {}),
    });
  }

  if (options.limit !== undefined && options.limit >= 0 && entries.length > options.limit) {
    return entries.slice(-options.limit);
  }
  return entries;
}

/**
 * Discover Antigravity CLI readable transcripts under `<dataDir>/brain/<uuid>/.system_generated/logs/`.
 */
export async function discoverAntigravityTranscripts(
  options: AntigravityTranscriptDiscoveryOptions = {},
): Promise<string[]> {
  const dataDir = getAntigravityCliDataDir(options.env, options.dataDir);
  const brainDir = join(dataDir, "brain");
  if (!existsSync(brainDir)) return [];

  let allowedConvIds: Set<string> | undefined;
  if (options.projectRoot) {
    const historyPath = join(dataDir, "history.jsonl");
    if (!existsSync(historyPath)) {
      return [];
    }
    const historyEntries = await parseAntigravityHistoryJsonl(historyPath, {
      projectRoot: options.projectRoot,
    });
    allowedConvIds = new Set(
      historyEntries
        .map((e) => e.conversationId)
        .filter((id): id is string => typeof id === "string" && id.length > 0),
    );
    if (allowedConvIds.size === 0) {
      return [];
    }
  }

  let dirs;
  try {
    dirs = readdirSync(brainDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const candidates: Array<{ filePath: string; mtimeMs: number }> = [];
  for (const entry of dirs) {
    if (!entry.isDirectory()) continue;
    if (allowedConvIds && !allowedConvIds.has(entry.name)) {
      continue;
    }
    const logsDir = join(brainDir, entry.name, ".system_generated", "logs");
    const fullPath = join(logsDir, "transcript_full.jsonl");
    const compactPath = join(logsDir, "transcript.jsonl");
    const target = existsSync(fullPath) ? fullPath : existsSync(compactPath) ? compactPath : null;
    if (!target) continue;
    try {
      const st = statSync(target);
      candidates.push({ filePath: target, mtimeMs: st.mtimeMs });
    } catch {
      continue;
    }
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const limit = options.limit ?? candidates.length;
  return candidates.slice(0, Math.max(0, limit)).map((c) => c.filePath);
}

/**
 * Capture a lightweight staleness fingerprint for an Antigravity CLI conversation
 * using transcript size/mtime/last `step_index` and conversation `.db` stat metadata
 * ONLY (never parsing undocumented protobuf `.db` blobs).
 */
export async function snapshotAntigravitySessionFingerprint(
  session: SessionRef,
  dataDir?: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | null> {
  const cliDataDir = getAntigravityCliDataDir(env, dataDir);
  const candidateTranscript = session.transcriptPath
    ? resolveAntigravityTranscriptFile(session.transcriptPath)
    : resolveAntigravityTranscriptFile(
        join(cliDataDir, "brain", session.sessionId, ".system_generated", "logs", "transcript.jsonl"),
      );

  const parts: string[] = [];

  let lastStep = "";
  const tail = await scanJsonlTailRecords(candidateTranscript, {
    onWindowStart: () => {
      lastStep = "";
    },
    onRecord: (parsed) => {
      if (typeof parsed.step_index === "number") {
        lastStep = String(parsed.step_index);
        return true;
      }
      return false;
    },
  });
  if (tail) {
    parts.push(`tr:${tail.size}:${Math.trunc(tail.mtimeMs)}:${lastStep}`);
  }

  const dbPath = join(cliDataDir, "conversations", `${session.sessionId}.db`);
  if (existsSync(dbPath)) {
    try {
      const dbStat = await stat(dbPath);
      parts.push(`db:${dbStat.size}:${Math.trunc(dbStat.mtimeMs)}`);
    } catch {
      // Ignore stat errors
    }
  }

  return parts.length > 0 ? `agy:${parts.join("|")}` : null;
}
