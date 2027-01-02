/**
 * V2 Opt-In Auto-Hook Injection Governance & Circuit Breakers (Section 10 / 11).
 *
 * V2 auto-continuation is STRICTLY disabled by default (`config.v2.enabled === false`).
 * When explicitly enabled, every candidate injection must pass ALL safeguards:
 * 1. Explicit opt-in (`v2.enabled === true`) + optional agent/project allowlists
 * 2. V1 reliability calibration gate (`minV1CalibrationSamples` & `minV1AdoptionRate`)
 *    unless explicitly overridden via documented acknowledgment flag
 * 3. Human input / abort / host-idle precedence (`humanInputPending`, `aborted`,
 *    `sessionMutated`, `stopHookActive`, `hasBackgroundWork`, `isSubagent`, `hasPendingQuestion`)
 * 4. Durable hierarchical scoped disarm (`*`, `project:<key>`, `session:<id>`,
 *    canonical `projectRoot`, and `workKeys`; narrowest matching scope wins)
 * 5. Decision & safety gate: ONLY `SUGGEST` allowed (never `ABSTAIN` or `HUMAN_REQUIRED`),
 *    re-runs `checkGatedActions(suggestion)`, verifies `kind` is reversible/within-scope
 * 6. Context budget floor (`remainingRatio < minContextRemainingRatio` -> pauses)
 * 7. Max consecutive auto turns cap (default 3; reset ONLY on real human input)
 * 8. Duplicate-suggestion & no-progress/stagnation circuit breaker
 * 9. Exactly-once `admitOnce(turnId)` deduplication
 * 10. Fail-open on internal error (denies auto-injection so host stops normally)
 * 11. Provenance tagging (`provenance: "ai_auto_injected"` + SHA-256 digest)
 *     so V2 injected text is ALWAYS excluded from preference distillation.
 */

import { resolve, sep } from "node:path";
import {
  DEFAULT_PREDICTION_CONFIG,
  DEFAULT_V2_GOVERNANCE_CONFIG,
  checkGatedActions,
  containsSecret,
  sanitizeSingleLine,
  sha256,
  type AgentId,
  type DisarmedScope,
  type EvaluationMetrics,
  type ObjectiveProjectState,
  type PredictionResult,
  type SuggestionKind,
  type TabConfig,
  type V2GovernanceConfig,
  type VisibleTurn,
} from "../core/index.ts";
import {
  evaluateTurnUncertainty,
  type ToolOutcomeSummary,
  type UncertaintyTrigger,
} from "./uncertainty.ts";

export const DEFAULT_AUTO_INJECTABLE_KINDS: ReadonlyArray<SuggestionKind> = Object.freeze([
  "continue",
  "verify",
]);

export type V2DenialReason =
  | "v2_disabled"
  | "config_validation_error"
  | "agent_not_allowed"
  | "project_not_allowed"
  | "v1_calibration_insufficient"
  | "v1_adoption_rate_too_low"
  | "scope_disarmed"
  | "human_input_precedence"
  | "aborted"
  | "session_mutated"
  | "stop_hook_active"
  | "host_not_idle"
  | "pending_question"
  | "decision_not_suggest"
  | "decision_human_required"
  | "empty_suggestion"
  | "low_confidence"
  | "safety_gate_triggered"
  | "secret_detected"
  | "kind_not_auto_injectable"
  | "context_budget_unknown"
  | "context_budget_low"
  | "max_consecutive_auto_turns"
  | "duplicate_suggestion_circuit_breaker"
  | "no_progress_circuit_breaker"
  | "progress_unknown_fail_closed"
  | "duplicate_turn_admission"
  | "human_required_uncertainty_pause"
  | "human_required_paused"
  | "gate_error_fail_open";

export type ProgressEvaluationState = "progressed" | "stalled" | "unknown";

export interface HumanRequiredPauseRecord {
  agent: AgentId;
  sessionId: string;
  projectKey: string;
  turnId: string;
  reason: string;
  triggers: string[];
  evidence: string[];
  pausedAt: string;
}

export interface DisarmTarget {
  agent: AgentId;
  sessionId: string;
  projectKey: string;
  projectRoot?: string;
}

export interface DisarmCheckResult {
  disarmed: boolean;
  matchedScope?: string;
  reason?: string;
}

export interface V1ReliabilityOverride {
  acknowledged: true;
  /** Non-empty documented explanation for bypassing V1 calibration readiness. */
  reason: string;
}

export interface AutoInjectedMetadata {
  source: "tab_v2_auto_inject";
  provenance: "ai_auto_injected";
  /** SHA-256 hex digest of normalized injected prompt text (feed into `generated_digests`). */
  sha256: string;
  agent: AgentId;
  sessionId: string;
  projectKey: string;
  turnId: string;
  predictionId?: string;
  consecutiveAutoTurnNumber: number;
  injectedAt: string;
}

export interface AutoInjectedPayload {
  /** Sanitized single-line prompt text to inject into the host Stop/settle hook. */
  text: string;
  /** Always `"ai_auto_injected"` so SOUL.md preference distillation strictly excludes it. */
  provenance: "ai_auto_injected";
  /** SHA-256 hex digest of normalized injected text. */
  sha256: string;
  metadata: AutoInjectedMetadata;
}

export interface V2GateAllowedDecision {
  allowed: true;
  reason: "allowed";
  payload: AutoInjectedPayload;
  consecutiveAutoTurns: number;
  /** Progress fingerprint prior to this admission (used to restore state on rollback). */
  previousProgressFingerprint?: string | null;
  failOpenToHostStop: false;
}

export interface V2GateDeniedDecision {
  allowed: false;
  reason: V2DenialReason;
  detail: string;
  /** True when the host agent should stop/settle normally without auto-continuing. */
  failOpenToHostStop: true;
  /** Explicit `"HUMAN_REQUIRED"` signal when uncertainty/ambiguity or human pause triggered. */
  decision?: "HUMAN_REQUIRED";
  /** True when this session is paused awaiting human intervention/resume. */
  pausedForHuman?: boolean;
  /** Specific uncertainty triggers that caused a HUMAN_REQUIRED pause. */
  uncertaintyTriggers?: UncertaintyTrigger[];
  /** Grounded evidence lines explaining why human intervention is required. */
  evidence?: string[];
  /** Persisted pause record when `pausedForHuman === true`. */
  pauseRecord?: HumanRequiredPauseRecord;
  matchedDisarmScope?: string;
  safetyGateTriggered?: string | null;
}

