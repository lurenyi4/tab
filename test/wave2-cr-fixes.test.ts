import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { parseAntigravityTranscript } from "../src/adapters/antigravity/transcript.ts";
import { parseClaudeTranscript } from "../src/adapters/claude/transcript.ts";
import { parseCodexTranscript } from "../src/adapters/codex/transcript.ts";
import {
  PI_LIVE_HANDLE_BRAND,
  runPiInProcessBranchPrediction,
  type PiExtensionContext,
  type PiLivePredictionHandle,
  type PiModel,
} from "../src/adapters/pi/extension.ts";
import { parsePiTranscript } from "../src/adapters/pi/transcript.ts";
import {
  mergeContextWindow,
  reconcilePostBranchContextWindow,
} from "../src/predictor/context-window.ts";
import { SoulCalibrator } from "../src/soul/calibrator.ts";
import { classifyIntentAction, compareFeedback } from "../src/soul/feedback.ts";
import { SoulStore } from "../src/soul/soul-store.ts";
import { openTabDatabase } from "../src/storage/db.ts";
import { HistoryStore } from "../src/storage/history-store.ts";
import { PredictionStore } from "../src/storage/prediction-store.ts";

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeCacheMetrics() {
  return {
    status: "verified_hit" as const,
    inputTokens: 1000,
    cachedInputTokens: 900,
    cacheCreationInputTokens: 0,
    outputTokens: 50,
    hitRate: 0.9,
    extraCostUsd: null,
    prefixConsistent: true,
    latencyMs: 100,
  };
}

function makePiHandle(options: {
  idle?: boolean;
  leafId?: string;
  baseLeafId?: string;
  mutateDuringStream?: boolean;
  assistantResponseModel?: string;
  assistantProvider?: string;
}): PiLivePredictionHandle {
  const model: PiModel = {
    id: "claude-sonnet-4",
    provider: "anthropic",
    api: "anthropic-messages",
  };
  let currentLeaf = options.leafId ?? "leaf-1";
  const mutationController = new AbortController();

  const ctx: PiExtensionContext = {
    cwd: "/tmp/proj-pi",
    model,
    thinkingLevel: "off",
    isIdle: () => options.idle ?? true,
    sessionManager: {
      getSessionId: () => "pi-sess-cr-w2-1",
      getSessionFile: () => undefined,
      getCwd: () => "/tmp/proj-pi",
      getLeafId: () => currentLeaf,
      getBranch: () => [],
      buildSessionProjection: () => ({
        entries: [],
        messages: [
          { role: "user", content: "Continue implementing", timestamp: 1000 },
          {
            role: "assistant",
            content: [{ type: "text", text: "Done." }],
            stopReason: "stop",
            timestamp: 1100,
          },
        ],
      }),
    },
    modelRegistry: {
      streamSimple: () => ({
        result: async () => {
          if (options.mutateDuringStream) {
            currentLeaf = "leaf-2-mutated";
          }
          return {
            role: "assistant",
            content: [{ type: "text", text: '{"decision":"ABSTAIN"}' }],
            stopReason: "stop",
            responseId: "resp-mutated-1",
            ...(options.assistantResponseModel ? { responseModel: options.assistantResponseModel } : {}),
            ...(options.assistantProvider ? { provider: options.assistantProvider } : {}),
            timestamp: 1200,
          };
        },
      }),
    },
  };

  return {
    brand: PI_LIVE_HANDLE_BRAND,
    pi: { on: () => {} },
    ctx,
    baseLeafId: options.baseLeafId ?? "leaf-1",
    baseModelId: model.id,
    baseProvider: model.provider,
    mutationController,
    capturedContextMessages: null,
    lastAssistantMessage: null,
    recordUsageInPi: false,
  };
}

