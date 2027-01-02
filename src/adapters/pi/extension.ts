/**
 * Loadable native Pi Extension (`tab-intent/pi-extension`) following upstream
 * `earendil-works/pi` (`@earendil-works/pi-coding-agent` v1.12.x) Extension API.
 *
 * Zero runtime dependencies: structurally typed against Pi's host interfaces so
 * Pi loads this file directly via `jiti` (`settings.json` `extensions` or
 * `pi -e dist/adapters/pi/extension.js`) and tests can drive it with a mock Pi host.
 *
 * Key verified invariants (see `docs/research/codex-and-pi.md` & `oh-my-pi#22767`):
 * 1. NEVER triggers on `agent_end` (fires before auto-retry, auto-compaction,
 *    and queued steering/follow-up drain). V1 hooks `agent_settled` ONLY when
 *    `!event.aborted && ctx.isIdle()`.
 * 2. V2 opt-in continuation hooks `agent_before_settle` (`{ entries, continue: true }`)
 *    strictly when an explicit `v2Gate` approves.
 * 3. Solves `can1357/oh-my-pi#22767`: captures the exact post-transform
 *    `AgentMessage[]` non-destructively in `context_with_system` (preserving
 *    in-band `SystemMessage` sections, `toolsAdded`/`toolsRemoved`, runtime
 *    control messages, and post-compaction checkpoints), appends the finalized
 *    `AssistantMessage` from `message_end`, runs `convertToLlm`, appends the
 *    Form A prediction `UserMessage`, and calls `ctx.modelRegistry.streamSimple`
 *    directly — bypassing `Agent` for 100% zero tool execution & zero recursion.
 * 4. Cache-preserving options: `sessionId`, `disableContinuation: true`,
 *    `transport: "sse"` for `openai-codex-responses` (protects WS continuation),
 *    matching `reasoning: ctx.thinkingLevel`, omitted `toolChoice`, and NO
 *    `maxTokens` cap on non-adaptive Anthropic budget-thinking models.
 */

import { performance } from "node:perf_hooks";
import type { CacheMetrics } from "../../core/index.ts";
import { deriveProjectIdentity } from "../../core/index.ts";
import { DEFAULT_STATUSLINE_TTL_MS } from "../../statusline/render.ts";
import type { BranchPredictionResponse, StopEventContext } from "../types.ts";

// ---------------------------------------------------------------------------
// Structural Pi Host Interfaces (compatible with @earendil-works/pi-coding-agent)
// ---------------------------------------------------------------------------

export interface PiTextContent {
  type: "text";
  text: string;
  textSignature?: string;
}

export interface PiImageContent {
  type: "image";
  data: string;
  mimeType: string;
}

export interface PiThinkingContent {
  type: "thinking";
  thinking: string;
  thinkingSignature?: string;
  redacted?: boolean;
}

export interface PiToolCallContent {
  type: "toolCall";
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  thoughtSignature?: string;
  namespace?: string;
}

export type PiContentBlock =
  | PiTextContent
  | PiImageContent
  | PiThinkingContent
  | PiToolCallContent;

export interface PiUsageCost {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
}

export interface PiUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cacheWrite1h?: number;
  reasoning?: number;
  totalTokens: number;
  cost?: PiUsageCost;
}

export interface PiSystemMessage {
  role: "system";
  content: string | PiTextContent[];
  sections?: Record<string, string | null>;
  toolsAdded?: unknown[];
  toolsRemoved?: unknown[];
  timestamp: number;
}

export interface PiUserMessage {
  role: "user";
  content: string | Array<PiTextContent | PiImageContent>;
  timestamp: number;
}

export type PiStopReason =
  | "pending"
  | "stop"
  | "length"
  | "toolUse"
  | "error"
  | "aborted"
  | "deferred";

export interface PiAssistantMessage {
  role: "assistant";
  content: Array<PiTextContent | PiThinkingContent | PiToolCallContent>;
  api?: string;
  provider?: string;
  model?: string;
  responseModel?: string;
  responseId?: string;
  thinkingLevel?: string;
  usage?: PiUsage;
  stopReason: PiStopReason;
  errorMessage?: string;
  timestamp: number;
}

export interface PiToolResultMessage {
  role: "toolResult";
  toolCallId: string;
  toolName: string;
  content: Array<PiTextContent | PiImageContent>;
  isError: boolean;
  timestamp: number;
}

export interface PiBashExecutionMessage {
  role: "bashExecution";
  command: string;
  output: string;
  exitCode: number | undefined;
  cancelled: boolean;
  truncated: boolean;
  fullOutputPath?: string;
  fullOutputError?: string;
  excludeFromContext?: boolean;
  timestamp: number;
}

export interface PiCustomMessage {
  role: "custom";
  customType: string;
  content: string | Array<PiTextContent | PiImageContent>;
  display: boolean;
  details?: unknown;
  timestamp: number;
}

export interface PiBranchSummaryMessage {
  role: "branchSummary";
  summary: string;
  fromId: string | null;
  timestamp: number;
}

export interface PiCompactionSummaryMessage {
  role: "compactionSummary";
  summary: string;
  tokensBefore: number;
  timestamp: number;
}

export type PiAgentMessage =
  | PiSystemMessage
  | PiUserMessage
  | PiAssistantMessage
  | PiToolResultMessage
  | PiBashExecutionMessage
  | PiCustomMessage
  | PiBranchSummaryMessage
  | PiCompactionSummaryMessage;

export type PiLlmMessage =
  | PiSystemMessage
  | PiUserMessage
  | PiAssistantMessage
  | PiToolResultMessage;

export interface PiModel {
  id: string;
  provider: string;
  api: string;
  contextWindow?: number;
  reasoning?: boolean;
  compat?: {
    forceAdaptiveThinking?: boolean;
    [key: string]: unknown;
  };
}

export interface PiStreamContext {
  systemPrompt?: string;
  messages: PiLlmMessage[];
  tools?: unknown[];
}

export interface PiSimpleStreamOptions {
  sessionId?: string;
  disableContinuation?: boolean;
  transport?: "auto" | "sse" | "websocket";
  reasoning?: string;
  cacheRetention?: "none" | "short" | "long";
  maxTokens?: number;
  maxRetries?: number;
  signal?: AbortSignal;
  toolChoice?: unknown;
}

export interface PiAssistantMessageEventStream {
  result(): Promise<PiAssistantMessage>;
}

export interface PiModelRegistry {
  streamSimple(
    model: PiModel,
    context: PiStreamContext,
    options?: PiSimpleStreamOptions,
  ): PiAssistantMessageEventStream;
}

export interface PiSessionProjection {
  entries: unknown[];
  messages: PiAgentMessage[];
}

export interface PiSessionManager {
  getCwd(): string;
  getSessionId(): string;
  getSessionFile(): string | undefined;
  getLeafId(): string | null;
  getBranch(): unknown[];
  buildSessionProjection(): PiSessionProjection;
}

export interface PiExtensionUIContext {
  notify?(message: string, level?: "info" | "warning" | "error"): void;
  setStatus?(id: string, text: string | undefined): void;
  setWidget?(id: string, lines: string[] | undefined): void;
  setEditorText?(text: string): void;
  getEditorText?(): string;
}

