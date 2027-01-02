import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  AdapterRegistry,
  DEFAULT_PI_ACCEPT_SHORTCUT,
  PiAdapter,
  TabOrchestrator,
  createDefaultConfig,
  createPiRuntimeDeps,
  openTabDatabase,
  resolveTabPaths,
  tabPiExtension,
  type OrchestratorRunResult,
  type PiAssistantMessage,
  type PiEventHandler,
  type PiExtensionAPI,
  type PiExtensionContext,
  type PiModel,
} from "../src/index.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function makePredictionAssistantMessage(payload: Record<string, unknown>): PiAssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text: JSON.stringify(payload) }],
    model: "claude-sonnet-4-5",
    provider: "anthropic",
    stopReason: "stop",
    usage: { input: 100, output: 24, cacheRead: 900, cacheWrite: 0, totalTokens: 1024 },
    timestamp: Date.now(),
  };
}

function createPiHarness(options: {
  repoDir: string;
  sessionId: string;
  leafId?: string;
  streamImpl: () => Promise<PiAssistantMessage>;
}) {
  const handlers = new Map<string, PiEventHandler[]>();
  const shortcuts = new Map<string, (ctx: PiExtensionContext) => void | Promise<void>>();
  const statuses: Array<string | undefined> = [];
  let editorText = "";
  let streamCalls = 0;

  const mockPi: PiExtensionAPI = {
    on(event, handler) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    registerShortcut(key, opts) {
      shortcuts.set(key, opts.handler);
    },
  };

  const piModel: PiModel = {
    id: "claude-sonnet-4-5",
    provider: "anthropic",
    api: "anthropic-messages",
    contextWindow: 200_000,
  };

  const piCtx: PiExtensionContext = {
    cwd: options.repoDir,
    model: piModel,
    isIdle: () => true,
    ui: {
      setStatus(_id, text) {
        statuses.push(text);
      },
      setEditorText(text) {
        editorText = text;
      },
      getEditorText() {
        return editorText;
      },
    },
    sessionManager: {
      getCwd: () => options.repoDir,
      getSessionId: () => options.sessionId,
      getSessionFile: () => undefined,
      getLeafId: () => options.leafId ?? "leaf-v2-1",
      getBranch: () => [],
      buildSessionProjection: () => ({ entries: [], messages: [] }),
    },
    modelRegistry: {
      streamSimple: () => {
        streamCalls += 1;
        return {
          result: () => options.streamImpl(),
        };
      },
    },
  };

  return {
    mockPi,
    piCtx,
    handlers,
    shortcuts,
    statuses,
    getEditorText: () => editorText,
    setEditorText: (text: string) => {
      editorText = text;
    },
    getStreamCalls: () => streamCalls,
  };
}

async function emitPiEvent(
  handlers: Map<string, PiEventHandler[]>,
  eventName: string,
  event: Record<string, unknown>,
  ctx: PiExtensionContext,
): Promise<unknown> {
  let lastResult: unknown;
  for (const h of handlers.get(eventName) ?? []) {
    lastResult = await h(event, ctx);
  }
  return lastResult;
}