describe("Wave 2 Seat 2 CR Fixes (CR-W2-1 .. CR-W2-4)", () => {
  it("CR-W2-1: Pi mutation-abort paths emit configuredModel/configuredProvider without backfilling model/provider", async () => {
    const resBefore = await runPiInProcessBranchPrediction(
      makePiHandle({ idle: false }),
      "Predict next",
    );
    assert.equal(resBefore.stale, true);
    assert.equal(resBefore.model, undefined);
    assert.equal(resBefore.provider, undefined);
    assert.equal(resBefore.configuredModel, "claude-sonnet-4");
    assert.equal(resBefore.configuredProvider, "anthropic");

    const resDuringUnreported = await runPiInProcessBranchPrediction(
      makePiHandle({ mutateDuringStream: true }),
      "Predict next",
    );
    assert.equal(resDuringUnreported.stale, true);
    assert.equal(resDuringUnreported.model, undefined);
    assert.equal(resDuringUnreported.provider, undefined);
    assert.equal(resDuringUnreported.configuredModel, "claude-sonnet-4");
    assert.equal(resDuringUnreported.configuredProvider, "anthropic");

    const resDuringReported = await runPiInProcessBranchPrediction(
      makePiHandle({
        mutateDuringStream: true,
        assistantResponseModel: "claude-sonnet-4-20250514",
        assistantProvider: "anthropic",
      }),
      "Predict next",
    );
    assert.equal(resDuringReported.stale, true);
    assert.equal(resDuringReported.model, "claude-sonnet-4-20250514");
    assert.equal(resDuringReported.provider, "anthropic");
    assert.equal(resDuringReported.configuredModel, "claude-sonnet-4");
    assert.equal(resDuringReported.configuredProvider, "anthropic");
  });

  it("CR-W2-2: Initial full JSONL reads preserve partial EOF lines across all 4 transcript parsers", async () => {
    const dir = makeTempDir("tab-cr-w2-2-");
    try {
      // 1. Claude (fromByteOffset = undefined)
      const claudeFile = join(dir, "claude-sess.jsonl");
      const claudeL1 = `${JSON.stringify({
        type: "user",
        uuid: "u1",
        sessionId: "claude-sess",
        cwd: dir,
        timestamp: "2027-01-02T00:00:01Z",
        message: { role: "user", content: "First Claude prompt" },
      })}\n`;
      const claudeL2 = `${JSON.stringify({
        type: "user",
        uuid: "u2",
        sessionId: "claude-sess",
        cwd: dir,
        timestamp: "2027-01-02T00:00:02Z",
        message: { role: "user", content: "Flushed Claude prompt" },
      })}\n`;
      const claudeSplit = Math.floor(claudeL2.length / 2);
      writeFileSync(claudeFile, claudeL1 + claudeL2.slice(0, claudeSplit), "utf8");
      const c1 = await parseClaudeTranscript(claudeFile);
      assert.equal(c1.turns.length, 1);
      assert.equal(c1.nextByteOffset, Buffer.byteLength(claudeL1, "utf8"));
      appendFileSync(claudeFile, claudeL2.slice(claudeSplit), "utf8");
      const c2 = await parseClaudeTranscript(claudeFile, { fromByteOffset: c1.nextByteOffset });
      assert.equal(c2.turns.length, 1);
      assert.equal(c2.turns[0]?.text, "Flushed Claude prompt");

      // 2. Codex (fromByteOffset = 0)
      const codexFile = join(dir, "rollout-2027-01-02-codex-sess.jsonl");
      const codexL1 =
        `${JSON.stringify({ type: "session_meta", payload: { id: "codex-sess", cwd: dir } })}\n` +
        `${JSON.stringify({
          type: "event_msg",
          timestamp: "2027-01-02T00:00:01Z",
          payload: { type: "user_message", message: "First Codex prompt" },
        })}\n`;
      const codexL2 = `${JSON.stringify({
        type: "event_msg",
        timestamp: "2027-01-02T00:00:02Z",
        payload: { type: "user_message", message: "Flushed Codex prompt" },
      })}\n`;
      const codexSplit = Math.floor(codexL2.length / 2);
      writeFileSync(codexFile, codexL1 + codexL2.slice(0, codexSplit), "utf8");
      const x1 = await parseCodexTranscript(codexFile, { fromByteOffset: 0 });
      assert.equal(x1.turns.length, 1);
      assert.equal(x1.nextByteOffset, Buffer.byteLength(codexL1, "utf8"));
      appendFileSync(codexFile, codexL2.slice(codexSplit), "utf8");
      const x2 = await parseCodexTranscript(codexFile, { fromByteOffset: x1.nextByteOffset });
      assert.equal(x2.turns.length, 1);
      assert.equal(x2.turns[0]?.text, "Flushed Codex prompt");

      // 3. Antigravity (fromByteOffset = undefined)
      const agyFile = join(dir, "transcript.jsonl");
      const agyL1 = `${JSON.stringify({
        step_index: 1,
        type: "USER_INPUT",
        content: "First Antigravity prompt",
        created_at: "2027-01-02T00:00:01Z",
      })}\n`;
      const agyL2 = `${JSON.stringify({
        step_index: 2,
        type: "USER_INPUT",
        content: "Flushed Antigravity prompt",
        created_at: "2027-01-02T00:00:02Z",
      })}\n`;
      const agySplit = Math.floor(agyL2.length / 2);
      writeFileSync(agyFile, agyL1 + agyL2.slice(0, agySplit), "utf8");
      const a1 = await parseAntigravityTranscript(agyFile);
      assert.equal(a1.turns.length, 1);
      assert.equal(a1.nextByteOffset, Buffer.byteLength(agyL1, "utf8"));
      appendFileSync(agyFile, agyL2.slice(agySplit), "utf8");
      const a2 = await parseAntigravityTranscript(agyFile, { fromByteOffset: a1.nextByteOffset });
      assert.equal(a2.turns.length, 1);
      assert.equal(a2.turns[0]?.text, "Flushed Antigravity prompt");

      // 4. Pi (fromByteOffset = 0)
      const piFile = join(dir, "2027-01-02_pi-sess.jsonl");
      const piL1 =
        `${JSON.stringify({ type: "session", id: "pi-sess", cwd: dir })}\n` +
        `${JSON.stringify({
          type: "message",
          id: "u1",
          parentId: null,
          timestamp: "2027-01-02T00:00:01Z",
          message: { role: "user", content: [{ type: "text", text: "First Pi prompt" }] },
        })}\n`;
      const piL2 = `${JSON.stringify({
        type: "message",
        id: "u2",
        parentId: "u1",
        timestamp: "2027-01-02T00:00:02Z",
        message: { role: "user", content: [{ type: "text", text: "Flushed Pi prompt" }] },
      })}\n`;
      const piSplit = Math.floor(piL2.length / 2);
      writeFileSync(piFile, piL1 + piL2.slice(0, piSplit), "utf8");
      const p1 = await parsePiTranscript(piFile, { fromByteOffset: 0 });
      assert.equal(p1.turns.length, 1);
      assert.equal(p1.nextByteOffset, Buffer.byteLength(piL1, "utf8"));
      appendFileSync(piFile, piL2.slice(piSplit), "utf8");
      const p2 = await parsePiTranscript(piFile, {
        fromByteOffset: p1.nextByteOffset,
        lastRecordId: p1.lastRecordId,
      });
      assert.equal(p2.turns.length, 1);
      assert.equal(p2.turns[0]?.text, "Flushed Pi prompt");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("CR-W2-3: nominal_fallback never overrides real measured maxTokens in context-window reconciliation", () => {
    const preBranchNominal = mergeContextWindow(
      undefined,
      { usedTokens: 42_000 },
      "claude-sonnet-4",
    );
    assert.equal(preBranchNominal?.maxTokens, 200_000);
    assert.equal(preBranchNominal?.maxTokensSource, "nominal_fallback");
    assert.equal(preBranchNominal?.maxTokensNominal, true);

    const reconciled = reconcilePostBranchContextWindow(
      preBranchNominal,
      {
        model: "claude-sonnet-4",
        contextWindow: { usedTokens: 42_500, maxTokens: 1_000_000 },
        cacheMetrics: makeCacheMetrics(),
      },
      "claude-sonnet-4",
    );
    assert.equal(reconciled?.maxTokens, 1_000_000);
    assert.equal(reconciled?.maxTokensSource, "response");
    assert.equal(reconciled?.maxTokensNominal, false);

    // Real host-measured pre-branch limit still beats response limit
    const preBranchReal = mergeContextWindow(
      { usedTokens: 42_000, maxTokens: 500_000 },
      undefined,
      "claude-sonnet-4",
    );
    const reconciledRealHost = reconcilePostBranchContextWindow(
      preBranchReal,
      {
        model: "claude-sonnet-4",
        contextWindow: { maxTokens: 1_000_000 },
        cacheMetrics: makeCacheMetrics(),
      },
      "claude-sonnet-4",
    );
    assert.equal(reconciledRealHost?.maxTokens, 500_000);
    assert.equal(reconciledRealHost?.maxTokensSource, "host");
    assert.equal(reconciledRealHost?.maxTokensNominal, false);

    // Sibling: nominal hostWindow never overrides real transcriptWindow in mergeContextWindow
    const mergedSibling = mergeContextWindow(
      {
        usedTokens: 10_000,
        maxTokens: 200_000,
        maxTokensSource: "nominal_fallback",
        maxTokensNominal: true,
      },
      { maxTokens: 1_000_000 },
      "claude-sonnet-4",
    );
    assert.equal(mergedSibling?.maxTokens, 1_000_000);
    assert.equal(mergedSibling?.maxTokensSource, "transcript");
    assert.equal(mergedSibling?.maxTokensNominal, false);
  });

  it("CR-W2-4: clause-local EN/ZH negation blocks classifyIntentAction, editInsight, and calibrator promotion", () => {
    assert.equal(
      classifyIntentAction("Continue implementing, don't run tests").includes("run_tests"),
      false,
    );
    assert.equal(classifyIntentAction("继续实现，不要跑测试").includes("run_tests"), false);
    assert.equal(classifyIntentAction("继续实现，先别跑单测").includes("run_tests"), false);
    assert.equal(
      classifyIntentAction("Continue implementing, don't check callers").includes(
        "check_callers_or_impact",
      ),
      false,
    );
    assert.equal(
      classifyIntentAction("继续实现，不用检查调用方").includes("check_callers_or_impact"),
      false,
    );

    const cmpEnNeg = compareFeedback({
      predictedDecision: "SUGGEST",
      predictedText: "Continue implementing",
      actualUserText: "Continue implementing, don't run tests",
    });
    assert.equal(cmpEnNeg.editInsight?.startsWith("added_verification:") ?? false, false);

    const cmpZhNeg = compareFeedback({
      predictedDecision: "SUGGEST",
      predictedText: "继续实现",
      actualUserText: "继续实现，不要跑测试",
    });
    assert.equal(cmpZhNeg.editInsight?.startsWith("added_verification:") ?? false, false);

    // Positive contrast clauses still classify & emit added_verification
    assert.equal(classifyIntentAction("Don't refactor, run tests").includes("run_tests"), true);
    assert.equal(classifyIntentAction("不要重构，先跑单测").includes("run_tests"), true);
    const cmpPos = compareFeedback({
      predictedDecision: "SUGGEST",
      predictedText: "Continue implementing",
      actualUserText: "Continue implementing, run tests",
    });
    assert.equal(cmpPos.editInsight?.startsWith("added_verification:"), true);

    // Calibrator defense-in-depth: pre-existing calibration_records rows carrying
    // `editInsight: "added_verification:..."` with negated EN/ZH text must NOT promote the rule.
    const dir = makeTempDir("tab-cr-w2-4-");
    const db = openTabDatabase(join(dir, "tab.db"));
    try {
      const historyStore = new HistoryStore(db);
      const predictionStore = new PredictionStore(db);
      const soulStore = new SoulStore({ soulPath: join(dir, "SOUL.md"), db });
      const calibrator = new SoulCalibrator({
        soulStore,
        historyStore,
        predictionStore,
        minEvidenceCount: 2,
      });

      const negatedRows = [
        {
          id: "cal-neg-en-1",
          sessionId: "sess-1",
          projectKey: "proj-a",
          actualUserText: "Continue implementing, don't run tests",
          recordedAt: "2027-01-02T00:01:00.000Z",
        },
        {
          id: "cal-neg-zh-2",
          sessionId: "sess-2",
          projectKey: "proj-b",
          actualUserText: "继续实现，不要跑测试",
          recordedAt: "2027-01-02T00:02:00.000Z",
        },
      ];
      for (const row of negatedRows) {
        predictionStore.saveCalibration({
          id: row.id,
          predictionId: `pred-${row.id}`,
          agent: "claude",
          sessionId: row.sessionId,
          projectKey: row.projectKey,
          classification: "adopted_edited",
          predictedDecision: "SUGGEST",
          predictedText: "Continue implementing",
          actualUserText: row.actualUserText,
          editDistance: 0.4,
          rawEditDistance: 0.4,
          substantiveAgreement: true,
          unnecessaryContinuation: false,
          overreach: false,
          editInsight: "added_verification: user explicitly added testing or verification step",
          recordedAt: row.recordedAt,
        });
      }

      const batchNeg = calibrator.calibrateFromHistory({ minEvidenceCount: 2 });
      assert.equal(
        batchNeg.promotedRules.some((r) => r.rule?.id === "rule_verify_tests_before_finish"),
        false,
      );

      // Contrast: positive calibration_records DO promote `rule_verify_tests_before_finish`
      const positiveRows = [
        {
          id: "cal-pos-1",
          sessionId: "sess-3",
          projectKey: "proj-a",
          actualUserText: "Continue implementing, run tests",
          recordedAt: "2027-01-02T00:03:00.000Z",
        },
        {
          id: "cal-pos-2",
          sessionId: "sess-4",
          projectKey: "proj-b",
          actualUserText: "继续实现，顺便跑测试",
          recordedAt: "2027-01-02T00:04:00.000Z",
        },
      ];
      for (const row of positiveRows) {
        predictionStore.saveCalibration({
          id: row.id,
          predictionId: `pred-${row.id}`,
          agent: "claude",
          sessionId: row.sessionId,
          projectKey: row.projectKey,
          classification: "adopted_edited",
          predictedDecision: "SUGGEST",
          predictedText: "Continue implementing",
          actualUserText: row.actualUserText,
          editDistance: 0.35,
          rawEditDistance: 0.35,
          substantiveAgreement: true,
          unnecessaryContinuation: false,
          overreach: false,
          editInsight: "added_verification: user explicitly added testing or verification step",
          recordedAt: row.recordedAt,
        });
      }

      const batchPos = calibrator.calibrateFromHistory({ minEvidenceCount: 2 });
      assert.equal(
        batchPos.promotedRules.some((r) => r.rule?.id === "rule_verify_tests_before_finish"),
        true,
      );
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
