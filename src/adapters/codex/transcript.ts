/**
 * Codex local rollout transcript parser & discovery.
 *
 * Verified against `openai/codex` (`codex-rs/rollout/`, `codex-rs/history/src/rollout_payload.rs`,
 * `codex-rs/protocol/src/{protocol.rs,models.rs}`):
 * - Rollout path: `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-<timestamp>-<thread_id>[_<rollout_id>].jsonl[.zst]`
 * - Real human inputs come strictly from `event_msg` (`user_message` or
 *   `item_completed` `UserMessage`), NEVER raw `response_item` `role: "user"`
 *   (which includes `<environment_context>`, skills, hook prompts, delegations,
 *   and automations).
 * - Assistant final replies prefer `phase === "final_answer"` (`MessagePhase`),
 *   falling back to `turn_complete.last_agent_message` or the last non-commentary
 *   assistant text in the turn. Reasoning and tool outputs are strictly excluded.
 */

import { execFile } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { promisify } from "node:util";
import * as zlib from "node:zlib";
import type { ProjectIdentity, VisibleTurn } from "../../core/index.ts";
import { deriveProjectIdentity, readJsonlFromByteOffset, scanJsonlHeadLines } from "../../core/index.ts";
import type { TranscriptParseOptions, TranscriptParseResult } from "../types.ts";
import { resolveCodexHome } from "./protocol.ts";

const execFileAsync = promisify(execFile);

export type ZstdDecompressFn = (filePath: string) => string | Promise<string>;

export interface CodexTranscriptParseOptions extends TranscriptParseOptions {
  zstdDecompress?: ZstdDecompressFn;
}

export interface CodexDiscoverOptions {
  codexHome?: string;
  env?: NodeJS.ProcessEnv;
  projectRoot?: string;
  limit?: number;
  zstdDecompress?: ZstdDecompressFn;
}

const DEFAULT_ZSTD_MAX_BUFFER = 64 * 1024 * 1024;
const ROLLOUT_FILE_RE = /^rollout-.*\.jsonl(?:\.zst)?$/;

async function decompressZstdWithNodeZlib(filePath: string): Promise<string | null> {
  const fn = (
    zlib as {
      zstdDecompressSync?: (
        buf: Buffer,
        options?: { maxOutputLength?: number },
      ) => Buffer;
    }
  ).zstdDecompressSync;
  if (typeof fn !== "function") return null;
  const st = await stat(filePath);
  if (st.size > DEFAULT_ZSTD_MAX_BUFFER) {
    throw new Error(`Compressed rollout exceeds maximum allowed size (${DEFAULT_ZSTD_MAX_BUFFER} bytes)`);
  }
  const compressed = await readFile(filePath);
  const decompressed = fn(compressed, { maxOutputLength: DEFAULT_ZSTD_MAX_BUFFER });
  if (decompressed.byteLength > DEFAULT_ZSTD_MAX_BUFFER) {
    throw new Error(`Decompressed rollout exceeds maximum allowed size (${DEFAULT_ZSTD_MAX_BUFFER} bytes)`);
  }
  return decompressed.toString("utf8");
}

async function defaultZstdDecompress(filePath: string): Promise<string> {
  const viaNode = await decompressZstdWithNodeZlib(filePath);
  if (viaNode !== null) return viaNode;
  const { stdout } = await execFileAsync("zstd", ["-dc", "--", filePath], {
    encoding: "utf8",
    maxBuffer: DEFAULT_ZSTD_MAX_BUFFER,
    timeout: 10_000,
  });
  return stdout;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content) {
    if (typeof item === "string") {
      parts.push(item);
      continue;
    }
    if (!isRecord(item)) continue;
    const type = item.type;
    // Only visible text items; exclude reasoning, tool calls, images, etc.
    if (
      (type === "output_text" || type === "input_text" || type === "text") &&
      typeof item.text === "string"
    ) {
      parts.push(item.text);
    }
  }
  return parts.join("");
}

function extractSessionIdFromFilename(filePath: string): string {
  const name = basename(filePath)
    .replace(/\.zst$/, "")
    .replace(/\.jsonl$/, "");
  const match = /^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-([^_]+)/.exec(name);
  return match?.[1] ?? name;
}