export type V2GateDecision = V2GateAllowedDecision | V2GateDeniedDecision;

export interface V2InjectionRequest {
  config: Pick<TabConfig, "v2"> & { prediction?: Partial<TabConfig["prediction"]> };
  agent: AgentId;
  sessionId: string;
  projectKey: string;
  projectRoot?: string;
  /** Unique identifier of the settled turn (used for `admitOnce` deduplication). */
  turnId: string;
  predictionId?: string;
  prediction: PredictionResult;
  /** V1 passive evaluation metrics used to verify reliability before allowing V2. */
  evaluationMetrics?: EvaluationMetrics | null;
  /** Explicit documented override to bypass V1 calibration readiness check. */
  v1ReliabilityOverride?: V1ReliabilityOverride | null;
  /** Additional runtime disarm scopes for in-memory evaluation or tests. */
  extraDisarmedScopes?: readonly DisarmedScope[];
  /** Host runtime precedence signals. */
  humanInputPending?: boolean;
  aborted?: boolean;
  sessionMutated?: boolean;
  stopHookActive?: boolean;
  hasBackgroundWork?: boolean;
  isSubagent?: boolean;
  hasPendingQuestion?: boolean;
  /** Context remaining ratio in [0, 1], OR supply `contextWindow` to compute it. */
  contextRemainingRatio?: number;
  contextWindow?: {
    usedTokens?: number;
    maxTokens?: number;
  };
  /** Optional deterministic progress/stagnation inputs for no-progress circuit breaker. */
  repoStateHash?: string;
  turnStateHash?: string;
  objectiveProjectState?: ObjectiveProjectState | null;
  /** Override allowed reversible kinds (default `["continue", "verify"]`). */
  allowedKinds?: readonly SuggestionKind[];
  /** Prior-turn visible dialogue turns for uncertainty / missing completion evidence evaluation. */
  visibleTurns?: readonly VisibleTurn[];
  /** Latest assistant response text for uncertainty evaluation. */
  lastAssistantMessage?: string | null;
  /** Pending host dialog/question text. */
  pendingDialog?: string | null;
  /** Optional structured tool outcomes from the prior turn. */
  toolOutcomes?: readonly ToolOutcomeSummary[];
  /** Minimum prediction confidence required for V2 auto-continuation without HUMAN_REQUIRED pause (default 0.72). */
  minV2Confidence?: number;
}

export interface PersistedSessionCircuitState {
  consecutiveAutoTurns: number;
  recentSuggestionHashes: string[];
  lastProgressFingerprint: string | null;
}

/**
 * Optional persistence hook wiring `V2GovernanceGate` directly to SQLite
 * `admitted_turns` and `v2_state` tables.
 */
export interface V2StatePersistence {
  admitTurnOnce?(sessionKey: string, turnId: string): boolean;
  unadmitTurn?(sessionKey: string, turnId: string): boolean;
  hasAdmittedTurn?(sessionKey: string, turnId: string): boolean;
  getConsecutiveAutoTurns?(sessionKey: string): number;
  setConsecutiveAutoTurns?(sessionKey: string, count: number): void;
  getSessionCircuitState?(sessionKey: string): PersistedSessionCircuitState;
  setSessionCircuitState?(sessionKey: string, state: PersistedSessionCircuitState): void;
  getHumanRequiredPause?(sessionKey: string): HumanRequiredPauseRecord | null;
  setHumanRequiredPause?(sessionKey: string, record: HumanRequiredPauseRecord): void;
  clearHumanRequiredPause?(sessionKey: string): boolean;
  loadDisarmedScopes?(): DisarmedScope[];
  runInTransaction?<T>(fn: () => T): T;
}

export interface V2GovernanceGateOptions {
  persistence?: V2StatePersistence;
  now?: () => Date;
}

interface SessionCircuitState {
  consecutiveAutoTurns: number;
  recentSuggestionHashes: Set<string>;
  lastProgressFingerprint: string | null;
}

/** Build the canonical BezHarness-style workKey (`agent\0projectRoot\0sessionId`). */
export function buildWorkKey(
  agent: AgentId,
  projectRoot: string,
  sessionId: string,
): string {
  return `${agent}\0${resolve(projectRoot)}\0${sessionId}`;
}

/** Build the canonical per-session map key used inside `V2GovernanceGate`. */
export function buildSessionGateKey(agent: AgentId, sessionId: string): string {
  return `${agent}:${sessionId}`;
}

/**
 * Compute a deterministic progress fingerprint from repo state (including redacted
 * worktree diff/untracked content digest) and/or turn/workspace state hash for
 * tri-state progress / stagnation circuit breaking.
 */
export function computeProgressFingerprint(params: {
  repoStateHash?: string;
  turnStateHash?: string;
  objectiveProjectState?: ObjectiveProjectState | null;
}): string | null {
  const parts: string[] = [];

  if (params.repoStateHash) {
    parts.push(`repo:${params.repoStateHash}`);
  } else if (params.objectiveProjectState && params.objectiveProjectState.isGitRepo) {
    const st = params.objectiveProjectState;
    parts.push(
      `git:${st.branch ?? ""}:${st.headCommitHash ?? ""}:${st.stagedCount}:${st.unstagedCount}:${st.untrackedCount}:${st.stagedFiles.join(",")}:${st.unstagedFiles.join(",")}:${st.untrackedFiles.join(",")}:${st.worktreeContentHash ?? ""}`,
    );
  }

  if (params.turnStateHash) {
    parts.push(`turn:${params.turnStateHash}`);
  }

  if (parts.length === 0) return null;
  return sha256(parts.join("|"));
}

/**
 * Tri-state progress evaluation:
 * - `"unknown"`: neither git state nor non-git turn/workspace digest is available (fail closed for V2)
 * - `"stalled"`: fingerprint matches the previous auto-injected turn's fingerprint
 * - `"progressed"`: first baseline fingerprint or fingerprint changed since previous turn
 */