export interface PiExtensionContext {
  cwd: string;
  mode?: "tui" | "rpc" | "json" | "print";
  hasUI?: boolean;
  model: PiModel | undefined;
  thinkingLevel?: string;
  sessionManager: PiSessionManager;
  modelRegistry: PiModelRegistry;
  isIdle(): boolean;
  ui?: PiExtensionUIContext;
}

export interface PiBoundaryDraftEntry {
  type: "custom" | "custom_message" | "context_edit" | "compaction";
  customType?: string;
  content?: string | Array<PiTextContent | PiImageContent>;
  display?: boolean;
  details?: unknown;
  [key: string]: unknown;
}

export interface PiAgentBeforeSettleEvent {
  type: "agent_before_settle";
  outcome: "completed" | "aborted" | "error";
  entries: PiBoundaryDraftEntry[];
  continue: boolean;
}

export interface PiAgentSettledEvent {
  type: "agent_settled";
  aborted: boolean;
}

export interface PiContextWithSystemEvent {
  type: "context_with_system";
  messages: PiAgentMessage[];
}

export interface PiMessageEndEvent {
  type: "message_end";
  message: PiAgentMessage;
}

export type PiEventHandler = (
  event: Record<string, unknown>,
  ctx: PiExtensionContext,
) => unknown;

export interface PiUsageRecordInput {
  kind: string;
  provider: string;
  model: string;
  usage: PiUsage;
  note?: string;
}

export interface PiExtensionAPI {
  on(event: string, handler: PiEventHandler): void;
  appendUsage?(record: PiUsageRecordInput): void;
  registerShortcut?(
    key: string,
    options: { description?: string; handler: (ctx: PiExtensionContext) => void | Promise<void> },
  ): void;
}

// ---------------------------------------------------------------------------
// Live Handle & Runtime Bridge Contracts
// ---------------------------------------------------------------------------

export const PI_LIVE_HANDLE_BRAND = "tab-intent:pi-live-handle" as const;
export const DEFAULT_PI_ACCEPT_SHORTCUT = "alt+y" as const;

export interface PiLivePredictionHandle {
  readonly brand: typeof PI_LIVE_HANDLE_BRAND;
  readonly ctx: PiExtensionContext;
  readonly pi: PiExtensionAPI;
  readonly baseLeafId: string | null;
  readonly baseModelId: string;
  readonly baseProvider: string;
  /** Exact post-transform messages captured from `context_with_system` (solves `oh-my-pi#22767`). */
  readonly capturedContextMessages: PiAgentMessage[] | null;
  readonly lastAssistantMessage: PiAssistantMessage | null;
  readonly convertToLlm?: (messages: PiAgentMessage[]) => PiLlmMessage[];
  readonly recordUsageInPi?: boolean;
  /** AbortController cancelled immediately on `input`, `agent_start`, `session_before_*`, etc. */
  readonly mutationController: AbortController;
  /** Record or clear the latest accepted suggestion text for direct editor-insert shortcut. */
  readonly setLatestSuggestion?: (suggestion: string | null) => void;
}

export interface PiV2GateDecision {
  approved: boolean;
  prompt?: string;
  reason?: string;
  /** True when V2 evaluation already ran a branch prediction (and any fallback V1 delivery) for this leaf. */
  evaluated?: boolean;
  /** Optional rollback callback invoked if `agent_before_settle` cancels an approved V2 injection before returning. */
  rollback?: (reason?: string) => void | Promise<void>;
}

export interface TabPiExtensionDeps {
  /** Build the Form A appended prediction prompt when `agent_settled` fires. */
  buildPredictionPrompt?: (
    stopEvent: StopEventContext,
    handle: PiLivePredictionHandle,
  ) => Promise<string | null> | string | null;
  /** Callback invoked with the completed Form A branch prediction response. */
  onPredictionReady?: (
    response: BranchPredictionResponse,
    stopEvent: StopEventContext,
    handle: PiLivePredictionHandle,
  ) => Promise<void> | void;
  /** Optional raw hook called on `agent_settled` (allows `tab` CLI/engine orchestration). */
  onSettled?: (
    stopEvent: StopEventContext,
    handle: PiLivePredictionHandle,
  ) => Promise<void> | void;
  /** Optional V2 opt-in continuation gate invoked on `agent_before_settle` (disabled when omitted). */
  v2Gate?: (
    event: PiAgentBeforeSettleEvent,
    ctx: PiExtensionContext,
    handle: PiLivePredictionHandle,
  ) => Promise<PiV2GateDecision> | PiV2GateDecision;
  /** Optional lifecycle callback invoked on `session_shutdown` (e.g. to mark pending predictions unobserved). */
  onSessionShutdown?: (ctx: PiExtensionContext) => void;
  /** Optional override for converting `AgentMessage[]` -> `LlmMessage[]`. */
  convertToLlm?: (messages: PiAgentMessage[]) => PiLlmMessage[];
  /** Timeout for speculative prediction streamSimple call (default 30_000 ms). */
  timeoutMs?: number;
  /** Optional maxTokens cap for models where capping does not break prompt cache. */
  maxTokens?: number;
  /** Whether to record prediction token usage into Pi via `pi.appendUsage()` (default false). */
  recordUsageInPi?: boolean;
  /** Optional environment override for default TabOrchestrator bootstrap (defaults to `process.env`). */
  env?: NodeJS.ProcessEnv;
  /** Disable lazy default `TabOrchestrator` bootstrap when `onSettled`/`buildPredictionPrompt` are omitted. */
  disableDefaultBootstrap?: boolean;
  /** Optional non-conflicting shortcut key to insert latest prediction into Pi's editor (`false` disables; default `"alt+y"`). */
  acceptShortcut?: string | false;
  /** Optional clock override for deterministic TTL checks in tests (defaults to `Date.now`). */
  now?: () => number;
}

export interface TabPiExtensionController {
  /** Abort any currently active speculative prediction. */
  abortActivePrediction(): void;
  /** Inspect whether an in-process prediction is currently running. */
  isPredicting(): boolean;
  /** Wait for the most recently started background `agent_settled` task (helpful in tests). */
  waitForPendingPrediction(): Promise<void>;
}

// ---------------------------------------------------------------------------
// Pure Helpers: `convertToLlm`, Cache Options, Usage Metrics
// ---------------------------------------------------------------------------

const COMPACTION_SUMMARY_PREFIX =
  "The conversation history before this point was compacted into the following summary:\n\n<summary>\n";
const COMPACTION_SUMMARY_SUFFIX = "\n</summary>";
const BRANCH_SUMMARY_PREFIX =
  "The following is a summary of a branch that this conversation came back from:\n\n<summary>\n";
const BRANCH_SUMMARY_SUFFIX = "</summary>";

function bashExecutionToText(msg: PiBashExecutionMessage): string {
  let text = `Ran \`${msg.command}\`\n`;
  if (msg.output) {
    text += `\`\`\`\n${msg.output}\n\`\`\``;
  } else {
    text += "(no output)";
  }
  if (msg.cancelled) {
    text += "\n\n(command cancelled)";
  } else if (msg.exitCode !== null && msg.exitCode !== undefined && msg.exitCode !== 0) {
    text += `\n\nCommand exited with code ${msg.exitCode}`;
  }
  if (msg.truncated) {
    const note = msg.fullOutputPath
      ? `Output truncated. Full output: ${msg.fullOutputPath}`
      : msg.fullOutputError
        ? `Output truncated. Could not save the full output: ${msg.fullOutputError}`
        : "Output truncated";
    text += `\n\n[${note}]`;
  }
  return text;
}

