/**
 * Defensive parser for Claude Code `statusLine` stdin JSON payloads.
 *
 * Extracts standard statusline metrics (model, context window usage, cost,
 * session/cwd, and honest KV-Cache hit rate from real `current_usage` token
 * counters). Never fabricates cache hit rates and never throws on malformed
 * or partial stdin.
 */

export interface HostStatuslineCacheMetrics {
  inputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  outputTokens: number | null;
  totalPromptTokens: number;
  /** Real KV-Cache hit rate `cacheRead / (input + cacheRead + cacheCreation)` in [0, 1], or null if unavailable. */
  hitRate: number | null;
}

export interface ParsedHostStatuslinePayload {
  sessionId?: string;
  cwd?: string;
  projectDir?: string;
  modelDisplayName?: string;
  modelId?: string;
  costUsd?: number;
  contextUsedPercentage?: number;
  contextRemainingPercentage?: number;
  contextUsedTokens?: number;
  contextWindowSize?: number;
  cache?: HostStatuslineCacheMetrics;
  version?: string;
}

export interface HostStatuslineParseResult {
  parsed: ParsedHostStatuslinePayload | null;
  parseError?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function asNonNegativeNumber(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
  return value;
}

/**
 * Parse a Claude Code `statusLine` stdin JSON payload safely.
 * Returns `{ parsed: null }` on empty stdin, or `{ parsed: null, parseError }`
 * on malformed JSON (never throws).
 */
export function parseHostStatuslineStdin(rawStdin: string | undefined): HostStatuslineParseResult {
  if (!rawStdin || !rawStdin.trim()) {
    return { parsed: null };
  }

  let data: unknown;
  try {
    data = JSON.parse(rawStdin);
  } catch (err) {
    return {
      parsed: null,
      parseError: `Invalid statusLine stdin JSON: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (!isRecord(data)) {
    return {
      parsed: null,
      parseError: "Expected statusLine stdin JSON to be an object.",
    };
  }

  const workspace = isRecord(data.workspace) ? data.workspace : undefined;
  const modelRec = isRecord(data.model) ? data.model : undefined;
  const costRec = isRecord(data.cost) ? data.cost : undefined;
  const ctxRec = isRecord(data.context_window) ? data.context_window : undefined;
  const currentUsage = ctxRec && isRecord(ctxRec.current_usage) ? ctxRec.current_usage : undefined;

  const sessionId = asNonEmptyString(data.session_id) ?? asNonEmptyString(data.sessionId);
  const cwd =
    asNonEmptyString(workspace?.current_dir) ??
    asNonEmptyString(data.cwd) ??
    asNonEmptyString(workspace?.project_dir);
  const projectDir = asNonEmptyString(workspace?.project_dir) ?? asNonEmptyString(data.cwd);

  const modelId = modelRec ? asNonEmptyString(modelRec.id) : asNonEmptyString(data.model);
  const modelDisplayName = modelRec
    ? asNonEmptyString(modelRec.display_name) ?? modelId
    : modelId;

  const costUsd = asNonNegativeNumber(costRec?.total_cost_usd);
  const version = asNonEmptyString(data.version);

  const contextWindowSize = asNonNegativeNumber(ctxRec?.context_window_size);
  let contextUsedPercentage = asNonNegativeNumber(ctxRec?.used_percentage);
  const contextRemainingPercentage = asNonNegativeNumber(ctxRec?.remaining_percentage);

  let cache: HostStatuslineCacheMetrics | undefined;
  let contextUsedTokens: number | undefined;

  if (currentUsage) {
    const rawInput = asNonNegativeNumber(currentUsage.input_tokens);
    const rawCacheRead = asNonNegativeNumber(currentUsage.cache_read_input_tokens);
    const rawCacheCreate = asNonNegativeNumber(currentUsage.cache_creation_input_tokens);
    const rawOutput = asNonNegativeNumber(currentUsage.output_tokens);

    if (
      rawInput !== undefined ||
      rawCacheRead !== undefined ||
      rawCacheCreate !== undefined
    ) {
      const inputTokens = rawInput ?? 0;
      const cacheReadTokens = rawCacheRead ?? 0;
      const cacheCreationTokens = rawCacheCreate ?? 0;
      const totalPromptTokens = inputTokens + cacheReadTokens + cacheCreationTokens;
      contextUsedTokens = totalPromptTokens;

      const hitRate = totalPromptTokens > 0 ? cacheReadTokens / totalPromptTokens : null;
      cache = {
        inputTokens,
        cacheReadTokens,
        cacheCreationTokens,
        outputTokens: rawOutput ?? null,
        totalPromptTokens,
        hitRate,
      };
    }
  }

  if (contextUsedTokens === undefined) {
    contextUsedTokens = asNonNegativeNumber(ctxRec?.total_input_tokens);
  }

  if (
    contextUsedPercentage === undefined &&
    contextUsedTokens !== undefined &&
    contextWindowSize !== undefined &&
    contextWindowSize > 0
  ) {
    contextUsedPercentage = Math.min(100, (contextUsedTokens / contextWindowSize) * 100);
  }

  return {
    parsed: {
      ...(sessionId ? { sessionId } : {}),
      ...(cwd ? { cwd } : {}),
      ...(projectDir ? { projectDir } : {}),
      ...(modelDisplayName ? { modelDisplayName } : {}),
      ...(modelId ? { modelId } : {}),
      ...(costUsd !== undefined ? { costUsd } : {}),
      ...(contextUsedPercentage !== undefined ? { contextUsedPercentage } : {}),
      ...(contextRemainingPercentage !== undefined ? { contextRemainingPercentage } : {}),
      ...(contextUsedTokens !== undefined ? { contextUsedTokens } : {}),
      ...(contextWindowSize !== undefined ? { contextWindowSize } : {}),
      ...(cache ? { cache } : {}),
      ...(version ? { version } : {}),
    },
  };
}