export function evaluateProgressState(
  currentFingerprint: string | null,
  lastFingerprint: string | null,
): ProgressEvaluationState {
  if (currentFingerprint === null) return "unknown";
  if (lastFingerprint !== null && currentFingerprint === lastFingerprint) return "stalled";
  return "progressed";
}

export function isPathInsideOrEqual(childPath: string, parentPath: string): boolean {
  const normChild = resolve(childPath);
  const normParent = resolve(parentPath);
  if (normChild === normParent) return true;
  const prefix = normParent.endsWith(sep) ? normParent : `${normParent}${sep}`;
  return normChild.startsWith(prefix);
}

function extractScopeProjectPath(rawScope: string): string | null {
  const trimmed = rawScope.trim();
  const candidatePath = trimmed.startsWith("project:")
    ? trimmed.slice("project:".length).trim()
    : trimmed;
  if (
    candidatePath &&
    candidatePath !== "*" &&
    !candidatePath.startsWith("session:") &&
    (candidatePath.startsWith("/") || /^[A-Za-z]:[\\/]/.test(candidatePath))
  ) {
    return candidatePath;
  }
  return null;
}

/**
 * Determine whether `broaderScope` hierarchically covers `targetScope` under the
 * same rules used by `evaluateDisarmScopes()`:
 * - `"*"` covers every scope
 * - exact trimmed match
 * - parent project path (`project:<parentPath>` or `<parentPath>`) covering a
 *   child project path (`project:<childPath>` or `<childPath>`)
 * - agent-agnostic `session:<id>` covering agent-scoped `session:<agent>:<id>`
 */
export function doesDisarmScopeCoverScope(broaderScope: string, targetScope: string): boolean {
  const broader = broaderScope.trim();
  const target = targetScope.trim();
  if (!broader || !target) return false;
  if (broader === "*" || broader === target) return true;

  // Agent-agnostic `session:<id>` covers `session:<agent>:<id>`
  if (broader.startsWith("session:") && target.startsWith("session:")) {
    const broaderRest = broader.slice("session:".length).trim();
    const targetRest = target.slice("session:".length).trim();
    const colonIdx = targetRest.indexOf(":");
    if (colonIdx > 0 && targetRest.slice(colonIdx + 1) === broaderRest) {
      return true;
    }
    return false;
  }

  // Project path containment (`project:<parentPath>` / `<parentPath>` covering child path)
  const broaderPath = extractScopeProjectPath(broader);
  const targetPath = extractScopeProjectPath(target);
  if (broaderPath && targetPath) {
    return isPathInsideOrEqual(targetPath, broaderPath);
  }

  return false;
}

/**
 * Evaluate hierarchical disarm scopes using narrowest-scope-wins precedence:
 * - Specificity 400+: `session:<id>`, `session:<agent>:<id>`, or matching `workKeys`
 * - Specificity 200+: `project:<projectKey>`, `project:<projectRoot>`, or matching `projectRoot` path (longer path = narrower)
 * - Specificity 100: `"*"` (global kill switch)
 *
 * On identical specificity, later `createdAt` wins; on timestamp tie, `forbidden: true` wins (fail-closed).
 */
export function evaluateDisarmScopes(
  scopes: readonly DisarmedScope[],
  target: DisarmTarget,
): DisarmCheckResult {
  const normalizedProjectRoot = target.projectRoot ? resolve(target.projectRoot) : null;
  const canonicalWorkKey = normalizedProjectRoot
    ? buildWorkKey(target.agent, normalizedProjectRoot, target.sessionId)
    : null;
  const agentSessionKey = `${target.agent}:${target.sessionId}`;

  let best: { specificity: number; createdAt: string; entry: DisarmedScope; label: string } | null =
    null;

  const consider = (specificity: number, entry: DisarmedScope, label: string): void => {
    if (!best) {
      best = { specificity, createdAt: entry.createdAt, entry, label };
      return;
    }
    if (specificity > best.specificity) {
      best = { specificity, createdAt: entry.createdAt, entry, label };
      return;
    }
    if (specificity === best.specificity) {
      if (entry.createdAt > best.createdAt) {
        best = { specificity, createdAt: entry.createdAt, entry, label };
      } else if (entry.createdAt === best.createdAt && entry.forbidden && !best.entry.forbidden) {
        best = { specificity, createdAt: entry.createdAt, entry, label };
      }
    }
  };

  for (const entry of scopes) {
    const scope = entry.scope.trim();

    // Fine-grained workKeys match (narrowest)
    if (entry.workKeys && entry.workKeys.length > 0) {
      for (const wk of entry.workKeys) {
        if (
          (canonicalWorkKey && wk === canonicalWorkKey) ||
          wk === agentSessionKey ||
          wk === `session:${target.sessionId}` ||
          wk === `session:${agentSessionKey}`
        ) {
          consider(500, entry, wk);
        }
      }
      // If an entry specifies `workKeys`, it scopes ONLY to those workKeys.
      continue;
    }

    // Session scope (`session:<id>` or `session:<agent>:<id>`)
    if (
      scope === `session:${target.sessionId}` ||
      scope === `session:${agentSessionKey}`
    ) {
      consider(450, entry, scope);
      continue;
    }

    // Project key scope (`project:<projectKey>`)
    if (scope === `project:${target.projectKey}`) {
      consider(300, entry, scope);
      continue;
    }

    // Project path scope (`project:<path>` or bare absolute/canonical path)
    if (normalizedProjectRoot) {
      const candidatePath = scope.startsWith("project:") ? scope.slice("project:".length).trim() : scope;
      if (
        candidatePath &&
        candidatePath !== "*" &&
        !candidatePath.startsWith("session:") &&
        (candidatePath.startsWith("/") || /^[A-Za-z]:[\\/]/.test(candidatePath))
      ) {
        if (isPathInsideOrEqual(normalizedProjectRoot, candidatePath)) {
          // Longer matched path = narrower project subtree
          const specificity = 200 + Math.min(99, resolve(candidatePath).length);
          consider(specificity, entry, scope);
          continue;
        }
      }
    }

    // Global wildcard scope (`*`)
    if (scope === "*") {
      consider(100, entry, "*");
    }
  }

  if (!best) {
    return { disarmed: false };
  }

  const chosen = best as { specificity: number; createdAt: string; entry: DisarmedScope; label: string };
  if (chosen.entry.forbidden) {
    return {
      disarmed: true,
      matchedScope: chosen.label,
      reason: chosen.entry.reason ?? `Disarmed by scope ${chosen.label}`,
    };
  }

  return {
    disarmed: false,
    matchedScope: chosen.label,
    reason: chosen.entry.reason,
  };
}

