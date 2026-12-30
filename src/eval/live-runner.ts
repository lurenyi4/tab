/**
 * Live adapter replay runner for `tab eval --live`.
 *
 * Executes each masked historical replay sample through a real `AgentAdapter`
 * on an ephemeral read-only branch (with `transcriptPath` omitted so the live
 * adapter can NEVER peek at future turns on disk), parses the JSON response
 * through the exact production `parseBranchPredictionResponse` pipeline, and
 * preserves honest provider `cacheMetrics`.
 *
 * Zero mutations to user sessions, clipboard, or SQLite history.
 */

import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import type { AdapterRegistry } from "../adapters/registry.ts";
import {
  TAB_PREDICT_BRANCH_ENV,
  TAB_PREDICT_BRANCH_VALUE,
  type BranchPredictionResponse,
} from "../adapters/types.ts";
import {
  deriveProjectIdentity,
  type AgentId,
  type SessionRef,
} from "../core/index.ts";
import { parseBranchPredictionResponse } from "../predictor/parser.ts";
import {
  makeUnverifiedOfflineCacheMetrics,
  type ReplayModelRunner,
  type ReplayPredictorInput,
} from "./baselines.ts";

export interface LiveAdapterReplayRunnerOptions {
  registry: AdapterRegistry;
  /** Working directory for ephemeral read-only branch invocation (default `process.cwd()`). */
  cwd?: string;
  /** Per-sample timeout in milliseconds (default 30_000). */
  timeoutMs?: number;
  /** Optional explicit agent override (defaults to each sample's `sample.agent`). */
  agent?: AgentId;
  /** Optional abort signal to cancel in-flight live eval runs. */
  signal?: AbortSignal;
}

export function formatUnsupportedStandaloneReplayError(
  agent: AgentId,
  displayName?: string,
): string {
  if (agent === "codex") {
    return (
      'Live standalone replay (`tab eval --live`) is not supported for "codex" because ' +
      "Codex `thread/sample` requires an active app-server daemon thread and `expectedTurnId`. " +
      "Re-run with `--agent claude` or `--agent antigravity`, or omit `--live` for offline replay."
    );
  }
  if (agent === "pi") {
    return (
      'Live standalone replay (`tab eval --live`) is not supported for "pi" because ' +
      "Pi Form A branch prediction requires the in-process Pi Extension API (`tab-intent/pi-extension`) with a live runtimeHandle. " +
      "Re-run with `--agent claude` or `--agent antigravity`, or omit `--live` for offline replay."
    );
  }
  return (
    `Live standalone replay (\`tab eval --live\`) is not supported for "${agent}" (${displayName ?? agent}) ` +
    "because this adapter does not support standalone out-of-process branch predictions. " +
    "Re-run with `--agent claude` or `--agent antigravity`, or omit `--live` for offline replay."
  );
}

/**
 * Create a leak-free `ReplayModelRunner` backed by real installed `AgentAdapter`s.
 *
 * Only invoked when the user explicitly runs `tab eval --live`.
 */
export function createLiveAdapterReplayRunner(
  options: LiveAdapterReplayRunnerOptions,
): ReplayModelRunner {
  const cwd = resolve(options.cwd ?? process.cwd());
  const identity = deriveProjectIdentity(cwd);
  const timeoutMs = Math.max(1_000, Math.floor(options.timeoutMs ?? 30_000));

  return async (input: ReplayPredictorInput) => {
    const targetAgent = options.agent ?? input.sample.agent;
    const adapter = options.registry.get(targetAgent);
    if (!adapter) {
      throw new Error(
        `Live replay runner cannot execute sample for unregistered agent "${targetAgent}".`,
      );
    }
    if (!adapter.capabilities.supportsStandaloneBranchPrediction) {
      throw new Error(
        formatUnsupportedStandaloneReplayError(targetAgent, adapter.capabilities.displayName),
      );
    }

    // Ephemeral synthetic session with NO transcriptPath so the adapter cannot
    // inspect future turns from disk (strictly leak-free).
    const ephemeralSession: SessionRef = {
      agent: targetAgent,
      sessionId: `tab-eval-live-${randomUUID().slice(0, 12)}`,
      cwd: identity.cwd,
      projectKey: input.sample.projectKey || identity.projectKey,
      projectRoot: identity.projectRoot,
      transcriptPath: undefined,
    };

    const prevBranchEnv = process.env[TAB_PREDICT_BRANCH_ENV];
    process.env[TAB_PREDICT_BRANCH_ENV] = TAB_PREDICT_BRANCH_VALUE;
    let response: BranchPredictionResponse;
    try {
      response = await adapter.runBranchPrediction({
        session: ephemeralSession,
        prompt: input.promptSuffix,
        timeoutMs,
        signal: options.signal,
        standalone: true,
      });
    } finally {
      if (prevBranchEnv === undefined) {
        delete process.env[TAB_PREDICT_BRANCH_ENV];
      } else {
        process.env[TAB_PREDICT_BRANCH_ENV] = prevBranchEnv;
      }
    }

    const parsed = parseBranchPredictionResponse(response, {
      confidenceThreshold: 0.6,
    });

    return {
      prediction: parsed,
      cacheMetrics:
        parsed.cacheMetrics ??
        makeUnverifiedOfflineCacheMetrics("live_adapter returned no cacheMetrics"),
    };
  };
}
