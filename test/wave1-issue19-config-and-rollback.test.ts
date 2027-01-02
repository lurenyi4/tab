import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";

import {
  createDefaultConfig,
  deriveProjectIdentity,
  ensureTabHome,
  resolveTabPaths,
  saveConfig,
  type SessionRef,
} from "../src/core/index.ts";
import type {
  AgentAdapter,
  BranchPredictionRequest,
  BranchPredictionResponse,
  StopEventContext,
  StopHookDecision,
} from "../src/adapters/types.ts";
import { AdapterRegistry } from "../src/adapters/registry.ts";
import tabPiExtension, {
  type PiExtensionAPI,
  type PiExtensionContext,
} from "../src/adapters/pi/extension.ts";
import { openTabDatabase } from "../src/storage/index.ts";
import { TabOrchestrator } from "../src/predictor/index.ts";
import { readStatuslineStateFile } from "../src/statusline/index.ts";
import { handleStopHookCommand } from "../src/cli/hook-handler.ts";

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function initGitRepo(prefix: string): string {
  const dir = makeTempDir(prefix);
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  execFileSync("git", ["commit", "--allow-empty", "-m", "init", "-q"], { cwd: dir });
  return dir;
}

function makeMockAdapter(
  getResponse: (req: BranchPredictionRequest) => BranchPredictionResponse,
): AgentAdapter {
  const capabilities = {
    agent: "claude" as const,
    displayName: "Mock claude",
    supportsNativeFork: true,
    supportsStandaloneBranchPrediction: true,
    supportsToolBlockingWithPrefixIntact: true,
    exposesCacheTokenMetrics: true,
    supportsStopHook: true,
    supportsAsyncStopHook: true,
    supportsV2ContinuationInject: true,
    knownCaveats: [] as string[],
  };
  const installStatus = {
    agent: "claude" as const,
    installed: true,
    hookFiles: [] as string[],
    binaryFound: true,
    binaryPath: "/usr/bin/mock",
  };
  return {
    id: "claude",
    capabilities,
    async detect() {
      return installStatus;
    },
    async doctor() {
      return { agent: "claude", capabilities, installStatus, checks: [], overall: "ready" };
    },
    async planInstall() {
      return { agent: "claude", changes: [], warnings: [] };
    },
    async install() {
      return { agent: "claude", changes: [], warnings: [] };
    },
    async planUninstall() {
      return { agent: "claude", changes: [], warnings: [] };
    },
    async uninstall() {
      return { agent: "claude", changes: [], warnings: [] };
    },
    parseStopEvent(raw: unknown): StopEventContext | null {
      const p = (typeof raw === "string" ? JSON.parse(raw) : raw) as Record<string, unknown>;
      return {
        agent: "claude",
        sessionId: String(p.session_id ?? "sess-1"),
        cwd: String(p.cwd ?? process.cwd()),
        turnId: typeof p.turn_id === "string" ? p.turn_id : undefined,
        lastUserInput: typeof p.last_user_input === "string" ? p.last_user_input : null,
        lastAssistantMessage: typeof p.last_assistant_message === "string" ? p.last_assistant_message : null,
        stopHookActive: Boolean(p.stop_hook_active),
        isSubagent: false,
        hasBackgroundWork: false,
        contextWindow: { usedTokens: 10_000, maxTokens: 200_000 },
        receivedAt: new Date().toISOString(),
      };
    },
    async parseTranscript() {
      return {
        agent: "claude",
        sessionId: "sess-1",
        turns: [],
        lastAssistantReply: null,
        totalRecordsParsed: 0,
        compacted: false,
        warnings: [],
      };
    },
    async discoverTranscripts() {
      return [];
    },
    async snapshotSessionFingerprint(session: SessionRef) {
      return session.turnId ?? "fp-1";
    },
    async runBranchPrediction(req: BranchPredictionRequest) {
      return getResponse(req);
    },
    formatStopHookOutput(decision: StopHookDecision) {
      if (decision.mode === "v2_inject") {
        return { exitCode: 0, stdout: JSON.stringify({ decision: "block", reason: decision.prompt }) };
      }
      return { exitCode: 0, stdout: "{}" };
    },
  };
}

