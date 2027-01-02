/**
 * Defensive parser for host `statusLine` stdin JSON payloads (Claude Code &
 * Antigravity CLI `agy`).
 *
 * Extracts standard statusline metrics (model, context window usage, cost,
 * terminal width, plan tier, VCS branch, quota, session/cwd, and honest
 * KV-Cache hit rate from real `current_usage` token counters). Never fabricates
 * cache hit rates and never throws on malformed or partial stdin.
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

export interface HostStatuslineVcs {
  branch?: string;
  dirty?: boolean;
}

export interface HostStatuslineQuota {
  remainingPercentage?: number;
  usedPercentage?: number;
  label?: string;
}

export interface ParsedHostStatuslinePayload {
  detectedAgent?: "claude" | "antigravity";
  sessionId?: string;
  cwd?: string;
  projectDir?: string;
  terminalWidth?: number;
  modelDisplayName?: string;
  modelId?: string;
  planTier?: string;
  vcs?: HostStatuslineVcs;
  quota?: HostStatuslineQuota;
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

function asPositiveInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return undefined;
  const floored = Math.floor(value);
  return floored > 0 ? floored : undefined;
}

/**
 * Parse a Claude Code or Antigravity CLI (`agy`) `statusLine` stdin JSON payload safely.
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
  const ctxRec = isRecord(data.context_window)
    ? data.context_window
    : isRecord(data.contextWindow)
      ? data.contextWindow
      : undefined;
  const currentUsage =
    ctxRec && isRecord(ctxRec.current_usage)
      ? ctxRec.current_usage
      : ctxRec && isRecord(ctxRec.currentUsage)
        ? ctxRec.currentUsage
        : undefined;

  const terminalWidth = asPositiveInt(data.terminal_width) ?? asPositiveInt(data.terminalWidth);
  const planTier = asNonEmptyString(data.plan_tier) ?? asNonEmptyString(data.planTier);

  let vcs: HostStatuslineVcs | undefined;
  if (isRecord(data.vcs)) {
    const branch =
      asNonEmptyString(data.vcs.branch) ??
      asNonEmptyString(data.vcs.head) ??
      asNonEmptyString(data.vcs.ref);
    const dirty = typeof data.vcs.dirty === "boolean" ? data.vcs.dirty : undefined;
    if (branch || dirty !== undefined) {
      vcs = {
        ...(branch ? { branch } : {}),
        ...(dirty !== undefined ? { dirty } : {}),
      };
    }
  } else {
    const branchStr = asNonEmptyString(data.vcs);
    if (branchStr) {
      vcs = { branch: branchStr };
    }
  }

  let quota: HostStatuslineQuota | undefined;
  if (isRecord(data.quota)) {
    const remainingPercentage =
      asNonNegativeNumber(data.quota.remaining_percentage) ??
      asNonNegativeNumber(data.quota.remainingPercentage) ??
      asNonNegativeNumber(data.quota.remaining_pct);
    const usedPercentage =
      asNonNegativeNumber(data.quota.used_percentage) ??
      asNonNegativeNumber(data.quota.usedPercentage) ??
      asNonNegativeNumber(data.quota.used_pct);
    const label = asNonEmptyString(data.quota.label) ?? asNonEmptyString(data.quota.status);
    if (remainingPercentage !== undefined || usedPercentage !== undefined || label) {
      quota = {
        ...(remainingPercentage !== undefined ? { remainingPercentage } : {}),
        ...(usedPercentage !== undefined ? { usedPercentage } : {}),
        ...(label ? { label } : {}),
      };
    }
  }

  const sessionId =
    asNonEmptyString(data.session_id) ??
    asNonEmptyString(data.sessionId) ??
    asNonEmptyString(data.conversation_id) ??
    asNonEmptyString(data.conversationId);
  const cwd =
    asNonEmptyString(workspace?.current_dir) ??
    asNonEmptyString(workspace?.currentDir) ??
    asNonEmptyString(workspace?.cwd) ??
    asNonEmptyString(data.cwd) ??
    asNonEmptyString(workspace?.project_dir) ??
    asNonEmptyString(workspace?.projectDir) ??
    asNonEmptyString(workspace?.root);
  const projectDir =
    asNonEmptyString(workspace?.project_dir) ??
    asNonEmptyString(workspace?.projectDir) ??
    asNonEmptyString(workspace?.root) ??
    asNonEmptyString(data.cwd);

  const modelId = modelRec
    ? asNonEmptyString(modelRec.id) ??
      asNonEmptyString(modelRec.model_name) ??
      asNonEmptyString(modelRec.modelName) ??
      asNonEmptyString(modelRec.name)
    : asNonEmptyString(data.model);
  const modelDisplayName = modelRec
    ? asNonEmptyString(modelRec.display_name) ??
      asNonEmptyString(modelRec.displayName) ??
      asNonEmptyString(modelRec.name) ??
      modelId
    : modelId;

  const costUsd =
    asNonNegativeNumber(costRec?.total_cost_usd) ?? asNonNegativeNumber(costRec?.totalCostUsd);
  const version = asNonEmptyString(data.version);

  const contextWindowSize =
    asNonNegativeNumber(ctxRec?.context_window_size) ??
    asNonNegativeNumber(ctxRec?.contextWindowSize) ??
    asNonNegativeNumber(ctxRec?.max_tokens) ??
    asNonNegativeNumber(ctxRec?.maxTokens);
  let contextUsedPercentage =
    asNonNegativeNumber(ctxRec?.used_percentage) ??
    asNonNegativeNumber(ctxRec?.usedPercentage);
  const contextRemainingPercentage =
    asNonNegativeNumber(ctxRec?.remaining_percentage) ??
    asNonNegativeNumber(ctxRec?.remainingPercentage);

  let cache: HostStatuslineCacheMetrics | undefined;
  let contextUsedTokens: number | undefined;

  const usageSource = currentUsage ?? ctxRec;
  if (usageSource) {
    const rawInput =
      asNonNegativeNumber(usageSource.input_tokens) ??
      asNonNegativeNumber(usageSource.inputTokens);
    const rawCacheRead =
      asNonNegativeNumber(usageSource.cache_read_input_tokens) ??
      asNonNegativeNumber(usageSource.cacheReadInputTokens) ??
      asNonNegativeNumber(usageSource.cached_read_tokens) ??
      asNonNegativeNumber(usageSource.cachedReadTokens) ??
      asNonNegativeNumber(usageSource.cached_input_tokens) ??
      asNonNegativeNumber(usageSource.cachedInputTokens);
    const rawCacheCreate =
      asNonNegativeNumber(usageSource.cache_creation_input_tokens) ??
      asNonNegativeNumber(usageSource.cacheCreationInputTokens) ??
      asNonNegativeNumber(usageSource.cache_write_tokens) ??
      asNonNegativeNumber(usageSource.cacheWriteTokens);
    const rawOutput =
      asNonNegativeNumber(usageSource.output_tokens) ??
      asNonNegativeNumber(usageSource.outputTokens);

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

      const hitRate =
        rawInput !== undefined && rawCacheRead !== undefined && totalPromptTokens > 0
          ? cacheReadTokens / totalPromptTokens
          : null;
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
    contextUsedTokens =
      asNonNegativeNumber(ctxRec?.used_tokens) ??
      asNonNegativeNumber(ctxRec?.usedTokens) ??
      asNonNegativeNumber(ctxRec?.total_input_tokens) ??
      asNonNegativeNumber(ctxRec?.totalInputTokens);
  }

  if (
    contextUsedPercentage === undefined &&
    contextUsedTokens !== undefined &&
    contextWindowSize !== undefined &&
    contextWindowSize > 0
  ) {
    contextUsedPercentage = Math.min(100, (contextUsedTokens / contextWindowSize) * 100);
  } else if (
    contextUsedPercentage === undefined &&
    contextRemainingPercentage !== undefined &&
    contextRemainingPercentage <= 100
  ) {
    contextUsedPercentage = Math.max(0, Math.min(100, 100 - contextRemainingPercentage));
  }

  // Auto-detect host agent from schema shape when unambiguous
  let detectedAgent: "claude" | "antigravity" | undefined;
  const hasAntigravityMarkers =
    terminalWidth !== undefined ||
    planTier !== undefined ||
    vcs !== undefined ||
    quota !== undefined ||
    "conversation_id" in data ||
    "conversationId" in data;
  const hasClaudeMarkers =
    costUsd !== undefined ||
    (currentUsage !== undefined && "cache_creation_input_tokens" in currentUsage);

  if (hasAntigravityMarkers) {
    detectedAgent = "antigravity";
  } else if (hasClaudeMarkers) {
    detectedAgent = "claude";
  }

  return {
    parsed: {
      ...(detectedAgent ? { detectedAgent } : {}),
      ...(sessionId ? { sessionId } : {}),
      ...(cwd ? { cwd } : {}),
      ...(projectDir ? { projectDir } : {}),
      ...(terminalWidth !== undefined ? { terminalWidth } : {}),
      ...(modelDisplayName ? { modelDisplayName } : {}),
      ...(modelId ? { modelId } : {}),
      ...(planTier ? { planTier } : {}),
      ...(vcs ? { vcs } : {}),
      ...(quota ? { quota } : {}),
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
