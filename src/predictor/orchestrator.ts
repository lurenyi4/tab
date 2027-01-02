/**
 * End-to-End V1/V2 Prediction Orchestrator (`TabOrchestrator`) and Pi
 * In-Process Runtime Bridge (`createPiRuntimeDeps`).
 *
 * Coordinates all four native host adapters with:
 * - Single-slot latest-wins per-session `AbortController` concurrency
 * - Pre/post session fingerprint & clipboard changeToken fencing
 * - Continuous next-turn calibration (`SoulCalibrator.observeNextUserTurn`)
 * - Deterministic visible dialogue + project-isolated FTS5 history + SOUL.md + objective git state
 * - Strict Form A branch prediction using the host's active model/provider/auth (NEVER a fallback model)
 * - Strict output parsing & deterministic safety gate downgrade
 * - Raw-prompt-only write-only clipboard delivery + local suggestion queue recovery
 * - Strictly opt-in V2 governance gate persisted via SQLite (`PredictionStore`)
 */

import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { stat as statFile } from "node:fs/promises";
import { join } from "node:path";
import {
  UNATTRIBUTED_PROJECT_KEY,
  collectObjectiveProjectState,
  createDefaultConfig,
  deriveProjectIdentity,
  isHumanAuthoredProvenance,
  loadConfig,
  redactSecrets,
  resolveTabPaths,
  sanitizeCacheMetrics,
  sanitizePredictionRecord,
  sanitizeQueueItem,
  sanitizeSingleLine,
  sha256,
  type AgentId,
  type CacheMetrics,
  type DisarmedScope,
  type ObjectiveProjectState,
  type PredictionDeliveryStatus,
  type PredictionRecord,
  type SessionRef,
  type SuggestionQueueItem,
  type TabConfig,
  type TabPaths,
  type VisibleTurn,
} from "../core/index.ts";
import {
  isPredictionBranchProcess,
  type AgentAdapter,
  type BranchPredictionResponse,
  type StopEventContext,
  type StopHookDecision,
} from "../adapters/types.ts";
import type { AdapterRegistry } from "../adapters/registry.ts";
import {
  extractLatestRealUserMessage,
  extractPiAssistantText,
  extractPiContextWindow,
  extractPiToolOutcomes,
  type PiAgentBeforeSettleEvent,
  type PiExtensionContext,
  type PiLivePredictionHandle,
  type TabPiExtensionDeps,
} from "../adapters/pi/extension.ts";
import {
  HistoryStore,
  PredictionStore,
  type TabDatabase,
} from "../storage/index.ts";
import {
  SoulCalibrator,
  SoulStore,
  type ObserveNextUserTurnOutcome,
} from "../soul/index.ts";
import {
  ClipboardManager,
  createDefaultClipboardDeps,
  type ClipboardDeliveryResult,
} from "../clipboard/index.ts";
import {
  V2GovernanceGate,
  buildSessionGateKey,
  type ToolOutcomeSummary,
  type V1ReliabilityOverride,
  type V2GateDecision,
  type V2StatePersistence,
} from "../governance/index.ts";
import {
  extractVisibleDialogue,
  type HistorySnippetInput,
} from "./dialogue.ts";
import { buildPredictionSuffix } from "./prompt-builder.ts";
import {
  mergeContextWindow,
  reconcilePostBranchContextWindow,
  type ContextWindowUsage,
} from "./context-window.ts";
import {
  parseBranchPredictionResponse,
  type ParsedPrediction,
} from "./parser.ts";
import {
  formatPiStatusline,
  readStatuslineStateFile,
  recordStatuslineSnapshot,
  writeLatestSuggestionMonotonic,
  type StatuslinePredictionSnapshot,
} from "../statusline/index.ts";

export interface TabOrchestratorOptions {
  registry: AdapterRegistry;
  db: TabDatabase;
  historyStore?: HistoryStore;
  predictionStore?: PredictionStore;
  soulStore?: SoulStore;
  calibrator?: SoulCalibrator;
  clipboard?: ClipboardManager;
  v2Gate?: V2GovernanceGate;
  config?: TabConfig;
  paths?: TabPaths;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
}

export interface PredictSessionOptions {
  /** Pre-parsed visible turns if already known (otherwise parsed from `session.transcriptPath`). */
  visibleTurns?: readonly VisibleTurn[];
  /** Latest assistant message supplied directly by host hook (avoids transcript flush lag). */
  lastAssistantMessage?: string | null;
  /** Latest user input supplied directly by host hook. */
  lastUserInput?: string | null;
  /** Stable host-native identifier for `lastUserInput`. */
  lastUserMessageId?: string | null;
  /** Stable host-native message index for `lastUserInput`. */
  lastUserMessageIndex?: number;
  /** Structured tool outcomes from the prior turn when exposed by the host. */
  toolOutcomes?: readonly ToolOutcomeSummary[];
  /** Pre-known session fingerprint from host event. */
  sessionFingerprint?: string;
  /** Context window occupancy from host (used by dialogue scaling & V2 budget floor). */
  contextWindow?: { usedTokens?: number; maxTokens?: number };
  /** Pending dialog / permission prompt if host is awaiting an answer. */
  pendingDialog?: string | null;
  /** Adapter-specific live runtime handle (e.g., Pi `PiLivePredictionHandle`). */
  runtimeHandle?: unknown;
  /** External cancellation signal. */
  signal?: AbortSignal;
  /** Run synchronous V2 opt-in governance evaluation (only active when `config.v2.enabled === true`). */
  syncV2?: boolean;
  /** Optional explicit V1 reliability override for V2 testing/opt-in. */
  v1ReliabilityOverride?: V1ReliabilityOverride | null;
  /** Optional additional runtime disarm scopes. */
  extraDisarmedScopes?: readonly DisarmedScope[];
  /** Skip writing to system clipboard (still persists prediction & queue). */
  skipClipboard?: boolean;
  /** Host runtime state forwarded to V2 gate. */
  stopHookActive?: boolean;
  hasBackgroundWork?: boolean;
  isSubagent?: boolean;
  hasPendingQuestion?: boolean;
  /** Execute isolated standalone prediction without forking an existing host session. */
  standalone?: boolean;
}

export type OrchestratorOutcomeStatus =
  | "delivered_clipboard"
  | "queued_only"
  | "abstained"
  | "human_required"
  | "discarded_stale"
  | "v2_injected"
  | "skipped";

export interface OrchestratorRunResult {
  outcomeStatus: OrchestratorOutcomeStatus;
  deliveryStatus: PredictionDeliveryStatus | null;
  session: SessionRef | null;
  prediction: ParsedPrediction | null;
  record: PredictionRecord | null;
  queueItem: SuggestionQueueItem | null;
  clipboardResult: ClipboardDeliveryResult | null;
  v2Decision: V2GateDecision | null;
  stopHookDecision: StopHookDecision;
  calibrationOutcome: ObserveNextUserTurnOutcome | null;
  cacheMetrics: CacheMetrics | null;
  stale: boolean;
  skipReason?: string;
  adapterError?: string;
}

interface SessionSlot {
  generation: number;
  controller: AbortController;
}

function splitSessionGateKey(sessionKey: string): { agent: AgentId; sessionId: string } | null {
  const idx = sessionKey.indexOf(":");
  if (idx <= 0 || idx >= sessionKey.length - 1) return null;
  const agent = sessionKey.slice(0, idx) as AgentId;
  const sessionId = sessionKey.slice(idx + 1);
  return { agent, sessionId };
}

export function createPredictionStoreV2Persistence(store: PredictionStore): V2StatePersistence {
  return {
    admitTurnOnce(sessionKey: string, turnId: string): boolean {
      const parsed = splitSessionGateKey(sessionKey);
      if (!parsed) return false;
      return store.admitTurnOnce(parsed.agent, parsed.sessionId, turnId, turnId);
    },
    unadmitTurn(sessionKey: string, turnId: string): boolean {
      const parsed = splitSessionGateKey(sessionKey);
      if (!parsed) return false;
      return store.unadmitTurn(parsed.agent, parsed.sessionId, turnId);
    },
    hasAdmittedTurn(sessionKey: string, turnId: string): boolean {
      const parsed = splitSessionGateKey(sessionKey);
      if (!parsed) return false;
      return store.isTurnAdmitted(parsed.agent, parsed.sessionId, turnId);
    },
    getConsecutiveAutoTurns(sessionKey: string): number {
      const parsed = splitSessionGateKey(sessionKey);
      if (!parsed) return 0;
      return store.getConsecutiveAutoTurns(parsed.agent, parsed.sessionId);
    },
    getSessionCircuitState(sessionKey: string) {
      const parsed = splitSessionGateKey(sessionKey);
      if (!parsed) {
        return {
          consecutiveAutoTurns: 0,
          recentSuggestionHashes: [],
          lastProgressFingerprint: null,
        };
      }
      return store.getSessionCircuitState(parsed.agent, parsed.sessionId);
    },
    setSessionCircuitState(sessionKey, state): void {
      const parsed = splitSessionGateKey(sessionKey);
      if (!parsed) return;
      store.setSessionCircuitState(parsed.agent, parsed.sessionId, state);
    },
    getHumanRequiredPause(sessionKey) {
      const parsed = splitSessionGateKey(sessionKey);
      if (!parsed) return null;
      return store.getHumanRequiredPause(parsed.agent, parsed.sessionId);
    },
    setHumanRequiredPause(sessionKey, record): void {
      const parsed = splitSessionGateKey(sessionKey);
      if (!parsed) return;
      store.setHumanRequiredPause(record);
    },
    clearHumanRequiredPause(sessionKey): boolean {
      const parsed = splitSessionGateKey(sessionKey);
      if (!parsed) return false;
      return store.clearHumanRequiredPause(parsed.agent, parsed.sessionId);
    },
    loadDisarmedScopes(): DisarmedScope[] {
      return store.listDisarmedScopes();
    },
    runInTransaction<T>(fn: () => T): T {
      return store.transaction(fn);
    },
  };
}

function makeUnverifiedCacheMetrics(reason: string): CacheMetrics {
  return {
    status: "unverified",
    prefixConsistent: false,
    inputTokens: null,
    cachedInputTokens: null,
    cacheCreationInputTokens: null,
    outputTokens: null,
    hitRate: null,
    latencyMs: 0,
    extraCostUsd: null,
    reason,
  };
}