/**
 * Wrap a V2 auto-injected prompt string with strict `"ai_auto_injected"`
 * provenance and SHA-256 digest metadata so it is ALWAYS excluded from
 * `SOUL.md` preference distillation and human baseline calibration.
 */
export function createAutoInjectedPayload(params: {
  text: string;
  agent: AgentId;
  sessionId: string;
  projectKey: string;
  turnId: string;
  predictionId?: string;
  consecutiveAutoTurnNumber: number;
  injectedAt?: string;
}): AutoInjectedPayload {
  const normalizedText = sanitizeSingleLine(params.text, 1000);
  const digest = sha256(normalizedText);
  const injectedAt = params.injectedAt ?? new Date().toISOString();

  const metadata: AutoInjectedMetadata = {
    source: "tab_v2_auto_inject",
    provenance: "ai_auto_injected",
    sha256: digest,
    agent: params.agent,
    sessionId: params.sessionId,
    projectKey: params.projectKey,
    turnId: params.turnId,
    consecutiveAutoTurnNumber: params.consecutiveAutoTurnNumber,
    injectedAt,
  };
  if (params.predictionId !== undefined) {
    metadata.predictionId = params.predictionId;
  }

  return {
    text: normalizedText,
    provenance: "ai_auto_injected",
    sha256: digest,
    metadata,
  };
}

function deny(
  reason: V2DenialReason,
  detail: string,
  extra?: {
    matchedDisarmScope?: string;
    safetyGateTriggered?: string | null;
    decision?: "HUMAN_REQUIRED";
    pausedForHuman?: boolean;
    uncertaintyTriggers?: UncertaintyTrigger[];
    evidence?: string[];
    pauseRecord?: HumanRequiredPauseRecord;
  },
): V2GateDeniedDecision {
  const result: V2GateDeniedDecision = {
    allowed: false,
    reason,
    detail,
    failOpenToHostStop: true,
  };
  if (extra?.matchedDisarmScope !== undefined) {
    result.matchedDisarmScope = extra.matchedDisarmScope;
  }
  if (extra?.safetyGateTriggered !== undefined) {
    result.safetyGateTriggered = extra.safetyGateTriggered;
  }
  if (extra?.decision !== undefined) {
    result.decision = extra.decision;
  }
  if (extra?.pausedForHuman !== undefined) {
    result.pausedForHuman = extra.pausedForHuman;
  }
  if (extra?.uncertaintyTriggers !== undefined) {
    result.uncertaintyTriggers = extra.uncertaintyTriggers;
  }
  if (extra?.evidence !== undefined) {
    result.evidence = extra.evidence;
  }
  if (extra?.pauseRecord !== undefined) {
    result.pauseRecord = extra.pauseRecord;
  }
  return result;
}

function resolveContextRemainingRatio(request: V2InjectionRequest): number | undefined {
  if (
    typeof request.contextRemainingRatio === "number" &&
    Number.isFinite(request.contextRemainingRatio)
  ) {
    return Math.min(1, Math.max(0, request.contextRemainingRatio));
  }
  const win = request.contextWindow;
  if (
    win &&
    typeof win.usedTokens === "number" &&
    typeof win.maxTokens === "number" &&
    Number.isFinite(win.usedTokens) &&
    Number.isFinite(win.maxTokens) &&
    win.maxTokens > 0
  ) {
    return Math.min(1, Math.max(0, 1 - win.usedTokens / win.maxTokens));
  }
  return undefined;
}

function isProjectAllowed(
  v2: V2GovernanceConfig,
  projectKey: string,
  projectRoot?: string,
): boolean {
  if (v2.allowedProjects === undefined) return true;
  if (v2.allowedProjects.length === 0) return false;
  const normRoot = projectRoot ? resolve(projectRoot) : null;
  for (const allowed of v2.allowedProjects) {
    const trimmed = allowed.trim();
    if (!trimmed) continue;
    if (trimmed === "*" || trimmed === projectKey || trimmed === `project:${projectKey}`) {
      return true;
    }
    if (normRoot && isPathInsideOrEqual(normRoot, trimmed)) {
      return true;
    }
  }
  return false;
}

export class V2GovernanceGate {
  private readonly persistence?: V2StatePersistence;
  private readonly now: () => Date;
  private readonly admittedTurns = new Set<string>();
  private readonly sessionStates = new Map<string, SessionCircuitState>();
  private readonly humanPauses = new Map<string, HumanRequiredPauseRecord>();

  constructor(options: V2GovernanceGateOptions = {}) {
    this.persistence = options.persistence;
    this.now = options.now ?? (() => new Date());
  }

  private getOrCreateSessionState(sessionKey: string): SessionCircuitState {
    if (this.persistence?.getSessionCircuitState) {
      const persisted = this.persistence.getSessionCircuitState(sessionKey);
      const state: SessionCircuitState = {
        consecutiveAutoTurns: Math.max(0, persisted.consecutiveAutoTurns),
        recentSuggestionHashes: new Set(persisted.recentSuggestionHashes),
        lastProgressFingerprint: persisted.lastProgressFingerprint ?? null,
      };
      this.sessionStates.set(sessionKey, state);
      return state;
    }

    let state = this.sessionStates.get(sessionKey);
    if (!state) {
      const persistedCount = this.persistence?.getConsecutiveAutoTurns?.(sessionKey) ?? 0;
      state = {
        consecutiveAutoTurns: Math.max(0, persistedCount),
        recentSuggestionHashes: new Set<string>(),
        lastProgressFingerprint: null,
      };
      this.sessionStates.set(sessionKey, state);
    }
    return state;
  }