function makeSuggestResponse(): BranchPredictionResponse {
  return {
    rawText: JSON.stringify({
      decision: "SUGGEST",
      suggestion: "Run npm test",
      kind: "verify",
      confidence: 0.94,
      reasoning: "Run verification test suite.",
    }),
    toolCallBlocked: false,
    stale: false,
    model: "claude-sonnet-4-5",
    provider: "anthropic",
    cacheMetrics: {
      status: "verified_hit",
      prefixConsistent: true,
      inputTokens: 500,
      cachedInputTokens: 450,
      cacheCreationInputTokens: 0,
      outputTokens: 30,
      hitRate: 0.9,
      latencyMs: 10,
      extraCostUsd: 0,
    },
  };
}

describe("Wave 1 (issue #19) Items 3-4: Deleted config.json Fail-Closed & Commit-Point Rollback", () => {
  it("Item 3: deleted config.json during V2 run fails closed across orchestrator, hook-handler, and Pi commit boundaries", async () => {
    const tabHome = makeTempDir("tab-w1-item3-home-");
    const repoDir = initGitRepo("tab-w1-item3-repo-");
    const env = { ...process.env, TAB_HOME: tabHome };
    const paths = resolveTabPaths(undefined, env);
    ensureTabHome(paths);
    const cfg = createDefaultConfig();
    cfg.v2.enabled = true;
    cfg.v2.v1ReliabilityOverride = { acknowledged: true, reason: "test override" };
    saveConfig(cfg, paths);

    const db = openTabDatabase(paths.dbPath);
    try {
      // 1. Orchestrator pre-commit fails closed when config.json is deleted mid-flight
      const adapter = makeMockAdapter(() => {
        unlinkSync(paths.configPath);
        return makeSuggestResponse();
      });
      const orchestrator = new TabOrchestrator({
        registry: new AdapterRegistry([adapter]),
        db,
        config: cfg,
        paths,
        env,
      });
      const identity = deriveProjectIdentity(repoDir);
      const res = await orchestrator.predictForSession(
        {
          agent: "claude",
          sessionId: "sess-del-cfg",
          turnId: "t-del-1",
          cwd: repoDir,
          projectKey: identity.projectKey,
          projectRoot: identity.projectRoot,
        },
        adapter,
        {
          syncV2: true,
          v1ReliabilityOverride: { acknowledged: true, reason: "test" },
          contextWindow: { usedTokens: 10_000, maxTokens: 200_000 },
          lastAssistantMessage: "Updated module and tests passed.",
        },
      );
      assert.equal(res.v2Decision?.allowed, false);
      assert.equal(res.v2Decision?.reason, "v2_disabled");
      assert.equal(res.stopHookDecision.mode, "v1_observe");

      // 2. hook-handler commit boundary fails closed when config.json is deleted before commit
      saveConfig(cfg, paths);
      const hookAdapter = makeMockAdapter(() => makeSuggestResponse());
      const origSnapshot = hookAdapter.snapshotSessionFingerprint.bind(hookAdapter);
      let snapshotCalls = 0;
      hookAdapter.snapshotSessionFingerprint = async (s: SessionRef) => {
        snapshotCalls += 1;
        if (snapshotCalls === 3) {
          try { unlinkSync(paths.configPath); } catch { /* ignore */ }
        }
        return await origSnapshot(s);
      };
      const hookOrch = new TabOrchestrator({
        registry: new AdapterRegistry([hookAdapter]),
        db,
        config: cfg,
        paths,
        env,
      });
      const hookRes = await handleStopHookCommand({
        agent: "claude",
        stdinText: JSON.stringify({
          session_id: "sess-hook-del",
          cwd: repoDir,
          turn_id: "t-hook-1",
          last_assistant_message: "Updated module and tests passed.",
        }),
        sync: true,
        env,
        paths,
        config: cfg,
        orchestrator: hookOrch,
        registry: new AdapterRegistry([hookAdapter]),
      });
      assert.equal(hookRes.stdout, "{}");
      assert.equal(hookRes.orchestratorResult?.deliveryStatus, "abstained");

      // 3. Pi extension commit boundary fails closed when config.json is deleted mid-gate
      saveConfig(cfg, paths);
      let beforeSettleHandler: ((event: unknown, ctx: PiExtensionContext) => unknown) | null = null;
      const mockPi = {
        on(eventName: string, handler: (event: unknown, ctx: PiExtensionContext) => unknown) {
          if (eventName === "agent_before_settle") beforeSettleHandler = handler;
        },
        registerShortcut() {},
        registerCommand() {},
        sendUserMessage() {},
        appendUsage() {},
      } as unknown as PiExtensionAPI;
      let rolledBackReason: string | null = null;
      tabPiExtension(mockPi, {
        env,
        v2Gate: async () => {
          unlinkSync(paths.configPath);
          return {
            approved: true,
            prompt: "Run npm test",
            evaluated: true,
            rollback: (r?: string) => {
              rolledBackReason = r ?? null;
            },
          };
        },
      });
      assert.ok(beforeSettleHandler);
      const piCtx: PiExtensionContext = {
        cwd: repoDir,
        model: { id: "claude-sonnet-4-5", api: "anthropic-messages", provider: "anthropic", contextWindow: 200_000 },
        sessionManager: {
          getCwd: () => repoDir,
          getSessionId: () => "pi-del-cfg",
          getSessionFile: () => undefined,
          getLeafId: () => "leaf-del",
          getBranch: () => [],
          buildSessionProjection: () => ({ entries: [], messages: [] }),
        },
        modelRegistry: { streamSimple: () => { throw new Error("unused"); } },
        isIdle: () => true,
      };
      const invokeHandler = beforeSettleHandler as (event: unknown, ctx: PiExtensionContext) => Promise<unknown>;
      const piOutcome = await invokeHandler(
        { type: "agent_before_settle", outcome: "completed", entries: [], continue: false },
        piCtx,
      );
      assert.equal(piOutcome, undefined);
      assert.equal(rolledBackReason, "v2_disabled");
    } finally {
      db.close();
      rmSync(tabHome, { recursive: true, force: true });
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it("Item 4: rollbackUncommittedV2Injection reverts statusline from v2_injected and excludes rolled-back SUGGEST+abstained record from pending calibration", async () => {
    const tabHome = makeTempDir("tab-w1-item4-home-");
    const repoDir = initGitRepo("tab-w1-item4-repo-");
    const env = { ...process.env, TAB_HOME: tabHome };
    const paths = resolveTabPaths(undefined, env);
    ensureTabHome(paths);
    const cfg = createDefaultConfig();
    cfg.v2.enabled = true;
    cfg.v2.v1ReliabilityOverride = { acknowledged: true, reason: "test override" };
    saveConfig(cfg, paths);

    const db = openTabDatabase(paths.dbPath);
    try {
      const adapter = makeMockAdapter(() => makeSuggestResponse());
      const orchestrator = new TabOrchestrator({
        registry: new AdapterRegistry([adapter]),
        db,
        config: cfg,
        paths,
        env,
      });
      const identity = deriveProjectIdentity(repoDir);
      const res = await orchestrator.predictForSession(
        {
          agent: "claude",
          sessionId: "sess-rollback",
          turnId: "t-rb-1",
          cwd: repoDir,
          projectKey: identity.projectKey,
          projectRoot: identity.projectRoot,
        },
        adapter,
        {
          syncV2: true,
          v1ReliabilityOverride: { acknowledged: true, reason: "test" },
          contextWindow: { usedTokens: 10_000, maxTokens: 200_000 },
          lastAssistantMessage: "Implemented feature and tests passed.",
        },
      );
      assert.equal(res.deliveryStatus, "v2_injected");
      const beforeStatus = readStatuslineStateFile(paths.statuslineStatePath);
      assert.equal(beforeStatus?.latest?.deliveryStatus, "v2_injected");

      orchestrator.rollbackUncommittedV2Injection(res, "v2_disabled");

      const afterStatus = readStatuslineStateFile(paths.statuslineStatePath);
      assert.equal(afterStatus?.latest?.deliveryStatus, "abstained");
      assert.equal(afterStatus?.latest?.suggestion, null);

      const pending = orchestrator.predictionStore.findPendingPredictionForNextTurn(
        "claude",
        "sess-rollback",
        undefined,
        { projectKey: identity.projectKey },
      );
      assert.equal(pending, null);
    } finally {
      db.close();
      rmSync(tabHome, { recursive: true, force: true });
      rmSync(repoDir, { recursive: true, force: true });
    }
  });
});