function computeTurnStateHash(params: {
  visibleTurns: readonly VisibleTurn[];
  lastAssistantMessage?: string | null;
  cwd: string;
  includeWorkspaceStat: boolean;
}): string | null {
  const parts: string[] = [];
  const recentTurns = params.visibleTurns.slice(-4);
  for (const turn of recentTurns) {
    const cleanText = redactSecrets(turn.text).trim();
    if (!cleanText) continue;
    parts.push(`${turn.role}:${turn.turnIndex}:${sha256(cleanText).slice(0, 16)}`);
  }
  if (params.lastAssistantMessage?.trim()) {
    parts.push(`assistant:${sha256(redactSecrets(params.lastAssistantMessage.trim())).slice(0, 16)}`);
  }

  if (params.includeWorkspaceStat && params.cwd && existsSync(params.cwd)) {
    try {
      const entries = readdirSync(params.cwd)
        .filter(
          (name) =>
            name !== ".git" &&
            name !== "node_modules" &&
            name !== ".tab" &&
            name !== "dist" &&
            !name.startsWith(".DS_Store"),
        )
        .sort()
        .slice(0, 64);
      const statLines: string[] = [];
      for (const name of entries) {
        try {
          const st = statSync(join(params.cwd, name));
          statLines.push(`${name}:${st.isDirectory() ? "d" : "f"}:${st.size}:${Math.floor(st.mtimeMs)}`);
        } catch {
          // Ignore transient entry errors
        }
      }
      if (statLines.length > 0) {
        parts.push(`ws:${sha256(statLines.join("\n")).slice(0, 16)}`);
      }
    } catch {
      // Ignore unreadable cwd
    }
  }

  if (parts.length === 0) return null;
  return sha256(parts.join("|"));
}

function buildSearchQueryFromContext(
  turns: readonly VisibleTurn[],
  fallbackAssistant?: string | null,
): string {
  const parts: string[] = [];
  for (let i = turns.length - 1; i >= 0 && parts.length < 2; i--) {
    const t = turns[i];
    if (t && t.role === "user" && isHumanAuthoredProvenance(t.provenance) && t.text.trim()) {
      parts.push(t.text.trim());
    }
  }
  const firstHuman = turns.find(
    (t) => t.role === "user" && isHumanAuthoredProvenance(t.provenance) && t.text.trim(),
  );
  if (firstHuman && !parts.includes(firstHuman.text.trim())) {
    parts.push(firstHuman.text.trim());
  }
  if (parts.length === 0 && fallbackAssistant?.trim()) {
    parts.push(fallbackAssistant.trim().slice(-240));
  }
  return parts.join(" ").slice(0, 400).trim();
}

/**
 * Deterministically extract structured `ToolOutcomeSummary[]` from the latest
 * assistant turn's `toolSummaries` so `V2GovernanceGate` can detect contradictory,
 * partial, or timed-out tool executions without extra LLM calls.
 */
function extractToolOutcomesFromVisibleTurns(
  visibleTurns: readonly VisibleTurn[],
): ToolOutcomeSummary[] {
  let latestAssistant: VisibleTurn | null = null;
  for (let i = visibleTurns.length - 1; i >= 0; i--) {
    const turn = visibleTurns[i];
    if (turn?.role === "assistant") {
      latestAssistant = turn;
      break;
    }
  }
  const summaries = latestAssistant?.toolSummaries;
  if (!summaries || summaries.length === 0) return [];

  const outcomes: ToolOutcomeSummary[] = [];
  for (const raw of summaries) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const toolName = trimmed.split(/\s+/)[0] ?? "tool";
    let status: ToolOutcomeSummary["status"] | null = null;
    if (/\b(?:timed?\s*out|timeout)\b|超时/i.test(trimmed)) {
      status = "timeout";
    } else if (/\b(?:partial(?:ly)?|interrupted)\b|部分/i.test(trimmed)) {
      status = "partial";
    } else if (/\b(?:skipped)\b|跳过/i.test(trimmed)) {
      status = "skipped";
    } else if (/\b(?:failed|error|exit\s+code\s+[1-9]\d*)\b|失败|报错/i.test(trimmed)) {
      status = "failed";
    } else if (/\b(?:passed|succeeded|ok|exit\s+code\s+0)\b|通过/i.test(trimmed)) {
      status = "passed";
    }
    if (status) {
      outcomes.push({
        tool: toolName,
        status,
        detail: trimmed.slice(0, 140),
      });
    }
  }
  return outcomes;
}

export class TabOrchestrator {
  readonly registry: AdapterRegistry;
  readonly db: TabDatabase;
  readonly historyStore: HistoryStore;
  readonly predictionStore: PredictionStore;
  readonly soulStore: SoulStore;
  readonly calibrator: SoulCalibrator;
  readonly clipboard: ClipboardManager;
  readonly v2Gate: V2GovernanceGate;
  readonly paths: TabPaths;

  private config: TabConfig;
  private inMemoryConfigDiskHash: string | null = null;
  private hadDiskConfig: boolean;
  private readonly env: NodeJS.ProcessEnv;
  private readonly now: () => Date;
  private readonly activeSlots = new Map<string, SessionSlot>();
  private readonly sessionPrefixHashes = new Map<string, string>();
  private generationCounter = 0;

  constructor(options: TabOrchestratorOptions) {
    this.registry = options.registry;
    this.db = options.db;
    this.env = options.env ?? process.env;
    this.paths = options.paths ?? resolveTabPaths(undefined, this.env);
    this.config = options.config ?? createDefaultConfig();
    this.hadDiskConfig = !options.config || existsSync(this.paths.configPath);
    this.now = options.now ?? (() => new Date());

    this.historyStore = options.historyStore ?? new HistoryStore(this.db);
    this.predictionStore = options.predictionStore ?? new PredictionStore(this.db);
    this.soulStore =
      options.soulStore ??
      new SoulStore({ soulPath: this.paths.soulPath, db: this.db });
    this.calibrator =
      options.calibrator ??
      new SoulCalibrator({
        soulStore: this.soulStore,
        historyStore: this.historyStore,
        predictionStore: this.predictionStore,
      });
    this.clipboard =
      options.clipboard ??
      new ClipboardManager({
        config: this.config.clipboard,
        deps: createDefaultClipboardDeps(this.env),
        db: this.db,
        ownerStatePath: this.paths.clipboardOwnerPath,
      });
    this.v2Gate =
      options.v2Gate ??
      new V2GovernanceGate({
        persistence: createPredictionStoreV2Persistence(this.predictionStore),
        now: this.now,
      });
  }

  getConfig(): TabConfig {
    return this.config;
  }

  setConfig(config: TabConfig): void {
    this.config = config;
    this.clipboard.updateConfig(config.clipboard);
    try {
      if (existsSync(this.paths.configPath)) {
        this.hadDiskConfig = true;
        this.inMemoryConfigDiskHash = sha256(readFileSync(this.paths.configPath, "utf8"));
      } else {
        this.inMemoryConfigDiskHash = null;
      }
    } catch {
      this.inMemoryConfigDiskHash = null;
    }
  }

  /**
   * Returns true when V2 pre-commit / commit-boundary checks must require
   * `paths.configPath` to exist on disk (failing closed if deleted).
   * Purely in-memory orchestrators constructed with an explicit `config` and
   * no on-disk `config.json` return false.
   */
  requiresDiskConfigForV2(): boolean {
    return this.hadDiskConfig;
  }

  /**
   * Immediately abort any in-flight prediction for `(agent, sessionId)` and
   * advance its slot generation so late responses are discarded as stale.
   */
  cancelSession(agent: AgentId, sessionId: string): void {
    const key = buildSessionGateKey(agent, sessionId);
    const existing = this.activeSlots.get(key);
    this.generationCounter += 1;
    if (existing && !existing.controller.signal.aborted) {
      existing.controller.abort();
    }
    this.activeSlots.delete(key);
    try {
      this.predictionStore.supersedeSessionLease(agent, sessionId);
    } catch {
      // Best-effort if DB is already closed
    }
  }

  /** Handle a normalized host `StopEventContext` end-to-end. */
  async handleStopEvent(
    event: StopEventContext,
    options: Omit<
      PredictSessionOptions,
      | "lastAssistantMessage"
      | "lastUserInput"
      | "sessionFingerprint"
      | "contextWindow"
      | "stopHookActive"
      | "hasBackgroundWork"
      | "isSubagent"
    > = {},
  ): Promise<OrchestratorRunResult> {
    if (isPredictionBranchProcess(this.env)) {
      return this.makeSkippedResult("prediction_branch_recursion_guard");
    }
    if (!this.config.enabled) {
      return this.makeSkippedResult("tab_disabled");
    }
    if (event.isSubagent) {
      return this.makeSkippedResult("subagent_turn");
    }
    if (event.hasBackgroundWork) {
      return this.makeSkippedResult("background_work_active");
    }
    if (event.stopHookActive && !options.syncV2) {
      return this.makeSkippedResult("stop_hook_active");
    }

    const adapter = this.registry.get(event.agent);
    if (!adapter) {
      return this.makeSkippedResult(`unregistered_adapter:${event.agent}`);
    }

    const identity = deriveProjectIdentity(event.cwd);
    const session: SessionRef = {
      agent: event.agent,
      sessionId: event.sessionId,
      cwd: identity.cwd,
      projectKey: identity.projectKey,
      projectRoot: identity.projectRoot,
      transcriptPath: event.transcriptPath,
      turnId: event.turnId,
      model: event.model,
      provider: event.provider,
      effort: event.effort,
    };

    return this.predictForSession(session, adapter, {
      ...options,
      lastAssistantMessage: event.lastAssistantMessage,
      lastUserInput: event.lastUserInput,
      sessionFingerprint: event.sessionFingerprint,
      contextWindow: event.contextWindow,
      stopHookActive: event.stopHookActive,
      hasBackgroundWork: event.hasBackgroundWork,
      isSubagent: event.isSubagent,
      lastUserMessageId: event.lastUserMessageId,
      lastUserMessageIndex: event.lastUserMessageIndex,
      toolOutcomes: event.toolOutcomes,
    });
  }