describe("P1 regression (1e3a57c1): Pi V2 fallback preserves statusline and Alt+Y shortcut", () => {
  it("publishes statusline, arms Alt+Y, fires onResult once, and deduplicates streamSimple on V2-denied fallback", async () => {
    const tabHome = makeTempDir("tab-pi-v2-fallback-home-");
    const repoDir = makeTempDir("tab-pi-v2-fallback-repo-");
    const env = { ...process.env, TAB_HOME: tabHome };
    const paths = resolveTabPaths(undefined, env);
    const db = openTabDatabase(paths.dbPath);

    try {
      const config = createDefaultConfig();
      config.v2.enabled = true;
      // Leave V2 disarmed / unready so agent_before_settle evaluates and denies V2 injection,
      // falling back to V1 delivery.
      const harness = createPiHarness({
        repoDir,
        sessionId: "pi-v2-denied-1",
        streamImpl: async () =>
          makePredictionAssistantMessage({
            decision: "SUGGEST",
            suggestion: "Run npm test",
            kind: "verify",
            confidence: 0.91,
            reasoning: "Tests should be run after the edit.",
          }),
      });

      const results: OrchestratorRunResult[] = [];
      const registry = new AdapterRegistry([new PiAdapter({ env })]);
      const orchestrator = new TabOrchestrator({ registry, db, config, paths, env });
      const controller = tabPiExtension(
        harness.mockPi,
        createPiRuntimeDeps(orchestrator, {
          onResult: (result) => {
            results.push(result);
          },
        }),
      );

      const beforeRes = await emitPiEvent(
        harness.handlers,
        "agent_before_settle",
        { type: "agent_before_settle", outcome: "completed", entries: [] },
        harness.piCtx,
      );
      assert.equal(beforeRes, undefined, "V2-denied turn should not return continue: true");

      // Pi then emits agent_settled for the exact same leaf.
      await emitPiEvent(
        harness.handlers,
        "agent_settled",
        { type: "agent_settled", aborted: false },
        harness.piCtx,
      );
      await controller.waitForPendingPrediction();

      assert.equal(harness.getStreamCalls(), 1, "streamSimple must run only once across before_settle + settled");
      assert.equal(results.length, 1, "options.onResult must fire exactly once");
      assert.equal(results[0]?.record?.decision, "SUGGEST");

      const lastStatus = harness.statuses[harness.statuses.length - 1];
      assert.equal(typeof lastStatus, "string");
      assert.match(lastStatus ?? "", /Run npm test/, `Expected statusline preview, got: ${lastStatus}`);

      // Alt+Y must insert the predicted suggestion.
      await harness.shortcuts.get(DEFAULT_PI_ACCEPT_SHORTCUT)?.(harness.piCtx);
      assert.equal(harness.getEditorText(), "Run npm test");
    } finally {
      db.close();
    }
  });

  it("renders statusline badge without arming Alt+Y on uncertainty-triggered HUMAN_REQUIRED pause", async () => {
    const tabHome = makeTempDir("tab-pi-v2-human-home-");
    const repoDir = makeTempDir("tab-pi-v2-human-repo-");
    const env = { ...process.env, TAB_HOME: tabHome };
    const paths = resolveTabPaths(undefined, env);
    const db = openTabDatabase(paths.dbPath);

    try {
      const config = createDefaultConfig();
      config.v2.enabled = true;

      const harness = createPiHarness({
        repoDir,
        sessionId: "pi-v2-human-pause-1",
        streamImpl: async () =>
          makePredictionAssistantMessage({
            decision: "SUGGEST",
            suggestion: "Use option A",
            kind: "continue",
            confidence: 0.95,
            reasoning: "Continue with option A.",
          }),
      });

      const results: OrchestratorRunResult[] = [];
      const registry = new AdapterRegistry([new PiAdapter({ env })]);
      const orchestrator = new TabOrchestrator({ registry, db, config, paths, env });
      const controller = tabPiExtension(
        harness.mockPi,
        createPiRuntimeDeps(orchestrator, {
          v1ReliabilityOverride: {
            acknowledged: true,
            reason: "Pi V2 HUMAN_REQUIRED pause regression test",
          },
          onResult: (result) => {
            results.push(result);
          },
        }),
      );

      // Provide a completed assistant message that asks a blocking question so V2 uncertainty
      // escalates a SUGGEST into a HUMAN_REQUIRED pause (decision="SUGGEST", deliveryStatus="human_required").
      await emitPiEvent(
        harness.handlers,
        "message_end",
        {
          type: "message_end",
          message: {
            role: "assistant",
            content: [
              {
                type: "text",
                text: "Would you like me to proceed with option A (drop the column) or option B (keep it nullable)? Please confirm before I continue.",
              },
            ],
            stopReason: "stop",
            timestamp: Date.now(),
          },
        },
        harness.piCtx,
      );

      const beforeRes = await emitPiEvent(
        harness.handlers,
        "agent_before_settle",
        { type: "agent_before_settle", outcome: "completed", entries: [] },
        harness.piCtx,
      );
      assert.equal(beforeRes, undefined);

      await emitPiEvent(
        harness.handlers,
        "agent_settled",
        { type: "agent_settled", aborted: false },
        harness.piCtx,
      );
      await controller.waitForPendingPrediction();

      assert.equal(harness.getStreamCalls(), 1, "streamSimple must run only once");
      assert.equal(results.length, 1, "options.onResult must fire exactly once");
      assert.equal(results[0]?.record?.deliveryStatus, "human_required");

      const lastStatus = harness.statuses[harness.statuses.length - 1];
      assert.equal(typeof lastStatus, "string");
      assert.ok(
        (lastStatus ?? "").length > 0,
        "Statusline must still render human_required status badge",
      );

      // Alt+Y MUST NOT insert the paused suggestion.
      await harness.shortcuts.get(DEFAULT_PI_ACCEPT_SHORTCUT)?.(harness.piCtx);
      assert.equal(harness.getEditorText(), "");
    } finally {
      db.close();
    }
  });

  it("does not publish statusline or arm Alt+Y when aborted while v2Gate is in-flight", async () => {
    const tabHome = makeTempDir("tab-pi-v2-abort-home-");
    const repoDir = makeTempDir("tab-pi-v2-abort-repo-");
    const env = { ...process.env, TAB_HOME: tabHome };
    const paths = resolveTabPaths(undefined, env);
    const db = openTabDatabase(paths.dbPath);

    try {
      const config = createDefaultConfig();
      config.v2.enabled = true;

      let resolveStream!: (msg: PiAssistantMessage) => void;
      const streamPromise = new Promise<PiAssistantMessage>((res) => {
        resolveStream = res;
      });

      const harness = createPiHarness({
        repoDir,
        sessionId: "pi-v2-abort-1",
        streamImpl: () => streamPromise,
      });

      const registry = new AdapterRegistry([new PiAdapter({ env })]);
      const orchestrator = new TabOrchestrator({ registry, db, config, paths, env });
      tabPiExtension(harness.mockPi, createPiRuntimeDeps(orchestrator));

      const beforePromise = emitPiEvent(
        harness.handlers,
        "agent_before_settle",
        { type: "agent_before_settle", outcome: "completed", entries: [] },
        harness.piCtx,
      );

      // User starts typing -> aborts in-flight v2Gate prediction and clears status bar.
      await emitPiEvent(harness.handlers, "input", { type: "input" }, harness.piCtx);
      const statusCountAfterInput = harness.statuses.length;
      assert.equal(harness.statuses[harness.statuses.length - 1], undefined);

      // In-flight stream resolves late.
      resolveStream(
        makePredictionAssistantMessage({
          decision: "SUGGEST",
          suggestion: "Stale V2 fallback suggestion",
          kind: "verify",
          confidence: 0.9,
          reasoning: "Late resolution.",
        }),
      );
      await beforePromise;

      assert.equal(
        harness.statuses.length,
        statusCountAfterInput,
        "Aborted v2Gate prediction must not re-populate status bar",
      );
      await harness.shortcuts.get(DEFAULT_PI_ACCEPT_SHORTCUT)?.(harness.piCtx);
      assert.equal(harness.getEditorText(), "");
    } finally {
      db.close();
    }
  });

  it("skips V1 UI publishing and Alt+Y arming when V2 approves auto-continuation", async () => {
    const tabHome = makeTempDir("tab-pi-v2-approved-home-");
    const repoDir = makeTempDir("tab-pi-v2-approved-repo-");
    writeFileSync(join(repoDir, "README.md"), "# pi v2 approved workspace\n", "utf8");
    const env = { ...process.env, TAB_HOME: tabHome };
    const paths = resolveTabPaths(undefined, env);
    const db = openTabDatabase(paths.dbPath);

    try {
      const config = createDefaultConfig();
      config.v2.enabled = true;

      const harness = createPiHarness({
        repoDir,
        sessionId: "pi-v2-approved-1",
        streamImpl: async () =>
          makePredictionAssistantMessage({
            decision: "SUGGEST",
            suggestion: "Run npm test",
            kind: "verify",
            confidence: 0.95,
            reasoning: "Run verification tests.",
          }),
      });

      const results: OrchestratorRunResult[] = [];
      const registry = new AdapterRegistry([new PiAdapter({ env })]);
      const orchestrator = new TabOrchestrator({ registry, db, config, paths, env });
      const controller = tabPiExtension(
        harness.mockPi,
        createPiRuntimeDeps(orchestrator, {
          v1ReliabilityOverride: {
            acknowledged: true,
            reason: "Pi V2 approved auto-continuation regression test",
          },
          onResult: (result) => {
            results.push(result);
          },
        }),
      );

      const beforeRes = (await emitPiEvent(
        harness.handlers,
        "agent_before_settle",
        { type: "agent_before_settle", outcome: "completed", entries: [] },
        harness.piCtx,
      )) as { continue?: boolean; entries?: Array<{ content?: string }> } | undefined;

      assert.equal(beforeRes?.continue, true);
      assert.equal(beforeRes?.entries?.[0]?.content, "Run npm test");
      assert.equal(harness.statuses.length, 0, "V2-approved turn must not publish V1 statusline");
      assert.equal(results.length, 0, "V2-approved turn skips V1 UI result publishing");

      await harness.shortcuts.get(DEFAULT_PI_ACCEPT_SHORTCUT)?.(harness.piCtx);
      assert.equal(harness.getEditorText(), "", "V2-approved turn must not arm Alt+Y");

      // Same-leaf agent_settled deduplication still holds.
      await emitPiEvent(
        harness.handlers,
        "agent_settled",
        { type: "agent_settled", aborted: false },
        harness.piCtx,
      );
      await controller.waitForPendingPrediction();
      assert.equal(harness.getStreamCalls(), 1);
    } finally {
      db.close();
    }
  });
});
