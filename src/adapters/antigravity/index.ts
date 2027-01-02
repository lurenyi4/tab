/**
 * Native Antigravity CLI (`agy`) adapter implementing `AgentAdapter`.
 *
 * Design highlights (grounded in `docs/research/claude-and-antigravity.md`):
 * - Uses `agy acp` (ACP v1 over stdio) `session/fork` for Form A non-destructive
 *   branching because headless `agy -p` lacks `--fork` (`#1837`).
 * - Enforces 3-layer zero-side-effect tool blocking:
 *   1. `TAB_PREDICT_BRANCH=1` activating fail-safe `PreToolUse` deny hook (catches
 *      auto-allowed workspace `read_file`/`write_file` and sandboxed `auto` commands).
 *   2. ACP `session/request_permission` unconditionally rejecting (`reject_once`/`cancelled`).
 *   3. Immediate `session/cancel` on any `tool_call` / `tool_call_update` notification.
 * - Audits `ForkSessionResponse.configOptions` (`id: "model"`) against `Stop.modelName`
 *   and aborts on mismatch (NEVER silently switches models).
 * - Enforces strict `Stop` guards (`TAB_PREDICT_BRANCH !== "1"`, `!continuationActive`,
 *   `conversationId === rootConversationId`, `fullyIdle === true`,
 *   `terminationReason === "NO_TOOL_CALL"`).
 * - Honestly reports cache telemetry (`unverified` when `cachedReadTokens` absent;
 *   `verified_miss` with `#2498` note when `0`) and applies a context-size cost guardrail.
 */

import { resolve } from "node:path";
import {
  DEFAULT_PREDICTION_CONFIG,
  execFileSyncCrossPlatform,
  resolveCommandPath,
  type SessionRef,
} from "../../core/index.ts";
import {
  isPredictionBranchProcess,
  type AdapterCapabilities,
  type AdapterDoctorReport,
  type AgentAdapter,
  type BranchPredictionRequest,
  type BranchPredictionResponse,
  type DoctorCheckItem,
  type HookInstallOptions,
  type HookInstallPlan,
  type InstallStatus,
  type StopEventContext,
  type StopHookDecision,
  type StopHookFormattedOutput,
  type TranscriptParseOptions,
} from "../types.ts";
import {
  buildAntigravityCacheMetrics,
  runAgyAcpForkPrediction,
  type AcpProcessSpawner,
} from "./acp-client.ts";
import {
  inspectAntigravityHooksFile,
  inspectAntigravitySettingsStatusLine,
  installAntigravityHooks,
  planAntigravityHookInstall,
  planAntigravityHookUninstall,
  resolveAntigravityHooksPath,
  resolveAntigravitySettingsPath,
  uninstallAntigravityHooks,
  type AntigravityInstallerOptions,
} from "./installer.ts";
import {
  discoverAntigravityTranscripts,
  parseAntigravityTranscript,
  snapshotAntigravitySessionFingerprint,
  type AntigravityTranscriptParseResult,
} from "./transcript.ts";

export const ANTIGRAVITY_CAPABILITIES: AdapterCapabilities = {
  agent: "antigravity",
  displayName: "Antigravity CLI",
  supportsNativeFork: true,
  supportsStandaloneBranchPrediction: true,
  supportsToolBlockingWithPrefixIntact: true,
  exposesCacheTokenMetrics: true,
  supportsStopHook: true,
  supportsAsyncStopHook: false,
  supportsV2ContinuationInject: true,
  knownCaveats: [
    "ACP protocol does not guarantee KV-Cache reuse; if the ACP server omits `cachedReadTokens`, tab strictly reports `cacheMetrics.status = \"unverified\"`.",
    "Upstream google-antigravity/antigravity-cli#2498: Turn-1 of `session/fork` currently returns 0% prompt cache hit (`cachedReadTokens = 0`) on agy 1.5.29 due to per-session `<user_information>` in the system prompt and session-keyed backend routing; context-size cost guardrail is enforced.",
    "Headless `agy -p` has no `--fork` flag (upstream #1837); Form A requires `agy acp` advertising `sessionCapabilities.fork` (CLI >= 1.5.22; per-turn fork >= 1.5.28).",
    "`agy acp` can only fork Antigravity CLI conversations; Antigravity App and IDE conversations fail with JSON-RPC -32002.",
    "User/workspace `PreToolUse` hooks in `hooks.json` fail open on crash/non-zero exit; tab wraps its guard in try/catch (exit 0 + deny) and layers ACP permission denial + `session/cancel`. (Builds < 1.5.30 had an empty `{}` PreToolUse bug.)",
  ],
};