/**
 * Pure zero-dependency implementation of Pi's `convertToLlm`
 * (`packages/coding-agent/src/core/messages.ts`), preserving in-band
 * `SystemMessage`s (with `sections`, `toolsAdded`, `toolsRemoved`) verbatim.
 */
export function convertPiAgentMessagesToLlm(
  messages: readonly PiAgentMessage[],
): PiLlmMessage[] {
  const result: PiLlmMessage[] = [];
  for (const m of messages) {
    switch (m.role) {
      case "bashExecution": {
        if (m.excludeFromContext) break;
        result.push({
          role: "user",
          content: [{ type: "text", text: bashExecutionToText(m) }],
          timestamp: m.timestamp,
        });
        break;
      }
      case "custom": {
        const content =
          typeof m.content === "string"
            ? [{ type: "text" as const, text: m.content }]
            : m.content;
        result.push({
          role: "user",
          content,
          timestamp: m.timestamp,
        });
        break;
      }
      case "branchSummary": {
        result.push({
          role: "user",
          content: [
            {
              type: "text",
              text: `${BRANCH_SUMMARY_PREFIX}${m.summary}${BRANCH_SUMMARY_SUFFIX}`,
            },
          ],
          timestamp: m.timestamp,
        });
        break;
      }
      case "compactionSummary": {
        result.push({
          role: "user",
          content: [
            {
              type: "text",
              text: `${COMPACTION_SUMMARY_PREFIX}${m.summary}${COMPACTION_SUMMARY_SUFFIX}`,
            },
          ],
          timestamp: m.timestamp,
        });
        break;
      }
      case "system":
      case "user":
      case "assistant":
      case "toolResult": {
        result.push(m);
        break;
      }
      default: {
        // Tolerate unknown extension-augmented message roles cleanly.
        break;
      }
    }
  }
  return result;
}

/**
 * Per `packages/ai/src/cache-warming.ts:62-70`: Anthropic's budget-based thinking
 * (Claude models without `compat.forceAdaptiveThinking === true`) derives
 * `budget_tokens` from `max_tokens`, and Anthropic keys the prompt cache on
 * `budget_tokens`. Capping `maxTokens` on such models busts the KV-Cache!
 */
export function isNonAdaptiveAnthropicBudgetThinking(
  model: PiModel,
  reasoning: string | undefined,
): boolean {
  if (model.api !== "anthropic-messages") return false;
  if (!reasoning || reasoning === "off") return false;
  return model.compat?.forceAdaptiveThinking !== true;
}

/**
 * Build cache-preserving `PiSimpleStreamOptions` for an in-process side prediction.
 *
 * - Passes `sessionId` for prompt-cache affinity (`prompt_cache_key` / Anthropic).
 * - Passes `disableContinuation: true` so Anthropic message threads (`prepareThreadRequest`)
 *   do not mutate the main session's server-side cursor.
 * - Forces `transport: "sse"` for `openai-codex-responses` because Pi's
 *   `openai-codex-responses.ts` does not check `disableContinuation` and would
 *   otherwise collide on the main session's WebSocket `previous_response_id`.
 * - Preserves `reasoning: thinkingLevel` and omits `toolChoice`.
 * - Omits `maxTokens` on non-adaptive Anthropic budget-thinking models.
 */
export function buildPiSideStreamOptions(params: {
  model: PiModel;
  sessionId: string;
  thinkingLevel?: string;
  signal: AbortSignal;
  maxTokens?: number;
}): PiSimpleStreamOptions {
  const options: PiSimpleStreamOptions = {
    sessionId: params.sessionId,
    disableContinuation: true,
    maxRetries: 0,
    signal: params.signal,
  };

  if (params.model.api === "openai-codex-responses") {
    options.transport = "sse";
  }

  if (params.thinkingLevel !== undefined) {
    options.reasoning = params.thinkingLevel;
  }

  if (
    params.maxTokens !== undefined &&
    params.maxTokens > 0 &&
    !isNonAdaptiveAnthropicBudgetThinking(params.model, params.thinkingLevel)
  ) {
    options.maxTokens = params.maxTokens;
  }

  // Deliberately omit `toolChoice` so tool declarations and tool_choice match
  // the main turn's KV-Cache prefix; zero tool execution is guaranteed because
  // `streamSimple` runs outside Pi's `Agent` tool loop.
  return options;
}

/** Extract visible text from a Pi `AssistantMessage`, ignoring thinking and toolCall blocks. */
export function extractPiAssistantText(message: PiAssistantMessage): string {
  const parts: string[] = [];
  for (const block of message.content) {
    if (block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    }
  }
  return parts.join("");
}

/** Check whether a Pi `AssistantMessage` attempted any tool call. */
export function didPiAssistantAttemptToolCall(message: PiAssistantMessage): boolean {
  if (message.stopReason === "toolUse") return true;
  return message.content.some((block) => block.type === "toolCall");
}

/**
 * Compute honest `CacheMetrics` directly from Pi's `AssistantMessage.usage`.
 * In Pi (`cache-warmer.ts:28`), `totalInput = usage.input + usage.cacheRead + usage.cacheWrite`.
 */
export function buildPiCacheMetrics(
  usage: PiUsage | undefined,
  latencyMs: number,
  prefixConsistent: boolean,
  reason?: string,
): CacheMetrics {
  if (!usage) {
    return {
      status: "unverified",
      prefixConsistent,
      inputTokens: null,
      cachedInputTokens: null,
      cacheCreationInputTokens: null,
      outputTokens: null,
      hitRate: null,
      latencyMs,
      extraCostUsd: null,
      reason: reason ?? "Provider returned no usage metrics",
    };
  }

  const freshInput = Math.max(0, usage.input);
  const cacheRead = Math.max(0, usage.cacheRead);
  const cacheWrite = Math.max(0, usage.cacheWrite);
  const totalInput = freshInput + cacheRead + cacheWrite;

  if (totalInput <= 0) {
    return {
      status: "unverified",
      prefixConsistent,
      inputTokens: freshInput,
      cachedInputTokens: cacheRead,
      cacheCreationInputTokens: cacheWrite,
      outputTokens: usage.output,
      hitRate: null,
      latencyMs,
      extraCostUsd: usage.cost?.total ?? null,
      reason: reason ?? "Total input tokens reported as 0",
    };
  }

  const hitRate = cacheRead / totalInput;
  const status = cacheRead > 0 && hitRate >= 0.2 ? "verified_hit" : "verified_miss";

  return {
    status,
    prefixConsistent,
    inputTokens: freshInput,
    cachedInputTokens: cacheRead,
    cacheCreationInputTokens: cacheWrite,
    outputTokens: usage.output,
    hitRate,
    latencyMs,
    extraCostUsd: usage.cost?.total ?? null,
    ...(reason ? { reason } : {}),
  };
}

export function isPiLivePredictionHandle(value: unknown): value is PiLivePredictionHandle {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { brand?: unknown }).brand === PI_LIVE_HANDLE_BRAND
  );
}

function normalizePiModelId(modelId: string): string {
  let value = modelId.trim().toLowerCase();
  const slashIdx = value.lastIndexOf("/");
  if (slashIdx >= 0 && slashIdx < value.length - 1) {
    value = value.slice(slashIdx + 1);
  }
  value = value.replace(/(?::|-)latest$/, "");
  return value;
}

