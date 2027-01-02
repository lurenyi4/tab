import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  AdapterRegistry,
  AntigravityAdapter,
  ClaudeAdapter,
  CodexAdapter,
  PiAdapter,
  extractLatestRealUserMessage,
  extractPiToolOutcomes,
  parsePiTranscript,
  runPiInProcessBranchPrediction,
  type AgentAdapter,
  type PiAgentMessage,
  type PiLivePredictionHandle,
} from "../src/index.ts";
import {
  createDefaultConfig,
  deriveProjectIdentity,
  readJsonlFromByteOffset,
  resolveTabPaths,
  type CacheMetrics,
  type SessionRef,
} from "../src/core/index.ts";
import { TabOrchestrator } from "../src/predictor/index.ts";
import { SoulCalibrator, SoulStore } from "../src/soul/index.ts";
import { HistoryStore, PredictionStore, openTabDatabase } from "../src/storage/index.ts";

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeBaseSession(cwd: string, agent: SessionRef["agent"] = "codex"): SessionRef {
  const id = deriveProjectIdentity(cwd);
  return {
    agent,
    sessionId: `sess-${agent}-1`,
    cwd: id.cwd,
    projectKey: id.projectKey,
    projectRoot: id.projectRoot,
    model: "configured-model-x",
    provider: "configured-provider-y",
  };
}

const VERIFIED_METRICS: CacheMetrics = {
  status: "verified_hit",
  prefixConsistent: true,
  inputTokens: 100,
  cachedInputTokens: 90,
  cacheCreationInputTokens: 0,
  outputTokens: 10,
  hitRate: 0.9,
  latencyMs: 50,
  extraCostUsd: 0,
};

