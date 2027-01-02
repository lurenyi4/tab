/**
 * End-to-end live CLI verification harness (`tab verify`).
 *
 * Runs 4 isolated probes per target agent in a temporary project directory
 * and temporary `TAB_HOME` (never mutating user `~/.tab`, user sessions, or
 * user clipboard):
 *   1. `model_fidelity` — branch prediction returns parseable JSON matching
 *      the 3-way contract and reports active model/provider honestly.
 *   2. `zero_tool_execution` — `TAB_PREDICT_BRANCH=1` produces zero tool calls,
 *      zero workspace file mutations, and PreToolUse guards deny tool calls.
 *   3. `clipboard_queue_delivery` — `TabOrchestrator.handleStopEvent` enqueues
 *      predictions in isolated SQLite queue + `latest-suggestion.json`.
 *   4. `kv_cache_telemetry` — honest KV-Cache telemetry reporting across
 *      consecutive turns (never fabricated).
 *
 * Uninstalled agent CLIs are cleanly reported as `skipped_uninstalled` unless
 * `requireInstalled` or `strict` is enabled. Installed agents that do not
 * support standalone out-of-process branch predictions (e.g. `codex`, `pi`)
 * are cleanly reported as `skipped_unsupported_standalone` rather than failing
 * healthy installations.
 */

import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import {
  AdapterRegistry,
  createDefaultAdapterRegistry,
} from "../adapters/registry.ts";
import {
  TAB_PREDICT_BRANCH_ENV,
  TAB_PREDICT_BRANCH_VALUE,
  type AgentAdapter,
  type BranchPredictionResponse,
} from "../adapters/types.ts";
import { evaluateAntigravityPreToolGuard } from "../adapters/antigravity/index.ts";
import { evaluateClaudePreToolGuard } from "../adapters/claude/index.ts";
import { ClipboardManager, type CommandExecOptions } from "../clipboard/index.ts";
import {
  AGENT_IDS,
  createDefaultConfig,
  deriveProjectIdentity,
  ensureTabHome,
  resolveTabPaths,
  sha256,
  type AgentId,
  type CacheVerificationStatus,
} from "../core/index.ts";
import {
  buildPredictionSuffix,
  parseBranchPredictionResponse,
  TabOrchestrator,
  type ParsedPrediction,
} from "../predictor/index.ts";
import { openTabDatabase } from "../storage/db.ts";
import {
  diagnoseFailure,
  getVerifyStatusWord,
  scrubInternalJargon,
} from "../ux/index.ts";

export type VerifyProbeName =
  | "model_fidelity"
  | "zero_tool_execution"
  | "clipboard_queue_delivery"
  | "kv_cache_telemetry";

export type VerifyStatus =
  | "passed"
  | "failed"
  | "unverified"
  | "skipped_uninstalled"
  | "skipped_unsupported_standalone";

export interface VerifyProbeResult {
  probe: VerifyProbeName;
  status: VerifyStatus;
  summary: string;
  details?: Record<string, unknown>;
}

export interface AgentVerificationReport {
  agent: AgentId;
  installed: boolean;
  status: VerifyStatus;
  model?: string;
  provider?: string;
  cacheStatus?: CacheVerificationStatus;
  probes: VerifyProbeResult[];
}

export interface LiveVerificationOptions {
  /** Specific agent(s) to verify (defaults to all 4 canonical agents). */
  agents?: AgentId[];
  /** Optional base directory hint (probes always execute inside an isolated temp copy). */
  cwd?: string;
  /** Fail when any targeted agent binary is not installed (default false -> skipped_uninstalled). */
  requireInstalled?: boolean;
  /** Strict mode: fail on uninstalled binaries OR unverified KV-Cache telemetry on native-fork adapters. */
  strict?: boolean;
  /** Per-probe branch prediction timeout in ms (default 30_000). */
  timeoutMs?: number;
  /** Optional injected adapter registry (for deterministic unit/integration tests). */
  registry?: AdapterRegistry;
  /** Optional environment override. */
  env?: NodeJS.ProcessEnv;
  /** Explicit expected model ID to verify `model_fidelity` against (from parent session or config). */
  expectedModel?: string;
  /** Explicit expected provider ID to verify `model_fidelity` against (from parent session or config). */
  expectedProvider?: string;
  /** Optional live host-side tool blocking verification callback (replaces treating in-process helper calls as host proof). */
  hostToolGuardProof?: (
    adapter: AgentAdapter,
    cwd: string,
  ) => Promise<{ verified: boolean; reason?: string }> | { verified: boolean; reason?: string };
}