function stripDateSnapshotSuffix(normalizedModelId: string): string {
  return normalizedModelId.replace(/-(?:\d{8}|\d{4}-\d{2}-\d{2})$/, "");
}

/**
 * Verify that the model ID reported by the Pi provider response is identical to
 * (or a canonical undated/dated alias of) the main session's active model ID.
 */
export function isCompatiblePiModelIdentity(expectedModel: string, actualModel: string): boolean {
  const exp = normalizePiModelId(expectedModel);
  const act = normalizePiModelId(actualModel);
  if (!exp || !act) return true;
  if (exp === act) return true;
  const expBase = stripDateSnapshotSuffix(exp);
  const actBase = stripDateSnapshotSuffix(act);
  if (expBase === actBase && (exp === expBase || act === actBase)) {
    return true;
  }
  return false;
}

/**
 * Verify that the provider reported by the Pi response matches the main session's provider.
 */
export function isCompatiblePiProviderIdentity(
  expectedProvider: string,
  actualProvider: string,
): boolean {
  const exp = expectedProvider.trim().toLowerCase();
  const act = actualProvider.trim().toLowerCase();
  if (!exp || !act) return true;
  return exp === act;
}

function appendAssistantIfMissing(
  base: PiAgentMessage[],
  assistant: PiAssistantMessage | null,
): PiAgentMessage[] {
  if (!assistant) return base;
  const tail = base[base.length - 1];
  if (
    tail &&
    tail.role === "assistant" &&
    tail.timestamp === assistant.timestamp &&
    extractPiAssistantText(tail) === extractPiAssistantText(assistant)
  ) {
    return base;
  }
  return [...base, structuredClone(assistant)];
}

/**
 * Execute a Form A KV-Cache-preserving, zero-tool-execution branch prediction
 * directly inside the live Pi host process using `ctx.modelRegistry.streamSimple`.
 */
export async function runPiInProcessBranchPrediction(
  handle: PiLivePredictionHandle,
  prompt: string,
  options: { timeoutMs?: number; signal?: AbortSignal; maxTokens?: number } = {},
): Promise<BranchPredictionResponse> {
  const started = performance.now();
  const { ctx, baseLeafId, baseModelId, baseProvider } = handle;
  const model = ctx.model;

  if (!model) {
    return {
      rawText: null,
      toolCallBlocked: false,
      stale: false,
      cacheMetrics: buildPiCacheMetrics(
        undefined,
        Math.round(performance.now() - started),
        false,
        "pi_no_active_model",
      ),
      error: "Pi session has no active model; refusing silent fallback.",
    };
  }

  if (
    handle.mutationController.signal.aborted ||
    options.signal?.aborted ||
    !ctx.isIdle() ||
    ctx.sessionManager.getLeafId() !== baseLeafId
  ) {
    return {
      rawText: null,
      toolCallBlocked: false,
      stale: true,
      configuredModel: model.id,
      configuredProvider: model.provider,
      cacheMetrics: buildPiCacheMetrics(
        undefined,
        Math.round(performance.now() - started),
        true,
        "pi_session_mutated_before_start",
      ),
    };
  }

  // Combine mutation abort, external signal, and timeout into one AbortController.
  const combinedController = new AbortController();
  const abortCombined = (): void => {
    if (!combinedController.signal.aborted) {
      combinedController.abort();
    }
  };
  handle.mutationController.signal.addEventListener("abort", abortCombined, { once: true });
  options.signal?.addEventListener("abort", abortCombined, { once: true });

  const timeoutMs = options.timeoutMs ?? 30_000;
  const timer = setTimeout(abortCombined, timeoutMs);
  timer.unref?.();

  try {
    // Prefer the exact `context_with_system` snapshot (solves `oh-my-pi#22767`
    // by preserving unpersisted runtime control messages & extension transforms).
    const usedLiveSnapshot = handle.capturedContextMessages !== null;
    const rawMessages: PiAgentMessage[] = usedLiveSnapshot
      ? appendAssistantIfMissing(
          structuredClone(handle.capturedContextMessages),
          handle.lastAssistantMessage,
        )
      : structuredClone(ctx.sessionManager.buildSessionProjection().messages);

    const converter = handle.convertToLlm ?? convertPiAgentMessagesToLlm;
    const llmMessages = converter(rawMessages);

    // Append Form A prediction suffix as one trailing user message; do NOT set
    // top-level `systemPrompt` or `tools` (already in-band in `SystemMessage`s).
    llmMessages.push({
      role: "user",
      content: [{ type: "text", text: prompt }],
      timestamp: Date.now(),
    });

    const streamOptions = buildPiSideStreamOptions({
      model,
      sessionId: ctx.sessionManager.getSessionId(),
      thinkingLevel: ctx.thinkingLevel,
      signal: combinedController.signal,
      maxTokens: options.maxTokens,
    });

    const stream = ctx.modelRegistry.streamSimple(
      model,
      { messages: llmMessages },
      streamOptions,
    );
    const assistantMsg = await stream.result();
    const latencyMs = Math.round(performance.now() - started);

    const prefixNote = usedLiveSnapshot
      ? undefined
      : "Rebuilt from buildSessionProjection() (no live context_with_system snapshot observed yet)";

    // Post-completion mutation check: discard stale result if main session changed.
    if (
      handle.mutationController.signal.aborted ||
      options.signal?.aborted ||
      !ctx.isIdle() ||
      ctx.sessionManager.getLeafId() !== baseLeafId ||
      ctx.model?.id !== baseModelId ||
      ctx.model?.provider !== baseProvider
    ) {
      return {
        rawText: null,
        toolCallBlocked: false,
        stale: true,
        ...(assistantMsg.responseModel ?? assistantMsg.model
          ? { model: assistantMsg.responseModel ?? assistantMsg.model }
          : {}),
        ...(assistantMsg.provider ? { provider: assistantMsg.provider } : {}),
        configuredModel: model.id,
        configuredProvider: model.provider,
        responseId: assistantMsg.responseId,
        cacheMetrics: buildPiCacheMetrics(
          assistantMsg.usage,
          latencyMs,
          usedLiveSnapshot,
          "pi_session_mutated_during_prediction",
        ),
      };
    }

    // Same-model & same-provider identity verification (fail-closed if provider
    // or extension silently routed the prediction to a different model/provider).
    const reportedModel = assistantMsg.responseModel?.trim() || assistantMsg.model?.trim();
    const reportedProvider = assistantMsg.provider?.trim();
    const modelMismatch =
      reportedModel !== undefined &&
      reportedModel.length > 0 &&
      !isCompatiblePiModelIdentity(baseModelId, reportedModel);
    const providerMismatch =
      reportedProvider !== undefined &&
      reportedProvider.length > 0 &&
      !isCompatiblePiProviderIdentity(baseProvider, reportedProvider);
    if (modelMismatch || providerMismatch) {
      const mismatchParts: string[] = [];
      if (modelMismatch) {
        mismatchParts.push(`model expected ${baseModelId} got ${reportedModel}`);
      }
      if (providerMismatch) {
        mismatchParts.push(`provider expected ${baseProvider} got ${reportedProvider}`);
      }
      const mismatchDetail = `pi_response_model_mismatch: ${mismatchParts.join("; ")}`;
      return {
        rawText: null,
        toolCallBlocked: false,
        stale: false,
        ...(reportedModel ? { model: reportedModel } : {}),
        ...(reportedProvider ? { provider: reportedProvider } : {}),
        configuredModel: model.id,
        configuredProvider: model.provider,
        responseId: assistantMsg.responseId,
        cacheMetrics: buildPiCacheMetrics(
          assistantMsg.usage,
          latencyMs,
          false,
          mismatchDetail,
        ),
        error: `Pi prediction response violated same-model invariant (${mismatchParts.join("; ")})`,
      };
    }

    if (handle.recordUsageInPi && assistantMsg.usage && handle.pi.appendUsage) {
      handle.pi.appendUsage({
        kind: "tab_prediction",
        provider: assistantMsg.provider ?? model.provider,
        model: assistantMsg.responseModel ?? assistantMsg.model ?? model.id,
        usage: assistantMsg.usage,
      });
    }

    // Hard zero-tool-execution guard: never execute tool calls; discard/abstain.
    if (didPiAssistantAttemptToolCall(assistantMsg)) {
      return {
        rawText: null,
        toolCallBlocked: true,
        stale: false,
        ...(assistantMsg.responseModel ?? assistantMsg.model
          ? { model: assistantMsg.responseModel ?? assistantMsg.model }
          : {}),
        ...(assistantMsg.provider ? { provider: assistantMsg.provider } : {}),
        configuredModel: model.id,
        configuredProvider: model.provider,
        responseId: assistantMsg.responseId,
        cacheMetrics: buildPiCacheMetrics(
          assistantMsg.usage,
          latencyMs,
          usedLiveSnapshot,
          "Model attempted a tool call on prediction branch; abstained without executing tools",
        ),
      };
    }

    if (assistantMsg.stopReason === "aborted") {
      return {
        rawText: null,
        toolCallBlocked: false,
        stale: true,
        ...(assistantMsg.responseModel ?? assistantMsg.model
          ? { model: assistantMsg.responseModel ?? assistantMsg.model }
          : {}),
        ...(assistantMsg.provider ? { provider: assistantMsg.provider } : {}),
        configuredModel: model.id,
        configuredProvider: model.provider,
        responseId: assistantMsg.responseId,
        cacheMetrics: buildPiCacheMetrics(
          assistantMsg.usage,
          latencyMs,
          usedLiveSnapshot,
          "pi_prediction_aborted",
        ),
      };
    }

    if (assistantMsg.stopReason === "error") {
      return {
        rawText: null,
        toolCallBlocked: false,
        stale: false,
        ...(assistantMsg.responseModel ?? assistantMsg.model
          ? { model: assistantMsg.responseModel ?? assistantMsg.model }
          : {}),
        ...(assistantMsg.provider ? { provider: assistantMsg.provider } : {}),
        configuredModel: model.id,
        configuredProvider: model.provider,
        responseId: assistantMsg.responseId,
        cacheMetrics: buildPiCacheMetrics(
          assistantMsg.usage,
          latencyMs,
          usedLiveSnapshot,
          assistantMsg.errorMessage ?? "pi_prediction_provider_error",
        ),
        error: assistantMsg.errorMessage ?? "Pi prediction model call returned error",
      };
    }

    const text = extractPiAssistantText(assistantMsg).trim();
    return {
      rawText: text.length > 0 ? text : null,
      toolCallBlocked: false,
      stale: false,
      ...(assistantMsg.responseModel ?? assistantMsg.model
        ? { model: assistantMsg.responseModel ?? assistantMsg.model }
        : {}),
      ...(assistantMsg.provider ? { provider: assistantMsg.provider } : {}),
      configuredModel: model.id,
      configuredProvider: model.provider,
      responseId: assistantMsg.responseId,
      cacheMetrics: buildPiCacheMetrics(
        assistantMsg.usage,
        latencyMs,
        usedLiveSnapshot,
        prefixNote,
      ),
    };
  } catch (err) {
    const latencyMs = Math.round(performance.now() - started);
    const isAborted =
      handle.mutationController.signal.aborted ||
      options.signal?.aborted ||
      combinedController.signal.aborted;
    const message = err instanceof Error ? err.message : String(err);
    return {
      rawText: null,
      toolCallBlocked: false,
      stale: isAborted,
      configuredModel: model.id,
      configuredProvider: model.provider,
      cacheMetrics: buildPiCacheMetrics(
        undefined,
        latencyMs,
        false,
        isAborted ? "pi_prediction_aborted" : `pi_prediction_error: ${message}`,
      ),
      ...(isAborted ? {} : { error: message }),
    };
  } finally {
    clearTimeout(timer);
    handle.mutationController.signal.removeEventListener("abort", abortCombined);
    options.signal?.removeEventListener("abort", abortCombined);
  }
}