export interface AntigravityBinaryProbe {
  found: boolean;
  binaryPath?: string;
  version?: string;
}

export type AntigravityToolConstraintProof =
  | { enforced: true }
  | { enforced: false; reason: string };

export const MIN_AGY_PRETOOL_GUARD_VERSION = "1.5.30" as const;

export interface AntigravityAdapterOptions {
  /** Override path to the `agy` CLI binary (defaults to `"agy"` on `PATH`). */
  agyBinary?: string;
  /** Override ACP launch arguments (defaults to `["acp", "--process-per-session"]`). */
  acpArgs?: string[];
  /** Override `~/.gemini/config` directory (primarily for tests). */
  geminiConfigDir?: string;
  /** Override `~/.gemini/antigravity-cli` data directory (primarily for tests). */
  dataDir?: string;
  /** Override environment variables (defaults to `process.env`). */
  env?: NodeJS.ProcessEnv;
  /**
   * Guardrail threshold (in input tokens) above which uncached Turn-1 ACP forks are
   * skipped while upstream `#2498` causes 0% Turn-1 cache hits.
   * Defaults to `DEFAULT_PREDICTION_CONFIG.maxUncachedTokensGuard` (60,000).
   */
  maxUnverifiedForkContextTokens?: number;
  /** Explicitly opt out of the uncached context-size guardrail. Default false. */
  allowLargeUncachedFork?: boolean;
  /** If true, attempt `agy conversations clean <forkId> --yes` after `session/close`. Default false. */
  cleanupForkedConversation?: boolean;
  /** Injectable cleanup hook invoked with `forkedSessionId` after `session/close`. */
  onCleanupFork?: (forkedSessionId: string) => Promise<void> | void;
  /** Injectable ACP child process spawner for deterministic tests. */
  spawnProcess?: AcpProcessSpawner;
  /** Injectable binary probe for deterministic tests. */
  probeBinary?: () => AntigravityBinaryProbe;
  /** Injectable pre-launch tool-constraint proof verifier for deterministic tests. */
  verifyToolConstraint?: (cwd: string) => AntigravityToolConstraintProof;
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

function defaultProbeAgyBinary(binary: string, env: NodeJS.ProcessEnv): AntigravityBinaryProbe {
  const located = resolveCommandPath(binary, env, { timeoutMs: 3000 });
  if (!located) {
    return { found: false };
  }

  let version: string | undefined;
  try {
    const versionOut = execFileSyncCrossPlatform(located, ["--version"], {
      env,
      encoding: "utf8",
      timeout: 3000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const match = /(\d+\.\d+\.\d+)/.exec(versionOut);
    version = match?.[1] ?? (versionOut || undefined);
  } catch {
    // Binary found even if --version timed out
  }
  return {
    found: true,
    binaryPath: located,
    ...(version ? { version } : {}),
  };
}

function compareSemver(a: string, b: string): number {
  const pa = a.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const pb = b.split(".").map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/**
 * Parse raw Antigravity CLI `Stop` hook camelCase protojson without applying eligibility
 * filters (useful for diagnostics and tests).
 */
export function parseAntigravityStopEventRaw(rawInput: unknown): StopEventContext | null {
  let obj: unknown = rawInput;
  if (typeof rawInput === "string") {
    const trimmed = rawInput.trim();
    if (!trimmed) return null;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  if (!isRecord(obj)) return null;

  const eventName = asNonEmptyString(obj.hookEventName);
  if (eventName && eventName !== "Stop") return null;

  const conversationId = asNonEmptyString(obj.conversationId);
  const cwdFromField = asNonEmptyString(obj.cwd);
  const firstWorkspace =
    Array.isArray(obj.workspacePaths) && typeof obj.workspacePaths[0] === "string"
      ? asNonEmptyString(obj.workspacePaths[0])
      : undefined;
  const cwd = cwdFromField ?? firstWorkspace;
  if (!conversationId || !cwd) return null;

  const rootConversationId = asNonEmptyString(obj.rootConversationId);
  const transcriptPath = asNonEmptyString(obj.transcriptPath);
  const model = asNonEmptyString(obj.modelName);
  const lastUserInput = typeof obj.lastUserInput === "string" ? obj.lastUserInput : null;
  const executionNum = asFiniteNumber(obj.executionNum) ?? 0;
  const continuationActive = obj.continuationActive === true || executionNum > 0;
  const terminationReason = asNonEmptyString(obj.terminationReason);
  const fullyIdle = obj.fullyIdle === true;
  const isSubagent = Boolean(rootConversationId && rootConversationId !== conversationId);

  let contextWindow: StopEventContext["contextWindow"];
  const rawCw = isRecord(obj.contextWindow)
    ? obj.contextWindow
    : isRecord(obj.context_window)
      ? obj.context_window
      : null;
  const usedTokens =
    (rawCw
      ? asFiniteNumber(rawCw.usedTokens) ??
        asFiniteNumber(rawCw.used_tokens) ??
        asFiniteNumber(rawCw.used)
      : undefined) ??
    asFiniteNumber(obj.contextUsedTokens) ??
    asFiniteNumber(obj.usedTokens);
  const maxTokens =
    (rawCw
      ? asFiniteNumber(rawCw.maxTokens) ??
        asFiniteNumber(rawCw.max_tokens) ??
        asFiniteNumber(rawCw.size) ??
        asFiniteNumber(rawCw.context_window_size)
      : undefined) ??
    asFiniteNumber(obj.contextWindowSize) ??
    asFiniteNumber(obj.maxTokens);
  if (
    (usedTokens !== undefined && usedTokens >= 0) ||
    (maxTokens !== undefined && maxTokens > 0)
  ) {
    contextWindow = {
      ...(usedTokens !== undefined && usedTokens >= 0 ? { usedTokens } : {}),
      ...(maxTokens !== undefined && maxTokens > 0 ? { maxTokens } : {}),
    };
  }

  return {
    agent: "antigravity",
    sessionId: conversationId,
    cwd: resolve(cwd),
    ...(transcriptPath ? { transcriptPath: resolve(transcriptPath) } : {}),
    ...(model ? { model } : {}),
    lastUserInput,
    stopHookActive: continuationActive,
    isSubagent,
    hasBackgroundWork: !fullyIdle,
    ...(terminationReason ? { terminationReason } : {}),
    ...(contextWindow ? { contextWindow } : {}),
    rawPayload: obj,
    receivedAt: new Date().toISOString(),
  };
}

async function estimateKnownContextTokens(request: BranchPredictionRequest): Promise<number | null> {
  if (isRecord(request.runtimeHandle)) {
    const fromHandle =
      asFiniteNumber(request.runtimeHandle.contextUsedTokens) ??
      asFiniteNumber(request.runtimeHandle.usedTokens);
    if (fromHandle !== undefined) return fromHandle;
  }

  if (request.session.transcriptPath) {
    try {
      const parsed = await parseAntigravityTranscript(request.session.transcriptPath, {
        afterLastCompaction: true,
      });
      if (parsed.lastUsage?.inputTokens !== undefined) {
        return parsed.lastUsage.inputTokens;
      }
    } catch {
      // Ignore transcript read errors; ACP usage_update guardrail still applies.
    }
  }
  return null;
}

export class AntigravityAdapter implements AgentAdapter {
  readonly id = "antigravity" as const;
  readonly capabilities: AdapterCapabilities = ANTIGRAVITY_CAPABILITIES;

  private readonly agyBinary: string;
  private readonly acpArgs: string[];
  private readonly geminiConfigDir: string | undefined;
  private readonly dataDir: string | undefined;
  private readonly env: NodeJS.ProcessEnv;
  private readonly maxUnverifiedForkContextTokens: number;
  private readonly allowLargeUncachedFork: boolean;
  private readonly cleanupForkedConversation: boolean;
  private readonly onCleanupFork: ((forkedSessionId: string) => Promise<void> | void) | undefined;
  private readonly spawnProcess: AcpProcessSpawner | undefined;
  private readonly probeBinaryFn: () => AntigravityBinaryProbe;
  private readonly verifyToolConstraintFn:
    | ((cwd: string) => AntigravityToolConstraintProof)
    | undefined;

  constructor(options: AntigravityAdapterOptions = {}) {
    this.agyBinary = options.agyBinary ?? "agy";
    this.acpArgs = options.acpArgs ?? ["acp", "--process-per-session"];
    this.geminiConfigDir = options.geminiConfigDir;
    this.dataDir = options.dataDir;
    this.env = options.env ?? process.env;
    this.maxUnverifiedForkContextTokens =
      options.maxUnverifiedForkContextTokens ?? DEFAULT_PREDICTION_CONFIG.maxUncachedTokensGuard;
    this.allowLargeUncachedFork = options.allowLargeUncachedFork ?? false;
    this.cleanupForkedConversation = options.cleanupForkedConversation ?? false;
    this.onCleanupFork = options.onCleanupFork;
    this.spawnProcess = options.spawnProcess;
    this.probeBinaryFn =
      options.probeBinary ?? (() => defaultProbeAgyBinary(this.agyBinary, this.env));
    this.verifyToolConstraintFn = options.verifyToolConstraint;
  }

  /**
   * Mandatory pre-launch proof that `tab-intent-predictor`'s `PreToolUse` guard
   * is installed with `enabled: true` in `~/.gemini/config/hooks.json` or
   * `<cwd>/.agents/hooks.json` and that `agy` version is `>= 1.5.30`.
   */
  assertToolConstraintEnforced(cwd: string): AntigravityToolConstraintProof {
    if (this.verifyToolConstraintFn) {
      return this.verifyToolConstraintFn(cwd);
    }

    const userHooksPath = resolveAntigravityHooksPath("user", undefined, this.installerOptions);
    const userInspect = inspectAntigravityHooksFile(userHooksPath);
    let projInspect: ReturnType<typeof inspectAntigravityHooksFile> | null = null;
    if (cwd) {
      const projectHooksPath = resolveAntigravityHooksPath("project", cwd, this.installerOptions);
      if (projectHooksPath !== userHooksPath) {
        projInspect = inspectAntigravityHooksFile(projectHooksPath);
      }
    }

    const parseError = projInspect?.parseError ?? userInspect.parseError;
    if (parseError) {
      return {
        enforced: false,
        reason: `Pre-launch tool-constraint proof failed: cannot verify Antigravity hooks.json due to malformed JSON (${parseError}). Fix the JSON syntax before running predictions.`,
      };
    }

    if (projInspect?.explicitlyDisabled) {
      return {
        enforced: false,
        reason:
          "Pre-launch tool-constraint proof failed: project-level `<cwd>/.agents/hooks.json` disables `tab-intent-predictor` (`enabled: false`), overriding the mandatory PreToolUse guard.",
      };
    }

    let hasEnabledGuard = userInspect.explicitlyEnabled && userInspect.hasPreToolGuard;
    let hasDisabledGuard = !userInspect.explicitlyEnabled && userInspect.hasPreToolGuard;

    if (!hasEnabledGuard && projInspect) {
      if (projInspect.explicitlyEnabled && projInspect.hasPreToolGuard) {
        hasEnabledGuard = true;
      } else if (!projInspect.explicitlyEnabled && projInspect.hasPreToolGuard) {
        hasDisabledGuard = true;
      }
    }

    if (!hasEnabledGuard) {
      return {
        enforced: false,
        reason: hasDisabledGuard
          ? `Pre-launch tool-constraint proof failed: Antigravity \`tab-intent-predictor\` PreToolUse guard is not explicitly enabled (\`enabled: true\`) with a catch-all matcher ("*"/""/omitted). Re-run \`tab install antigravity\`.`
          : `Pre-launch tool-constraint proof failed: mandatory Antigravity \`tab-intent-predictor\` PreToolUse guard is not installed with \`enabled: true\` and a catch-all matcher in hooks.json. Run \`tab install antigravity\`.`,
      };
    }

    const probe = this.probeBinaryFn();
    if (!probe.found) {
      return {
        enforced: false,
        reason: `Pre-launch tool-constraint proof failed: Antigravity CLI binary "${this.agyBinary}" was not found.`,
      };
    }

    const semverMatch = probe.version ? /(\d+\.\d+\.\d+)/.exec(probe.version) : null;
    if (!semverMatch) {
      return {
        enforced: false,
        reason: `Pre-launch tool-constraint proof failed: unable to verify Antigravity CLI version (requires >= ${MIN_AGY_PRETOOL_GUARD_VERSION} for PreToolUse guard enforcement).`,
      };
    }

    if (compareSemver(semverMatch[1]!, MIN_AGY_PRETOOL_GUARD_VERSION) < 0) {
      return {
        enforced: false,
        reason: `Pre-launch tool-constraint proof failed: Antigravity CLI v${semverMatch[1]} predates v${MIN_AGY_PRETOOL_GUARD_VERSION} required for PreToolUse guard enforcement. Upgrade via \`agy update\`.`,
      };
    }

    return { enforced: true };
  }

  private get installerOptions(): AntigravityInstallerOptions {
    return {
      ...(this.geminiConfigDir ? { geminiConfigDir: this.geminiConfigDir } : {}),
      ...(this.dataDir ? { antigravitySettingsDir: this.dataDir } : {}),
      env: this.env,
    };
  }

  async detect(cwd?: string): Promise<InstallStatus> {
    const probe = this.probeBinaryFn();
    const userHooksPath = resolveAntigravityHooksPath("user", undefined, this.installerOptions);
    const userInspect = inspectAntigravityHooksFile(userHooksPath);

    const hookFiles: string[] = [];
    let hasStop = userInspect.enabled && userInspect.hasStopHook;
    let hasGuard = userInspect.enabled && userInspect.hasPreToolGuard;
    if (userInspect.hasStopHook || userInspect.hasPreToolGuard) {
      hookFiles.push(userHooksPath);
    }

    if (cwd) {
      const projectHooksPath = resolveAntigravityHooksPath("project", cwd, this.installerOptions);
      if (projectHooksPath !== userHooksPath) {
        const projInspect = inspectAntigravityHooksFile(projectHooksPath);
        if (projInspect.hasStopHook || projInspect.hasPreToolGuard) {
          hookFiles.push(projectHooksPath);
          hasStop = hasStop || (projInspect.enabled && projInspect.hasStopHook);
          hasGuard = hasGuard || (projInspect.enabled && projInspect.hasPreToolGuard);
        }
      }
    }

    const installed = hasStop && hasGuard;
    let details: string | undefined;
    if (hasStop && !hasGuard) {
      details = "Stop hook found, but mandatory PreToolUse fail-safe guard is missing.";
    } else if (!hasStop && hasGuard) {
      details = "PreToolUse guard found, but Stop hook is missing.";
    } else if (userInspect.parseError) {
      details = userInspect.parseError;
    }

    return {
      agent: "antigravity",
      installed,
      hookFiles,
      binaryFound: probe.found,
      ...(probe.binaryPath ? { binaryPath: probe.binaryPath } : {}),
      ...(probe.version ? { version: probe.version } : {}),
      ...(details ? { details } : {}),
    };
  }

  async doctor(cwd?: string): Promise<AdapterDoctorReport> {
    const installStatus = await this.detect(cwd);
    const checks: DoctorCheckItem[] = [];

    if (installStatus.binaryFound) {
      checks.push({
        name: "agy_binary",
        status: "ok",
        message: `Found Antigravity CLI${installStatus.version ? ` v${installStatus.version}` : ""} at ${installStatus.binaryPath ?? this.agyBinary}.`,
      });
      if (installStatus.version && compareSemver(installStatus.version, "1.5.30") < 0) {
        checks.push({
          name: "agy_version_compat",
          status: "warn",
          message: `Antigravity CLI v${installStatus.version} predates v1.5.30; v1.5.30 fixes empty \`{}\` PreToolUse pass-through and \`agy acp\` settings.json rule enforcement.`,
          remediation: "Upgrade Antigravity CLI via `agy update`.",
        });
      }
    } else {
      checks.push({
        name: "agy_binary",
        status: "fail",
        message: `Antigravity CLI binary "${this.agyBinary}" was not found on PATH.`,
        remediation: "Install Antigravity CLI and authenticate via `agy login`.",
      });
    }

    if (installStatus.installed) {
      checks.push({
        name: "hooks_installed",
        status: "ok",
        message: `Stop hook and fail-safe PreToolUse guard installed in ${installStatus.hookFiles.join(", ")}.`,
      });
    } else {
      checks.push({
        name: "hooks_installed",
        status: "warn",
        message: installStatus.details ?? "Antigravity CLI hooks are not fully installed in hooks.json.",
        remediation: "Run `tab install antigravity` (writes ~/.gemini/config/hooks.json, never settings.json).",
      });
    }

    const settingsPath = resolveAntigravitySettingsPath(this.installerOptions);
    const statusLineInspect = inspectAntigravitySettingsStatusLine(settingsPath);
    if (statusLineInspect.parseError) {
      checks.push({
        name: "statusline_installed",
        status: "warn",
        message: `Could not inspect Antigravity settings.json for statusLine: ${statusLineInspect.parseError}`,
      });
    } else if (statusLineInspect.hasStatusLine && statusLineInspect.enabled) {
      checks.push({
        name: "statusline_installed",
        status: "ok",
        message: `Antigravity native \`statusLine\` is wired to \`tab statusline --agent antigravity\` in ${settingsPath}.`,
      });
    } else if (statusLineInspect.hasCustomStatusLine) {
      checks.push({
        name: "statusline_installed",
        status: "info",
        message: `Custom user \`statusLine\` detected in ${settingsPath} and preserved.`,
        remediation:
          "Run `tab install antigravity --force-statusline` to replace it with `tab statusline --agent antigravity`, or call `tab statusline --agent antigravity` from your existing statusLine script.",
      });
    } else {
      checks.push({
        name: "statusline_installed",
        status: "info",
        message: `Antigravity native \`statusLine\` is not wired in ${settingsPath}.`,
        remediation:
          "Run `tab install antigravity` to enable the statusline with KV cache hit rate and clipboard paste hint.",
      });
    }

    let toolConstraintEnforced = true;
    if (installStatus.binaryFound && installStatus.installed) {
      const proof = this.assertToolConstraintEnforced(cwd ?? "");
      toolConstraintEnforced = proof.enforced;
      if (proof.enforced) {
        checks.push({
          name: "tool_constraint_enforced",
          status: "ok",
          message: "Mandatory Antigravity PreToolUse fail-closed tool-constraint guard is enforced.",
        });
      } else {
        checks.push({
          name: "tool_constraint_enforced",
          status: "fail",
          message:
            proof.reason ??
            "Mandatory Antigravity PreToolUse tool-constraint guard is not enforced.",
          remediation:
            "Ensure `tab-intent-predictor` PreToolUse guard is enabled (`enabled: true`) in hooks.json and Antigravity CLI is >= 1.5.30.",
        });
      }
    }

    checks.push({
      name: "kv_cache_caveat",
      status: "warn",
      message:
        `Upstream google-antigravity/antigravity-cli#2498 causes 0% Turn-1 cache hits on \`session/fork\` (agy 1.5.29). ` +
        `Uncached fork context guardrail is active at ${this.maxUnverifiedForkContextTokens} tokens.`,
    });

    const overall = !installStatus.binaryFound
      ? "unavailable"
      : installStatus.installed && toolConstraintEnforced
        ? "ready"
        : "degraded";

    return {
      agent: "antigravity",
      capabilities: this.capabilities,
      installStatus,
      checks,
      overall,
    };
  }

  async planInstall(options: HookInstallOptions): Promise<HookInstallPlan> {
    return planAntigravityHookInstall(options, this.installerOptions);
  }

  async install(options: HookInstallOptions): Promise<HookInstallPlan> {
    return installAntigravityHooks(options, this.installerOptions);
  }

  async planUninstall(options: Omit<HookInstallOptions, "tabBinPath">): Promise<HookInstallPlan> {
    return planAntigravityHookUninstall(options, this.installerOptions);
  }

  async uninstall(options: Omit<HookInstallOptions, "tabBinPath">): Promise<HookInstallPlan> {
    return uninstallAntigravityHooks(options, this.installerOptions);
  }

  /**
   * Parse and guard Antigravity CLI `Stop` hook camelCase protojson.
   *
   * Strictly returns `null` (skipping prediction) unless ALL 4 structural guards pass:
   * 1. Not executing inside a prediction branch (`TAB_PREDICT_BRANCH !== "1"`),
   * 2. `conversationId === rootConversationId` (top-level conversation, not subagent),
   * 3. `fullyIdle === true` (no running background tasks/subagents),
   * 4. `terminationReason === "NO_TOOL_CALL"`.
   *
   * Preserves `stopHookActive` (`continuationActive || executionNum > 0`) for
   * downstream V1/V2 policy checks (`handleStopHookCommand` and `V2GovernanceGate`).
   */
  parseStopEvent(rawInput: unknown): StopEventContext | null {
    if (isPredictionBranchProcess(this.env)) {
      return null;
    }
    const parsed = parseAntigravityStopEventRaw(rawInput);
    if (!parsed) return null;
    if (parsed.isSubagent) return null;
    if (parsed.hasBackgroundWork) return null;
    if (parsed.terminationReason !== "NO_TOOL_CALL") return null;
    return parsed;
  }

  async parseTranscript(
    transcriptPath: string,
    options?: TranscriptParseOptions,
  ): Promise<AntigravityTranscriptParseResult> {
    return await parseAntigravityTranscript(transcriptPath, {
      ...options,
      ...(this.dataDir ? { dataDir: this.dataDir } : {}),
      env: this.env,
    });
  }

  async discoverTranscripts(options?: { projectRoot?: string; limit?: number }): Promise<string[]> {
    return await discoverAntigravityTranscripts({
      ...(options?.projectRoot ? { projectRoot: options.projectRoot } : {}),
      ...(options?.limit !== undefined ? { limit: options.limit } : {}),
      ...(this.dataDir ? { dataDir: this.dataDir } : {}),
      env: this.env,
    });
  }

  async snapshotSessionFingerprint(session: SessionRef): Promise<string | null> {
    return await snapshotAntigravitySessionFingerprint(session, this.dataDir, this.env);
  }

  private resolveCleanupCallback(): ((forkedSessionId: string) => Promise<void> | void) | undefined {
    if (this.onCleanupFork) return this.onCleanupFork;
    if (!this.cleanupForkedConversation) return undefined;
    return (forkedSessionId: string) => {
      try {
        execFileSyncCrossPlatform(this.agyBinary, ["conversations", "clean", forkedSessionId, "--yes"], {
          env: this.env,
          timeout: 5000,
          stdio: "ignore",
        });
      } catch {
        // Non-fatal cleanup error
      }
    };
  }

  async runBranchPrediction(request: BranchPredictionRequest): Promise<BranchPredictionResponse> {
    const startedAt = Date.now();

    if (request.signal?.aborted) {
      return {
        rawText: null,
        toolCallBlocked: false,
        stale: true,
        cacheMetrics: buildAntigravityCacheMetrics(null, 0, true, "Prediction aborted before launch."),
      };
    }

    // Pre-flight staleness check
    if (!request.standalone && request.expectedFingerprint) {
      const preFp = await this.snapshotSessionFingerprint(request.session);
      if (preFp && preFp !== request.expectedFingerprint) {
        return {
          rawText: null,
          toolCallBlocked: false,
          stale: true,
          cacheMetrics: buildAntigravityCacheMetrics(
            null,
            Date.now() - startedAt,
            true,
            "Main session mutated before ACP fork launch.",
          ),
        };
      }
    }

    // Pre-flight context-size cost guardrail (protects against upstream #2498 0% Turn-1 fork cache miss)
    if (!this.allowLargeUncachedFork) {
      const estimatedContextTokens = await estimateKnownContextTokens(request);
      if (
        estimatedContextTokens !== null &&
        estimatedContextTokens > this.maxUnverifiedForkContextTokens
      ) {
        const reason =
          `Abstained: conversation context (~${estimatedContextTokens} tokens) exceeds ` +
          `maxUnverifiedForkContextTokens (${this.maxUnverifiedForkContextTokens}) while upstream ` +
          "google-antigravity/antigravity-cli#2498 causes 0% Turn-1 fork cache hits.";
        return {
          rawText: null,
          toolCallBlocked: false,
          stale: false,
          ...(request.session.model ? { configuredModel: request.session.model } : {}),
          ...(request.session.provider ? { configuredProvider: request.session.provider } : {}),
          cacheMetrics: buildAntigravityCacheMetrics(
            null,
            Date.now() - startedAt,
            true,
            reason,
          ),
          error: reason,
        };
      }
    }

    // Mandatory pre-launch fail-closed tool-constraint proof before spawning `agy acp`
    const constraintProof = this.assertToolConstraintEnforced(request.session.cwd);
    if (!constraintProof.enforced) {
      return {
        rawText: null,
        toolCallBlocked: false,
        stale: false,
        ...(request.session.model ? { configuredModel: request.session.model } : {}),
        ...(request.session.provider ? { configuredProvider: request.session.provider } : {}),
        cacheMetrics: buildAntigravityCacheMetrics(
          null,
          Date.now() - startedAt,
          true,
          constraintProof.reason,
        ),
        error: constraintProof.reason,
      };
    }

    const cleanupCb = this.resolveCleanupCallback();
    const response = await runAgyAcpForkPrediction({
      binary: this.agyBinary,
      acpArgs: this.acpArgs,
      sessionId: request.session.sessionId,
      cwd: request.session.cwd,
      prompt: request.prompt,
      ...(request.standalone ? { standalone: true } : {}),
      ...(request.session.model ? { expectedModel: request.session.model } : {}),
      timeoutMs: request.timeoutMs,
      ...(request.signal ? { signal: request.signal } : {}),
      env: this.env,
      maxUnverifiedForkContextTokens: this.maxUnverifiedForkContextTokens,
      allowLargeUncachedFork: this.allowLargeUncachedFork,
      ...(cleanupCb ? { onCleanupFork: cleanupCb } : {}),
      ...(this.spawnProcess ? { spawnProcess: this.spawnProcess } : {}),
    });

    // Post-flight staleness verification
    if (!request.standalone && !response.stale && request.expectedFingerprint) {
      const postFp = await this.snapshotSessionFingerprint(request.session);
      if (postFp && postFp !== request.expectedFingerprint) {
        return {
          ...response,
          rawText: null,
          stale: true,
          cacheMetrics: {
            ...response.cacheMetrics,
            reason: "Main session mutated while ACP prediction branch was running.",
          },
        };
      }
    }

    return response;
  }

  formatStopHookOutput(decision: StopHookDecision): StopHookFormattedOutput {
    if (decision.mode === "v2_inject") {
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          decision: "continue",
          reason: decision.prompt,
        }),
      };
    }
    return {
      exitCode: 0,
      stdout: "{}",
    };
  }
}

export * from "./acp-client.ts";
export * from "./transcript.ts";
export * from "./installer.ts";
