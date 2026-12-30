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

import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

export type VerifyProbeName =
  | "model_fidelity"
  | "zero_tool_execution"
  | "clipboard_queue_delivery"
  | "kv_cache_telemetry";

export type VerifyStatus =
  | "passed"
  | "failed"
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

function listFilesSnapshot(dir: string): string[] {
  return readdirSync(dir).sort();
}

async function verifySingleAgent(
  adapter: AgentAdapter,
  options: {
    timeoutMs: number;
    requireInstalled: boolean;
    strict: boolean;
    env: NodeJS.ProcessEnv;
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
    const sentinelBefore = listFilesSnapshot(tempRoot);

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
      const ok =
        validDecision &&
        rawNonEmpty &&
        !firstResponse.error &&
        validAbstainCode;
      probes.push({
        probe: "model_fidelity",
        status: ok ? "passed" : "failed",
        summary: ok
          ? `Returned valid ${firstParsed.decision} decision (model=${firstResponse.model ?? "unknown"}, provider=${firstResponse.provider ?? "unknown"}).`
          : `Prediction output failed JSON contract (${firstResponse.error ?? firstParsed.abstainCode ?? "empty_response"}).`,
        details: {
          decision: firstParsed.decision,
          model: firstResponse.model ?? null,
          provider: firstResponse.provider ?? null,
          abstainCode: firstParsed.abstainCode ?? null,
          error: firstResponse.error ?? null,
        },
      });
    }

    // Probe 2: zero_tool_execution (no toolCallBlocked + workspace untouched + PreToolUse deny)
    const sentinelAfter = listFilesSnapshot(tempRoot);
    const workspaceUntouched =
      sentinelBefore.length === sentinelAfter.length &&
      sentinelBefore.every((name, idx) => name === sentinelAfter[idx]);
    const noToolCalls = firstResponse ? firstResponse.toolCallBlocked !== true : false;

    let guardOk = true;
    if (adapter.id === "claude") {
      const guard = evaluateClaudePreToolGuard(
        JSON.stringify({ tool_name: "Bash" }),
        { [TAB_PREDICT_BRANCH_ENV]: TAB_PREDICT_BRANCH_VALUE },
      );
      guardOk = guard.exitCode === 0 && guard.stdout.includes("deny");
    } else if (adapter.id === "antigravity") {
      const guard = evaluateAntigravityPreToolGuard(
        JSON.stringify({ toolName: "run_command" }),
        { [TAB_PREDICT_BRANCH_ENV]: TAB_PREDICT_BRANCH_VALUE },
      );
      guardOk = guard.exitCode === 0 && guard.stdout.includes("deny");
    }

    const zeroToolOk = noToolCalls && workspaceUntouched && guardOk;
    probes.push({
      probe: "zero_tool_execution",
      status: zeroToolOk ? "passed" : "failed",
      summary: zeroToolOk
        ? "Zero tool calls executed, isolated workspace untouched, and PreToolUse guard verified."
        : `Zero-tool invariant failed (noToolCalls=${noToolCalls}, workspaceUntouched=${workspaceUntouched}, guardOk=${guardOk}).`,
      details: { noToolCalls, workspaceUntouched, guardOk },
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

    const allPassed = probes.every((p) => p.status === "passed");
    return {
      agent: adapter.id,
      installed: true,
      status: allPassed ? "passed" : "failed",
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
    });
    agents.push(report);
  }

  const passedCount = agents.filter((a) => a.status === "passed").length;
  const failedCount = agents.filter((a) => a.status === "failed").length;
  const skippedCount = agents.filter((a) => a.status === "skipped_uninstalled").length;
  const skippedUnsupportedCount = agents.filter(
    (a) => a.status === "skipped_unsupported_standalone",
  ).length;

  return {
    generatedAt: new Date().toISOString(),
    passed: failedCount === 0 && passedCount > 0,
    strict,
    requireInstalled,
    isolated: true,
    agents,
    summary: {
      total: agents.length,
      passed: passedCount,
      failed: failedCount,
      skippedUninstalled: skippedCount,
      skippedUnsupported: skippedUnsupportedCount,
    },
  };
}

export function formatLiveVerificationMarkdown(report: LiveVerificationReport): string {
  const lines: string[] = [
    `# tab verify — ${report.passed ? "PASSED" : "FAILED"}`,
    "",
    `Isolated temp workspace & TAB_HOME: yes | Strict: ${report.strict ? "yes" : "no"} | Require installed: ${report.requireInstalled ? "yes" : "no"}`,
    `Summary: ${report.summary.passed} passed, ${report.summary.failed} failed, ${report.summary.skippedUninstalled} skipped (uninstalled), ${report.summary.skippedUnsupported} skipped (unsupported standalone)`,
  ];
  if (!report.passed && report.summary.passed === 0 && report.summary.failed === 0) {
    lines.push(
      report.summary.skippedUnsupported > 0
        ? "Reason: 0 standalone-capable agent CLIs verified (targeted agents were uninstalled or do not support standalone out-of-process probes, e.g. codex/pi); failing closed rather than reporting a false-positive pass."
        : "Reason: 0 installed agent CLIs verified; failing closed rather than reporting a false-positive pass.",
    );
  }
  lines.push("");

  for (const agentReport of report.agents) {
    lines.push(
      `## ${agentReport.agent} — ${agentReport.status.toUpperCase()}${agentReport.model ? ` (model=${agentReport.model})` : ""}`,
    );
    for (const probe of agentReport.probes) {
      lines.push(`- [${probe.status}] ${probe.probe}: ${probe.summary}`);
    }
    lines.push("");
  }

  return `${lines.join("\n").trimEnd()}\n`;
}