// ---------------------------------------------------------------------------
// Loadable Pi Extension Factory (default export for `tab-intent/pi-extension`)
// ---------------------------------------------------------------------------

export interface PiLatestRealUserMessage {
  text: string;
  messageIndex: number;
  sourceMessageId: string;
}

export interface PiExtractedToolOutcome {
  tool: string;
  status: "passed" | "failed" | "partial" | "timeout" | "skipped" | "unknown";
  detail?: string;
}

/**
 * Extract the most recent real `role: "user"` message along with a stable
 * message index and identifier (ignoring `custom` / `custom_message` V2 turns).
 */
export function extractLatestRealUserMessage(
  messages: readonly PiAgentMessage[] | null,
): PiLatestRealUserMessage | null {
  if (!messages) return null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (!msg) continue;
    // If a trailing V2 auto-injected custom turn (`tab-intent-v2`) is encountered
    // before any real `role: "user"` message, stop immediately and return null so
    // index shifts or cwd switches on auto-continued leaves never re-ingest an older
    // human prompt and reset V2 guards.
    if (msg.role === "custom" && msg.customType === "tab-intent-v2") {
      return null;
    }
    if (msg.role !== "user") continue;
    let text = "";
    if (typeof msg.content === "string") {
      text = msg.content.trim();
    } else if (Array.isArray(msg.content)) {
      text = msg.content
        .filter((b): b is PiTextContent => b.type === "text" && typeof b.text === "string")
        .map((b) => b.text)
        .join("")
        .trim();
    }
    if (text.length > 0) {
      const tsPart = Number.isFinite(msg.timestamp) ? String(msg.timestamp) : "no-ts";
      return {
        text,
        messageIndex: i,
        sourceMessageId: `pi-user:${i}:${tsPart}`,
      };
    }
  }
  return null;
}

/** Extract the most recent real `role: "user"` text from Pi session messages (ignoring `custom` V2 messages). */
export function extractLatestRealUserText(messages: readonly PiAgentMessage[] | null): string | null {
  return extractLatestRealUserMessage(messages)?.text ?? null;
}

/**
 * Extract structured tool outcomes from Pi `toolResult` / `bashExecution` messages
 * since the most recent user/custom prompt turn.
 */