interface PendingAssistantCandidate {
  text: string;
  phase: "final_answer" | "partial_answer" | "commentary" | "unknown";
  messageIndex: number;
  recordId?: string;
  timestamp?: string;
}

interface RawTurnBucket {
  cwd?: string;
  user?: {
    text: string;
    messageIndex: number;
    recordId?: string;
    timestamp?: string;
    cwd?: string;
  };
  assistants: PendingAssistantCandidate[];
  turnCompleteLastMessage?: {
    text: string;
    messageIndex: number;
    recordId?: string;
    timestamp?: string;
  };
}

function normalizePhase(raw: unknown): PendingAssistantCandidate["phase"] {
  if (raw === "final_answer" || raw === "finalAnswer") return "final_answer";
  if (raw === "partial_answer" || raw === "partialAnswer") return "partial_answer";
  if (raw === "commentary") return "commentary";
  return "unknown";
}

function selectBestAssistantCandidate(
  bucket: RawTurnBucket,
): { text: string; messageIndex: number; recordId?: string; timestamp?: string } | null {
  // Priority 1: latest explicit `phase === "final_answer"`
  for (let i = bucket.assistants.length - 1; i >= 0; i--) {
    const candidate = bucket.assistants[i];
    if (candidate && candidate.phase === "final_answer" && candidate.text.trim().length > 0) {
      return candidate;
    }
  }
  // Priority 2: TurnComplete.last_agent_message
  if (
    bucket.turnCompleteLastMessage &&
    bucket.turnCompleteLastMessage.text.trim().length > 0
  ) {
    return bucket.turnCompleteLastMessage;
  }
  // Priority 3: latest non-commentary assistant text
  for (let i = bucket.assistants.length - 1; i >= 0; i--) {
    const candidate = bucket.assistants[i];
    if (candidate && candidate.phase !== "commentary" && candidate.text.trim().length > 0) {
      return candidate;
    }
  }
  return null;
}

/**
 * Parse a Codex rollout `.jsonl` or `.jsonl.zst` file into deterministic
 * visible turns (real human inputs and final assistant replies only).
 */
