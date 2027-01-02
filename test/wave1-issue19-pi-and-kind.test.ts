import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";

import {
  createDefaultConfig,
  deriveProjectIdentity,
  ensureTabHome,
  resolveTabPaths,
  saveConfig,
  type AgentId,
  type SessionRef,
} from "../src/core/index.ts";
import type {
  AgentAdapter,
  BranchPredictionRequest,
  BranchPredictionResponse,
  StopEventContext,
} from "../src/adapters/types.ts";
import { AdapterRegistry } from "../src/adapters/registry.ts";
import {
  extractLatestRealUserMessage,
  extractPiToolOutcomes,
  type PiAgentMessage,
  type PiExtensionAPI,
  type PiExtensionContext,
} from "../src/adapters/pi/extension.ts";
import { openTabDatabase } from "../src/storage/index.ts";
import {
  TabOrchestrator,
  createPiRuntimeDeps,
  parsePredictionOutput,
} from "../src/predictor/index.ts";
import { V2GovernanceGate } from "../src/governance/index.ts";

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

function makeMockAdapter(opts: {
  agent?: AgentId;
  getResponse: (req: BranchPredictionRequest) => BranchPredictionResponse;
}): AgentAdapter {
  const agent = opts.agent ?? "claude";
  const capabilities = {
    agent,
    displayName: `Mock ${agent}`,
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
    agent,
    installed: true,
    hookFiles: [] as string[],
    binaryFound: true,
    binaryPath: "/usr/bin/mock",
  };
  return {
    id: agent,
    capabilities,
    async detect() {
      return installStatus;
    },
    async doctor() {
      return { agent, capabilities, installStatus, checks: [], overall: "ready" };
    },
    async planInstall() {
      return { agent, changes: [], warnings: [] };
    },
    async install() {
      return { agent, changes: [], warnings: [] };
    },
    async planUninstall() {
      return { agent, changes: [], warnings: [] };
    },
    async uninstall() {
      return { agent, changes: [], warnings: [] };
    },
    parseStopEvent(): StopEventContext | null {
      return null;
    },
    async parseTranscript() {
      return {
        agent,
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
      return opts.getResponse(req);
    },
  };
}

describe("Wave 1 (issue #19) Items 1-2: Pi No-File V2 Guards & Kind/ToolOutcome Wiring", () => {
  it("Item 1 [P0]: Pi session without file does not re-register old human prompt across auto-continued leaves and enforces 3-turn cap", async () => {
    const tabHome = makeTempDir("tab-w1-item1-home-");
    const repoDir = initGitRepo("tab-w1-item1-repo-");
    const env = { ...process.env, TAB_HOME: tabHome };
    const paths = resolveTabPaths(undefined, env);
    ensureTabHome(paths);
    const cfg = createDefaultConfig();
    cfg.v2.enabled = true;
    cfg.v2.maxConsecutiveAutoTurns = 3;
    cfg.v2.v1ReliabilityOverride = { acknowledged: true, reason: "test override" };
    saveConfig(cfg, paths);

    const db = openTabDatabase(paths.dbPath);
    try {
      const stepSuggestions = [
        "Run unit tests for the lexer module",
        "Check TypeScript compilation in src/parser",
        "Build the production bundle and verify exports",
        "Execute coldstart packaging smoke verification",
        "Audit parser error recovery edge cases",
      ];
      let step = 0;
      const piAdapter = makeMockAdapter({
        agent: "pi",
        getResponse: () => {
          const suggestion = stepSuggestions[step] ?? `Run final verification step ${step}`;
          step += 1;
          return {
            rawText: JSON.stringify({
              decision: "SUGGEST",
              suggestion,
              kind: "continue",
              confidence: 0.92,
              reasoning: `Step ${step} is unambiguous and reversible.`,
            }),
            toolCallBlocked: false,
            stale: false,
            model: "claude-sonnet-4-5",
            provider: "anthropic",
            cacheMetrics: {
              status: "verified_hit",
              prefixConsistent: true,
              inputTokens: 1000,
              cachedInputTokens: 900,
              cacheCreationInputTokens: 0,
              outputTokens: 40,
              hitRate: 0.9,
              latencyMs: 25,
              extraCostUsd: 0.001,
            },
          };
        },
      });
      const orchestrator = new TabOrchestrator({
        registry: new AdapterRegistry([piAdapter]),
        db,
        config: cfg,
        paths,
        env,
      });
      const deps = createPiRuntimeDeps(orchestrator, {
        v1ReliabilityOverride: { acknowledged: true, reason: "test override" },
      });

      const messages: PiAgentMessage[] = [
        { role: "user", content: "Implement the parser and verify all tests", timestamp: 1700000000 },
      ];
      let currentLeaf = "leaf-1";

      const runPiLeaf = async (leafId: string, assistantText: string) => {
        currentLeaf = leafId;
        writeFileSync(join(repoDir, "progress.txt"), `progress-${leafId}\n`, "utf8");
        const assistantMsg = {
          role: "assistant" as const,
          content: [{ type: "text" as const, text: assistantText }],
          stopReason: "stop" as const,
          usage: { input: 1000, output: 100, cacheRead: 900, cacheWrite: 0, totalTokens: 2000 },
          timestamp: Date.now(),
        };
        messages.push(assistantMsg);
        const ctx: PiExtensionContext = {
          cwd: repoDir,
          model: { id: "claude-sonnet-4-5", api: "anthropic-messages", provider: "anthropic", contextWindow: 200_000 },
          sessionManager: {
            getCwd: () => repoDir,
            getSessionId: () => "pi-mem-session",
            getSessionFile: () => undefined,
            getLeafId: () => currentLeaf,
            getBranch: () => [],
            buildSessionProjection: () => ({ entries: [], messages }),
          },
          modelRegistry: { streamSimple: () => { throw new Error("unused"); } },
          isIdle: () => true,
        };
        const decision = await deps.v2Gate!(
          { type: "agent_before_settle", outcome: "completed", entries: [], continue: false },
          ctx,
          {
            brand: "tab-intent:pi-live-handle",
            ctx,
            pi: {} as PiExtensionAPI,
            baseLeafId: currentLeaf,
            baseModelId: "claude-sonnet-4-5",
            baseProvider: "anthropic",
            capturedContextMessages: structuredClone(messages),
            lastAssistantMessage: assistantMsg,
            mutationController: new AbortController(),
          },
        );
        if (decision.approved && decision.prompt) {
          messages.push({
            role: "custom",
            customType: "tab-intent-v2",
            content: decision.prompt,
            display: true,
            timestamp: Date.now(),
          });
        }
        return decision;
      };

      const d1 = await runPiLeaf("leaf-1", "Finished step 1. Tests passed (10/10).");
      const d2 = await runPiLeaf("leaf-2", "Finished step 2. Build succeeded.");
      const d3 = await runPiLeaf("leaf-3", "Finished step 3. Typecheck passed.");
      const d4 = await runPiLeaf("leaf-4", "Finished step 4. Ready for next step.");

      assert.equal(d1.approved, true, `d1 failed: ${JSON.stringify(d1)}`);
      assert.equal(d2.approved, true, `d2 failed: ${JSON.stringify(d2)}`);
      assert.equal(d3.approved, true, `d3 failed: ${JSON.stringify(d3)}`);
      assert.equal(d4.approved, false, `d4 should be blocked: ${JSON.stringify(d4)}`);
      assert.equal(d4.reason, "max_consecutive_auto_turns");

      // A genuine new human prompt at a new message index MUST reset the counter.
      messages.push({
        role: "user",
        content: "Implement the parser and verify all tests",
        timestamp: 1700000999,
      });
      const latestMsg = extractLatestRealUserMessage(messages);
      assert.ok(latestMsg && latestMsg.messageIndex > 0);
      const d5 = await runPiLeaf("leaf-5", "Finished step 5 after new human input. Tests passed.");
      assert.equal(d5.approved, true);
    } finally {
      db.close();
      rmSync(tabHome, { recursive: true, force: true });
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it("Item 2: rejects defaulted missing/unknown kind in V2 gate and wires extracted toolOutcomes into uncertainty pause", async () => {
    const tabHome = makeTempDir("tab-w1-item2-home-");
    const repoDir = initGitRepo("tab-w1-item2-repo-");
    const env = { ...process.env, TAB_HOME: tabHome };
    const paths = resolveTabPaths(undefined, env);
    ensureTabHome(paths);
    const cfg = createDefaultConfig();
    cfg.v2.enabled = true;
    cfg.v2.v1ReliabilityOverride = { acknowledged: true, reason: "test override" };
    saveConfig(cfg, paths);

    const parsedMissingKind = parsePredictionOutput(
      JSON.stringify({
        decision: "SUGGEST",
        suggestion: "Run npm test",
        kind: "unknown_custom_kind",
        confidence: 0.95,
        reasoning: "Tests should run.",
      }),
    );
    assert.equal(parsedMissingKind.kind, "continue");
    assert.ok(parsedMissingKind.parseWarnings.includes("defaulted_missing_or_invalid_kind_to_continue"));

    const gate = new V2GovernanceGate();
    const deniedKind = gate.evaluateInjection({
      config: cfg,
      agent: "claude",
      sessionId: "sess-kind",
      projectKey: "proj-kind",
      turnId: "t-kind",
      prediction: parsedMissingKind,
      v1ReliabilityOverride: { acknowledged: true, reason: "test" },
      contextWindow: { usedTokens: 10_000, maxTokens: 200_000 },
      repoStateHash: "hash-1",
    });
    assert.equal(deniedKind.allowed, false);
    assert.equal(deniedKind.reason, "kind_not_auto_injectable");

    const piOutcomes = extractPiToolOutcomes([
      { role: "user", content: "Run tests", timestamp: 1 },
      {
        role: "toolResult",
        toolCallId: "tc-1",
        toolName: "bash",
        content: [{ type: "text", text: "Command timed out after 30s" }],
        isError: true,
        timestamp: 2,
      },
    ]);
    assert.equal(piOutcomes.length, 1);
    assert.equal(piOutcomes[0]!.status, "timeout");

    const db = openTabDatabase(paths.dbPath);
    try {
      const adapter = makeMockAdapter({
        getResponse: () => ({
          rawText: JSON.stringify({
            decision: "SUGGEST",
            suggestion: "Run npm test",
            kind: "verify",
            confidence: 0.95,
            reasoning: "Run verification suite.",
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
        }),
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
          sessionId: "sess-tool-outcomes",
          turnId: "t-tools",
          cwd: repoDir,
          projectKey: identity.projectKey,
          projectRoot: identity.projectRoot,
        },
        adapter,
        {
          syncV2: true,
          v1ReliabilityOverride: { acknowledged: true, reason: "test" },
          contextWindow: { usedTokens: 10_000, maxTokens: 200_000 },
          visibleTurns: [
            { turnIndex: 0, role: "user", text: "Verify changes", provenance: "human_direct" },
            {
              turnIndex: 1,
              role: "assistant",
              text: "Completed execution.",
              provenance: "human_direct",
              toolSummaries: ["Bash npm run lint (passed)", "Bash npm test (failed)"],
            },
          ],
          lastAssistantMessage: "Completed execution.",
        },
      );
      assert.equal(res.v2Decision?.allowed, false);
      assert.equal(res.v2Decision?.reason, "human_required_uncertainty_pause");
    } finally {
      db.close();
      rmSync(tabHome, { recursive: true, force: true });
      rmSync(repoDir, { recursive: true, force: true });
    }
  });
});