  private persistSessionState(sessionKey: string, state: SessionCircuitState): void {
    if (this.persistence?.setSessionCircuitState) {
      this.persistence.setSessionCircuitState(sessionKey, {
        consecutiveAutoTurns: state.consecutiveAutoTurns,
        recentSuggestionHashes: [...state.recentSuggestionHashes],
        lastProgressFingerprint: state.lastProgressFingerprint,
      });
      return;
    }
    this.persistence?.setConsecutiveAutoTurns?.(sessionKey, state.consecutiveAutoTurns);
  }

  /**
   * Exactly-once turn admission guard.
   * Returns `true` on the first call for `(sessionKey, turnId)` and `false` on
   * all subsequent calls.
   */
  admitOnce(turnId: string, sessionKey = "default"): boolean {
    const trimmed = turnId.trim();
    if (!trimmed) return false;
    const compositeKey = `${sessionKey}\0${trimmed}`;

    if (this.admittedTurns.has(compositeKey)) {
      return false;
    }

    if (this.persistence?.admitTurnOnce) {
      const admitted = this.persistence.admitTurnOnce(sessionKey, trimmed);
      if (!admitted) {
        this.admittedTurns.add(compositeKey);
        return false;
      }
    }

    this.admittedTurns.add(compositeKey);
    return true;
  }

  /** Check whether `(sessionKey, turnId)` was already admitted without mutating state. */
  hasAdmittedTurn(turnId: string, sessionKey = "default"): boolean {
    const trimmed = turnId.trim();
    if (!trimmed) return false;
    const compositeKey = `${sessionKey}\0${trimmed}`;
    if (this.admittedTurns.has(compositeKey)) return true;
    if (this.persistence?.hasAdmittedTurn) {
      return this.persistence.hasAdmittedTurn(sessionKey, trimmed);
    }
    return false;
  }

  /**
   * Atomically roll back an uncommitted V2 turn admission (`admitOnce`,
   * `consecutiveAutoTurns`, `recentSuggestionHashes`, and `lastProgressFingerprint`)
   * when a host commit boundary cancels injection before delivery.
   */
  rollbackUncommittedAdmission(params: {
    sessionKey: string;
    turnId: string;
    suggestionText: string;
    previousProgressFingerprint?: string | null;
  }): void {
    const apply = (): void => {
      const trimmedTurnId = params.turnId.trim();
      if (trimmedTurnId) {
        const compositeKey = `${params.sessionKey}\0${trimmedTurnId}`;
        this.admittedTurns.delete(compositeKey);
        this.persistence?.unadmitTurn?.(params.sessionKey, trimmedTurnId);
      }

      const state = this.getOrCreateSessionState(params.sessionKey);
      state.consecutiveAutoTurns = Math.max(0, state.consecutiveAutoTurns - 1);
      const cleanSuggestion = sanitizeSingleLine(params.suggestionText, 1000);
      if (cleanSuggestion) {
        state.recentSuggestionHashes.delete(sha256(cleanSuggestion.toLowerCase()));
      }
      if (params.previousProgressFingerprint !== undefined) {
        state.lastProgressFingerprint = params.previousProgressFingerprint;
      } else if (state.consecutiveAutoTurns === 0) {
        state.lastProgressFingerprint = null;
      }
      this.persistSessionState(params.sessionKey, state);
    };

    if (this.persistence?.runInTransaction) {
      this.persistence.runInTransaction(apply);
    } else {
      apply();
    }
  }

  /**
   * Reset consecutive auto-turn counter, duplicate/stagnation breakers, AND
   * any active `HUMAN_REQUIRED` pause state ONLY when authentic human input
   * arrives. Automated wakes MUST NEVER call this.
   */
  recordHumanTurn(sessionKey: string): void {
    const apply = (): void => {
      const state = this.getOrCreateSessionState(sessionKey);
      state.consecutiveAutoTurns = 0;
      state.recentSuggestionHashes.clear();
      state.lastProgressFingerprint = null;
      this.persistSessionState(sessionKey, state);
      this.humanPauses.delete(sessionKey);
      this.persistence?.clearHumanRequiredPause?.(sessionKey);
    };
    if (this.persistence?.runInTransaction) {
      this.persistence.runInTransaction(apply);
    } else {
      apply();
    }
  }

  /** Retrieve the active `HUMAN_REQUIRED` pause record for a session, if any. */
  getHumanRequiredPause(sessionKey: string): HumanRequiredPauseRecord | null {
    if (this.persistence?.getHumanRequiredPause) {
      const persisted = this.persistence.getHumanRequiredPause(sessionKey);
      if (persisted) {
        this.humanPauses.set(sessionKey, persisted);
      } else {
        this.humanPauses.delete(sessionKey);
      }
      return persisted;
    }
    return this.humanPauses.get(sessionKey) ?? null;
  }

  /**
   * Explicitly clear a `HUMAN_REQUIRED` pause after human review/intervention
   * and reset circuit breakers transactionally so auto-continuation may resume.
   * When no active pause exists (`resumed: false`), circuit breakers are preserved
   * unless `options.resetBreakers === true`.
   */
  resumeFromHumanPause(
    sessionKey: string,
    options?: { resetBreakers?: boolean },
  ): { resumed: boolean; breakersReset: boolean; previousPause: HumanRequiredPauseRecord | null } {
    const apply = (): {
      resumed: boolean;
      breakersReset: boolean;
      previousPause: HumanRequiredPauseRecord | null;
    } => {
      const previousPause = this.getHumanRequiredPause(sessionKey);
      this.humanPauses.delete(sessionKey);
      const clearedPersisted = this.persistence?.clearHumanRequiredPause?.(sessionKey) ?? false;
      const resumed = previousPause !== null || clearedPersisted;
      const shouldResetBreakers = resumed || options?.resetBreakers === true;
      if (shouldResetBreakers) {
        const state = this.getOrCreateSessionState(sessionKey);
        state.consecutiveAutoTurns = 0;
        state.recentSuggestionHashes.clear();
        state.lastProgressFingerprint = null;
        this.persistSessionState(sessionKey, state);
      }
      return {
        resumed,
        breakersReset: shouldResetBreakers,
        previousPause,
      };
    };
    if (this.persistence?.runInTransaction) {
      return this.persistence.runInTransaction(apply);
    }
    return apply();
  }

