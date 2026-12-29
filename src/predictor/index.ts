/**
 * Predictor Engine barrel exports & Form A adapter orchestration helper.
 */

import {
  DEFAULT_PREDICTION_CONFIG,
  type ObjectiveProjectState,
  type PredictionConfig,
  type SessionRef,
  type VisibleTurn,
} from "../core/index.ts";
import type {
  AgentAdapter,
  BranchPredictionResponse,
} from "../adapters/types.ts";
import {
  buildPredictionSuffix,
  type BuiltPredictionSuffix,
} from "./prompt-builder.ts";
import {
  parseBranchPredictionResponse,
  type ParsedPrediction,
} from "./parser.ts";
import type { HistorySnippetInput } from "./dialogue.ts";

export * from "./dialogue.ts";
export * from "./prompt-builder.ts";
export * from "./parser.ts";
export * from "./context-window.ts";
export * from "./orchestrator.ts";

export interface RunBranchPredictionPipelineInput {
  adapter: AgentAdapter;
  session: SessionRef;
  visibleTurns?: readonly VisibleTurn[];
  soulPack?: string | null;
  projectHistorySnippets?: readonly HistorySnippetInput[];
  objectiveProjectState?: ObjectiveProjectState | null;
  pendingDialog?: string | null;
  remainingContextTokens?: number;
  expectedTurnId?: string;
  expectedFingerprint?: string;
  predictionConfig?: Partial<PredictionConfig>;
  signal?: AbortSignal;
  runtimeHandle?: unknown;
}

export interface RunBranchPredictionPipelineResult {
  prediction: ParsedPrediction;
  suffix: BuiltPredictionSuffix;
  response: BranchPredictionResponse;
  stale: boolean;
}

/**
 * End-to-end Form A prediction pipeline:
 * 1. Builds KV-Cache-friendly trailing suffix (`buildPredictionSuffix`)
 * 2. Executes host adapter's ephemeral read-only branch (`adapter.runBranchPrediction`)
 * 3. Strictly parses & safety-gates output (`parseBranchPredictionResponse`)
 */
export async function runBranchPredictionPipeline(
  input: RunBranchPredictionPipelineInput,
): Promise<RunBranchPredictionPipelineResult> {
  const cfg: PredictionConfig = {
    ...DEFAULT_PREDICTION_CONFIG,
    ...input.predictionConfig,
  };

  const suffix = buildPredictionSuffix({
    soulPack: input.soulPack,
    soulMaxTokens: cfg.soulMaxTokens,
    projectHistorySnippets: input.projectHistorySnippets,
    projectKey: input.session.projectKey,
    visibleTurns: input.visibleTurns,
    nativeBranchHasFullContext: input.adapter.capabilities.supportsNativeFork,
    remainingContextTokens: input.remainingContextTokens,
    visibleTurnsLimit: cfg.visibleTurnsLimit,
    objectiveProjectState: cfg.includeGitState ? input.objectiveProjectState : null,
    pendingDialog: input.pendingDialog,
    maxContextChars: cfg.maxContextChars,
  });

  const response = await input.adapter.runBranchPrediction({
    session: input.session,
    prompt: suffix.prompt,
    expectedTurnId: input.expectedTurnId,
    expectedFingerprint: input.expectedFingerprint,
    timeoutMs: cfg.timeoutMs,
    signal: input.signal,
    runtimeHandle: input.runtimeHandle,
  });

  const prediction = parseBranchPredictionResponse(response, {
    confidenceThreshold: cfg.confidenceThreshold,
  });

  return {
    prediction,
    suffix,
    response,
    stale: response.stale,
  };
}