export function extractPiToolOutcomes(
  messages: readonly PiAgentMessage[] | null,
): PiExtractedToolOutcome[] {
  if (!messages || messages.length === 0) return [];
  let startIndex = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const role = messages[i]?.role;
    if (role === "user" || role === "custom") {
      startIndex = i + 1;
      break;
    }
  }
  const outcomes: PiExtractedToolOutcome[] = [];
  for (let i = startIndex; i < messages.length; i++) {
    const msg = messages[i];
    if (!msg) continue;
    if (msg.role === "toolResult") {
      const text = Array.isArray(msg.content)
        ? msg.content
            .filter((b): b is PiTextContent => b.type === "text" && typeof b.text === "string")
            .map((b) => b.text)
            .join(" ")
            .trim()
        : "";
      let status: PiExtractedToolOutcome["status"] = msg.isError ? "failed" : "passed";
      if (/\btimed?\s*out\b|超时/i.test(text)) {
        status = "timeout";
      } else if (/\bpartial(?:ly)?\b|interrupted|部分/i.test(text)) {
        status = "partial";
      }
      outcomes.push({
        tool: msg.toolName || "tool",
        status,
        ...(text ? { detail: text.slice(0, 140) } : {}),
      });
    } else if (msg.role === "bashExecution") {
      const status: PiExtractedToolOutcome["status"] = msg.cancelled
        ? "partial"
        : msg.exitCode === 0
          ? "passed"
          : msg.exitCode !== undefined
            ? "failed"
            : "unknown";
      outcomes.push({
        tool: "bash",
        status,
        ...(msg.command ? { detail: msg.command.slice(0, 140) } : {}),
      });
    }
  }
  return outcomes;
}

interface DefaultPiTabRuntime {
  close(): void;
  reloadConfig(): { v2Enabled: boolean };
  deps: TabPiExtensionDeps;
}

/**
 * Upstream Pi extension entrypoint (`export default function tabPiExtension`).
 *
 * Registers non-destructive prefix capture (`context_with_system` + `message_end`),
 * immediate mutation cancellation (`input`, `agent_start`, `session_before_*`,
 * `model_select`, `session_shutdown`), V1 passive trigger on `agent_settled`
 * (NEVER `agent_end`), and optional V2 opt-in trigger on `agent_before_settle`.
 *
 * When invoked by a real Pi host without injected `onSettled`/`buildPredictionPrompt`,
 * lazily bootstraps a default `TabOrchestrator` + `createPiRuntimeDeps()` (opening
 * SQLite `TabDatabase`, loading `config.json`/`SOUL.md`, wiring clipboard & opt-in
 * `v2Gate`) and closes the database cleanly on `session_shutdown`.
 */
/**
 * Extract host context-window telemetry from Pi's active model metadata and
 * the most recent completed assistant message's token usage.
 */