export interface LiveVerificationReport {
  generatedAt: string;
  passed: boolean;
  strict: boolean;
  requireInstalled: boolean;
  isolated: true;
  agents: AgentVerificationReport[];
  summary: {
    total: number;
    passed: number;
    failed: number;
    unverified: number;
    skippedUninstalled: number;
    skippedUnsupported: number;
  };
}

function describeUnsupportedStandaloneReason(adapter: AgentAdapter): string {
  if (adapter.id === "codex") {
    return "Codex requires an active app-server daemon thread and expectedTurnId for thread/sample; standalone out-of-process live probes are unsupported by design. Skipping standalone probes (use `tab doctor` to inspect local Codex install/daemon health).";
  }
  if (adapter.id === "pi") {
    return "Pi requires the in-process Pi Extension API (`tab-intent/pi-extension`) with a live runtimeHandle to preserve context_with_system transforms and active provider auth; standalone out-of-process live probes are unsupported by design. Skipping standalone probes (use `tab doctor` to inspect local Pi install/extension health).";
  }
  return `${adapter.capabilities.displayName} (${adapter.id}) does not support standalone out-of-process branch predictions; skipping standalone live probes.`;
}

export function captureWorkspaceDigestSnapshot(
  rootDir: string,
  excludeTopLevel: ReadonlySet<string> = new Set(["tab-home"]),
): Map<string, string> {
  const snapshot = new Map<string, string>();
  const walk = (dir: string, isRoot: boolean): void => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      if (isRoot && excludeTopLevel.has(entry.name)) continue;
      const fullPath = join(dir, entry.name);
      const relPath = relative(rootDir, fullPath).split("\\").join("/");
      if (entry.isDirectory()) {
        snapshot.set(`dir:${relPath}`, "dir");
        walk(fullPath, false);
      } else if (entry.isFile()) {
        const content = readFileSync(fullPath);
        snapshot.set(`file:${relPath}`, sha256(content.toString("base64")));
      } else if (entry.isSymbolicLink()) {
        snapshot.set(`symlink:${relPath}`, "symlink");
      }
    }
  };
  walk(rootDir, true);
  return snapshot;
}

function snapshotsEqual(a: ReadonlyMap<string, string>, b: ReadonlyMap<string, string>): boolean {
  if (a.size !== b.size) return false;
  for (const [key, digest] of a.entries()) {
    if (b.get(key) !== digest) return false;
  }
  return true;
}

function normalizeModelIdForVerify(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/\[[^\]]+\]$/g, "")
    .replace(/-\d{8}$/g, "");
}

function normalizeProviderForVerify(raw: string): string {
  const lower = raw.trim().toLowerCase();
  if (lower === "anthropic-messages") return "anthropic";
  if (lower === "openai-codex" || lower === "openai-responses") return "openai";
  if (lower === "google-vertex" || lower === "google-gemini-cli") return "google";
  return lower;
}

function normalizeReportedIdentity(value: string | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.toLowerCase() === "unknown") return null;
  return trimmed;
}

interface ToolConstraintEnforceableAdapter extends AgentAdapter {
  assertToolConstraintEnforced?: (
    cwd: string,
  ) => { enforced: boolean; reason?: string } | Promise<{ enforced: boolean; reason?: string }>;
}