export async function parseCodexTranscript(
  transcriptPath: string,
  options: CodexTranscriptParseOptions = {},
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
  let lastRecordId: string | undefined;

  let rawContent: string;
  let nextByteOffset: number | undefined;
  try {
    if (transcriptPath.endsWith(".zst")) {
      const decompress = options.zstdDecompress ?? defaultZstdDecompress;
      try {
        rawContent = await decompress(transcriptPath);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        warnings.push(
          `Failed to decompress .jsonl.zst rollout (ensure 'zstd' CLI is installed): ${msg}`,
        );
        return {
          agent: "codex",
          sessionId,
          turns: [],
          lastAssistantReply: null,
          totalRecordsParsed: 0,
          compacted: false,
          warnings,
        };
      }
    } else if (options.fromByteOffset !== undefined && options.fromByteOffset > 0) {
      const slice = await readJsonlFromByteOffset(transcriptPath, options.fromByteOffset);
      rawContent = slice.content;
      nextByteOffset = slice.nextByteOffset;
    } else {
      rawContent = await readFile(transcriptPath, "utf8");
      nextByteOffset = Buffer.byteLength(rawContent, "utf8");
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    warnings.push(`Failed to read Codex rollout file: ${msg}`);
    return {
      agent: "codex",
      sessionId,
      turns: [],
      lastAssistantReply: null,
      totalRecordsParsed: 0,
      compacted: false,
      warnings,
    };
  }

  const lines = rawContent.split(/\r?\n/);
  const parsedLines: Array<{ lineIndex: number; obj: Record<string, unknown> }> = [];
  let lastCompactionLineIdx = -1;

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i]?.trim();
    if (!rawLine) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawLine);
    } catch {
      warnings.push(`Skipped malformed JSONL line ${i + 1}`);
      continue;
    }
    if (!isRecord(parsed)) continue;
    parsedLines.push({ lineIndex: i, obj: parsed });

    const type = parsed.type;
    const payload = isRecord(parsed.payload) ? parsed.payload : undefined;

    if (type === "session_meta" && payload) {
      if (typeof payload.id === "string" && payload.id) {
        sessionId = payload.id;
      } else if (typeof payload.session_id === "string" && payload.session_id) {
        sessionId = payload.session_id;
      }
      if (typeof payload.cwd === "string" && payload.cwd) {
        cwd = payload.cwd;
      }
    } else if (type === "turn_context" && payload) {
      if (typeof payload.model === "string" && payload.model) {
        model = payload.model;
      }
      if (typeof payload.cwd === "string" && payload.cwd) {
        cwd = payload.cwd;
      }
      if (typeof payload.turn_id === "string" && payload.turn_id) {
        lastRecordId = payload.turn_id;
      }
    } else if (type === "compacted") {
      lastCompactionLineIdx = parsedLines.length - 1;
    } else if (
      type === "event_msg" &&
      payload &&
      payload.type === "context_compacted"
    ) {
      lastCompactionLineIdx = parsedLines.length - 1;
    }

    if (typeof parsed.ordinal === "number") {
      lastRecordId = `ord:${parsed.ordinal}`;
    } else if (
      type === "event_msg" &&
      payload &&
      typeof payload.turn_id === "string" &&
      payload.turn_id
    ) {
      lastRecordId = payload.turn_id;
    }
  }

  const compacted = lastCompactionLineIdx >= 0;
  const startOffset =
    afterLastCompaction && compacted ? lastCompactionLineIdx + 1 : 0;

  const buckets: RawTurnBucket[] = [];
  let activeCwd: string | undefined = inheritedCwd;
  for (let idx = 0; idx < startOffset; idx++) {
    const pre = parsedLines[idx]?.obj;
    const prePayload = pre && isRecord(pre.payload) ? pre.payload : undefined;
    if (
      (pre?.type === "session_meta" || pre?.type === "turn_context") &&
      prePayload &&
      typeof prePayload.cwd === "string" &&
      prePayload.cwd.trim()
    ) {
      activeCwd = prePayload.cwd.trim();
    }
  }
  const ensureCurrentBucket = (): RawTurnBucket => {
    let current = buckets[buckets.length - 1];
    if (!current) {
      current = { cwd: activeCwd, assistants: [] };
      buckets.push(current);
    }
    return current;
  };

  let latestUsedTokens: number | undefined;
  let latestMaxTokens: number | undefined;
  const asFiniteNum = (v: unknown): number | undefined =>
    typeof v === "number" && Number.isFinite(v) ? v : undefined;

  for (let idx = startOffset; idx < parsedLines.length; idx++) {
    const entry = parsedLines[idx];
    if (!entry) continue;
    const { lineIndex, obj } = entry;
    const type = obj.type;
    const payload = isRecord(obj.payload) ? obj.payload : undefined;
    const timestamp = typeof obj.timestamp === "string" ? obj.timestamp : undefined;
    const ordinalId =
      typeof obj.ordinal === "number" ? `ord:${obj.ordinal}` : undefined;

    if (
      (type === "session_meta" || type === "turn_context") &&
      payload &&
      typeof payload.cwd === "string" &&
      payload.cwd.trim()
    ) {
      activeCwd = payload.cwd.trim();
      continue;
    }

    // Top-level token_usage_record (newer Codex rollout format)
    if (type === "token_usage_record") {
      const rec = payload ?? obj;
      const input =
        asFiniteNum(rec.input_tokens) ??
        asFiniteNum(rec.inputTokens) ??
        asFiniteNum(rec.used_tokens) ??
        asFiniteNum(rec.usedTokens);
      if (input !== undefined && input >= 0) {
        latestUsedTokens = input;
      }
      const win =
        asFiniteNum(rec.model_context_window) ??
        asFiniteNum(rec.modelContextWindow) ??
        asFiniteNum(rec.context_window_size);
      if (win !== undefined && win > 0) {
        latestMaxTokens = win;
      }
      continue;
    }

    if (!payload) continue;

    if (type === "event_msg") {
      const eventType = payload.type;

      // Token count telemetry emitted by Codex rollouts
      if (eventType === "token_count" || eventType === "token_usage_record") {
        const info = isRecord(payload.info) ? payload.info : payload;
        const win =
          asFiniteNum(info.model_context_window) ??
          asFiniteNum(info.modelContextWindow) ??
          asFiniteNum(payload.model_context_window);
        if (win !== undefined && win > 0) {
          latestMaxTokens = win;
        }
        const usageObj =
          (isRecord(info.last_token_usage) ? info.last_token_usage : null) ??
          (isRecord(info.total_token_usage) ? info.total_token_usage : null) ??
          info;
        const input =
          asFiniteNum(usageObj.input_tokens) ??
          asFiniteNum(usageObj.inputTokens) ??
          asFiniteNum(usageObj.used_tokens) ??
          asFiniteNum(usageObj.usedTokens);
        if (input !== undefined && input >= 0) {
          latestUsedTokens = input;
        }
        continue;
      }

      // Real human user message (Legacy mode)
      if (eventType === "user_message" && typeof payload.message === "string") {
        const text = payload.message.trim();
        if (text.length > 0) {
          const msgCwd =
            typeof payload.cwd === "string" && payload.cwd.trim()
              ? payload.cwd.trim()
              : activeCwd;
          buckets.push({
            cwd: msgCwd,
            user: {
              text,
              messageIndex: lineIndex,
              recordId:
                typeof payload.client_id === "string"
                  ? payload.client_id
                  : ordinalId,
              timestamp,
              cwd: msgCwd,
            },
            assistants: [],
          });
        }
        continue;
      }

      // Paginated mode item_completed events
      if (eventType === "item_completed" && isRecord(payload.item)) {
        const item = payload.item;
        const itemType = item.type;
        if (itemType === "user_message" || itemType === "userMessage") {
          const text = (
            typeof item.message === "string"
              ? item.message
              : extractTextFromContent(item.content)
          ).trim();
          if (text.length > 0) {
            const msgCwd =
              typeof item.cwd === "string" && item.cwd.trim()
                ? item.cwd.trim()
                : activeCwd;
            buckets.push({
              cwd: msgCwd,
              user: {
                text,
                messageIndex: lineIndex,
                recordId:
                  typeof item.id === "string" ? item.id : ordinalId,
                timestamp,
                cwd: msgCwd,
              },
              assistants: [],
            });
          }
          continue;
        }
        if (itemType === "agent_message" || itemType === "agentMessage") {
          const text = (
            typeof item.message === "string"
              ? item.message
              : extractTextFromContent(item.content)
          ).trim();
          if (text.length > 0) {
            ensureCurrentBucket().assistants.push({
              text,
              phase: normalizePhase(item.phase),
              messageIndex: lineIndex,
              recordId: typeof item.id === "string" ? item.id : ordinalId,
              timestamp,
            });
          }
          continue;
        }
        continue;
      }

      // Legacy assistant message event
      if (eventType === "agent_message" && typeof payload.message === "string") {
        const text = payload.message.trim();
        if (text.length > 0) {
          ensureCurrentBucket().assistants.push({
            text,
            phase: normalizePhase(payload.phase),
            messageIndex: lineIndex,
            recordId: ordinalId,
            timestamp,
          });
        }
        continue;
      }

      // Turn completion fallback (`last_agent_message`)
      if (
        (eventType === "turn_complete" || eventType === "task_complete") &&
        typeof payload.last_agent_message === "string"
      ) {
        const text = payload.last_agent_message.trim();
        if (text.length > 0) {
          ensureCurrentBucket().turnCompleteLastMessage = {
            text,
            messageIndex: lineIndex,
            recordId:
              typeof payload.turn_id === "string" ? payload.turn_id : ordinalId,
            timestamp,
          };
        }
        continue;
      }
      continue;
    }

    // Raw response_item: ONLY extract assistant visible text messages (with phase),
    // NEVER treat response_item role:"user"/"developer" as human input, and
    // NEVER include reasoning or tool calls.
    if (type === "response_item") {
      if (payload.type === "message" && payload.role === "assistant") {
        const text = extractTextFromContent(payload.content).trim();
        if (text.length > 0) {
          ensureCurrentBucket().assistants.push({
            text,
            phase: normalizePhase(payload.phase),
            messageIndex: lineIndex,
            recordId: typeof payload.id === "string" ? payload.id : ordinalId,
            timestamp,
          });
        }
      }
    }
  }

  const turns: VisibleTurn[] = [];
  let lastAssistantReply: string | null = null;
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

  for (const bucket of buckets) {
    const bucketProject = resolveTurnProject(bucket.user?.cwd ?? bucket.cwd);
    if (bucket.user) {
      turns.push({
        turnIndex: turns.length,
        messageIndex: bucket.user.messageIndex,
        recordId: bucket.user.recordId,
        role: "user",
        text: bucket.user.text,
        provenance: "human_direct",
        timestamp: bucket.user.timestamp,
        ...bucketProject,
      });
    }

    const bestAssistant = selectBestAssistantCandidate(bucket);
    if (bestAssistant) {
      turns.push({
        turnIndex: turns.length,
        messageIndex: bestAssistant.messageIndex,
        recordId: bestAssistant.recordId,
        role: "assistant",
        text: bestAssistant.text,
        provenance: "system_synthetic",
        timestamp: bestAssistant.timestamp,
        ...bucketProject,
      });
      lastAssistantReply = bestAssistant.text;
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

  const contextWindow =
    latestUsedTokens !== undefined || latestMaxTokens !== undefined
      ? {
          ...(latestUsedTokens !== undefined ? { usedTokens: latestUsedTokens } : {}),
          ...(latestMaxTokens !== undefined ? { maxTokens: latestMaxTokens } : {}),
        }
      : undefined;

  return {
    agent: "codex",
    sessionId,
    cwd,
    model,
    turns: slicedTurns,
    lastAssistantReply,
    lastRecordId,
    totalRecordsParsed: parsedLines.length,
    compacted,
    ...(contextWindow ? { contextWindow } : {}),
    ...(nextByteOffset !== undefined ? { nextByteOffset } : {}),
    warnings,
  };
}

async function readFirstLineBounded(filePath: string): Promise<string> {
  let firstLine = "";
  await scanJsonlHeadLines(filePath, (trimmed) => {
    firstLine = trimmed;
    return true;
  });
  return firstLine;
}

async function peekRolloutSessionCwd(
  filePath: string,
  zstdDecompress?: ZstdDecompressFn,
): Promise<string | null> {
  try {
    let firstLine: string;
    if (filePath.endsWith(".zst")) {
      const content = zstdDecompress
        ? await zstdDecompress(filePath)
        : await defaultZstdDecompress(filePath);
      const firstNewline = content.indexOf("\n");
      firstLine = (firstNewline === -1 ? content : content.slice(0, firstNewline)).trim();
    } else {
      firstLine = await readFirstLineBounded(filePath);
    }
    if (!firstLine) return null;
    const parsed: unknown = JSON.parse(firstLine);
    if (!isRecord(parsed) || parsed.type !== "session_meta" || !isRecord(parsed.payload)) {
      return null;
    }
    return typeof parsed.payload.cwd === "string" && parsed.payload.cwd.trim().length > 0
      ? parsed.payload.cwd
      : null;
  } catch {
    return null;
  }
}

function walkRolloutFiles(dir: string, acc: Array<{ path: string; mtimeMs: number }>): void {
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
      walkRolloutFiles(full, acc);
    } else if (stat.isFile() && ROLLOUT_FILE_RE.test(entry)) {
      acc.push({ path: full, mtimeMs: stat.mtimeMs });
    }
  }
}

/**
 * Discover Codex local rollout files under `$CODEX_HOME/sessions/`, sorted
 * newest-first, optionally filtered to a canonical `projectRoot`.
 */
export async function discoverCodexTranscripts(
  options: CodexDiscoverOptions = {},
): Promise<string[]> {
  const codexHome = options.codexHome
    ? resolve(options.codexHome)
    : resolveCodexHome(options.env);
  const sessionsDir = join(codexHome, "sessions");
  if (!existsSync(sessionsDir)) return [];

  const found: Array<{ path: string; mtimeMs: number }> = [];
  walkRolloutFiles(sessionsDir, found);
  found.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const targetProjectKey = options.projectRoot
    ? deriveProjectIdentity(options.projectRoot).projectKey
    : null;

  const results: string[] = [];
  const limit = options.limit ?? 100;
  if (limit <= 0) return [];

  for (const item of found) {
    if (targetProjectKey) {
      const fileCwd = await peekRolloutSessionCwd(item.path, options.zstdDecompress);
      if (!fileCwd) continue;
      const key = deriveProjectIdentity(fileCwd).projectKey;
      if (key !== targetProjectKey) continue;
    }
    results.push(item.path);
    if (results.length >= limit) break;
  }

  return results;
}