  /**
   * Execute the full Form A branch prediction, calibration, persistence,
   * clipboard delivery, and optional V2 governance flow for one session.
   */
  async predictForSession(
    sessionInput: SessionRef,
    adapter: AgentAdapter,
    options: PredictSessionOptions = {},
  ): Promise<OrchestratorRunResult> {
    if (isPredictionBranchProcess(this.env)) {
      return this.makeSkippedResult("prediction_branch_recursion_guard");
    }
    if (!this.config.enabled) {
      return this.makeSkippedResult("tab_disabled");
    }

    // Acquire single-slot latest-wins per-session AbortController + cross-process SQLite lease.
    const slotKey = buildSessionGateKey(sessionInput.agent, sessionInput.sessionId);
    const prevSlot = this.activeSlots.get(slotKey);
    if (prevSlot && !prevSlot.controller.signal.aborted) {
      prevSlot.controller.abort();
    }
    const generation = ++this.generationCounter;
    const controller = new AbortController();
    this.activeSlots.set(slotKey, { generation, controller });

    const startedMs = this.now().getTime();
    const leaseTtlMs = Math.max(this.config.prediction.timeoutMs + 15_000, 30_000);
    const sessionLease = this.predictionStore.acquireSessionLease(
      sessionInput.agent,
      sessionInput.sessionId,
      leaseTtlMs,
      { nowMs: startedMs },
    );

    const onExternalAbort = (): void => {
      if (!controller.signal.aborted) {
        controller.abort();
      }
    };
    if (options.signal) {
      if (options.signal.aborted) {
        onExternalAbort();
      } else {
        options.signal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }

    const isLatestSlot = (): boolean => {
      const current = this.activeSlots.get(slotKey);
      if (current === undefined || current.generation !== generation) {
        return false;
      }
      return this.predictionStore.isSessionLeaseCurrent(
        sessionInput.agent,
        sessionInput.sessionId,
        sessionLease.leaseToken,
        this.now().getTime(),
      );
    };

    const session: SessionRef = { ...sessionInput };
    const predictionSequence = this.predictionStore.nextPredictionSequence();

    try {
      // 1. Freeze pre-prediction session fingerprint & content-free clipboard state
      const [snapshotBefore, clipboardStateBefore] = await Promise.all([
        adapter.snapshotSessionFingerprint(session).catch(() => null),
        this.clipboard.captureClipboardState(),
      ]);
      const fingerprintBefore = snapshotBefore ?? options.sessionFingerprint ?? null;

      // 2. Parse transcript (if present), ingest visible turns, and run continuous next-turn calibration
      const digestScope = {
        agent: session.agent,
        projectKey: session.projectKey,
        sessionId: session.sessionId,
      };
      const isV2InjectedText = (text: string): boolean => {
        const match = this.historyStore.lookupGeneratedDigest(text, digestScope);
        return match.matched && match.kind === "v2_injected";
      };
      const tagV2InjectedTurns = (turns: readonly VisibleTurn[]): VisibleTurn[] =>
        turns.map((turn) =>
          turn.role === "user" && isV2InjectedText(turn.text)
            ? { ...turn, provenance: "ai_auto_injected" }
            : turn,
        );

      let visibleTurns: VisibleTurn[] = options.visibleTurns
        ? tagV2InjectedTurns(options.visibleTurns)
        : [];
      let calibrationOutcome: ObserveNextUserTurnOutcome | null = null;
      let transcriptContextWindow: ContextWindowUsage | undefined;

      if (session.transcriptPath && existsSync(session.transcriptPath)) {
        try {
          const transcriptStat = await statFile(session.transcriptPath);
          const existingCursor = this.historyStore.getTranscriptCursor(
            session.agent,
            session.sessionId,
          );
          const samePath = existingCursor?.transcriptPath === session.transcriptPath;
          const fileTruncated =
            existingCursor !== null &&
            (!samePath || transcriptStat.size < existingCursor.byteOffset);
          const fileUnchanged =
            existingCursor !== null &&
            samePath &&
            !fileTruncated &&
            existingCursor.lastTurnCount > 0 &&
            transcriptStat.size === existingCursor.fileSize &&
            transcriptStat.size === existingCursor.byteOffset;
          const canReadIncremental =
            existingCursor !== null &&
            samePath &&
            !fileTruncated &&
            !fileUnchanged &&
            existingCursor.byteOffset > 0 &&
            transcriptStat.size > existingCursor.byteOffset &&
            !session.transcriptPath.endsWith(".zst");

          const explicitSessionModel = Boolean(session.model);
          const explicitSessionProvider = Boolean(session.provider);
          const restoreCursorMetadata = (cursor: typeof existingCursor): void => {
            if (!cursor) return;
            if (!session.model && cursor.model) {
              session.model = cursor.model;
            }
            if (!session.provider && cursor.provider) {
              session.provider = cursor.provider;
            }
            if (cursor.contextUsedTokens !== null || cursor.contextMaxTokens !== null) {
              transcriptContextWindow = {
                ...(cursor.contextUsedTokens !== null
                  ? { usedTokens: cursor.contextUsedTokens }
                  : {}),
                ...(cursor.contextMaxTokens !== null
                  ? { maxTokens: cursor.contextMaxTokens }
                  : {}),
              };
            }
          };

          const loadCachedTurns = (): VisibleTurn[] =>
            this.historyStore
              .listSessionMessages(session.agent, session.sessionId, {
                limit: Math.max(this.config.prediction.visibleTurnsLimit * 2, 32),
                projectKey: session.projectKey,
              })
              .map((msg) => ({
                turnIndex: msg.messageIndex,
                messageIndex: msg.messageIndex,
                recordId: msg.sourceMessageId,
                role: msg.role,
                text: msg.text,
                provenance: msg.provenance,
                timestamp: msg.timestamp,
                projectKey: msg.projectKey,
                projectRoot: msg.projectRoot,
              }));

          if (fileTruncated) {
            this.historyStore.deleteTranscriptCursor(session.agent, session.sessionId);
          }

          let turnsToIngest: VisibleTurn[] = [];
          let turnsToObserve: VisibleTurn[] = [];
          let usedIncremental = false;
          let shouldPruneRemovedTurns = false;
          let parsedByteOffset = transcriptStat.size;
          let cursorCwd: string | null = existingCursor?.cwd ?? null;
          let cursorModel: string | null = existingCursor?.model ?? session.model ?? null;
          let cursorProvider: string | null = existingCursor?.provider ?? session.provider ?? null;
          let cursorLastRecordId: string | null = existingCursor?.lastRecordId ?? null;

          if (fileUnchanged) {
            restoreCursorMetadata(existingCursor);
            const cachedTurns = loadCachedTurns();
            if (cachedTurns.length > 0 && visibleTurns.length === 0) {
              visibleTurns = cachedTurns;
            }
          } else {
            let parsedDelta: Awaited<ReturnType<typeof adapter.parseTranscript>> | null = null;
            let fullFallbackResult: Awaited<ReturnType<typeof adapter.parseTranscript>> | null = null;
            if (canReadIncremental) {
              restoreCursorMetadata(existingCursor);
              const candidateDelta = await adapter.parseTranscript(session.transcriptPath, {
                fromByteOffset: existingCursor.byteOffset,
                ...(existingCursor.cwd ? { inheritedCwd: existingCursor.cwd } : {}),
                ...(existingCursor.lastRecordId ? { lastRecordId: existingCursor.lastRecordId } : {}),
              });
              if (!candidateDelta.compacted && !candidateDelta.requiresFullSync) {
                parsedDelta = candidateDelta;
                usedIncremental = true;
              } else {
                shouldPruneRemovedTurns = true;
                if (candidateDelta.requiresFullSync) {
                  fullFallbackResult = candidateDelta;
                }
              }
            }

            const maxExistingMessageIndex = this.historyStore.getMaxSessionMessageIndex(
              session.agent,
              session.sessionId,
            );

            if (usedIncremental && parsedDelta && existingCursor) {
              cursorCwd = parsedDelta.cwd ?? existingCursor.cwd ?? null;
              if (parsedDelta.model) {
                cursorModel = parsedDelta.model;
                if (!explicitSessionModel) session.model = parsedDelta.model;
              }
              if (parsedDelta.provider) {
                cursorProvider = parsedDelta.provider;
                if (!explicitSessionProvider) session.provider = parsedDelta.provider;
              }
              if (parsedDelta.contextWindow) {
                transcriptContextWindow = parsedDelta.contextWindow;
              }
              if (parsedDelta.lastRecordId) {
                cursorLastRecordId = parsedDelta.lastRecordId;
              }
              parsedByteOffset = parsedDelta.nextByteOffset ?? transcriptStat.size;
              const baseIndex = Math.max(
                existingCursor.lastTurnCount,
                maxExistingMessageIndex + 1,
              );
              turnsToIngest = tagV2InjectedTurns(parsedDelta.turns).map((turn, idx) => ({
                ...turn,
                turnIndex: baseIndex + idx,
                messageIndex: baseIndex + idx,
              }));
              turnsToObserve = turnsToIngest;
            } else {
              const parsedTranscript =
                fullFallbackResult ?? (await adapter.parseTranscript(session.transcriptPath));
              if (parsedTranscript.compacted || parsedTranscript.requiresFullSync || fileTruncated) {
                shouldPruneRemovedTurns = true;
              }
              cursorCwd = parsedTranscript.cwd ?? null;
              if (parsedTranscript.model) {
                cursorModel = parsedTranscript.model;
                if (!explicitSessionModel) session.model = parsedTranscript.model;
              }
              if (parsedTranscript.provider) {
                cursorProvider = parsedTranscript.provider;
                if (!explicitSessionProvider) session.provider = parsedTranscript.provider;
              }
              if (parsedTranscript.contextWindow) {
                transcriptContextWindow = parsedTranscript.contextWindow;
              }
              cursorLastRecordId = parsedTranscript.lastRecordId ?? null;
              parsedByteOffset = parsedTranscript.nextByteOffset ?? transcriptStat.size;
              turnsToIngest = tagV2InjectedTurns(parsedTranscript.turns);
              turnsToObserve = turnsToIngest;
              if (turnsToIngest.length > 0 && visibleTurns.length === 0) {
                visibleTurns = turnsToIngest;
              }
            }
          }

          // Inspect the MOST RECENT user turn (never skipping over a trailing `ai_auto_injected`
          // turn to falsely re-observe an older human turn!).
          const latestUserTurn = [...turnsToObserve]
            .reverse()
            .find((t) => t.role === "user");

          if (
            !fileUnchanged &&
            latestUserTurn &&
            latestUserTurn.provenance !== "ai_auto_injected" &&
            isHumanAuthoredProvenance(latestUserTurn.provenance)
          ) {
            const msgIndex = latestUserTurn.messageIndex ?? latestUserTurn.turnIndex;
            const sourceMessageId =
              latestUserTurn.recordId ??
              `user:${msgIndex}:${sha256(latestUserTurn.text).slice(0, 12)}`;
            const latestUserProjectKey = latestUserTurn.projectUnattributed
              ? UNATTRIBUTED_PROJECT_KEY
              : (latestUserTurn.projectKey ?? session.projectKey);
            const latestUserProjectRoot = latestUserTurn.projectUnattributed
              ? ""
              : (latestUserTurn.projectRoot ?? latestUserTurn.cwd ?? session.projectRoot);
            const pendingPred = this.predictionStore.findPendingPredictionForNextTurn(
              session.agent,
              session.sessionId,
              latestUserTurn.timestamp,
              { projectKey: latestUserProjectKey },
            );

            if (pendingPred) {
              calibrationOutcome = this.calibrator.observeNextUserTurn({
                agent: session.agent,
                sessionId: session.sessionId,
                projectKey: latestUserProjectKey,
                projectRoot: latestUserProjectRoot,
                sourceMessageId,
                messageIndex: msgIndex,
                text: latestUserTurn.text,
                timestamp: latestUserTurn.timestamp ?? this.now().toISOString(),
              });
              // Real human input resets consecutive V2 auto-turn counter ONLY when newly ingested
              // so duplicate stop events cannot clear an active HUMAN_REQUIRED pause.
              if (
                calibrationOutcome.ingested &&
                calibrationOutcome.resolvedProvenance !== "ai_auto_injected" &&
                calibrationOutcome.resolvedProvenance !== "system_synthetic"
              ) {
                this.v2Gate.recordHumanTurn(slotKey);
              }
            } else {
              // No pending V1 prediction (e.g., human intervened after V2 auto-injections):
              // reset consecutive counter ONLY if this authentic human turn is newly ingested.
              const ingestCheck = this.historyStore.ingestMessage({
                agent: session.agent,
                sessionId: session.sessionId,
                projectKey: latestUserProjectKey,
                projectRoot: latestUserProjectRoot,
                sourceMessageId,
                messageIndex: msgIndex,
                role: "user",
                text: latestUserTurn.text,
                provenance: latestUserTurn.provenance,
                timestamp: latestUserTurn.timestamp ?? this.now().toISOString(),
              });
              if (
                ingestCheck.inserted &&
                ingestCheck.message &&
                ingestCheck.message.provenance !== "ai_auto_injected" &&
                ingestCheck.message.provenance !== "system_synthetic"
              ) {
                this.v2Gate.recordHumanTurn(slotKey);
              }
            }
          }

          if (!fileUnchanged) {
            if (shouldPruneRemovedTurns) {
              const retainedIds = new Set<string>();
              for (const turn of turnsToIngest) {
                const msgIndex = turn.messageIndex ?? turn.turnIndex;
                const sourceId =
                  turn.recordId ?? `${turn.role}:${msgIndex}:${sha256(turn.text).slice(0, 12)}`;
                retainedIds.add(sourceId);
              }
              this.historyStore.pruneSessionMessagesNotIn(
                session.agent,
                session.sessionId,
                retainedIds,
              );
            }
            if (turnsToIngest.length > 0) {
              this.historyStore.ingestVisibleTurns(session, turnsToIngest);
            }
            if (usedIncremental && visibleTurns.length === 0) {
              const cachedTurns = loadCachedTurns();
              if (cachedTurns.length > 0) {
                visibleTurns = cachedTurns;
              }
            }
            const lastTurn = turnsToIngest[turnsToIngest.length - 1];
            let maxIngestedMessageIndex = this.historyStore.getMaxSessionMessageIndex(
              session.agent,
              session.sessionId,
            );
            for (const turn of turnsToIngest) {
              const idx = turn.messageIndex ?? turn.turnIndex;
              if (idx > maxIngestedMessageIndex) {
                maxIngestedMessageIndex = idx;
              }
            }
            const baseTurnCount =
              usedIncremental && existingCursor
                ? existingCursor.lastTurnCount + turnsToIngest.length
                : Math.max(existingCursor?.lastTurnCount ?? 0, turnsToIngest.length);
            const nextTurnCount = Math.max(baseTurnCount, maxIngestedMessageIndex + 1);
            this.historyStore.setTranscriptCursor({
              agent: session.agent,
              sessionId: session.sessionId,
              transcriptPath: session.transcriptPath,
              fileSize: transcriptStat.size,
              byteOffset: parsedByteOffset,
              lastRecordId:
                cursorLastRecordId ??
                lastTurn?.recordId ??
                (usedIncremental ? (existingCursor?.lastRecordId ?? null) : null),
              lastTurnCount: nextTurnCount,
              cwd: cursorCwd,
              model: cursorModel ?? session.model ?? null,
              provider: cursorProvider ?? session.provider ?? null,
              contextUsedTokens: transcriptContextWindow?.usedTokens ?? null,
              contextMaxTokens: transcriptContextWindow?.maxTokens ?? null,
              updatedAt: this.now().toISOString(),
            });
          }
        } catch {
          // Non-fatal: continue with hook-provided fields if transcript is temporarily mid-flush.
        }
      } else if (options.lastUserInput?.trim()) {
        // Handle hosts that supply lastUserInput directly without a flushed transcript file.
        if (!isV2InjectedText(options.lastUserInput)) {
          const trimmedInput = options.lastUserInput.trim();
          const explicitMessageId = options.lastUserMessageId?.trim() || null;
          const latestSessionUserMsg = this.historyStore.getLatestSessionUserMessage(
            session.agent,
            session.sessionId,
            session.projectKey,
          );
          const turnDiscriminator = session.turnId?.trim()
            ? `turn:${session.turnId.trim()}`
            : fingerprintBefore || options.lastAssistantMessage?.trim()
              ? `fp:${sha256(`${fingerprintBefore ?? ""}\0${options.lastAssistantMessage?.trim() ?? ""}`).slice(0, 16)}`
              : `seq:${predictionSequence}`;
          const sourceMessageId =
            explicitMessageId ??
            `hook-user:${turnDiscriminator}:${sha256(trimmedInput).slice(0, 16)}`;

          // Unconditionally query the latest stored user message so re-reporting an old
          // human prompt across auto-continued leaves (e.g., Pi without a session file)
          // never resets V2 3-turn/repeat/stall guards, while preserving webhook retry
          // idempotency and genuine repeated human prompts on fresh non-auto turns.
          const activeHumanPause = this.v2Gate.getHumanRequiredPause(slotKey);
          const consecutiveAutoTurns = this.v2Gate.getConsecutiveAutoTurns(slotKey);
          const isDuplicateUserTurn =
            latestSessionUserMsg !== null &&
            (explicitMessageId !== null
              ? latestSessionUserMsg.sourceMessageId === explicitMessageId
              : latestSessionUserMsg.text.trim() === trimmedInput &&
                (Boolean(activeHumanPause) || consecutiveAutoTurns > 0));

          if (!isDuplicateUserTurn) {
            const msgIndex = options.lastUserMessageIndex ?? visibleTurns.length;
            const pendingPred = this.predictionStore.findPendingPredictionForNextTurn(
              session.agent,
              session.sessionId,
              undefined,
              { projectKey: session.projectKey },
            );
            if (pendingPred) {
              calibrationOutcome = this.calibrator.observeNextUserTurn({
                agent: session.agent,
                sessionId: session.sessionId,
                projectKey: session.projectKey,
                projectRoot: session.projectRoot,
                sourceMessageId,
                messageIndex: msgIndex,
                text: trimmedInput,
                timestamp: this.now().toISOString(),
              });
              if (
                calibrationOutcome.ingested &&
                calibrationOutcome.resolvedProvenance !== "ai_auto_injected" &&
                calibrationOutcome.resolvedProvenance !== "system_synthetic"
              ) {
                this.v2Gate.recordHumanTurn(slotKey);
              }
            } else {
              const ingestCheck = this.historyStore.ingestMessage({
                agent: session.agent,
                sessionId: session.sessionId,
                projectKey: session.projectKey,
                projectRoot: session.projectRoot,
                sourceMessageId,
                messageIndex: msgIndex,
                role: "user",
                text: trimmedInput,
                provenance: "human_direct",
                timestamp: this.now().toISOString(),
              });
              if (
                ingestCheck.inserted &&
                ingestCheck.message &&
                ingestCheck.message.provenance !== "ai_auto_injected" &&
                ingestCheck.message.provenance !== "system_synthetic"
              ) {
                this.v2Gate.recordHumanTurn(slotKey);
              }
            }
          }
        }
      }

      // Append hook-supplied lastUserInput / lastAssistantMessage when transcript lagged or was absent
      if (visibleTurns.length === 0) {
        if (options.lastUserInput?.trim()) {
          const userText = options.lastUserInput.trim();
          visibleTurns.push({
            turnIndex: 0,
            role: "user",
            text: userText,
            provenance: isV2InjectedText(userText) ? "ai_auto_injected" : "human_direct",
          });
        }
        if (options.lastAssistantMessage?.trim()) {
          visibleTurns.push({
            turnIndex: visibleTurns.length,
            role: "assistant",
            text: options.lastAssistantMessage.trim(),
            provenance: "unknown",
          });
        }
      } else if (options.lastAssistantMessage?.trim()) {
        const lastTurn = visibleTurns[visibleTurns.length - 1];
        if (
          !lastTurn ||
          lastTurn.role !== "assistant" ||
          lastTurn.text.trim() !== options.lastAssistantMessage.trim()
        ) {
          visibleTurns.push({
            turnIndex: visibleTurns.length,
            role: "assistant",
            text: options.lastAssistantMessage.trim(),
            provenance: "unknown",
          });
        }
      }

      // 3. Query SOUL.md runtime pack, same-project learned preferences, FTS5 history, dialogue review, and objective git state
      try {
        this.calibrator.sweepIdlePendingPredictions({
          now: this.now().toISOString(),
          excludeSession: { agent: session.agent, sessionId: session.sessionId },
        });
      } catch {
        // Best-effort idle pending sweep
      }

      const soulPackResult = this.soulStore.renderRuntimePack({
        maxTokens: this.config.prediction.soulMaxTokens,
      });
      const projectPreferences = this.predictionStore.listProjectPreferences(session.projectKey, {
        limit: 6,
      });

      const searchQuery = buildSearchQueryFromContext(visibleTurns, options.lastAssistantMessage);
      const historyMatches =
        searchQuery && this.config.prediction.historyTopK > 0
          ? this.historyStore.searchProjectHistory(session.projectKey, searchQuery, {
              limit: this.config.prediction.historyTopK,
              role: "user",
              excludeSessionId: session.sessionId,
            })
          : [];

      const projectHistorySnippets: HistorySnippetInput[] = historyMatches.map((m) => ({
        text: m.text,
        timestamp: m.timestamp,
        sessionId: m.sessionId,
        score: m.score,
      }));

      const mergedContextWindow = mergeContextWindow(
        options.contextWindow,
        transcriptContextWindow,
        session.model,
      );

      const remainingContextTokens =
        mergedContextWindow?.maxTokens !== undefined &&
        mergedContextWindow?.usedTokens !== undefined
          ? Math.max(0, mergedContextWindow.maxTokens - mergedContextWindow.usedTokens)
          : undefined;

      const objectiveProjectState: ObjectiveProjectState | null = this.config.prediction
        .includeGitState
        ? collectObjectiveProjectState(session.cwd)
        : null;

      // 4. Build KV-Cache-friendly Form A suffix
      // Filter visibleTurns to the active project so cross-project cwd switches within the
      // same host session never leak another project's dialogue into the prediction suffix.
      const sameProjectVisibleTurns = visibleTurns.filter(
        (t) => !t.projectKey || t.projectKey === session.projectKey,
      );
      // Pass `sameProjectVisibleTurns` directly so native-fork branches apply COMPACT_NATIVE_BRANCH_DIALOGUE_TOKENS (768).
      const suffix = buildPredictionSuffix({
        soulPack: soulPackResult.text || null,
        soulMaxTokens: this.config.prediction.soulMaxTokens,
        projectPreferences,
        projectHistorySnippets,
        projectKey: session.projectKey,
        visibleTurns: sameProjectVisibleTurns,
        visibleTurnsLimit: this.config.prediction.visibleTurnsLimit,
        remainingContextTokens,
        nativeBranchHasFullContext:
          adapter.capabilities.supportsNativeFork && !options.standalone,
        objectiveProjectState,
        pendingDialog: options.pendingDialog,
        maxContextChars: this.config.prediction.maxContextChars,
      });

      const previousPrefixHash = this.sessionPrefixHashes.get(slotKey);
      const prefixHashConsistent =
        previousPrefixHash === undefined || previousPrefixHash === suffix.cacheablePrefixHash;
      const clientPrefixConsistent =
        suffix.volatilePrefixViolations.length === 0 && prefixHashConsistent;
      this.sessionPrefixHashes.set(slotKey, suffix.cacheablePrefixHash);

      // 4b. Pre-invocation rolling token & cost budget guard (enforced across all 4 hosts)
      const budgetWindowMs = this.config.prediction.budgetWindowMs ?? 3_600_000;
      const maxTokensPerWindow = this.config.prediction.maxPredictionTokensPerWindow ?? 500_000;
      const maxCostUsdPerWindow = this.config.prediction.maxPredictionCostUsdPerWindow ?? 5.0;
      if (maxTokensPerWindow > 0 || maxCostUsdPerWindow > 0) {
        const sinceTimestamp = new Date(this.now().getTime() - budgetWindowMs).toISOString();
        const rollingUsage = this.predictionStore.getRollingPredictionUsage({ sinceTimestamp });
        const tokenBudgetExceeded =
          maxTokensPerWindow > 0 && rollingUsage.totalTokens >= maxTokensPerWindow;
        const costBudgetExceeded =
          maxCostUsdPerWindow > 0 && rollingUsage.totalCostUsd >= maxCostUsdPerWindow;
        if (tokenBudgetExceeded || costBudgetExceeded) {
          return {
            outcomeStatus: "skipped",
            deliveryStatus: "abstained",
            skipReason: "prediction_budget_exceeded",
            session,
            prediction: null,
            record: null,
            queueItem: null,
            clipboardResult: null,
            v2Decision: null,
            stopHookDecision: { mode: "v1_observe" },
            calibrationOutcome,
            cacheMetrics: null,
            stale: false,
          };
        }
      }

      // 5. Execute Form A ephemeral branch prediction on host's active model/provider/auth
      let response: BranchPredictionResponse;
      try {
        response = await adapter.runBranchPrediction({
          session,
          prompt: suffix.prompt,
          expectedTurnId: session.turnId,
          expectedFingerprint: fingerprintBefore ?? undefined,
          timeoutMs: this.config.prediction.timeoutMs,
          signal: controller.signal,
          runtimeHandle: options.runtimeHandle,
          ...(options.standalone ? { standalone: true } : {}),
        });
      } catch (err) {
        response = {
          rawText: null,
          toolCallBlocked: false,
          stale: controller.signal.aborted,
          ...(session.model ? { configuredModel: session.model } : {}),
          ...(session.provider ? { configuredProvider: session.provider } : {}),
          cacheMetrics: makeUnverifiedCacheMetrics(
            redactSecrets(`adapter_error: ${err instanceof Error ? err.message : String(err)}`),
          ),
          error: redactSecrets(err instanceof Error ? err.message : String(err)),
        };
      }

      // 6. Post-prediction staleness & mutation fencing
      const fingerprintAfter = await adapter
        .snapshotSessionFingerprint(session)
        .catch(() => null);
      const fingerprintChanged =
        fingerprintBefore !== null &&
        fingerprintAfter !== null &&
        fingerprintAfter !== fingerprintBefore;

      const isStale =
        response.stale ||
        controller.signal.aborted ||
        !isLatestSlot() ||
        fingerprintChanged;

      const predictionId = randomUUID();
      const createdAt = this.now().toISOString();

      const effectiveCacheMetrics: CacheMetrics = sanitizeCacheMetrics({
        ...response.cacheMetrics,
        prefixConsistent: response.cacheMetrics.prefixConsistent && clientPrefixConsistent,
      });
      // Record actual host token/cost usage in the rolling budget ledger (even if discarded stale).
      this.predictionStore.recordPredictionUsage({
        predictionId,
        agent: session.agent,
        sessionId: session.sessionId,
        projectKey: session.projectKey,
        inputTokens: effectiveCacheMetrics.inputTokens,
        cachedInputTokens: effectiveCacheMetrics.cachedInputTokens,
        cacheCreationInputTokens: effectiveCacheMetrics.cacheCreationInputTokens,
        outputTokens: effectiveCacheMetrics.outputTokens,
        extraCostUsd: effectiveCacheMetrics.extraCostUsd,
        createdAt,
      });
      const responseWithPrefixMetrics: BranchPredictionResponse = {
        ...response,
        cacheMetrics: effectiveCacheMetrics,
      };

      if (isStale) {
        const staleParsed = parseBranchPredictionResponse(
          { ...responseWithPrefixMetrics, stale: true },
          { confidenceThreshold: this.config.prediction.confidenceThreshold },
        );
        const staleRecord: PredictionRecord = sanitizePredictionRecord({
          id: predictionId,
          agent: session.agent,
          sessionId: session.sessionId,
          projectKey: session.projectKey,
          turnId: session.turnId,
          baseFingerprint: fingerprintBefore ?? undefined,
          decision: "ABSTAIN",
          suggestion: null,
          suggestionSha256: null,
          kind: null,
          confidence: 0,
          reasoning: fingerprintChanged
            ? "Discarded stale prediction: session fingerprint mutated mid-flight."
            : "Discarded stale prediction: superseded or aborted mid-flight.",
          humanRequiredReason: null,
          safetyGateTriggered: null,
          model: staleParsed.model,
          provider: staleParsed.provider,
          cacheMetrics: effectiveCacheMetrics,
          stale: true,
          deliveryStatus: "stale",
          createdAt,
        });
        this.predictionStore.savePrediction(staleRecord);
        // Only update statusline snapshot if this slot has NOT already been superseded by a newer prediction.
        if (isLatestSlot()) {
          recordStatuslineSnapshot(this.paths, {
            predictionId,
            predictionSequence,
            agent: session.agent,
            sessionId: session.sessionId,
            projectKey: session.projectKey,
            projectRoot: session.projectRoot,
            cwd: session.cwd,
            decision: "ABSTAIN",
            deliveryStatus: "stale",
            suggestion: null,
            kind: null,
            confidence: 0,
            model: staleRecord.model,
            provider: staleRecord.provider,
            cacheMetrics: {
              status: effectiveCacheMetrics.status,
              hitRate: effectiveCacheMetrics.hitRate,
              inputTokens: effectiveCacheMetrics.inputTokens,
              cachedInputTokens: effectiveCacheMetrics.cachedInputTokens,
              cacheCreationInputTokens: effectiveCacheMetrics.cacheCreationInputTokens,
              outputTokens: effectiveCacheMetrics.outputTokens,
              latencyMs: effectiveCacheMetrics.latencyMs,
              prefixConsistent: effectiveCacheMetrics.prefixConsistent,
            },
            clipboard: {
              written: false,
              status: "skipped_disabled",
              reason: "Discarded stale prediction",
            },
            stale: true,
            createdAt,
            updatedAt: createdAt,
          });
        }

        return {
          outcomeStatus: "discarded_stale",
          deliveryStatus: "stale",
          session,
          prediction: staleParsed,
          record: staleRecord,
          queueItem: null,
          clipboardResult: null,
          v2Decision: null,
          stopHookDecision: { mode: "v1_observe" },
          calibrationOutcome,
          cacheMetrics: effectiveCacheMetrics,
          stale: true,
          ...(response.error ? { adapterError: response.error } : {}),
        };
      }

      // 7. Strict output parsing & deterministic safety gate
      const parsed = parseBranchPredictionResponse(responseWithPrefixMetrics, {
        confidenceThreshold: this.config.prediction.confidenceThreshold,
      });

      const effectiveContextWindow = reconcilePostBranchContextWindow(
        mergedContextWindow,
        responseWithPrefixMetrics,
        parsed.model ?? session.model,
      );

      let deliveryStatus: PredictionDeliveryStatus;
      let outcomeStatus: OrchestratorOutcomeStatus;
      let clipboardResult: ClipboardDeliveryResult | null = null;
      let queueItem: SuggestionQueueItem | null = null;
      let v2Decision: V2GateDecision | null = null;
      let stopHookDecision: StopHookDecision = { mode: "v1_observe" };

      if (parsed.decision === "SUGGEST" && parsed.suggestion) {
        let lateSessionMutated = false;

        // 8a. Optional V2 opt-in auto-hook injection check (strictly off by default
        // and disabled for adapters that do not support synchronous V2 continuation inject)
        if (
          options.syncV2 === true &&
          this.config.v2.enabled === true &&
          adapter.capabilities.supportsV2ContinuationInject === true
        ) {
          // Run late-binding pre-commit re-check BEFORE `v2Gate.evaluateInjection(...)`
          // so SQLite V2 state (`admitOnce`, `consecutiveAutoTurns`, `recentSuggestionHashes`,
          // `lastProgressFingerprint`) is NEVER committed when config/disarm/abort/fingerprint
          // invalidates injection.
          let preCommitDenial: { reason: V2GateDecision["reason"]; detail: string } | null = null;
          let effectiveV2Config = this.config;

          if (controller.signal.aborted || !isLatestSlot()) {
            preCommitDenial = {
              reason: "session_mutated",
              detail: "Late-binding V2 pre-commit re-check failed: session slot aborted or superseded.",
            };
          } else if (existsSync(this.paths.configPath)) {
            this.hadDiskConfig = true;
            let shouldReloadDiskConfig = true;
            if (this.inMemoryConfigDiskHash !== null) {
              try {
                const currentDiskHash = sha256(readFileSync(this.paths.configPath, "utf8"));
                if (currentDiskHash === this.inMemoryConfigDiskHash) {
                  shouldReloadDiskConfig = false;
                }
              } catch {
                shouldReloadDiskConfig = true;
              }
            }
            if (shouldReloadDiskConfig) {
              try {
                const freshConfig = loadConfig(this.paths);
                if (
                  freshConfig.v2.configValidationErrors &&
                  freshConfig.v2.configValidationErrors.length > 0
                ) {
                  preCommitDenial = {
                    reason: "config_validation_error",
                    detail: `Late-binding config validation error: ${freshConfig.v2.configValidationErrors.join("; ")}`,
                  };
                } else if (!freshConfig.enabled || !freshConfig.v2.enabled) {
                  preCommitDenial = {
                    reason: "v2_disabled",
                    detail: "Late-binding V2 pre-commit re-check failed: V2 was disabled on disk.",
                  };
                } else {
                  const freshDisarm = this.v2Gate.isDisarmed(
                    {
                      agent: session.agent,
                      sessionId: session.sessionId,
                      projectKey: session.projectKey,
                      projectRoot: session.projectRoot,
                    },
                    freshConfig.v2.disarmedScopes,
                    options.extraDisarmedScopes,
                  );
                  if (freshDisarm.disarmed) {
                    preCommitDenial = {
                      reason: "scope_disarmed",
                      detail: `Late-binding V2 pre-commit re-check failed: scope '${freshDisarm.matchedScope ?? "*"}' was disarmed.`,
                    };
                  } else {
                    effectiveV2Config = freshConfig;
                  }
                }
              } catch (err) {
                preCommitDenial = {
                  reason: "config_validation_error",
                  detail: `Late-binding config reload failed closed: ${err instanceof Error ? err.message : String(err)}`,
                };
              }
            }
          } else if (this.requiresDiskConfigForV2()) {
            preCommitDenial = {
              reason: "v2_disabled",
              detail: "Late-binding V2 pre-commit re-check failed: config.json is missing on disk.",
            };
          }

          if (!preCommitDenial && fingerprintBefore !== null) {
            const commitFingerprint = await adapter
              .snapshotSessionFingerprint(session)
              .catch(() => null);
            if (commitFingerprint !== null && commitFingerprint !== fingerprintBefore) {
              preCommitDenial = {
                reason: "session_mutated",
                detail: "Late-binding V2 pre-commit re-check failed: session fingerprint mutated before injection.",
              };
            }
          }

          if (preCommitDenial) {
            v2Decision = {
              allowed: false,
              reason: preCommitDenial.reason as Exclude<V2GateDecision["reason"], "allowed">,
              detail: preCommitDenial.detail,
              failOpenToHostStop: true,
            };
            if (preCommitDenial.reason === "session_mutated") {
              lateSessionMutated = true;
            }
          } else {
            const metrics = this.predictionStore.computeEvaluationMetrics();
            const turnId = session.turnId ?? fingerprintBefore ?? predictionId;
            const turnStateHash = !objectiveProjectState?.isGitRepo
              ? computeTurnStateHash({
                  visibleTurns,
                  lastAssistantMessage: options.lastAssistantMessage,
                  cwd: session.cwd,
                  includeWorkspaceStat: true,
                })
              : null;
            const derivedToolOutcomes = extractToolOutcomesFromVisibleTurns(sameProjectVisibleTurns);
            const combinedToolOutcomes: ToolOutcomeSummary[] = [
              ...(options.toolOutcomes ?? []),
              ...derivedToolOutcomes,
            ];
            v2Decision = this.v2Gate.evaluateInjection({
              config: effectiveV2Config,
              agent: session.agent,
              sessionId: session.sessionId,
              projectKey: session.projectKey,
              projectRoot: session.projectRoot,
              turnId,
              predictionId,
              prediction: parsed,
              evaluationMetrics: metrics,
              v1ReliabilityOverride:
                options.v1ReliabilityOverride ?? effectiveV2Config.v2.v1ReliabilityOverride,
              extraDisarmedScopes: options.extraDisarmedScopes,
              sessionMutated: false,
              stopHookActive: options.stopHookActive,
              hasBackgroundWork: options.hasBackgroundWork,
              isSubagent: options.isSubagent,
              hasPendingQuestion: options.hasPendingQuestion,
              contextWindow: effectiveContextWindow,
              objectiveProjectState,
              turnStateHash: turnStateHash ?? undefined,
              visibleTurns: sameProjectVisibleTurns,
              lastAssistantMessage: options.lastAssistantMessage,
              pendingDialog: options.pendingDialog,
              ...(combinedToolOutcomes.length > 0 ? { toolOutcomes: combinedToolOutcomes } : {}),
            });
          }
        }

        if (lateSessionMutated) {
          // Do NOT fall through to deliver a stale suggestion to clipboard or queue.
          deliveryStatus = "stale";
          outcomeStatus = "discarded_stale";
          stopHookDecision = { mode: "v1_observe" };
        } else if (v2Decision?.allowed) {
          this.historyStore.recordGeneratedDigest(v2Decision.payload.text, "v2_injected", {
            predictionId,
            agent: session.agent,
            projectKey: session.projectKey,
            sessionId: session.sessionId,
            turnId: v2Decision.payload.metadata.turnId,
          });
          deliveryStatus = "v2_injected";
          outcomeStatus = "v2_injected";
          stopHookDecision = {
            mode: "v2_inject",
            prompt: v2Decision.payload.text,
          };
        } else if (v2Decision && !v2Decision.allowed && v2Decision.pausedForHuman) {
          // Uncertainty-triggered HUMAN_REQUIRED pause: do NOT auto-continue or blindly deliver.
          deliveryStatus = "human_required";
          outcomeStatus = "human_required";
          stopHookDecision = { mode: "v1_observe" };
        } else {
          // 8b. V1 delivery: write ONLY sanitized/redacted suggestion text to clipboard + enqueue locally
          const safeClipboardSuggestion = redactSecrets(parsed.suggestion);
          if (!options.skipClipboard) {
            clipboardResult = await this.clipboard.writeSuggestion({
              text: safeClipboardSuggestion,
              predictionId,
              predictionTimestampMs: startedMs,
              predictionSequence,
              stateBefore: clipboardStateBefore,
              sessionMutated: false,
            });
          }

          const wroteClipboard = clipboardResult?.status === "written";
          deliveryStatus = wroteClipboard ? "clipboard" : "queue_only";
          outcomeStatus = wroteClipboard ? "delivered_clipboard" : "queued_only";

          queueItem = sanitizeQueueItem({
            id: randomUUID(),
            predictionId,
            agent: session.agent,
            sessionId: session.sessionId,
            projectKey: session.projectKey,
            projectRoot: session.projectRoot,
            text: parsed.suggestion,
            alternates: parsed.alternates,
            kind: parsed.kind ?? "continue",
            confidence: parsed.confidence,
            reasoning: parsed.reasoning,
            cacheStatus: parsed.cacheMetrics.status,
            clipboardStatus: clipboardResult?.clipboardStatus ?? "skipped_disabled",
            consumed: false,
            predictionSequence,
            createdAt,
          });
          this.predictionStore.enqueueSuggestion(queueItem);

          try {
            writeLatestSuggestionMonotonic(this.paths.latestSuggestionPath, queueItem);
          } catch {
            // Non-fatal: SQLite queue remains authoritative.
          }
        }
      } else if (parsed.decision === "HUMAN_REQUIRED") {
        // Persist sticky V2 human_pause on ALL HUMAN_REQUIRED paths (model-emitted or safety-gate)
        // whenever V2 is enabled, so subsequent turns cannot bypass the pause until human input or `tab v2 resume`.
        if (this.config.v2.enabled === true) {
          const turnId = session.turnId ?? fingerprintBefore ?? predictionId;
          if (
            options.syncV2 === true &&
            adapter.capabilities.supportsV2ContinuationInject === true
          ) {
            const metrics = this.predictionStore.computeEvaluationMetrics();
            v2Decision = this.v2Gate.evaluateInjection({
              config: this.config,
              agent: session.agent,
              sessionId: session.sessionId,
              projectKey: session.projectKey,
              projectRoot: session.projectRoot,
              turnId,
              predictionId,
              prediction: parsed,
              evaluationMetrics: metrics,
              v1ReliabilityOverride:
                options.v1ReliabilityOverride ?? this.config.v2.v1ReliabilityOverride,
              extraDisarmedScopes: options.extraDisarmedScopes,
              sessionMutated: false,
              stopHookActive: options.stopHookActive,
              hasBackgroundWork: options.hasBackgroundWork,
              isSubagent: options.isSubagent,
              hasPendingQuestion: options.hasPendingQuestion,
              contextWindow: effectiveContextWindow,
              objectiveProjectState,
              visibleTurns,
              lastAssistantMessage: options.lastAssistantMessage,
              pendingDialog: options.pendingDialog,
            });
          }
          if (!(v2Decision && !v2Decision.allowed && v2Decision.pausedForHuman)) {
            this.v2Gate.activateHumanRequiredPause(slotKey, {
              agent: session.agent,
              sessionId: session.sessionId,
              projectKey: session.projectKey,
              turnId,
              reason: redactSecrets(
                parsed.humanRequiredReason ??
                  "Prediction requires human confirmation (HUMAN_REQUIRED).",
              ),
              triggers: [
                parsed.safetyGateTriggered
                  ? `safety_gate:${parsed.safetyGateTriggered}`
                  : "model_human_required",
              ],
              evidence: parsed.reasoning?.trim() ? [redactSecrets(parsed.reasoning.trim())] : [],
              pausedAt: createdAt,
            });
          }
        }
        deliveryStatus = "human_required";
        outcomeStatus = "human_required";
      } else {
        deliveryStatus = "abstained";
        outcomeStatus = "abstained";
      }

      // 9. Persist PredictionRecord + honest CacheMetrics
      const v2PausedHumanReason =
        v2Decision && !v2Decision.allowed && v2Decision.pausedForHuman ? v2Decision.detail : null;
      const effectiveDecision = v2PausedHumanReason ? "HUMAN_REQUIRED" : parsed.decision;
      const effectiveHumanRequiredReason =
        v2PausedHumanReason ?? parsed.humanRequiredReason ?? null;
      const effectivePrediction: ParsedPrediction = v2PausedHumanReason
        ? {
            ...parsed,
            decision: "HUMAN_REQUIRED",
            suggestion: null,
            alternates: undefined,
            kind: null,
            humanRequiredReason: effectiveHumanRequiredReason,
          }
        : parsed;
      const normalizedSug =
        effectiveDecision === "SUGGEST" && parsed.suggestion
          ? redactSecrets(sanitizeSingleLine(parsed.suggestion, 1000))
          : null;
      const record: PredictionRecord = sanitizePredictionRecord({
        id: predictionId,
        agent: session.agent,
        sessionId: session.sessionId,
        projectKey: session.projectKey,
        turnId: session.turnId,
        baseFingerprint: fingerprintBefore ?? undefined,
        decision: effectiveDecision,
        suggestion: normalizedSug,
        suggestionSha256: normalizedSug ? sha256(normalizedSug) : null,
        alternates: effectiveDecision === "SUGGEST" ? parsed.alternates : undefined,
        kind: effectiveDecision === "SUGGEST" ? parsed.kind : null,
        confidence: parsed.confidence,
        reasoning: parsed.reasoning,
        category: parsed.category,
        humanRequiredReason: effectiveHumanRequiredReason,
        safetyGateTriggered: parsed.safetyGateTriggered ?? null,
        model: parsed.model,
        provider: parsed.provider,
        cacheMetrics: parsed.cacheMetrics,
        stale: deliveryStatus === "stale",
        deliveryStatus,
        createdAt,
      });
      this.predictionStore.savePrediction(record);

      const clipboardWritten = clipboardResult?.status === "written";
      const statusSnapshot: StatuslinePredictionSnapshot = {
        predictionId: record.id,
        predictionSequence,
        agent: session.agent,
        sessionId: session.sessionId,
        projectKey: session.projectKey,
        projectRoot: session.projectRoot,
        cwd: session.cwd,
        decision: record.decision,
        deliveryStatus: record.deliveryStatus,
        suggestion: record.suggestion,
        kind: record.kind,
        confidence: record.confidence,
        model: record.model,
        provider: record.provider,
        cacheMetrics: {
          status: record.cacheMetrics.status,
          hitRate: record.cacheMetrics.hitRate,
          inputTokens: record.cacheMetrics.inputTokens,
          cachedInputTokens: record.cacheMetrics.cachedInputTokens,
          cacheCreationInputTokens: record.cacheMetrics.cacheCreationInputTokens,
          outputTokens: record.cacheMetrics.outputTokens,
          latencyMs: record.cacheMetrics.latencyMs,
          prefixConsistent: record.cacheMetrics.prefixConsistent,
        },
        clipboard: {
          written: clipboardWritten,
          status: clipboardResult?.clipboardStatus ?? "skipped_disabled",
          ...(clipboardResult?.status ? { managerStatus: clipboardResult.status } : {}),
          ...(clipboardResult?.backend ? { backend: clipboardResult.backend } : {}),
          ...(clipboardResult?.ownershipToken !== undefined ||
          clipboardResult?.changeTokenAfter !== undefined
            ? { token: clipboardResult.ownershipToken ?? clipboardResult.changeTokenAfter ?? null }
            : {}),
          ...(clipboardResult?.ownerPid !== undefined ? { ownerPid: clipboardResult.ownerPid } : {}),
          ...(clipboardResult?.reason ? { reason: redactSecrets(clipboardResult.reason) } : {}),
          ...(clipboardWritten ? { writtenAt: createdAt } : {}),
        },
        stale: record.stale,
        createdAt: record.createdAt,
        updatedAt: createdAt,
      };
      recordStatuslineSnapshot(this.paths, statusSnapshot);

      return {
        outcomeStatus,
        deliveryStatus,
        session,
        prediction: effectivePrediction,
        record,
        queueItem,
        clipboardResult,
        v2Decision,
        stopHookDecision,
        calibrationOutcome,
        cacheMetrics: parsed.cacheMetrics,
        stale: deliveryStatus === "stale",
        ...(response.error ? { adapterError: response.error } : {}),
      };
    } finally {
      options.signal?.removeEventListener("abort", onExternalAbort);
      const current = this.activeSlots.get(slotKey);
      if (current && current.generation === generation) {
        this.activeSlots.delete(slotKey);
      }
      try {
        this.predictionStore.releaseSessionLease(
          sessionInput.agent,
          sessionInput.sessionId,
          sessionLease.leaseToken,
        );
      } catch {
        // Best-effort lease release on shutdown
      }
    }
  }

  getPaths(): TabPaths {
    return this.paths;
  }

  /**
   * Roll back uncommitted `v2_injected` persistence (`generated_digests`,
   * `predictions.delivery_status`, and `v2Gate` turn admission / circuit state)
   * when a host commit boundary cancels injection after `handleStopEvent` returned.
   */
  rollbackUncommittedV2Injection(
    result: OrchestratorRunResult,
    reason = "cancelled_at_host_commit_boundary",
  ): void {
    if (result.deliveryStatus !== "v2_injected" || !result.session) {
      return;
    }

    const predictionId = result.record?.id;
    const isMutated = reason === "session_mutated" || reason === "host_not_idle";
    const nextDeliveryStatus: PredictionDeliveryStatus = isMutated ? "stale" : "abstained";

    this.db.transaction(() => {
      if (predictionId) {
        this.historyStore.deleteGeneratedDigestByPredictionId(predictionId, "v2_injected");
        this.predictionStore.updatePredictionDeliveryStatus(predictionId, nextDeliveryStatus, {
          stale: isMutated,
          reasoning: `Rolled back uncommitted v2_injected turn (${reason}).`,
        });
      }

      if (result.v2Decision?.allowed) {
        const sessionKey = buildSessionGateKey(result.session!.agent, result.session!.sessionId);
        this.v2Gate.rollbackUncommittedAdmission({
          sessionKey,
          turnId: result.v2Decision.payload.metadata.turnId,
          suggestionText: result.v2Decision.payload.text,
          previousProgressFingerprint: result.v2Decision.previousProgressFingerprint,
        });
      }
    });

    result.deliveryStatus = nextDeliveryStatus;
    result.outcomeStatus = isMutated ? "discarded_stale" : "abstained";
    result.stale = isMutated;
    result.stopHookDecision = { mode: "v1_observe" };
    if (result.record) {
      result.record.deliveryStatus = nextDeliveryStatus;
      result.record.stale = isMutated;

      // Update/revert the persisted statusline snapshot so canceled continuations
      // never remain displayed as `v2_injected` / "auto-sent".
      try {
        const updatedAt = this.now().toISOString();
        const rollbackSequence = this.predictionStore.nextPredictionSequence();
        recordStatuslineSnapshot(this.paths, {
          predictionId: result.record.id,
          predictionSequence: rollbackSequence,
          agent: result.session.agent,
          sessionId: result.session.sessionId,
          projectKey: result.session.projectKey,
          projectRoot: result.session.projectRoot,
          cwd: result.session.cwd,
          decision: "ABSTAIN",
          deliveryStatus: nextDeliveryStatus,
          suggestion: null,
          kind: null,
          confidence: result.record.confidence,
          model: result.record.model,
          provider: result.record.provider,
          cacheMetrics: {
            status: result.record.cacheMetrics.status,
            hitRate: result.record.cacheMetrics.hitRate,
            inputTokens: result.record.cacheMetrics.inputTokens,
            cachedInputTokens: result.record.cacheMetrics.cachedInputTokens,
            cacheCreationInputTokens: result.record.cacheMetrics.cacheCreationInputTokens,
            outputTokens: result.record.cacheMetrics.outputTokens,
            latencyMs: result.record.cacheMetrics.latencyMs,
            prefixConsistent: result.record.cacheMetrics.prefixConsistent,
          },
          clipboard: {
            written: false,
            status: "skipped_disabled",
            reason: redactSecrets(`Rolled back uncommitted v2_injected turn (${reason}).`),
          },
          stale: isMutated,
          createdAt: result.record.createdAt,
          updatedAt,
        });
      } catch {
        // Best-effort statusline revert on rollback
      }
    }
  }

  private makeSkippedResult(skipReason: string): OrchestratorRunResult {
    return {
      outcomeStatus: "skipped",
      deliveryStatus: null,
      session: null,
      prediction: null,
      record: null,
      queueItem: null,
      clipboardResult: null,
      v2Decision: null,
      stopHookDecision: { mode: "v1_observe" },
      calibrationOutcome: null,
      cacheMetrics: null,
      stale: false,
      skipReason,
    };
  }
}

export interface CreatePiRuntimeDepsOptions {
  /** Optional callback after each settled Pi prediction completes (useful for UI/tests). */
  onResult?: (result: OrchestratorRunResult, stopEvent: StopEventContext) => void | Promise<void>;
  /** Optional V1 reliability override for V2 testing on Pi `agent_before_settle`. */
  v1ReliabilityOverride?: V1ReliabilityOverride | null;
  /** Whether to record side-branch prediction token usage into Pi via `pi.appendUsage` (default false). */
  recordUsageInPi?: boolean;
}

/**
 * Create the exact `TabPiExtensionDeps` object expected by
 * `tabPiExtension(pi, runtimeDeps)` (`src/adapters/pi/extension.ts`) so Pi
 * executes the full V1/V2 `TabOrchestrator` pipeline in-process.
 */
export function createPiRuntimeDeps(
  orchestrator: TabOrchestrator,
  options: CreatePiRuntimeDepsOptions = {},
): TabPiExtensionDeps {
  const publishPiUiResult = async (
    result: OrchestratorRunResult,
    stopEvent: StopEventContext,
    handle: PiLivePredictionHandle,
  ): Promise<void> => {
    if (!handle.mutationController.signal.aborted) {
      if (result.record) {
        const usableSuggestion =
          !result.stale &&
          result.record.decision === "SUGGEST" &&
          result.record.deliveryStatus !== "human_required" &&
          result.record.suggestion
            ? redactSecrets(result.record.suggestion)
            : null;
        handle.setLatestSuggestion?.(usableSuggestion);
      }

      if (result.record && handle.ctx.ui?.setStatus) {
        const clipboardWritten = result.clipboardResult?.status === "written";
        const piSnapshot: StatuslinePredictionSnapshot = {
          predictionId: result.record.id,
          agent: result.record.agent,
          sessionId: result.record.sessionId,
          projectKey: result.record.projectKey,
          decision: result.record.decision,
          deliveryStatus: result.record.deliveryStatus,
          suggestion: result.record.suggestion ? redactSecrets(result.record.suggestion) : null,
          kind: result.record.kind,
          confidence: result.record.confidence,
          model: result.record.model,
          provider: result.record.provider,
          cacheMetrics: {
            status: result.record.cacheMetrics.status,
            hitRate: result.record.cacheMetrics.hitRate,
            inputTokens: result.record.cacheMetrics.inputTokens,
            cachedInputTokens: result.record.cacheMetrics.cachedInputTokens,
            cacheCreationInputTokens: result.record.cacheMetrics.cacheCreationInputTokens,
            outputTokens: result.record.cacheMetrics.outputTokens,
            latencyMs: result.record.cacheMetrics.latencyMs,
            prefixConsistent: result.record.cacheMetrics.prefixConsistent,
          },
          clipboard: {
            written: clipboardWritten,
            status: result.clipboardResult?.clipboardStatus ?? "skipped_disabled",
            ...(result.clipboardResult?.status ? { managerStatus: result.clipboardResult.status } : {}),
            ...(result.clipboardResult?.backend ? { backend: result.clipboardResult.backend } : {}),
            ...(result.clipboardResult?.reason
              ? { reason: redactSecrets(result.clipboardResult.reason) }
              : {}),
            ...(clipboardWritten ? { writtenAt: result.record.createdAt } : {}),
          },
          stale: result.stale,
          createdAt: result.record.createdAt,
          updatedAt: result.record.createdAt,
        };
        const statuslineState = readStatuslineStateFile(orchestrator.getPaths().statuslineStatePath);
        const activeClipboard = statuslineState?.activeClipboard ?? null;
        const clipboardOwnershipLive =
          clipboardWritten &&
          activeClipboard !== null &&
          activeClipboard.predictionId === piSnapshot.predictionId;
        handle.ctx.ui.setStatus(
          "tab-intent",
          formatPiStatusline(piSnapshot, {
            activeClipboard,
            clipboardOwnershipLive,
          }),
        );
      }
    }

    if (options.onResult) {
      await options.onResult(result, stopEvent);
    }
  };

  return {
    get timeoutMs() {
      return orchestrator.getConfig().prediction.timeoutMs;
    },
    recordUsageInPi: options.recordUsageInPi ?? false,

    async onSettled(stopEvent: StopEventContext, handle: PiLivePredictionHandle): Promise<void> {
      const result = await orchestrator.handleStopEvent(stopEvent, {
        runtimeHandle: handle,
        signal: handle.mutationController.signal,
      });

      await publishPiUiResult(result, stopEvent, handle);
    },

    async v2Gate(
      event: PiAgentBeforeSettleEvent,
      ctx: PiExtensionContext,
      handle: PiLivePredictionHandle,
    ) {
      if (!orchestrator.getConfig().v2.enabled) {
        return { approved: false, reason: "v2_disabled" };
      }
      if (event.outcome !== "completed" || !ctx.model) {
        return { approved: false, reason: "not_completed" };
      }

      const cwd = ctx.cwd || ctx.sessionManager.getCwd();
      const identity = deriveProjectIdentity(cwd);
      const contextWindow = extractPiContextWindow(ctx.model, handle.lastAssistantMessage);
      let effectiveMessages = handle.capturedContextMessages;
      if (effectiveMessages === null || effectiveMessages.length === 0) {
        try {
          effectiveMessages = ctx.sessionManager.buildSessionProjection().messages;
        } catch {
          effectiveMessages = handle.capturedContextMessages;
        }
      }
      const latestUserMessage = extractLatestRealUserMessage(effectiveMessages);
      const toolOutcomes = extractPiToolOutcomes(effectiveMessages);
      const stopEvent: StopEventContext = {
        agent: "pi",
        sessionId: ctx.sessionManager.getSessionId(),
        cwd: identity.cwd,
        turnId: handle.baseLeafId ?? undefined,
        transcriptPath: ctx.sessionManager.getSessionFile(),
        model: ctx.model.id,
        provider: ctx.model.provider,
        effort: ctx.thinkingLevel,
        lastAssistantMessage: handle.lastAssistantMessage
          ? extractPiAssistantText(handle.lastAssistantMessage) || null
          : null,
        lastUserInput: latestUserMessage?.text ?? null,
        lastUserMessageId: latestUserMessage?.sourceMessageId ?? null,
        ...(latestUserMessage ? { lastUserMessageIndex: latestUserMessage.messageIndex } : {}),
        ...(toolOutcomes.length > 0 ? { toolOutcomes } : {}),
        stopHookActive: false,
        isSubagent: false,
        hasBackgroundWork: false,
        terminationReason: event.outcome,
        ...(contextWindow ? { contextWindow } : {}),
        sessionFingerprint: handle.baseLeafId ?? undefined,
        receivedAt: new Date().toISOString(),
      };

      const result = await orchestrator.handleStopEvent(stopEvent, {
        syncV2: true,
        runtimeHandle: handle,
        signal: handle.mutationController.signal,
        v1ReliabilityOverride: options.v1ReliabilityOverride,
      });

      if (result.v2Decision?.allowed) {
        // Late-binding re-check immediately before returning approval to Pi `agent_before_settle`.
        const cancelPiV2 = (reason: string) => {
          orchestrator.rollbackUncommittedV2Injection(result, reason);
          void publishPiUiResult(result, stopEvent, handle).catch(() => {});
          return { approved: false, reason, evaluated: true } as const;
        };
        if (handle.mutationController.signal.aborted) {
          return cancelPiV2("session_mutated");
        }
        const currentLeafId = ctx.sessionManager.getLeafId();
        if (handle.baseLeafId !== null && currentLeafId !== handle.baseLeafId) {
          return cancelPiV2("session_mutated");
        }
        if (existsSync(orchestrator.paths.configPath)) {
          try {
            const freshCfg = loadConfig(orchestrator.paths);
            if (!freshCfg.enabled || !freshCfg.v2.enabled) {
              return cancelPiV2("v2_disabled");
            }
            const freshDisarm = orchestrator.v2Gate.isDisarmed(
              {
                agent: "pi",
                sessionId: stopEvent.sessionId,
                projectKey: identity.projectKey,
                projectRoot: identity.projectRoot,
              },
              freshCfg.v2.disarmedScopes,
            );
            if (freshDisarm.disarmed) {
              return cancelPiV2("scope_disarmed");
            }
          } catch {
            return cancelPiV2("config_validation_error");
          }
        } else if (orchestrator.requiresDiskConfigForV2()) {
          return cancelPiV2("v2_disabled");
        }
        return {
          approved: true,
          prompt: result.v2Decision.payload.text,
          evaluated: true,
          rollback: (reason?: string) => {
            orchestrator.rollbackUncommittedV2Injection(
              result,
              reason ?? "cancelled_at_pi_commit_boundary",
            );
            void publishPiUiResult(result, stopEvent, handle).catch(() => {});
          },
        };
      }

      await publishPiUiResult(result, stopEvent, handle);

      return {
        approved: false,
        reason: result.v2Decision?.reason ?? result.skipReason ?? "v2_denied",
        evaluated: true,
      };
    },

    onSessionShutdown(ctx: PiExtensionContext): void {
      try {
        const sessionId = ctx.sessionManager.getSessionId();
        if (sessionId) {
          orchestrator.calibrator.recordUnobservedPending("pi", sessionId);
        }
      } catch {
        // Best-effort unobserved flush on Pi shutdown
      }
    },
  };
}

export interface DefaultPiRuntimeBootstrap {
  deps: TabPiExtensionDeps;
  orchestrator: TabOrchestrator;
  close(): void;
}

/**
 * Lazily bootstrap a default local `TabOrchestrator` + `TabPiExtensionDeps`
 * when a real Pi host loads `tab-intent/pi-extension` with zero arguments.
 */
export async function bootstrapDefaultPiRuntime(
  options: CreatePiRuntimeDepsOptions & { env?: NodeJS.ProcessEnv } = {},
): Promise<DefaultPiRuntimeBootstrap> {
  const env = options.env ?? process.env;
  const [{ ensureTabHome, loadConfig }, { openTabDatabase }, { createDefaultAdapterRegistry }] =
    await Promise.all([
      import("../core/index.ts"),
      import("../storage/index.ts"),
      import("../adapters/registry.ts"),
    ]);

  const paths = resolveTabPaths(undefined, env);
  ensureTabHome(paths);
  const config = loadConfig(paths);
  const db = openTabDatabase(paths.dbPath);
  const registry = createDefaultAdapterRegistry({ env, config });
  const orchestrator = new TabOrchestrator({
    registry,
    db,
    config,
    paths,
    env,
  });
  orchestrator.soulStore.ensureInitialized();

  const deps = createPiRuntimeDeps(orchestrator, options);
  return {
    deps,
    orchestrator,
    close: () => {
      try {
        db.close();
      } catch {
        // Best-effort cleanup on Pi session_shutdown
      }
    },
  };
}