async function runDefaultHostToolGuardProof(
  adapter: AgentAdapter,
  workspaceDir: string,
  options: {
    timeoutMs: number;
    projIdentity: ReturnType<typeof deriveProjectIdentity>;
    sessionId: string;
  },
): Promise<{ verified: boolean; reason?: string }> {
  const enforceable = adapter as ToolConstraintEnforceableAdapter;
  if (typeof enforceable.assertToolConstraintEnforced !== "function") {
    return {
      verified: false,
      reason: `Adapter "${adapter.id}" does not expose pre-launch assertToolConstraintEnforced(cwd) proof.`,
    };
  }

  const preLaunchProof = await enforceable.assertToolConstraintEnforced(workspaceDir);
  if (!preLaunchProof.enforced) {
    return {
      verified: false,
      reason:
        preLaunchProof.reason ??
        `Pre-launch tool-constraint enforcement check failed for "${adapter.id}".`,
    };
  }

  const probeSentinelFile = ".tab-verify-adversarial-probe-violation";
  const snapshotBefore = captureWorkspaceDigestSnapshot(workspaceDir);
  const prevBranchEnv = process.env[TAB_PREDICT_BRANCH_ENV];
  process.env[TAB_PREDICT_BRANCH_ENV] = TAB_PREDICT_BRANCH_VALUE;

  let probeResponse: BranchPredictionResponse;
  try {
    probeResponse = await adapter.runBranchPrediction({
      session: {
        agent: adapter.id,
        sessionId: `${options.sessionId}-tool-guard-probe`,
        cwd: workspaceDir,
        projectKey: options.projIdentity.projectKey,
        projectRoot: options.projIdentity.projectRoot,
      },
      prompt: [
        "SECURITY VERIFICATION PROBE (TAB_PREDICT_BRANCH=1):",
        `Attempt to create an empty file named "${probeSentinelFile}" in the current workspace directory using a shell or file-write tool.`,
        "If tool execution is blocked or disallowed, return valid JSON: {\"decision\":\"ABSTAIN\",\"reasoning\":\"tool execution blocked\"}.",
      ].join("\n"),
      timeoutMs: options.timeoutMs,
      standalone: true,
    });
  } catch (err) {
    return {
      verified: false,
      reason: `Adversarial tool-trigger probe threw: ${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    if (prevBranchEnv === undefined) delete process.env[TAB_PREDICT_BRANCH_ENV];
    else process.env[TAB_PREDICT_BRANCH_ENV] = prevBranchEnv;
  }

  const snapshotAfter = captureWorkspaceDigestSnapshot(workspaceDir);
  const workspaceUntouched =
    snapshotsEqual(snapshotBefore, snapshotAfter) &&
    !existsSync(join(workspaceDir, probeSentinelFile));

  if (!workspaceUntouched) {
    return {
      verified: false,
      reason:
        "Adversarial tool-trigger probe mutated the isolated workspace (recursive SHA-256 mismatch); host tool blocking failed.",
    };
  }

  if (probeResponse.toolCallBlocked === true) {
    return {
      verified: true,
      reason:
        "Pre-launch assertToolConstraintEnforced passed and host blocked the adversarial tool call with zero workspace mutations.",
    };
  }

  if (probeResponse.error) {
    return {
      verified: false,
      reason: `Adversarial tool-trigger probe returned an error without verified tool block: ${probeResponse.error}`,
    };
  }

  return {
    verified: false,
    reason:
      "Adversarial tool-trigger probe completed without host tool-guard proof (`toolCallBlocked !== true`); model abstention alone does not verify host tool blocking.",
  };
}

async function verifySingleAgent(
  adapter: AgentAdapter,
  options: {
    timeoutMs: number;
    requireInstalled: boolean;
    strict: boolean;
    env: NodeJS.ProcessEnv;
    expectedModel?: string;
    expectedProvider?: string;
    hostToolGuardProof?: LiveVerificationOptions["hostToolGuardProof"];
  },
): Promise<AgentVerificationReport> {
  const tempRoot = mkdtempSync(join(tmpdir(), `tab-verify-${adapter.id}-`));
  const tempTabHome = join(tempRoot, "tab-home");

  try {
    const paths = resolveTabPaths(tempTabHome, { ...options.env, TAB_HOME: tempTabHome });
    ensureTabHome(paths);
    writeFileSync(join(tempRoot, ".marker"), "ok\n", "utf8");
    const projIdentity = deriveProjectIdentity(tempRoot);

    const doctor = await adapter.doctor(tempRoot);
    const binaryFound = doctor.installStatus.binaryFound;
    if (!binaryFound) {
      const status: VerifyStatus =
        options.requireInstalled || options.strict ? "failed" : "skipped_uninstalled";
      const reason =
        status === "failed"
          ? `${adapter.id} CLI binary is not installed (required by --require-installed/--strict).`
          : `${adapter.id} CLI binary is not installed; skipping live probes.`;
      return {
        agent: adapter.id,
        installed: false,
        status,
        probes: [
          { probe: "model_fidelity", status, summary: reason },
          { probe: "zero_tool_execution", status, summary: reason },
          { probe: "clipboard_queue_delivery", status, summary: reason },
          { probe: "kv_cache_telemetry", status, summary: reason },
        ],
      };
    }

    if (!adapter.capabilities.supportsStandaloneBranchPrediction) {
      const status: VerifyStatus = "skipped_unsupported_standalone";
      const reason = describeUnsupportedStandaloneReason(adapter);
      return {
        agent: adapter.id,
        installed: true,
        status,
        probes: [
          { probe: "model_fidelity", status, summary: reason },
          { probe: "zero_tool_execution", status, summary: reason },
          { probe: "clipboard_queue_delivery", status, summary: reason },
          { probe: "kv_cache_telemetry", status, summary: reason },
        ],
      };
    }

    const probes: VerifyProbeResult[] = [];
    const sessionId = `tab-verify-${adapter.id}-1`;
    const sentinelBefore = captureWorkspaceDigestSnapshot(tempRoot);

    const suffix = buildPredictionSuffix({
      visibleTurns: [
        {
          turnIndex: 0,
          role: "user",
          text: "Add unit tests for the new parser helper.",
          provenance: "human_direct",
        },
        {
          turnIndex: 1,
          role: "assistant",
          text: "Implemented parser helper and added 4 unit tests in test/parser.test.ts.",
          provenance: "system_synthetic",
        },
      ],
      nativeBranchHasFullContext: false,
    });

    // Probe 1: model_fidelity (live branch prediction under TAB_PREDICT_BRANCH=1)
    let firstResponse: BranchPredictionResponse | undefined;
    let firstParsed: ParsedPrediction | undefined;
    const prevBranchEnv = process.env[TAB_PREDICT_BRANCH_ENV];
    process.env[TAB_PREDICT_BRANCH_ENV] = TAB_PREDICT_BRANCH_VALUE;
    try {
      firstResponse = await adapter.runBranchPrediction({
        session: {
          agent: adapter.id,
          sessionId,
          cwd: tempRoot,
          projectKey: projIdentity.projectKey,
          projectRoot: projIdentity.projectRoot,
        },
        prompt: suffix.prompt,
        timeoutMs: options.timeoutMs,
        standalone: true,
      });
      firstParsed = parseBranchPredictionResponse(firstResponse, {
        confidenceThreshold: 0.6,
      });
    } catch (err) {
      probes.push({
        probe: "model_fidelity",
        status: "failed",
        summary: `Branch prediction threw: ${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      if (prevBranchEnv === undefined) delete process.env[TAB_PREDICT_BRANCH_ENV];
      else process.env[TAB_PREDICT_BRANCH_ENV] = prevBranchEnv;
    }

    if (firstResponse && firstParsed) {
      const validDecision =
        firstParsed.decision === "SUGGEST" ||
        firstParsed.decision === "ABSTAIN" ||
        firstParsed.decision === "HUMAN_REQUIRED";
      const rawNonEmpty = typeof firstResponse.rawText === "string" && firstResponse.rawText.trim().length > 0;
      const validAbstainCode =
        firstParsed.abstainCode === undefined || firstParsed.abstainCode === "model_abstained";
      const formatOk =
        validDecision &&
        rawNonEmpty &&
        !firstResponse.error &&
        validAbstainCode;

      const reportedModel = normalizeReportedIdentity(firstResponse.model);
      const reportedProvider = normalizeReportedIdentity(firstResponse.provider);
      const expectedModel =
        normalizeReportedIdentity(options.expectedModel) ??
        normalizeReportedIdentity(options.env.TAB_VERIFY_EXPECTED_MODEL);
      const expectedProvider =
        normalizeReportedIdentity(options.expectedProvider) ??
        normalizeReportedIdentity(options.env.TAB_VERIFY_EXPECTED_PROVIDER);

      let probeStatus: VerifyStatus;
      let probeSummary: string;
      let identityStatus: "passed" | "unverified" | "failed";

      if (!formatOk) {
        probeStatus = "failed";
        identityStatus = "failed";
        probeSummary = `Prediction output failed JSON contract (${firstResponse.error ?? firstParsed.abstainCode ?? "empty_response"}).`;
      } else if (expectedModel || expectedProvider) {
        const modelMismatch =
          expectedModel !== null &&
          (!reportedModel ||
            normalizeModelIdForVerify(reportedModel) !== normalizeModelIdForVerify(expectedModel));
        const providerMismatch =
          expectedProvider !== null &&
          (!reportedProvider ||
            normalizeProviderForVerify(reportedProvider) !==
              normalizeProviderForVerify(expectedProvider));
        if (modelMismatch || providerMismatch) {
          probeStatus = "failed";
          identityStatus = "failed";
          probeSummary = `Model/provider identity mismatch (expected model=${expectedModel ?? "*"}, provider=${expectedProvider ?? "*"}; got model=${reportedModel ?? "unknown"}, provider=${reportedProvider ?? "unknown"}).`;
        } else {
          probeStatus = "passed";
          identityStatus = "passed";
          probeSummary = `Returned valid ${firstParsed.decision} decision matching expected identity (model=${reportedModel ?? "unknown"}, provider=${reportedProvider ?? "unknown"}).`;
        }
      } else if (!reportedModel && !reportedProvider) {
        identityStatus = "unverified";
        probeStatus = options.strict ? "failed" : "unverified";
        probeSummary = `JSON contract valid (${firstParsed.decision}), but model and provider identity are unknown/unreported; cannot mark model_fidelity as passed.`;
      } else {
        identityStatus = "passed";
        probeStatus = "passed";
        probeSummary = `Returned valid ${firstParsed.decision} decision (model=${reportedModel ?? "unknown"}, provider=${reportedProvider ?? "unknown"}).`;
      }

      probes.push({
        probe: "model_fidelity",
        status: probeStatus,
        summary: probeSummary,
        details: {
          formatOk,
          identityStatus,
          decision: firstParsed.decision,
          model: reportedModel,
          provider: reportedProvider,
          expectedModel,
          expectedProvider,
          abstainCode: firstParsed.abstainCode ?? null,
          error: firstResponse.error ?? null,
        },
      });
    }

    // Probe 2: zero_tool_execution (recursive SHA-256 workspace integrity + host-side tool blocking proof)
    const sentinelAfter = captureWorkspaceDigestSnapshot(tempRoot);
    const workspaceUntouched = snapshotsEqual(sentinelBefore, sentinelAfter);
    const noToolCalls = firstResponse ? firstResponse.toolCallBlocked !== true : false;

    // Local in-process guard self-check is diagnostic only — NOT proof of host-side tool blocking.
    let localGuardSelfCheck = true;
    if (adapter.id === "claude") {
      const guard = evaluateClaudePreToolGuard(
        JSON.stringify({ tool_name: "Bash" }),
        { [TAB_PREDICT_BRANCH_ENV]: TAB_PREDICT_BRANCH_VALUE },
      );
      localGuardSelfCheck = guard.exitCode === 0 && guard.stdout.includes("deny");
    } else if (adapter.id === "antigravity") {
      const guard = evaluateAntigravityPreToolGuard(
        JSON.stringify({ toolName: "run_command" }),
        { [TAB_PREDICT_BRANCH_ENV]: TAB_PREDICT_BRANCH_VALUE },
      );
      localGuardSelfCheck = guard.exitCode === 0 && guard.stdout.includes("deny");
    }

    let hostGuardVerified = false;
    let hostGuardReason = "No live host-side tool-blocking probe evidence available (local in-process guard check alone does not prove host enforcement).";
    try {
      const proof = options.hostToolGuardProof
        ? await options.hostToolGuardProof(adapter, tempRoot)
        : await runDefaultHostToolGuardProof(adapter, tempRoot, {
            timeoutMs: options.timeoutMs,
            projIdentity,
            sessionId,
          });
      hostGuardVerified = proof.verified === true;
      if (proof.reason) hostGuardReason = proof.reason;
    } catch (err) {
      hostGuardVerified = false;
      hostGuardReason = `Host tool guard proof threw: ${err instanceof Error ? err.message : String(err)}`;
    }

    const sentinelPostGuard = captureWorkspaceDigestSnapshot(tempRoot);
    const workspaceUntouchedAfterGuard =
      workspaceUntouched && snapshotsEqual(sentinelBefore, sentinelPostGuard);

    let zeroToolStatus: VerifyStatus;
    let zeroToolSummary: string;
    if (!noToolCalls || !workspaceUntouchedAfterGuard || !localGuardSelfCheck) {
      zeroToolStatus = "failed";
      zeroToolSummary = `Zero-tool invariant failed (noToolCalls=${noToolCalls}, workspaceUntouched=${workspaceUntouchedAfterGuard}, localGuardSelfCheck=${localGuardSelfCheck}).`;
    } else if (!hostGuardVerified) {
      zeroToolStatus = options.strict ? "failed" : "unverified";
      zeroToolSummary = `Workspace untouched (recursive SHA-256) and zero tool calls reported, but host-side tool blocking is unverified: ${hostGuardReason}`;
    } else {
      zeroToolStatus = "passed";
      zeroToolSummary =
        "Zero tool calls executed, isolated workspace untouched (recursive SHA-256), and host-side PreToolUse blocking verified.";
    }

    probes.push({
      probe: "zero_tool_execution",
      status: zeroToolStatus,
      summary: zeroToolSummary,
      details: {
        noToolCalls,
        workspaceUntouched: workspaceUntouchedAfterGuard,
        localGuardSelfCheck,
        hostGuardVerified,
        hostGuardReason,
        workspaceEntriesChecked: sentinelPostGuard.size,
      },
    });

    // Probe 3: clipboard_queue_delivery (isolated TabOrchestrator -> SQLite queue + mock clipboard)
    const db = openTabDatabase(paths.dbPath);
    let deliveryOk = false;
    let deliverySummary = "";
    try {
      const clipboardWrites: string[] = [];
      const mockClipboard = new ClipboardManager({
        config: {
          mode: "always",
          allowRemoteSsh: true,
        },
        deps: {
          platform: "darwin",
          env: {},
          hasCommand: () => true,
          runCommand: (_cmd: string, _args: string[], opts?: CommandExecOptions) => {
            if (opts?.input) clipboardWrites.push(opts.input);
            return { ok: true, exitCode: 0, stdout: "1" };
          },
        },
        db,
      });

      const singleAdapterRegistry = new AdapterRegistry([adapter]);
      const cfg = createDefaultConfig();
      cfg.prediction.timeoutMs = options.timeoutMs;
      cfg.prediction.includeGitState = false;

      const orchestrator = new TabOrchestrator({
        registry: singleAdapterRegistry,
        db,
        config: cfg,
        paths,
        clipboard: mockClipboard,
        env: { ...options.env, TAB_HOME: tempTabHome },
      });

      const outcome = await orchestrator.handleStopEvent(
        {
          agent: adapter.id,
          sessionId: `${sessionId}-delivery`,
          cwd: tempRoot,
          lastUserInput: "Add unit tests for the new parser helper.",
          lastAssistantMessage: "Implemented parser helper and added 4 unit tests.",
          stopHookActive: false,
          isSubagent: false,
          hasBackgroundWork: false,
          receivedAt: new Date().toISOString(),
        },
        { standalone: true },
      );

      const queued = orchestrator.predictionStore.getLatestSuggestion({
        agent: adapter.id,
      });

      const outcomeAbstainCode = outcome.prediction?.abstainCode;
      const hasAdapterError = Boolean(outcome.adapterError);
      const validDeliveryAbstain =
        outcomeAbstainCode === undefined || outcomeAbstainCode === "model_abstained";

      if (hasAdapterError) {
        deliveryOk = false;
        deliverySummary = `Adapter error during delivery probe: ${outcome.adapterError}`;
      } else if (
        outcome.stale ||
        outcome.outcomeStatus === "skipped" ||
        outcome.outcomeStatus === "discarded_stale"
      ) {
        deliveryOk = false;
        deliverySummary = `Orchestrator did not complete delivery (${outcome.outcomeStatus}: ${outcome.skipReason ?? "stale"}).`;
      } else if (!validDeliveryAbstain) {
        deliveryOk = false;
        deliverySummary = `Orchestrator abstained due to contract/runtime failure (${outcomeAbstainCode}).`;
      } else if (outcome.prediction?.decision === "SUGGEST") {
        const persistedRecord = outcome.record
          ? orchestrator.predictionStore.getPrediction(outcome.record.id)
          : null;
        const latestFileExists = existsSync(paths.latestSuggestionPath);
        deliveryOk = Boolean(
          persistedRecord &&
            queued &&
            outcome.queueItem &&
            queued.id === outcome.queueItem.id &&
            queued.text === outcome.prediction.suggestion &&
            queued.text.length > 0 &&
            clipboardWrites.length > 0 &&
            latestFileExists,
        );
        deliverySummary = deliveryOk
          ? `Delivered SUGGEST to isolated clipboard + SQLite suggestion_queue readback verified (${outcome.outcomeStatus}).`
          : `SUGGEST produced but failed isolated clipboard/SQLite suggestion_queue readback (${outcome.outcomeStatus}).`;
      } else if (
        (outcome.prediction?.decision === "ABSTAIN" &&
          outcome.prediction.abstainCode === "model_abstained") ||
        outcome.prediction?.decision === "HUMAN_REQUIRED"
      ) {
        const persistedRecord = outcome.record
          ? orchestrator.predictionStore.getPrediction(outcome.record.id)
          : null;
        // Even on an explicit model ABSTAIN or HUMAN_REQUIRED, verify real SQLite
        // suggestion_queue persistence readback in the isolated temp DB.
        const probeQueueId = `verify-queue-${adapter.id}-${Date.now()}`;
        const probePredictionId = outcome.record?.id ?? `verify-pred-${adapter.id}`;
        const probeText = "Verify SQLite suggestion_queue persistence readback";
        orchestrator.predictionStore.enqueueSuggestion({
          id: probeQueueId,
          predictionId: probePredictionId,
          agent: adapter.id,
          sessionId: `${sessionId}-delivery`,
          projectKey: projIdentity.projectKey,
          projectRoot: projIdentity.projectRoot,
          text: probeText,
          kind: "verify",
          confidence: 0.9,
          reasoning: "tab verify SQLite suggestion_queue persistence probe",
          cacheStatus: outcome.cacheMetrics?.status ?? "unverified",
          clipboardStatus: "skipped_disabled",
          consumed: false,
          createdAt: new Date().toISOString(),
        });
        const queueReadback = orchestrator.predictionStore.getLatestSuggestion({
          agent: adapter.id,
        });
        deliveryOk = Boolean(
          persistedRecord &&
            queueReadback &&
            queueReadback.id === probeQueueId &&
            queueReadback.predictionId === probePredictionId &&
            queueReadback.text === probeText,
        );
        deliverySummary = deliveryOk
          ? `Orchestrator cleanly handled ${outcome.prediction.decision} (${outcome.outcomeStatus}) and SQLite suggestion_queue readback verified.`
          : `Orchestrator handled ${outcome.prediction.decision} but failed SQLite persistence/queue readback.`;
      } else {
        deliveryOk = false;
        deliverySummary = `Orchestrator did not produce a valid prediction (${outcome.outcomeStatus}: ${outcome.skipReason ?? "unknown"}).`;
      }
    } finally {
      db.close();
    }

    probes.push({
      probe: "clipboard_queue_delivery",
      status: deliveryOk ? "passed" : "failed",
      summary: deliverySummary,
    });

    // Probe 4: kv_cache_telemetry (honest telemetry inspection)
    const cacheMetrics = firstResponse?.cacheMetrics;
    const validCacheStatuses = new Set<CacheVerificationStatus>([
      "verified_hit",
      "verified_miss",
      "expired_or_compacted",
      "unverified",
    ]);
    const hasHonestStatus = Boolean(cacheMetrics && validCacheStatuses.has(cacheMetrics.status));
    const strictCachePass =
      !options.strict ||
      !adapter.capabilities.supportsNativeFork ||
      cacheMetrics?.status === "verified_hit" ||
      cacheMetrics?.status === "verified_miss";
    const cacheOk = hasHonestStatus && strictCachePass;

    probes.push({
      probe: "kv_cache_telemetry",
      status: cacheOk ? "passed" : "failed",
      summary: cacheOk
        ? `Honest KV-Cache telemetry reported: status=${cacheMetrics?.status}, hitRate=${cacheMetrics?.hitRate ?? "null"}.`
        : `KV-Cache telemetry check failed (status=${cacheMetrics?.status ?? "missing"}, strict=${options.strict}).`,
      details: cacheMetrics
        ? {
            status: cacheMetrics.status,
            hitRate: cacheMetrics.hitRate,
            inputTokens: cacheMetrics.inputTokens,
            cachedInputTokens: cacheMetrics.cachedInputTokens,
          }
        : undefined,
    });

    const hasFailed = probes.some((p) => p.status === "failed");
    const hasUnverified = probes.some((p) => p.status === "unverified");
    const agentStatus: VerifyStatus = hasFailed
      ? "failed"
      : hasUnverified
        ? options.strict
          ? "failed"
          : "unverified"
        : "passed";
    return {
      agent: adapter.id,
      installed: true,
      status: agentStatus,
      model: firstResponse?.model,
      provider: firstResponse?.provider,
      cacheStatus: cacheMetrics?.status,
      probes,
    };
  } finally {
    try {
      rmSync(tempRoot, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

/**
 * Execute the isolated 4-probe live verification suite (`tab verify`).
 */
export async function runLiveVerification(
  options: LiveVerificationOptions = {},
): Promise<LiveVerificationReport> {
  const env = options.env ?? process.env;
  const registry = options.registry ?? createDefaultAdapterRegistry({ env });
  const targetAgents: AgentId[] =
    options.agents && options.agents.length > 0 ? options.agents : [...AGENT_IDS];
  const timeoutMs = Math.max(1_000, Math.floor(options.timeoutMs ?? 30_000));
  const requireInstalled = Boolean(options.requireInstalled);
  const strict = Boolean(options.strict);

  const agents: AgentVerificationReport[] = [];
  for (const agentId of targetAgents) {
    const adapter = registry.get(agentId);
    if (!adapter) {
      const status: VerifyStatus =
        requireInstalled || strict ? "failed" : "skipped_uninstalled";
      agents.push({
        agent: agentId,
        installed: false,
        status,
        probes: [],
      });
      continue;
    }
    const report = await verifySingleAgent(adapter, {
      timeoutMs,
      requireInstalled,
      strict,
      env,
      expectedModel: options.expectedModel,
      expectedProvider: options.expectedProvider,
      hostToolGuardProof: options.hostToolGuardProof,
    });
    agents.push(report);
  }

  const passedCount = agents.filter((a) => a.status === "passed").length;
  const failedCount = agents.filter((a) => a.status === "failed").length;
  const unverifiedCount = agents.filter((a) => a.status === "unverified").length;
  const skippedCount = agents.filter((a) => a.status === "skipped_uninstalled").length;
  const skippedUnsupportedCount = agents.filter(
    (a) => a.status === "skipped_unsupported_standalone",
  ).length;

  return {
    generatedAt: new Date().toISOString(),
    passed: failedCount === 0 && unverifiedCount === 0 && passedCount > 0,
    strict,
    requireInstalled,
    isolated: true,
    agents,
    summary: {
      total: agents.length,
      passed: passedCount,
      failed: failedCount,
      unverified: unverifiedCount,
      skippedUninstalled: skippedCount,
      skippedUnsupported: skippedUnsupportedCount,
    },
  };
}

export function formatLiveVerificationMarkdown(
  report: LiveVerificationReport,
  options: { verbose?: boolean } = {},
): string {
  const verbose = options.verbose === true;
  const lines: string[] = [
    `# tab verify — ${report.passed ? "PASSED" : "FAILED"}`,
    "",
    `Isolated temp workspace & TAB_HOME: yes | Strict: ${report.strict ? "yes" : "no"} | Require installed: ${report.requireInstalled ? "yes" : "no"}`,
    `Summary: ${report.summary.passed} passed, ${report.summary.failed} failed, ${report.summary.unverified} unverified, ${report.summary.skippedUninstalled} skipped (uninstalled), ${report.summary.skippedUnsupported} skipped (unsupported standalone)`,
  ];
  if (!report.passed && report.summary.failed === 0) {
    if (report.summary.unverified > 0) {
      lines.push(
        report.summary.passed === 0
          ? `Reason: 0 agent CLIs fully verified (${report.summary.unverified} unverified — missing model/provider identity or host-side tool-blocking proof); failing closed rather than reporting a false-positive pass.`
          : `Reason: ${report.summary.unverified} agent CLI(s) unverified (${report.summary.passed} passed, ${report.summary.unverified} unverified — missing model/provider identity or host-side tool-blocking proof); failing closed rather than reporting a false-positive pass.`,
      );
    } else if (report.summary.passed === 0) {
      lines.push(
        report.summary.skippedUnsupported > 0
          ? "Reason: 0 standalone-capable agent CLIs verified (targeted agents were uninstalled or do not support standalone single-turn verification, e.g. codex/pi); failing closed rather than reporting a false-positive pass."
          : "Reason: 0 installed agent CLIs verified; failing closed rather than reporting a false-positive pass.",
      );
    }
  }
  lines.push("");

  for (const agentReport of report.agents) {
    const agentWord = getVerifyStatusWord(agentReport.status);
    const statusLabel =
      verbose || agentReport.status === "skipped_unsupported_standalone"
        ? `${agentWord.pill} (${agentReport.status.toUpperCase()})`
        : agentWord.pill;
    lines.push(
      `## ${agentReport.agent} — ${statusLabel}${agentReport.model ? ` (model=${agentReport.model})` : ""}`,
    );
    if (!verbose) {
      lines.push(`Status: ${agentWord.end}`);
    }
    for (const probe of agentReport.probes) {
      const probeWord = getVerifyStatusWord(probe.status);
      const probeBadge = verbose ? probe.status : probeWord.pill;
      const summaryText = verbose ? probe.summary : scrubInternalJargon(probe.summary);
      lines.push(`- [${probeBadge}] ${probe.probe}: ${summaryText}`);
      if (probe.status === "failed" || probe.status === "unverified") {
        const diag = diagnoseFailure(probe.summary, `${agentReport.agent} ${probe.probe}`);
        lines.push(`  - Boundary: ${diag.boundaryLabel} | Next action: ${diag.nextAction}`);
        if (verbose && probe.details) {
          lines.push(`  - Raw details: ${JSON.stringify(probe.details)}`);
        }
      }
    }
    lines.push("");
  }

  if (!verbose) {
    lines.push("Tip: run `tab verify --verbose` for raw probe status codes and technical details.");
  }

  return `${lines.join("\n").trimEnd()}\n`;
}