describe("Wave 2 Part A: Dual-Seat CR Sibling P1s (CR-W1-1, CR-W1-2, CR-W1-3)", () => {
  it("CR-W1-1: never backfills configured session model/provider on abstain, error, or mismatch paths", async () => {
    const dir = makeTempDir("tab-w2-cr1-");
    try {
      const codex = new CodexAdapter({
        codexHome: dir,
        socketPath: join(dir, "missing.sock"),
        env: {},
      });
      const codexSession = makeBaseSession(dir, "codex");

      const standaloneRes = await codex.runBranchPrediction({
        session: codexSession,
        prompt: "p",
        timeoutMs: 1000,
        standalone: true,
      });
      assert.equal(standaloneRes.model, undefined);
      assert.equal(standaloneRes.provider, undefined);
      assert.equal(standaloneRes.configuredModel, "configured-model-x");
      assert.equal(standaloneRes.configuredProvider, "configured-provider-y");

      const missingTurnRes = await codex.runBranchPrediction({
        session: codexSession,
        prompt: "p",
        timeoutMs: 1000,
      });
      assert.equal(missingTurnRes.model, undefined);
      assert.equal(missingTurnRes.provider, undefined);
      assert.equal(missingTurnRes.configuredModel, "configured-model-x");

      const noDaemonRes = await codex.runBranchPrediction({
        session: { ...codexSession, turnId: "turn-1" },
        prompt: "p",
        expectedTurnId: "turn-1",
        timeoutMs: 1000,
      });
      assert.equal(noDaemonRes.model, undefined);
      assert.equal(noDaemonRes.provider, undefined);
      assert.equal(noDaemonRes.configuredModel, "configured-model-x");

      const agy = new AntigravityAdapter({
        env: {},
        verifyToolConstraint: () => ({ enforced: false, reason: "no_hook" }),
      });
      const agyRes = await agy.runBranchPrediction({
        session: makeBaseSession(dir, "antigravity"),
        prompt: "p",
        timeoutMs: 1000,
      });
      assert.equal(agyRes.model, undefined);
      assert.equal(agyRes.provider, undefined);
      assert.equal(agyRes.configuredModel, "configured-model-x");
      assert.equal(agyRes.configuredProvider, "configured-provider-y");

      const pi = new PiAdapter({ env: {} });
      const piRes = await pi.runBranchPrediction({
        session: makeBaseSession(dir, "pi"),
        prompt: "p",
        timeoutMs: 1000,
      });
      assert.equal(piRes.model, undefined);
      assert.equal(piRes.provider, undefined);
      assert.equal(piRes.configuredModel, "configured-model-x");
      assert.equal(piRes.configuredProvider, "configured-provider-y");

      const piHandle: PiLivePredictionHandle = {
        brand: "tab-intent:pi-live-handle",
        pi: {} as PiLivePredictionHandle["pi"],
        ctx: {
          cwd: dir,
          model: { id: "claude-sonnet-4-5", provider: "anthropic", api: "anthropic-messages" },
          thinkingLevel: "low",
          isIdle: () => true,
          modelRegistry: {
            streamSimple: () => ({
              result: async () => ({
                role: "assistant",
                content: [{ type: "text", text: '{"decision":"ABSTAIN"}' }],
                responseModel: "wrong-model-99",
                stopReason: "stop",
                timestamp: Date.now(),
              }),
            }),
          },
          sessionManager: {
            getSessionId: () => "pi-s1",
            getSessionFile: () => undefined,
            getCwd: () => dir,
            getLeafId: () => "leaf-1",
            getBranch: () => [],
            buildSessionProjection: () => ({ messages: [], entries: [] }),
          },
        },
        capturedContextMessages: [],
        baseLeafId: "leaf-1",
        baseModelId: "claude-sonnet-4-5",
        baseProvider: "anthropic",
        lastAssistantMessage: null,
        mutationController: new AbortController(),
      };
      const mismatchRes = await runPiInProcessBranchPrediction(piHandle, "predict", { timeoutMs: 1000 });
      assert.equal(mismatchRes.rawText, null);
      assert.equal(mismatchRes.model, "wrong-model-99");
      assert.equal(mismatchRes.provider, undefined);
      assert.equal(mismatchRes.configuredModel, "claude-sonnet-4-5");
      assert.equal(mismatchRes.configuredProvider, "anthropic");

      const db = openTabDatabase(join(dir, "tab.db"));
      try {
        const baseClaude = new ClaudeAdapter({ env: {} });
        const throwingAdapter: AgentAdapter = Object.assign(
          Object.create(Object.getPrototypeOf(baseClaude)),
          baseClaude,
          {
            snapshotSessionFingerprint: async () => "fp-1",
            runBranchPrediction: async () => {
              throw new Error("boom_transport_error");
            },
          },
        );
        const orch = new TabOrchestrator({
          registry: new AdapterRegistry([throwingAdapter]),
          db,
          paths: resolveTabPaths(dir),
          config: createDefaultConfig(),
        });
        const out = await orch.predictForSession(makeBaseSession(dir, "claude"), throwingAdapter, {
          lastAssistantMessage: "Done.",
        });
        assert.equal(out.record?.model, undefined);
        assert.equal(out.record?.provider, undefined);
      } finally {
        db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("CR-W1-2: listIdlePendingPredictions and sweepIdlePendingPredictions skip rolled-back uncommitted V2 turns", () => {
    const dir = makeTempDir("tab-w2-cr2-");
    const db = openTabDatabase(join(dir, "tab.db"));
    try {
      const predStore = new PredictionStore(db);
      const historyStore = new HistoryStore(db);
      const soulStore = new SoulStore({ soulPath: join(dir, "SOUL.md"), db });
      const calibrator = new SoulCalibrator({ soulStore, historyStore, predictionStore: predStore });

      const oldTs = "2027-01-01T00:00:00.000Z";
      predStore.savePrediction({
        id: "pred-v2-rolled-back",
        agent: "pi",
        sessionId: "s1",
        projectKey: "proj-a",
        decision: "SUGGEST",
        suggestion: "Run tests",
        suggestionSha256: "abc",
        kind: "verify",
        confidence: 0.92,
        reasoning: "test",
        humanRequiredReason: null,
        deliveryStatus: "abstained",
        stale: false,
        cacheMetrics: VERIFIED_METRICS,
        createdAt: oldTs,
      });
      predStore.savePrediction({
        id: "pred-v1-pending",
        agent: "pi",
        sessionId: "s2",
        projectKey: "proj-a",
        decision: "SUGGEST",
        suggestion: "Check diff",
        suggestionSha256: "def",
        kind: "verify",
        confidence: 0.9,
        reasoning: "test",
        humanRequiredReason: null,
        deliveryStatus: "queue_only",
        stale: false,
        cacheMetrics: VERIFIED_METRICS,
        createdAt: oldTs,
      });

      const idle = predStore.listIdlePendingPredictions("2027-01-02T00:00:00.000Z");
      assert.deepEqual(
        idle.map((r) => r.id),
        ["pred-v1-pending"],
      );

      const swept = calibrator.sweepIdlePendingPredictions({
        now: "2027-01-02T00:00:00.000Z",
        idleTtlMs: 1000,
      });
      assert.equal(swept.length, 1);
      assert.equal(swept[0]?.predictionId, "pred-v1-pending");
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("CR-W1-3: extractLatestRealUserMessage stops on trailing tab-intent-v2 custom turns and extractPiToolOutcomes works", () => {
    const messagesWithTrailingV2: PiAgentMessage[] = [
      { role: "user", content: "Fix the bug", timestamp: 1000 },
      { role: "assistant", content: [{ type: "text", text: "Fixed." }], stopReason: "stop", timestamp: 1100 },
      { role: "custom", customType: "tab-intent-v2", content: "Run unit tests", display: true, timestamp: 1200 },
      {
        role: "toolResult",
        toolCallId: "t1",
        toolName: "bash",
        content: [{ type: "text", text: "all tests passed" }],
        isError: false,
        timestamp: 1250,
      },
      { role: "assistant", content: [{ type: "text", text: "Tests pass." }], stopReason: "stop", timestamp: 1300 },
    ];

    assert.equal(extractLatestRealUserMessage(messagesWithTrailingV2), null);
    const outcomes = extractPiToolOutcomes(messagesWithTrailingV2);
    assert.equal(outcomes.length, 1);
    assert.equal(outcomes[0]?.tool, "bash");
    assert.equal(outcomes[0]?.status, "passed");

    const afterHuman: PiAgentMessage[] = [
      ...messagesWithTrailingV2,
      { role: "user", content: "Now update README", timestamp: 1400 },
      { role: "assistant", content: [{ type: "text", text: "Updated." }], stopReason: "stop", timestamp: 1500 },
    ];
    const latest = extractLatestRealUserMessage(afterHuman);
    assert.equal(latest?.text, "Now update README");
    assert.equal(latest?.messageIndex, 5);
  });
});

describe("Wave 2 Part B (Transcript & Storage): #6, #7, #8", () => {
  it("#6: readJsonlFromByteOffset does not advance cursor past partial/unterminated JSONL lines", async () => {
    const dir = makeTempDir("tab-w2-p6-");
    try {
      const filePath = join(dir, "session.jsonl");
      const line1 = `${JSON.stringify({ id: "1", text: "hello" })}\n`;
      const partialLine2 = '{"id":"2","text":"in-progr';
      writeFileSync(filePath, line1 + partialLine2, "utf8");

      const first = await readJsonlFromByteOffset(filePath, 0);
      assert.equal(first.content, line1);
      assert.equal(first.nextByteOffset, Buffer.byteLength(line1, "utf8"));

      const stillPartial = await readJsonlFromByteOffset(filePath, first.nextByteOffset);
      assert.equal(stillPartial.content, "");
      assert.equal(stillPartial.nextByteOffset, first.nextByteOffset);
      assert.equal(stillPartial.bytesRead, 0);

      const restOfLine2 = 'ess-complete"}\n';
      appendFileSync(filePath, restOfLine2, "utf8");
      const second = await readJsonlFromByteOffset(filePath, stillPartial.nextByteOffset);
      assert.equal(second.content, partialLine2 + restOfLine2);
      assert.deepEqual(JSON.parse(second.content.trim()), { id: "2", text: "in-progress-complete" });
      assert.equal(second.nextByteOffset, Buffer.byteLength(line1 + partialLine2 + restOfLine2, "utf8"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("#7: Pi incremental parse falls back to full read on context_edit/branch switch and keeps messageIndex monotonic", async () => {
    const dir = makeTempDir("tab-w2-p7-");
    const db = openTabDatabase(join(dir, "tab.db"));
    try {
      const transcriptPath = join(dir, "pi-session.jsonl");
      const initialLines = [
        JSON.stringify({ type: "session", id: "pi-s7", cwd: dir }),
        JSON.stringify({ type: "label", id: "l0", parentId: null, name: "meta1" }),
        JSON.stringify({ type: "label", id: "l1", parentId: "l0", name: "meta2" }),
        JSON.stringify({ type: "label", id: "l2", parentId: "l1", name: "meta3" }),
        JSON.stringify({
          type: "message",
          id: "u1",
          parentId: "l2",
          timestamp: "2027-01-02T00:00:01Z",
          message: { role: "user", content: [{ type: "text", text: "Initial question" }] },
        }),
        JSON.stringify({
          type: "message",
          id: "a1",
          parentId: "u1",
          timestamp: "2027-01-02T00:00:02Z",
          message: { role: "assistant", content: [{ type: "text", text: "Initial answer" }], stopReason: "stop" },
        }),
      ];
      writeFileSync(transcriptPath, `${initialLines.join("\n")}\n`, "utf8");

      const piAdapter = new PiAdapter({ env: {} });
      const orch = new TabOrchestrator({
        registry: new AdapterRegistry([piAdapter]),
        db,
        paths: resolveTabPaths(dir),
        config: createDefaultConfig(),
      });
      const historyStore = new HistoryStore(db);
      const id = deriveProjectIdentity(dir);
      const session: SessionRef = {
        agent: "pi",
        sessionId: "pi-s7",
        cwd: id.cwd,
        projectKey: id.projectKey,
        projectRoot: id.projectRoot,
        transcriptPath,
      };

      await orch.predictForSession(session, piAdapter, {});
      const cursor1 = historyStore.getTranscriptCursor("pi", "pi-s7");
      assert.ok(cursor1 && cursor1.lastTurnCount >= 6);

      appendFileSync(
        transcriptPath,
        `${JSON.stringify({
          type: "message",
          id: "u2",
          parentId: "a1",
          timestamp: "2027-01-02T00:00:03Z",
          message: { role: "user", content: [{ type: "text", text: "Follow-up turn" }] },
        })}\n`,
        "utf8",
      );
      await orch.predictForSession(session, piAdapter, {});
      const u2Msg = historyStore.listSessionMessages("pi", "pi-s7").find((m) => m.sourceMessageId === "u2");
      assert.ok(u2Msg && u2Msg.messageIndex >= 6);

      const offsetBeforeEdit = historyStore.getTranscriptCursor("pi", "pi-s7")!.byteOffset;
      appendFileSync(
        transcriptPath,
        `${JSON.stringify({ type: "context_edit", id: "ce1", parentId: "u2", targetId: "u1", replacement: null })}\n`,
        "utf8",
      );
      const deltaRes = await parsePiTranscript(transcriptPath, {
        fromByteOffset: offsetBeforeEdit,
        lastRecordId: "u2",
      });
      assert.equal(deltaRes.requiresFullSync, true);
      assert.equal(deltaRes.turns.some((t) => t.recordId === "u1"), false);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("#8: prunes pre-compaction session message rows on compaction so listSessionMessages never reloads them", async () => {
    const dir = makeTempDir("tab-w2-p8-");
    const db = openTabDatabase(join(dir, "tab.db"));
    try {
      const transcriptPath = join(dir, "pi-compact.jsonl");
      writeFileSync(
        transcriptPath,
        [
          JSON.stringify({ type: "session", id: "pi-s8", cwd: dir }),
          JSON.stringify({
            type: "message",
            id: "old-u1",
            parentId: null,
            timestamp: "2027-01-02T00:00:01Z",
            message: { role: "user", content: [{ type: "text", text: "Pre-compaction secret task" }] },
          }),
          JSON.stringify({
            type: "message",
            id: "old-a1",
            parentId: "old-u1",
            timestamp: "2027-01-02T00:00:02Z",
            message: { role: "assistant", content: [{ type: "text", text: "Pre-compaction reply" }], stopReason: "stop" },
          }),
        ].join("\n") + "\n",
        "utf8",
      );

      const piAdapter = new PiAdapter({ env: {} });
      const orch = new TabOrchestrator({
        registry: new AdapterRegistry([piAdapter]),
        db,
        paths: resolveTabPaths(dir),
        config: createDefaultConfig(),
      });
      const historyStore = new HistoryStore(db);
      const id = deriveProjectIdentity(dir);
      const session: SessionRef = {
        agent: "pi",
        sessionId: "pi-s8",
        cwd: id.cwd,
        projectKey: id.projectKey,
        projectRoot: id.projectRoot,
        transcriptPath,
      };

      await orch.predictForSession(session, piAdapter, {});
      assert.equal(historyStore.listSessionMessages("pi", "pi-s8").some((m) => m.sourceMessageId === "old-u1"), true);

      appendFileSync(
        transcriptPath,
        [
          JSON.stringify({ type: "compaction", id: "cmp-1", parentId: "old-a1", firstKeptEntryId: "cmp-1", summary: "Compacted" }),
          JSON.stringify({
            type: "message",
            id: "new-u2",
            parentId: "cmp-1",
            timestamp: "2027-01-02T00:01:00Z",
            message: { role: "user", content: [{ type: "text", text: "Post-compaction fresh task" }] },
          }),
        ].join("\n") + "\n",
        "utf8",
      );

      await orch.predictForSession(session, piAdapter, {});
      const remaining = historyStore.listSessionMessages("pi", "pi-s8");
      assert.equal(remaining.some((m) => m.sourceMessageId === "old-u1" || m.sourceMessageId === "old-a1"), false);
      assert.equal(remaining.some((m) => m.sourceMessageId === "new-u2"), true);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