export function extractPiContextWindow(
  model: PiModel | null | undefined,
  lastAssistantMessage: PiAssistantMessage | null | undefined,
): StopEventContext["contextWindow"] {
  const maxTokens =
    typeof model?.contextWindow === "number" &&
    Number.isFinite(model.contextWindow) &&
    model.contextWindow > 0
      ? Math.round(model.contextWindow)
      : undefined;

  let usedTokens: number | undefined;
  const usage = lastAssistantMessage?.usage;
  if (usage) {
    const input =
      typeof usage.input === "number" && Number.isFinite(usage.input) && usage.input >= 0
        ? usage.input
        : undefined;
    const cacheRead =
      typeof usage.cacheRead === "number" &&
      Number.isFinite(usage.cacheRead) &&
      usage.cacheRead >= 0
        ? usage.cacheRead
        : undefined;
    const cacheWrite =
      typeof usage.cacheWrite === "number" &&
      Number.isFinite(usage.cacheWrite) &&
      usage.cacheWrite >= 0
        ? usage.cacheWrite
        : undefined;
    if (input !== undefined || cacheRead !== undefined || cacheWrite !== undefined) {
      const promptTotal = (input ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0);
      if (promptTotal > 0) {
        usedTokens = Math.round(promptTotal);
      }
    } else if (
      typeof usage.totalTokens === "number" &&
      Number.isFinite(usage.totalTokens) &&
      usage.totalTokens > 0
    ) {
      usedTokens = Math.round(usage.totalTokens);
    }
  }

  if (usedTokens === undefined && maxTokens === undefined) {
    return undefined;
  }
  return {
    ...(usedTokens !== undefined ? { usedTokens } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
  };
}

export default function tabPiExtension(
  pi: PiExtensionAPI,
  runtimeDeps: TabPiExtensionDeps = {},
): TabPiExtensionController {
  let capturedContextMessages: PiAgentMessage[] | null = null;
  let lastAssistantMessage: PiAssistantMessage | null = null;
  let lastV2EvaluatedLeafId: string | null = null;
  let latestSuggestion: { text: string; createdAtMs: number } | null = null;
  let activeMutationController: AbortController | null = null;
  let pendingTask: Promise<void> = Promise.resolve();
  const nowFn = runtimeDeps.now ?? Date.now;

  const setLatestSuggestion = (suggestion: string | null): void => {
    const trimmed = suggestion?.trim() ?? "";
    latestSuggestion = trimmed.length > 0 ? { text: trimmed, createdAtMs: nowFn() } : null;
  };

  const hasCustomHandlers = Boolean(
    runtimeDeps.onSettled || runtimeDeps.buildPredictionPrompt,
  );
  const shouldAutoBootstrap =
    !runtimeDeps.disableDefaultBootstrap && !hasCustomHandlers;

  let defaultRuntime: DefaultPiTabRuntime | null = null;
  let defaultRuntimePromise: Promise<DefaultPiTabRuntime | null> | null = null;
  let shutdownEpoch = 0;

  const ensureDefaultRuntime = async (): Promise<DefaultPiTabRuntime | null> => {
    if (!shouldAutoBootstrap) return null;
    if (defaultRuntime) return defaultRuntime;
    if (defaultRuntimePromise) return defaultRuntimePromise;

    const epochAtStart = shutdownEpoch;
    defaultRuntimePromise = (async () => {
      const env = runtimeDeps.env ?? process.env;
      const [
        { ensureTabHome, loadConfig, resolveTabPaths },
        { openTabDatabase },
        { TabOrchestrator, createPiRuntimeDeps },
        { AdapterRegistry },
        { PiAdapter },
      ] = await Promise.all([
        import("../../core/config.ts"),
        import("../../storage/db.ts"),
        import("../../predictor/orchestrator.ts"),
        import("../registry.ts"),
        import("./index.ts"),
      ]);

      const paths = resolveTabPaths(undefined, env);
      ensureTabHome(paths);
      const config = loadConfig(paths);
      const db = openTabDatabase(paths.dbPath);

      // If `session_shutdown` fired while we were asynchronously importing/opening DB,
      // close immediately so no SQLite handle leaks.
      if (shutdownEpoch !== epochAtStart) {
        db.close();
        return null;
      }

      const registry = new AdapterRegistry([new PiAdapter({ env })]);
      const orchestrator = new TabOrchestrator({
        registry,
        db,
        config,
        paths,
        env,
      });
      const deps = createPiRuntimeDeps(orchestrator, {
        recordUsageInPi: runtimeDeps.recordUsageInPi,
      });

      const rt: DefaultPiTabRuntime = {
        deps,
        reloadConfig: () => {
          const fresh = loadConfig(paths);
          orchestrator.setConfig(fresh);
          return { v2Enabled: fresh.v2.enabled };
        },
        close: () => {
          try {
            db.close();
          } catch {
            // Best-effort DB close on session shutdown
          }
        },
      };
      defaultRuntime = rt;
      return rt;
    })().catch(() => {
      defaultRuntimePromise = null;
      return null;
    });

    return defaultRuntimePromise;
  };

  const closeDefaultRuntime = (): void => {
    shutdownEpoch += 1;
    if (defaultRuntime) {
      defaultRuntime.close();
      defaultRuntime = null;
    }
    defaultRuntimePromise = null;
  };

  const abortActivePrediction = (): void => {
    if (activeMutationController && !activeMutationController.signal.aborted) {
      activeMutationController.abort();
    }
  };

  const resetSessionSnapshot = (): void => {
    abortActivePrediction();
    capturedContextMessages = null;
    lastAssistantMessage = null;
    lastV2EvaluatedLeafId = null;
    latestSuggestion = null;
  };

  // Optional direct-to-editor acceptance shortcut when Pi exposes `registerShortcut` + `ui.setEditorText`.
  if (typeof pi.registerShortcut === "function" && runtimeDeps.acceptShortcut !== false) {
    const shortcutKey = runtimeDeps.acceptShortcut ?? DEFAULT_PI_ACCEPT_SHORTCUT;
    pi.registerShortcut(shortcutKey, {
      description: "Insert latest tab-intent predicted next input into editor",
      handler: (ctx) => {
        if (!latestSuggestion || !ctx.ui?.setEditorText) return;
        if (nowFn() - latestSuggestion.createdAtMs > DEFAULT_STATUSLINE_TTL_MS) {
          latestSuggestion = null;
          ctx.ui.setStatus?.("tab-intent", undefined);
          return;
        }
        const currentEditorText = ctx.ui.getEditorText?.();
        if (typeof currentEditorText === "string" && currentEditorText.trim().length > 0) {
          return;
        }
        const text = latestSuggestion.text;
        latestSuggestion = null;
        ctx.ui.setEditorText(text);
        ctx.ui.setStatus?.("tab-intent", undefined);
      },
    });
  }

  // 1. Capture exact post-transform prefix including runtime control messages (`oh-my-pi#22767`).
  pi.on("context_with_system", (event, _ctx) => {
    const rawEvent = event as unknown as PiContextWithSystemEvent;
    if (Array.isArray(rawEvent.messages)) {
      capturedContextMessages = structuredClone(rawEvent.messages);
    }
    return undefined;
  });

  // 2. Capture completed assistant message for pairing with captured prefix.
  pi.on("message_end", (event, _ctx) => {
    const rawEvent = event as unknown as PiMessageEndEvent;
    if (rawEvent.message && rawEvent.message.role === "assistant") {
      lastAssistantMessage = structuredClone(rawEvent.message);
    }
    return undefined;
  });

  // 3. Cancel active prediction immediately on any user input, new run, or session mutation.
  pi.on("input", (_event, ctx) => {
    abortActivePrediction();
    lastV2EvaluatedLeafId = null;
    latestSuggestion = null;
    ctx.ui?.setStatus?.("tab-intent", undefined);
    return undefined;
  });

  pi.on("agent_start", (_event, ctx) => {
    abortActivePrediction();
    lastV2EvaluatedLeafId = null;
    latestSuggestion = null;
    ctx.ui?.setStatus?.("tab-intent", undefined);
    return undefined;
  });

  for (const resetEvent of [
    "session_before_switch",
    "session_before_fork",
    "session_before_tree",
    "session_before_compact",
    "model_select",
  ]) {
    pi.on(resetEvent, (_event, ctx) => {
      resetSessionSnapshot();
      ctx.ui?.setStatus?.("tab-intent", undefined);
      return undefined;
    });
  }

  pi.on("session_shutdown", (_event, ctx) => {
    try {
      runtimeDeps.onSessionShutdown?.(ctx);
      defaultRuntime?.deps.onSessionShutdown?.(ctx);
    } catch {
      // Best-effort unobserved calibration flush on shutdown
    }
    resetSessionSnapshot();
    ctx.ui?.setStatus?.("tab-intent", undefined);
    closeDefaultRuntime();
    return undefined;
  });

  // Note: we deliberately DO NOT subscribe to `agent_end`, because `agent_end`
  // fires before automatic retries, overflow/threshold auto-compaction, and
  // queued steering/follow-up continuations!

  // 4. Optional V2 opt-in continuation boundary (`agent_before_settle`).
  pi.on("agent_before_settle", async (event, ctx) => {
    const rawEvent = event as unknown as PiAgentBeforeSettleEvent;
    if (rawEvent.outcome !== "completed") return undefined;
    if (!ctx.model) return undefined;

    let activeV2Gate = runtimeDeps.v2Gate;
    if (!activeV2Gate && shouldAutoBootstrap) {
      // Fast check: avoid opening SQLite on `agent_before_settle` when V2 is disabled (default).
      try {
        const env = runtimeDeps.env ?? process.env;
        const { loadConfig, resolveTabPaths } = await import("../../core/config.ts");
        const cfg = loadConfig(resolveTabPaths(undefined, env));
        if (!cfg.enabled || !cfg.v2.enabled) {
          return undefined;
        }
      } catch {
        return undefined;
      }
      const rt = await ensureDefaultRuntime();
      if (!rt) return undefined;
      if (!rt.reloadConfig().v2Enabled) return undefined;
      activeV2Gate = rt.deps.v2Gate;
    }
    if (!activeV2Gate) return undefined;

    abortActivePrediction();
    const mutationController = new AbortController();
    activeMutationController = mutationController;
    const handle: PiLivePredictionHandle = {
      brand: PI_LIVE_HANDLE_BRAND,
      ctx,
      pi,
      baseLeafId: ctx.sessionManager.getLeafId(),
      baseModelId: ctx.model.id,
      baseProvider: ctx.model.provider,
      capturedContextMessages: capturedContextMessages
        ? structuredClone(capturedContextMessages)
        : null,
      lastAssistantMessage: lastAssistantMessage ? structuredClone(lastAssistantMessage) : null,
      convertToLlm: runtimeDeps.convertToLlm,
      recordUsageInPi: runtimeDeps.recordUsageInPi,
      mutationController,
      setLatestSuggestion,
    };

    const envForPreCheck = runtimeDeps.env ?? process.env;
    let configExistedBeforeGate = false;
    try {
      const { existsSync } = await import("node:fs");
      const { resolveTabPaths } = await import("../../core/index.ts");
      configExistedBeforeGate = existsSync(resolveTabPaths(undefined, envForPreCheck).configPath);
    } catch {
      configExistedBeforeGate = false;
    }

    try {
      const decision = await activeV2Gate(rawEvent, ctx, handle);
      if (mutationController.signal.aborted) {
        if (decision.approved) {
          await decision.rollback?.("session_mutated");
        }
        return undefined;
      }
      if (handle.baseLeafId && (decision.evaluated === true || decision.approved === true)) {
        lastV2EvaluatedLeafId = handle.baseLeafId;
      }
      if (!decision.approved || !decision.prompt || !decision.prompt.trim()) {
        return undefined;
      }
      // Late-binding pre-commit re-check immediately before returning continuation entries.
      const cancelWithRollback = async (reason: string): Promise<undefined> => {
        try {
          await decision.rollback?.(reason);
        } catch {
          // Best-effort rollback on fail-open exit
        }
        return undefined;
      };
      if (mutationController.signal.aborted) {
        return await cancelWithRollback("session_mutated");
      }
      const currentLeafId = ctx.sessionManager.getLeafId();
      if (handle.baseLeafId !== null && currentLeafId !== handle.baseLeafId) {
        return await cancelWithRollback("session_mutated");
      }
      if (typeof ctx.isIdle === "function" && !ctx.isIdle()) {
        return await cancelWithRollback("host_not_idle");
      }
      try {
        const env = runtimeDeps.env ?? process.env;
        const { existsSync } = await import("node:fs");
        const { deriveProjectIdentity, loadConfig, resolveTabPaths } = await import(
          "../../core/index.ts"
        );
        const paths = resolveTabPaths(undefined, env);
        if (existsSync(paths.configPath)) {
          const freshCfg = loadConfig(paths);
          if (!freshCfg.enabled || !freshCfg.v2.enabled) {
            return await cancelWithRollback("v2_disabled");
          }
          const { evaluateDisarmScopes } = await import("../../governance/index.ts");
          const identity = deriveProjectIdentity(ctx.cwd || ctx.sessionManager.getCwd());
          const disarmCheck = evaluateDisarmScopes(freshCfg.v2.disarmedScopes, {
            agent: "pi",
            sessionId: ctx.sessionManager.getSessionId(),
            projectKey: identity.projectKey,
            projectRoot: identity.projectRoot,
          });
          if (disarmCheck.disarmed) {
            return await cancelWithRollback("scope_disarmed");
          }
        } else if (!runtimeDeps.v2Gate || configExistedBeforeGate) {
          return await cancelWithRollback("v2_disabled");
        }
      } catch {
        return await cancelWithRollback("config_validation_error");
      }
      const existingEntries = Array.isArray(rawEvent.entries) ? rawEvent.entries : [];
      return {
        entries: [
          ...existingEntries,
          {
            type: "custom_message",
            customType: "tab-intent-v2",
            content: decision.prompt,
            display: true,
          },
        ],
        continue: true,
      };
    } catch {
      // Fail open on V2 gate error so Pi settles normally.
      return undefined;
    } finally {
      if (activeMutationController === mutationController) {
        activeMutationController = null;
      }
    }
  });

  // 5. V1 passive prediction trigger on `agent_settled` ONLY.
  pi.on("agent_settled", (event, ctx) => {
    const settled = event as unknown as PiAgentSettledEvent;
    if (settled.aborted === true) return undefined;
    if (!ctx.isIdle()) return undefined;
    if (!ctx.model) return undefined;

    // Skip if last assistant reply terminated in error/abort/toolUse.
    if (
      lastAssistantMessage &&
      (lastAssistantMessage.stopReason === "error" ||
        lastAssistantMessage.stopReason === "aborted" ||
        lastAssistantMessage.stopReason === "toolUse")
    ) {
      return undefined;
    }

    const baseLeafId = ctx.sessionManager.getLeafId();
    // Deduplicate: if `agent_before_settle` already evaluated this exact leaf (and
    // delivered V1 output on V2 denial), skip running a second prediction on `agent_settled`.
    if (baseLeafId && lastV2EvaluatedLeafId === baseLeafId) {
      lastV2EvaluatedLeafId = null;
      return undefined;
    }
    lastV2EvaluatedLeafId = null;

    abortActivePrediction();
    const mutationController = new AbortController();
    activeMutationController = mutationController;

    const cwd = ctx.cwd || ctx.sessionManager.getCwd();
    const identity = deriveProjectIdentity(cwd);
    const snapshotMessages = capturedContextMessages
      ? structuredClone(capturedContextMessages)
      : null;
    let effectiveMessages: readonly PiAgentMessage[] | null = snapshotMessages;
    if (effectiveMessages === null || effectiveMessages.length === 0) {
      try {
        effectiveMessages = ctx.sessionManager.buildSessionProjection().messages;
      } catch {
        effectiveMessages = snapshotMessages;
      }
    }
    const latestUserMessage = extractLatestRealUserMessage(effectiveMessages);
    const toolOutcomes = extractPiToolOutcomes(effectiveMessages);
    const contextWindow = extractPiContextWindow(ctx.model, lastAssistantMessage);

    const stopEvent: StopEventContext = {
      agent: "pi",
      sessionId: ctx.sessionManager.getSessionId(),
      cwd: identity.cwd,
      turnId: baseLeafId ?? undefined,
      transcriptPath: ctx.sessionManager.getSessionFile(),
      model: ctx.model.id,
      provider: ctx.model.provider,
      effort: ctx.thinkingLevel,
      lastAssistantMessage: lastAssistantMessage
        ? extractPiAssistantText(lastAssistantMessage) || null
        : null,
      lastUserInput: latestUserMessage?.text ?? null,
      lastUserMessageId: latestUserMessage?.sourceMessageId ?? null,
      ...(latestUserMessage ? { lastUserMessageIndex: latestUserMessage.messageIndex } : {}),
      ...(toolOutcomes.length > 0 ? { toolOutcomes } : {}),
      stopHookActive: false,
      isSubagent: false,
      hasBackgroundWork: false,
      terminationReason: "settled",
      ...(contextWindow ? { contextWindow } : {}),
      sessionFingerprint: baseLeafId ?? undefined,
      receivedAt: new Date().toISOString(),
    };

    const handle: PiLivePredictionHandle = {
      brand: PI_LIVE_HANDLE_BRAND,
      ctx,
      pi,
      baseLeafId,
      baseModelId: ctx.model.id,
      baseProvider: ctx.model.provider,
      capturedContextMessages: snapshotMessages,
      lastAssistantMessage: lastAssistantMessage ? structuredClone(lastAssistantMessage) : null,
      convertToLlm: runtimeDeps.convertToLlm,
      recordUsageInPi: runtimeDeps.recordUsageInPi,
      mutationController,
      setLatestSuggestion,
    };

    // Run prediction asynchronously without blocking Pi's `agent_settled` dispatch.
    const runTask = (async () => {
      try {
        if (runtimeDeps.onSettled) {
          await runtimeDeps.onSettled(stopEvent, handle);
          return;
        }
        if (runtimeDeps.buildPredictionPrompt) {
          const prompt = await runtimeDeps.buildPredictionPrompt(stopEvent, handle);
          if (!prompt || !prompt.trim() || mutationController.signal.aborted) {
            return;
          }
          const response = await runPiInProcessBranchPrediction(handle, prompt, {
            timeoutMs: runtimeDeps.timeoutMs,
            maxTokens: runtimeDeps.maxTokens,
          });
          if (runtimeDeps.onPredictionReady) {
            await runtimeDeps.onPredictionReady(response, stopEvent, handle);
          }
          return;
        }

        // Default zero-config Pi host mode (P0-1): lazily bootstrap TabOrchestrator
        // + createPiRuntimeDeps so `tab-intent/pi-extension` works out of the box.
        if (shouldAutoBootstrap) {
          const rt = await ensureDefaultRuntime();
          if (!rt || mutationController.signal.aborted) return;
          rt.reloadConfig();
          if (rt.deps.onSettled) {
            await rt.deps.onSettled(stopEvent, handle);
          }
        }
      } catch {
        // Speculative prediction must never throw unhandled errors into Pi host.
      } finally {
        if (activeMutationController === mutationController) {
          activeMutationController = null;
        }
      }
    })();

    pendingTask = runTask;
    return undefined;
  });

  return {
    abortActivePrediction,
    isPredicting: () => activeMutationController !== null,
    waitForPendingPrediction: () => pendingTask,
  };
}