  /**
   * Explicitly activate and persist a sticky `HUMAN_REQUIRED` pause for a session
   * inside a SQLite transaction (when persistence is configured).
   */
  activateHumanRequiredPause(sessionKey: string, record: HumanRequiredPauseRecord): void {
    if (this.persistence?.runInTransaction) {
      this.persistence.runInTransaction(() => {
        this.persistHumanRequiredPause(sessionKey, record);
      });
    } else {
      this.persistHumanRequiredPause(sessionKey, record);
    }
  }

  private persistHumanRequiredPause(sessionKey: string, record: HumanRequiredPauseRecord): void {
    this.humanPauses.set(sessionKey, record);
    this.persistence?.setHumanRequiredPause?.(sessionKey, record);
  }

  /** Current consecutive auto-injected turn count for a session. */
  getConsecutiveAutoTurns(sessionKey: string): number {
    return this.getOrCreateSessionState(sessionKey).consecutiveAutoTurns;
  }

  /**
   * Evaluate disarm scopes for a target session.
   * Always unions manually configured `configScopes`, SQLite persisted disarm scopes,
   * and any explicit runtime `extraScopes` so `config.v2.disarmedScopes` remains an
   * effective kill-switch alongside SQLite disarms.
   */
  isDisarmed(
    target: DisarmTarget,
    configScopes: readonly DisarmedScope[] = [],
    extraScopes: readonly DisarmedScope[] = [],
  ): DisarmCheckResult {
    const persistedScopes = this.persistence?.loadDisarmedScopes
      ? this.persistence.loadDisarmedScopes()
      : [];
    const scopes: DisarmedScope[] = [...configScopes, ...persistedScopes, ...extraScopes];
    return evaluateDisarmScopes(scopes, target);
  }

  /**
   * Evaluate all V2 auto-hook injection safeguards in strict fail-open order.
   *
   * NEVER throws: on any internal error, denies auto-injection with
   * `reason: "gate_error_fail_open"` so the host agent stops normally.
   */
  evaluateInjection(request: V2InjectionRequest): V2GateDecision {
    try {
      const v2: V2GovernanceConfig = {
        ...DEFAULT_V2_GOVERNANCE_CONFIG,
        ...request.config.v2,
      };
      const confidenceThreshold =
        request.config.prediction?.confidenceThreshold ??
        DEFAULT_PREDICTION_CONFIG.confidenceThreshold;

      // 1. Strictly disabled by default & fail closed on config validation errors
      if (v2.configValidationErrors && v2.configValidationErrors.length > 0) {
        return deny(
          "config_validation_error",
          `V2 config validation failed (failing closed): ${v2.configValidationErrors.join("; ")}`,
        );
      }
      if (v2.enabled !== true) {
        return deny("v2_disabled", "V2 auto-continuation is disabled by default (v2.enabled !== true).");
      }

      // 2. Optional agent / project allowlists (explicit [] fails closed as allow-none)
      if (v2.allowedAgents !== undefined && !v2.allowedAgents.includes(request.agent)) {
        return deny("agent_not_allowed", `Agent "${request.agent}" is not in v2.allowedAgents.`);
      }

      if (!isProjectAllowed(v2, request.projectKey, request.projectRoot)) {
        return deny(
          "project_not_allowed",
          `Project "${request.projectKey}" is not in v2.allowedProjects.`,
        );
      }

      // 3. Human input, abort, mutation, and host-idle precedence
      if (request.humanInputPending === true) {
        return deny("human_input_precedence", "Human input is pending; human always takes precedence.");
      }
      if (request.aborted === true) {
        return deny("aborted", "Host turn or prediction was aborted.");
      }
      if (request.sessionMutated === true) {
        return deny("session_mutated", "Main session mutated while prediction was running.");
      }
      if (request.stopHookActive === true) {
        const preCheckSessionKey = buildSessionGateKey(request.agent, request.sessionId);
        const preCheckState = this.getOrCreateSessionState(preCheckSessionKey);
        if (preCheckState.consecutiveAutoTurns <= 0) {
          return deny(
            "stop_hook_active",
            "Stop hook is already active with 0 tracked V2 auto-turns (prevents foreign recursive injection).",
          );
        }
        if (preCheckState.consecutiveAutoTurns >= v2.maxConsecutiveAutoTurns) {
          return deny(
            "max_consecutive_auto_turns",
            `Reached maxConsecutiveAutoTurns cap (${v2.maxConsecutiveAutoTurns}); waiting for real human input.`,
          );
        }
      }
      if (request.hasPendingQuestion === true) {
        return deny("pending_question", "Host has a pending question/dialog requiring human input.");
      }
      if (request.hasBackgroundWork === true || request.isSubagent === true) {
        return deny("host_not_idle", "Host has active background work or is inside a subagent.");
      }

      // 4. V1 reliability calibration gate (unless explicitly overridden with documented reason)
      const hasValidOverride =
        request.v1ReliabilityOverride?.acknowledged === true &&
        typeof request.v1ReliabilityOverride.reason === "string" &&
        request.v1ReliabilityOverride.reason.trim().length > 0;

      if (!hasValidOverride) {
        const metrics = request.evaluationMetrics;
        const observedSuggestedCount =
          metrics?.observedSuggestedCount ?? metrics?.totalObserved ?? 0;
        if (!metrics || observedSuggestedCount < v2.minV1CalibrationSamples) {
          return deny(
            "v1_calibration_insufficient",
            `Observed V1 SUGGEST calibration samples (${observedSuggestedCount}) below required minimum (${v2.minV1CalibrationSamples}).`,
          );
        }

        const adoptionRate = metrics.adoptionRate ?? metrics.verbatimAdoptionRate;
        if (adoptionRate < v2.minV1AdoptionRate) {
          return deny(
            "v1_adoption_rate_too_low",
            `Observed V1 adoption rate (${adoptionRate.toFixed(3)}) below required threshold (${v2.minV1AdoptionRate}).`,
          );
        }
      }

      // 5. Hierarchical scoped disarm check (`*`, `project:<key>`, `session:<id>`, `workKeys`)
      const disarmCheck = this.isDisarmed(
        {
          agent: request.agent,
          sessionId: request.sessionId,
          projectKey: request.projectKey,
          projectRoot: request.projectRoot,
        },
        v2.disarmedScopes,
        request.extraDisarmedScopes ?? [],
      );
      if (disarmCheck.disarmed) {
        return deny(
          "scope_disarmed",
          disarmCheck.reason ?? `Auto-injection disarmed for scope ${disarmCheck.matchedScope ?? "*"}.`,
          { matchedDisarmScope: disarmCheck.matchedScope },
        );
      }

      const sessionKey = buildSessionGateKey(request.agent, request.sessionId);

      // 5b. Sticky HUMAN_REQUIRED pause check: refuse auto-continuation until human resumes/intervenes
      const activePause = this.getHumanRequiredPause(sessionKey);
      if (activePause) {
        return deny(
          "human_required_paused",
          `Session "${sessionKey}" is paused awaiting human intervention (${activePause.reason}).`,
          {
            decision: "HUMAN_REQUIRED",
            pausedForHuman: true,
            uncertaintyTriggers: activePause.triggers as UncertaintyTrigger[],
            evidence: activePause.evidence,
            pauseRecord: activePause,
          },
        );
      }

      // 6. Decision, confidence, deterministic safety gate, and reversible/within-scope kind check
      const pred = request.prediction;
      if (pred.decision === "HUMAN_REQUIRED") {
        const reason =
          pred.humanRequiredReason ?? "Prediction requires human confirmation (HUMAN_REQUIRED).";
        const triggers: string[] = [
          pred.safetyGateTriggered
            ? `safety_gate:${pred.safetyGateTriggered}`
            : "model_human_required",
        ];
        const evidence: string[] = pred.reasoning?.trim() ? [pred.reasoning.trim()] : [];
        const pauseRecord: HumanRequiredPauseRecord = {
          agent: request.agent,
          sessionId: request.sessionId,
          projectKey: request.projectKey,
          turnId: request.turnId,
          reason,
          triggers,
          evidence,
          pausedAt: this.now().toISOString(),
        };
        this.activateHumanRequiredPause(sessionKey, pauseRecord);
        return deny("decision_human_required", reason, {
          decision: "HUMAN_REQUIRED",
          pausedForHuman: true,
          safetyGateTriggered: pred.safetyGateTriggered ?? null,
          evidence,
          pauseRecord,
        });
      }
      if (pred.decision !== "SUGGEST") {
        return deny("decision_not_suggest", `Prediction decision is ${pred.decision}; only SUGGEST may auto-inject.`);
      }

      const cleanSuggestion = pred.suggestion ? sanitizeSingleLine(pred.suggestion, 1000) : "";
      if (!cleanSuggestion) {
        return deny("empty_suggestion", "Prediction SUGGEST has empty suggestion text.");
      }

      if (!Number.isFinite(pred.confidence) || pred.confidence < confidenceThreshold) {
        return deny(
          "low_confidence",
          `Prediction confidence (${pred.confidence}) below threshold (${confidenceThreshold}).`,
        );
      }

      // Defense-in-depth: never auto-inject raw or redacted secret material
      if (
        containsSecret(cleanSuggestion) ||
        (Array.isArray(pred.parseWarnings) &&
          pred.parseWarnings.includes("redacted_secret_in_suggestion"))
      ) {
        return deny(
          "secret_detected",
          "Prediction suggestion contained secret/credential material; refusing V2 auto-injection.",
        );
      }

      // Defense-in-depth: re-run deterministic safety gate on candidate text
      const safetyGate = checkGatedActions(cleanSuggestion);
      if (safetyGate.matched) {
        return deny(
          "safety_gate_triggered",
          `Deterministic safety gate blocked auto-injection (${safetyGate.patternName}): ${safetyGate.reason}`,
          { safetyGateTriggered: safetyGate.patternName },
        );
      }

      if (
        Array.isArray(pred.parseWarnings) &&
        pred.parseWarnings.includes("defaulted_missing_or_invalid_kind_to_continue")
      ) {
        return deny(
          "kind_not_auto_injectable",
          `Suggestion kind was missing or unknown (defaulted to "${pred.kind ?? "null"}"); failing closed for V2 auto-injection.`,
        );
      }

      const allowedKinds = request.allowedKinds ?? DEFAULT_AUTO_INJECTABLE_KINDS;
      if (!pred.kind || !allowedKinds.includes(pred.kind)) {
        return deny(
          "kind_not_auto_injectable",
          `Suggestion kind "${pred.kind ?? "null"}" is not in reversible/within-scope allowed kinds (${allowedKinds.join(", ")}).`,
        );
      }

      // 6b. Uncertainty / missing completion evidence evaluation -> emit HUMAN_REQUIRED and pause!
      const uncertainty = evaluateTurnUncertainty({
        lastAssistantMessage: request.lastAssistantMessage,
        visibleTurns: request.visibleTurns,
        pendingDialog: request.pendingDialog,
        toolOutcomes: request.toolOutcomes,
        prediction: pred,
        minV2Confidence: request.minV2Confidence,
      });
      if (uncertainty.uncertain) {
        const pauseRecord: HumanRequiredPauseRecord = {
          agent: request.agent,
          sessionId: request.sessionId,
          projectKey: request.projectKey,
          turnId: request.turnId,
          reason: uncertainty.reason,
          triggers: [...uncertainty.triggers],
          evidence: [...uncertainty.evidence],
          pausedAt: this.now().toISOString(),
        };
        if (this.persistence?.runInTransaction) {
          this.persistence.runInTransaction(() => {
            this.persistHumanRequiredPause(sessionKey, pauseRecord);
          });
        } else {
          this.persistHumanRequiredPause(sessionKey, pauseRecord);
        }
        return deny("human_required_uncertainty_pause", uncertainty.reason, {
          decision: "HUMAN_REQUIRED",
          pausedForHuman: true,
          uncertaintyTriggers: uncertainty.triggers,
          evidence: uncertainty.evidence,
          pauseRecord,
        });
      }

      // 7. Context budget floor (fail closed when context usage is unknown for V2)
      const remainingRatio = resolveContextRemainingRatio(request);
      if (remainingRatio === undefined) {
        return deny(
          "context_budget_unknown",
          "Context window remaining ratio is unknown; failing closed for V2 auto-continuation.",
        );
      }
      if (remainingRatio < v2.minContextRemainingRatio) {
        return deny(
          "context_budget_low",
          `Remaining context ratio (${remainingRatio.toFixed(3)}) below floor (${v2.minContextRemainingRatio}).`,
        );
      }

      const normalizedSuggestionHash = sha256(cleanSuggestion.toLowerCase());
      const progressFingerprint = computeProgressFingerprint({
        repoStateHash: request.repoStateHash,
        turnStateHash: request.turnStateHash,
        objectiveProjectState: request.objectiveProjectState,
      });

      const runCriticalSection = ():
        | { denied: V2GateDeniedDecision }
        | { denied: null; nextCount: number; previousProgressFingerprint: string | null } => {
        // Re-check hierarchical disarmed scopes inside the BEGIN IMMEDIATE transaction
        // to eliminate TOCTOU races with concurrent `tab v2 disarm` writes to SQLite `v2_state`.
        const disarmCheckInTx = this.isDisarmed(
          {
            agent: request.agent,
            sessionId: request.sessionId,
            projectKey: request.projectKey,
            projectRoot: request.projectRoot,
          },
          v2.disarmedScopes,
          request.extraDisarmedScopes ?? [],
        );
        if (disarmCheckInTx.disarmed) {
          return {
            denied: deny(
              "scope_disarmed",
              disarmCheckInTx.reason ??
                `Auto-injection disarmed for scope ${disarmCheckInTx.matchedScope ?? "*"}.`,
              { matchedDisarmScope: disarmCheckInTx.matchedScope },
            ),
          };
        }

        // Re-check sticky HUMAN_REQUIRED pause inside the BEGIN IMMEDIATE transaction
        // to eliminate TOCTOU races with concurrent workers persisting a pause.
        const activePauseInTx = this.getHumanRequiredPause(sessionKey);
        if (activePauseInTx) {
          return {
            denied: deny(
              "human_required_paused",
              `Session "${sessionKey}" is paused awaiting human intervention (${activePauseInTx.reason}).`,
              {
                decision: "HUMAN_REQUIRED",
                pausedForHuman: true,
                uncertaintyTriggers: activePauseInTx.triggers as UncertaintyTrigger[],
                evidence: activePauseInTx.evidence,
                pauseRecord: activePauseInTx,
              },
            ),
          };
        }

        const sessionState = this.getOrCreateSessionState(sessionKey);

        // Re-check stopHookActive inside the transaction in case a concurrent human turn or
        // rollback reset consecutiveAutoTurns to 0 before BEGIN IMMEDIATE was acquired.
        if (request.stopHookActive === true && sessionState.consecutiveAutoTurns <= 0) {
          return {
            denied: deny(
              "stop_hook_active",
              "Stop hook is already active with 0 tracked V2 auto-turns (prevents foreign recursive injection).",
            ),
          };
        }

        // 8. Max consecutive auto turns cap (default 3)
        if (sessionState.consecutiveAutoTurns >= v2.maxConsecutiveAutoTurns) {
          return {
            denied: deny(
              "max_consecutive_auto_turns",
              `Reached maxConsecutiveAutoTurns cap (${v2.maxConsecutiveAutoTurns}); waiting for real human input.`,
            ),
          };
        }

        // 9. Duplicate suggestion & no-progress/stagnation circuit breaker
        if (sessionState.recentSuggestionHashes.has(normalizedSuggestionHash)) {
          return {
            denied: deny(
              "duplicate_suggestion_circuit_breaker",
              "Duplicate auto-injected suggestion detected without intervening human input.",
            ),
          };
        }

        const progressState = evaluateProgressState(
          progressFingerprint,
          sessionState.lastProgressFingerprint,
        );
        if (progressState === "unknown") {
          return {
            denied: deny(
              "progress_unknown_fail_closed",
              "Progress state is unknown (no git state or turn/workspace digest available); failing closed for V2 auto-continuation.",
            ),
          };
        }
        if (progressState === "stalled") {
          return {
            denied: deny(
              "no_progress_circuit_breaker",
              "No repository or turn progress detected since previous auto-injected turn.",
            ),
          };
        }

        // 10. Exactly-once `admitOnce(turnId)` deduplication
        if (!this.admitOnce(request.turnId, sessionKey)) {
          return {
            denied: deny(
              "duplicate_turn_admission",
              `Turn "${request.turnId}" was already admitted for session "${sessionKey}".`,
            ),
          };
        }

        // All safeguards passed: increment consecutive counter, record circuit-breaker state,
        // and tag payload with `ai_auto_injected` provenance + SHA-256 digest.
        const previousProgressFingerprint = sessionState.lastProgressFingerprint;
        const nextCount = sessionState.consecutiveAutoTurns + 1;
        sessionState.consecutiveAutoTurns = nextCount;
        sessionState.recentSuggestionHashes.add(normalizedSuggestionHash);
        if (progressFingerprint !== null) {
          sessionState.lastProgressFingerprint = progressFingerprint;
        }
        this.persistSessionState(sessionKey, sessionState);
        return { denied: null, nextCount, previousProgressFingerprint };
      };

      const criticalResult = this.persistence?.runInTransaction
        ? this.persistence.runInTransaction(runCriticalSection)
        : runCriticalSection();

      if (criticalResult.denied) {
        return criticalResult.denied;
      }
      const { nextCount, previousProgressFingerprint } = criticalResult;

      const payload = createAutoInjectedPayload({
        text: cleanSuggestion,
        agent: request.agent,
        sessionId: request.sessionId,
        projectKey: request.projectKey,
        turnId: request.turnId,
        predictionId: request.predictionId,
        consecutiveAutoTurnNumber: nextCount,
        injectedAt: this.now().toISOString(),
      });

      return {
        allowed: true,
        reason: "allowed",
        payload,
        consecutiveAutoTurns: nextCount,
        previousProgressFingerprint,
        failOpenToHostStop: false,
      };
    } catch (err) {
      // Fail-open for host agent: never throw, never block host Stop hook.
      return deny(
        "gate_error_fail_open",
        `Governance gate error (failing open to normal host stop): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}

export function createV2GovernanceGate(options?: V2GovernanceGateOptions): V2GovernanceGate {
  return new V2GovernanceGate(options);
}
