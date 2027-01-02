import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  AdapterRegistry,
  HistoryStore,
  PredictionStore,
  SoulCalibrator,
  SoulStore,
  TabOrchestrator,
  UNATTRIBUTED_PROJECT_KEY,
  V2GovernanceGate,
  captureWorkspaceDigestSnapshot,
  collectObjectiveProjectState,
  createDefaultConfig,
  evaluateProgressState,
  loadConfig,
  normalizeConfig,
  openTabDatabase,
  parseAntigravityTranscript,
  resolveTabPaths,
  runLiveVerification,
  saveConfig,
  validateConfigObject,
  type AgentAdapter,
  type AgentId,
  type BranchPredictionRequest,
  type BranchPredictionResponse,
  type PredictionResult,
  type SessionRef,
} from "../src/index.ts";

interface StaticGateViolation {
  rule: string;
  file: string;
  line: number;
  message: string;
}

interface StaticGateReport {
  passed: boolean;
  checkedFiles: number;
  newSourceFilesChecked: number;
  baseRef: string | null;
  violations: StaticGateViolation[];
}

async function loadStaticGatesModule(): Promise<{
  scanBannedPatterns: (relPath: string, content: string) => StaticGateViolation[];
  runStaticGates: (options?: { repoRoot?: string; addedFiles?: string[] }) => StaticGateReport;
}> {
  const modPath = "../scripts/check-static-gates.mjs";
  return (await import(modPath)) as {
    scanBannedPatterns: (relPath: string, content: string) => StaticGateViolation[];
    runStaticGates: (options?: { repoRoot?: string; addedFiles?: string[] }) => StaticGateReport;
  };
}

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initGitRepo(prefix: string): string {
  const dir = makeTempDir(prefix);
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "wave2@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Wave2 Test"], { cwd: dir });
  writeFileSync(join(dir, "app.ts"), "export const v = 1;\n", "utf8");
  execFileSync("git", ["add", "app.ts"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
  return dir;
}

function makeSuggestPrediction(text: string, confidence = 0.92): PredictionResult {
  return {
    decision: "SUGGEST",
    suggestion: text,
    kind: "verify",
    confidence,
    reasoning: "Deterministic test suggestion",
    cacheMetrics: {
      status: "verified_hit",
      prefixConsistent: true,
      inputTokens: 100,
      cachedInputTokens: 900,
      cacheCreationInputTokens: 0,
      outputTokens: 25,
      hitRate: 0.9,
      latencyMs: 20,
      extraCostUsd: 0.002,
    },
  };
}

function makeMockAdapter(
  id: AgentId,
  overrides: {
    model?: string;
    provider?: string;
    fingerprint?: () => string | null;
    onPredict?: (req: BranchPredictionRequest) => Promise<BranchPredictionResponse> | BranchPredictionResponse;
    onParse?: (path: string) => void;
  } = {},
): AgentAdapter {
  return {
    id,
    capabilities: {
      agent: id,
      displayName: `Mock ${id}`,
      supportsNativeFork: true,
      supportsStandaloneBranchPrediction: true,
      supportsToolBlockingWithPrefixIntact: true,
      exposesCacheTokenMetrics: true,
      supportsStopHook: true,
      supportsAsyncStopHook: false,
      supportsV2ContinuationInject: true,
      knownCaveats: [],
    },
    async detect() {
      return {
        agent: id,
        installed: true,
        binaryFound: true,
        binaryPath: `/usr/bin/${id}`,
        version: "1.0.0",
        hooksInstalled: true,
        hookFiles: [],
        issues: [],
      };
    },
    async doctor() {
      const installStatus = await this.detect();
      return {
        agent: id,
        capabilities: this.capabilities,
        installStatus,
        checks: [],
        overall: "ready" as const,
      };
    },
    async planInstall() {
      return { agent: id, dryRun: true, changes: [], warnings: [] };
    },
    async planUninstall() {
      return { agent: id, dryRun: true, changes: [], warnings: [] };
    },
    parseStopEvent() {
      return null;
    },
    async install() {
      return { agent: id, dryRun: false, changes: [], warnings: [] };
    },
    async uninstall() {
      return { agent: id, dryRun: false, changes: [], warnings: [] };
    },
    async parseTranscript(transcriptPath: string) {
      overrides.onParse?.(transcriptPath);
      return {
        agent: id,
        sessionId: "sess-1",
        transcriptPath,
        lastAssistantReply: "Tests finished.",
        totalRecordsParsed: 2,
        compacted: false,
        warnings: [],
        turns: [
          {
            turnIndex: 0,
            messageIndex: 0,
            recordId: "u-0",
            role: "user",
            text: "Run tests",
            provenance: "human_direct",
            timestamp: "2026-12-26T00:00:00.000Z",
          },
          {
            turnIndex: 1,
            messageIndex: 1,
            recordId: "a-0",
            role: "assistant",
            text: "Tests finished.",
            provenance: "unknown",
            timestamp: "2026-12-26T00:00:05.000Z",
          },
        ],
      };
    },
    async snapshotSessionFingerprint() {
      return overrides.fingerprint ? overrides.fingerprint() : "fp-1";
    },
    async runBranchPrediction(req: BranchPredictionRequest) {
      if (overrides.onPredict) {
        return await overrides.onPredict(req);
      }
      return {
        rawText: JSON.stringify({
          decision: "SUGGEST",
          suggestion: "Run npm test",
          kind: "verify",
          confidence: 0.92,
          reasoning: "Verify changes",
        }),
        toolCallBlocked: false,
        stale: false,
        model: overrides.model,
        provider: overrides.provider,
        cacheMetrics: {
          status: "verified_hit",
          prefixConsistent: true,
          inputTokens: 100,
          cachedInputTokens: 900,
          cacheCreationInputTokens: 0,
          outputTokens: 30,
          hitRate: 0.9,
          latencyMs: 20,
          extraCostUsd: 0.002,
        },
      };
    },
    formatStopHookOutput(decision) {
      return {
        exitCode: 0,
        stdout: decision.mode === "v2_inject" ? JSON.stringify({ decision: "block", reason: decision.prompt }) : "{}",
      };
    },
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Wave 2 Item 1 [P1]: tab verify truthfulness", () => {
  it("never marks model_fidelity or zero_tool_execution as passed without model/provider identity and host-side proof, and detects nested workspace content edits", async () => {
    // 1. Recursive workspace digest snapshot detects in-place nested file edit
    const wsDir = makeTempDir("tab-ws-digest-");
    mkdirSync(join(wsDir, "src", "nested"), { recursive: true });
    writeFileSync(join(wsDir, "src", "nested", "a.ts"), "export const a = 1;\n", "utf8");
    const snap1 = captureWorkspaceDigestSnapshot(wsDir);
    writeFileSync(join(wsDir, "src", "nested", "a.ts"), "export const a = 2;\n", "utf8");
    const snap2 = captureWorkspaceDigestSnapshot(wsDir);
    assert.ok(snap1.get("file:src/nested/a.ts"));
    assert.ok(snap2.get("file:src/nested/a.ts"));
    assert.notEqual(snap1.get("file:src/nested/a.ts"), snap2.get("file:src/nested/a.ts"));

    // 2. Both model and provider missing -> model_fidelity MUST NOT be "passed"
    const unknownModelAdapter = makeMockAdapter("claude", { model: undefined, provider: undefined });
    const unknownReport = await runLiveVerification({
      agents: ["claude"],
      registry: new AdapterRegistry([unknownModelAdapter]),
      hostToolGuardProof: () => ({ verified: true, summary: "Host blocked tool" }),
    });
    const probe1Unknown = unknownReport.agents[0]!.probes.find((p) => p.probe === "model_fidelity");
    assert.notEqual(probe1Unknown?.status, "passed");
    assert.equal(unknownReport.passed, false);

    // 3. Expected model mismatch -> model_fidelity MUST fail
    const mismatchAdapter = makeMockAdapter("claude", {
      model: "claude-haiku-3-5",
      provider: "anthropic",
    });
    const mismatchReport = await runLiveVerification({
      agents: ["claude"],
      registry: new AdapterRegistry([mismatchAdapter]),
      expectedModel: "claude-sonnet-4-5",
      hostToolGuardProof: () => ({ verified: true, summary: "Host blocked tool" }),
    });
    const probe1Mismatch = mismatchReport.agents[0]!.probes.find((p) => p.probe === "model_fidelity");
    assert.equal(probe1Mismatch?.status, "failed");
    assert.equal(mismatchReport.passed, false);

    // 4. Missing hostToolGuardProof -> zero_tool_execution reports "unverified" (never "passed")
    const validAdapter = makeMockAdapter("claude", {
      model: "claude-sonnet-4-5",
      provider: "anthropic",
    });
    const unverifiedReport = await runLiveVerification({
      agents: ["claude"],
      registry: new AdapterRegistry([validAdapter]),
    });
    const probe2 = unverifiedReport.agents[0]!.probes.find((p) => p.probe === "zero_tool_execution");
    assert.equal(probe2?.status, "unverified");
    assert.equal(unverifiedReport.passed, false);
  });
});

describe("Wave 2 Items 2a, 2c, 2d, 2f [P1]: V2 governance fail-closed invariants", () => {
  it("2a: detects in-place tracked file edits via worktreeContentHash and fails closed on unknown progress", () => {
    const repo = initGitRepo("tab-w2-progress-");
    writeFileSync(join(repo, "app.ts"), "export const v = 2;\n", "utf8");
    const st1 = collectObjectiveProjectState(repo);
    writeFileSync(join(repo, "app.ts"), "export const v = 3;\n", "utf8");
    const st2 = collectObjectiveProjectState(repo);
    assert.ok(st1?.worktreeContentHash);
    assert.ok(st2?.worktreeContentHash);
    assert.notEqual(st1?.worktreeContentHash, st2?.worktreeContentHash);

    assert.equal(evaluateProgressState(null, null), "unknown");
    const gate = new V2GovernanceGate();
    const cfg = createDefaultConfig();
    cfg.v2.enabled = true;

    const unknownDecision = gate.evaluateInjection({
      config: cfg,
      agent: "claude",
      sessionId: "s-unknown",
      projectKey: "p-unknown",
      turnId: "t-1",
      prediction: makeSuggestPrediction("Run tests"),
      contextWindow: { usedTokens: 10_000, maxTokens: 200_000 },
      v1ReliabilityOverride: { acknowledged: true, reason: "test" },
    });
    assert.equal(unknownDecision.allowed, false);
    assert.equal(unknownDecision.reason, "progress_unknown_fail_closed");

    // In-place edit on the same tracked file advances fingerprint -> both turns allowed
    const d1 = gate.evaluateInjection({
      config: cfg,
      agent: "claude",
      sessionId: "s-git",
      projectKey: "p-git",
      turnId: "t-1",
      prediction: makeSuggestPrediction("Run typecheck"),
      contextWindow: { usedTokens: 10_000, maxTokens: 200_000 },
      objectiveProjectState: st1,
      v1ReliabilityOverride: { acknowledged: true, reason: "test" },
    });
    assert.equal(d1.allowed, true);
    const d2 = gate.evaluateInjection({
      config: cfg,
      agent: "claude",
      sessionId: "s-git",
      projectKey: "p-git",
      turnId: "t-2",
      prediction: makeSuggestPrediction("Run tests"),
      contextWindow: { usedTokens: 12_000, maxTokens: 200_000 },
      objectiveProjectState: st2,
      v1ReliabilityOverride: { acknowledged: true, reason: "test" },
    });
    assert.equal(d2.allowed, true);
  });

  it("2c: fails closed with context_budget_unknown when context window telemetry is absent", () => {
    const gate = new V2GovernanceGate();
    const cfg = createDefaultConfig();
    cfg.v2.enabled = true;
    const d = gate.evaluateInjection({
      config: cfg,
      agent: "claude",
      sessionId: "s-ctx",
      projectKey: "p-ctx",
      turnId: "t-1",
      prediction: makeSuggestPrediction("Run tests"),
      repoStateHash: "hash-1",
      v1ReliabilityOverride: { acknowledged: true, reason: "test" },
    });
    assert.equal(d.allowed, false);
    assert.equal(d.reason, "context_budget_unknown");
  });

  it("2d: rejects malformed config fields, disables V2 on validation errors, and treats explicit empty allowlists as allow-none", () => {
    const errors = validateConfigObject({
      v2: {
        enabled: true,
        allowedAgents: ["not_an_agent"],
        allowedProjects: [123],
        disarmedScopes: [{ scope: "", forbidden: "yes" }],
      },
    });
    assert.ok(errors.length >= 3);

    const normalized = normalizeConfig({
      v2: { enabled: true, allowedAgents: ["bogus"] },
    });
    assert.equal(normalized.v2.enabled, false);
    assert.ok((normalized.v2.configValidationErrors?.length ?? 0) > 0);

    const tempHome = makeTempDir("tab-cfg-bad-");
    const paths = resolveTabPaths(tempHome);
    mkdirSync(paths.home, { recursive: true });
    writeFileSync(
      paths.configPath,
      JSON.stringify({ v2: { enabled: true, allowedAgents: ["invalid_agent"] } }),
      "utf8",
    );
    assert.throws(() => loadConfig(paths), /Invalid config/);

    // Explicit empty allowlists mean allow-none
    const gate = new V2GovernanceGate();
    const emptyAgentCfg = createDefaultConfig();
    emptyAgentCfg.v2.enabled = true;
    emptyAgentCfg.v2.allowedAgents = [];
    const deniedAgent = gate.evaluateInjection({
      config: emptyAgentCfg,
      agent: "claude",
      sessionId: "s-empty-a",
      projectKey: "p-1",
      turnId: "t-1",
      prediction: makeSuggestPrediction("Run tests"),
      contextWindow: { usedTokens: 10_000, maxTokens: 200_000 },
      repoStateHash: "hash-1",
      v1ReliabilityOverride: { acknowledged: true, reason: "test" },
    });
    assert.equal(deniedAgent.allowed, false);
    assert.equal(deniedAgent.reason, "agent_not_allowed");

    const emptyProjCfg = createDefaultConfig();
    emptyProjCfg.v2.enabled = true;
    emptyProjCfg.v2.allowedProjects = [];
    const deniedProj = gate.evaluateInjection({
      config: emptyProjCfg,
      agent: "claude",
      sessionId: "s-empty-p",
      projectKey: "p-1",
      turnId: "t-1",
      prediction: makeSuggestPrediction("Run tests"),
      contextWindow: { usedTokens: 10_000, maxTokens: 200_000 },
      repoStateHash: "hash-1",
      v1ReliabilityOverride: { acknowledged: true, reason: "test" },
    });
    assert.equal(deniedProj.allowed, false);
    assert.equal(deniedProj.reason, "project_not_allowed");
  });

  it("2f: gates minV1CalibrationSamples on observedSuggestedCount rather than ABSTAIN-inflated totalObserved", () => {
    const gate = new V2GovernanceGate();
    const cfg = createDefaultConfig();
    cfg.v2.enabled = true;
    cfg.v2.minV1CalibrationSamples = 10;

    const decision = gate.evaluateInjection({
      config: cfg,
      agent: "claude",
      sessionId: "s-cal",
      projectKey: "p-1",
      turnId: "t-1",
      prediction: makeSuggestPrediction("Run tests"),
      contextWindow: { usedTokens: 10_000, maxTokens: 200_000 },
      repoStateHash: "hash-1",
      evaluationMetrics: {
        totalPredictions: 25,
        totalSuggested: 2,
        totalAbstained: 23,
        totalHumanRequired: 0,
        totalObserved: 25,
        observedSuggestedCount: 2,
        observedAbstainedCount: 23,
        observedHumanRequiredCount: 0,
        verbatimAdoptionRate: 1,
        avgEditDistance: 0,
        substantiveAgreementRate: 1,
        unnecessaryContinuationRate: 0,
        overreachSuggestionRate: 0,
        verifiedCacheHitRate: 0.9,
        verifiedCacheSampleCount: 25,
        editInsights: [],
      },
    });
    assert.equal(decision.allowed, false);
    assert.equal(decision.reason, "v1_calibration_insufficient");
  });
});

describe("Wave 2 Items 2b, 2e, 4 [P1]: Late-binding V2 commit, rolling budget guard & transcript cursors", () => {
  it("2b: cancels V2 injection when config.json is disabled on disk mid-flight", async () => {
    const tabHome = makeTempDir("tab-w2-late-home-");
    const repoDir = initGitRepo("tab-w2-late-repo-");
    const env = { ...process.env, TAB_HOME: tabHome };
    const paths = resolveTabPaths(undefined, env);
    const cfg = createDefaultConfig();
    cfg.v2.enabled = true;
    saveConfig(cfg, paths);

    const adapter = makeMockAdapter("claude", {
      model: "claude-sonnet-4-5",
      provider: "anthropic",
      onPredict: async () => {
        // Simulate `tab v2 disable` occurring mid-flight before commit!
        const disabled = createDefaultConfig();
        disabled.v2.enabled = false;
        saveConfig(disabled, paths);
        return {
          rawText: JSON.stringify({
            decision: "SUGGEST",
            suggestion: "Run npm test",
            kind: "verify",
            confidence: 0.95,
            reasoning: "Verify",
          }),
          toolCallBlocked: false,
          stale: false,
          model: "claude-sonnet-4-5",
          provider: "anthropic",
          cacheMetrics: {
            status: "verified_hit",
            prefixConsistent: true,
            inputTokens: 100,
            cachedInputTokens: 900,
            cacheCreationInputTokens: 0,
            outputTokens: 30,
            hitRate: 0.9,
            latencyMs: 20,
            extraCostUsd: 0.001,
          },
        };
      },
    });

    const db = openTabDatabase(paths.dbPath);
    try {
      const orch = new TabOrchestrator({
        registry: new AdapterRegistry([adapter]),
        db,
        config: cfg,
        paths,
        env,
      });
      const res = await orch.handleStopEvent(
        {
          agent: "claude",
          sessionId: "sess-late",
          cwd: repoDir,
          turnId: "turn-late-1",
          model: "claude-sonnet-4-5",
          lastAssistantMessage: "Done.",
          stopHookActive: false,
          isSubagent: false,
          hasBackgroundWork: false,
          contextWindow: { usedTokens: 10_000, maxTokens: 200_000 },
          receivedAt: "2026-12-26T00:00:00.000Z",
        },
        {
          syncV2: true,
          v1ReliabilityOverride: { acknowledged: true, reason: "test" },
        },
      );
      assert.equal(res.v2Decision?.allowed, false);
      assert.equal(res.v2Decision?.reason, "v2_disabled");
      assert.equal(res.stopHookDecision.mode, "v1_observe");
    } finally {
      db.close();
    }
  });

  it("2e: skips host runBranchPrediction when rolling token or cost budget is exceeded", async () => {
    const tabHome = makeTempDir("tab-w2-budget-home-");
    const repoDir = initGitRepo("tab-w2-budget-repo-");
    const env = { ...process.env, TAB_HOME: tabHome };
    const paths = resolveTabPaths(undefined, env);
    const cfg = createDefaultConfig();
    cfg.prediction.maxPredictionTokensPerWindow = 500;
    cfg.prediction.maxPredictionCostUsdPerWindow = 1.0;

    let predictCalls = 0;
    const adapter = makeMockAdapter("claude", {
      model: "claude-sonnet-4-5",
      provider: "anthropic",
      onPredict: () => {
        predictCalls += 1;
        return {
          rawText: JSON.stringify({
            decision: "SUGGEST",
            suggestion: "Run npm test",
            kind: "verify",
            confidence: 0.9,
            reasoning: "Verify",
          }),
          toolCallBlocked: false,
          stale: false,
          model: "claude-sonnet-4-5",
          provider: "anthropic",
          cacheMetrics: {
            status: "verified_hit",
            prefixConsistent: true,
            inputTokens: 400,
            cachedInputTokens: 200,
            cacheCreationInputTokens: 0,
            outputTokens: 50,
            hitRate: 0.33,
            latencyMs: 20,
            extraCostUsd: 0.01,
          },
        };
      },
    });

    const db = openTabDatabase(paths.dbPath);
    try {
      const orch = new TabOrchestrator({
        registry: new AdapterRegistry([adapter]),
        db,
        config: cfg,
        paths,
        env,
      });

      const first = await orch.handleStopEvent({
        agent: "claude",
        sessionId: "sess-budget",
        cwd: repoDir,
        turnId: "t-1",
        lastAssistantMessage: "Step 1 done.",
        stopHookActive: false,
        isSubagent: false,
        hasBackgroundWork: false,
        receivedAt: new Date().toISOString(),
      });
      assert.notEqual(first.skipReason, "prediction_budget_exceeded");
      assert.equal(predictCalls, 1);

      // Second call sees 650 >= 500 tokens in rolling window -> skipped with ZERO host invocation!
      const second = await orch.handleStopEvent({
        agent: "claude",
        sessionId: "sess-budget",
        cwd: repoDir,
        turnId: "t-2",
        lastAssistantMessage: "Step 2 done.",
        stopHookActive: false,
        isSubagent: false,
        hasBackgroundWork: false,
        receivedAt: new Date().toISOString(),
      });
      assert.equal(second.outcomeStatus, "skipped");
      assert.equal(second.skipReason, "prediction_budget_exceeded");
      assert.equal(predictCalls, 1);
    } finally {
      db.close();
    }
  });

  it("4: uses incremental transcript cursor to skip re-parsing unchanged transcripts and resets on truncation", async () => {
    const tabHome = makeTempDir("tab-w2-cursor-home-");
    const repoDir = initGitRepo("tab-w2-cursor-repo-");
    const env = { ...process.env, TAB_HOME: tabHome };
    const paths = resolveTabPaths(undefined, env);
    const transcriptPath = join(tabHome, "session.jsonl");
    mkdirSync(tabHome, { recursive: true });
    writeFileSync(transcriptPath, '{"line":1}\n{"line":2}\n', "utf8");

    let parseCalls = 0;
    const adapter = makeMockAdapter("claude", {
      model: "claude-sonnet-4-5",
      provider: "anthropic",
      onParse: () => {
        parseCalls += 1;
      },
    });

    const db = openTabDatabase(paths.dbPath);
    try {
      const orch = new TabOrchestrator({
        registry: new AdapterRegistry([adapter]),
        db,
        paths,
        env,
      });

      const baseEvent = {
        agent: "claude" as const,
        sessionId: "sess-cursor",
        cwd: repoDir,
        transcriptPath,
        lastAssistantMessage: "Done.",
        stopHookActive: false,
        isSubagent: false,
        hasBackgroundWork: false,
        receivedAt: new Date().toISOString(),
      };

      await orch.handleStopEvent({ ...baseEvent, turnId: "t-1" });
      assert.equal(parseCalls, 1);

      // Unchanged file -> cursor fast-path skips parseTranscript completely!
      await orch.handleStopEvent({ ...baseEvent, turnId: "t-2" });
      assert.equal(parseCalls, 1);

      // Truncated file -> resets cursor and re-parses
      writeFileSync(transcriptPath, '{"line":1}\n', "utf8");
      await orch.handleStopEvent({ ...baseEvent, turnId: "t-3" });
      assert.equal(parseCalls, 2);
    } finally {
      db.close();
    }
  });
});

describe("Wave 2 Items 3a & 3b [P1]: Scoped digests, unattributed isolation & cross-project SOUL promotion", () => {
  it("3a: scopes generated_digests by (agent, projectKey, sessionId) so V2 injection in one session never suppresses human input in another", () => {
    const dir = makeTempDir("tab-w2-digest-");
    const db = openTabDatabase(join(dir, "tab.db"));
    try {
      const history = new HistoryStore(db);
      history.recordGeneratedDigest("Run npm test", "v2_injected", {
        agent: "claude",
        projectKey: "proj-a",
        sessionId: "sess-a",
        turnId: "t-1",
      });

      const sameScope = history.lookupGeneratedDigest("Run npm test", {
        agent: "claude",
        projectKey: "proj-a",
        sessionId: "sess-a",
      });
      assert.equal(sameScope.matched, true);
      assert.equal(sameScope.kind, "v2_injected");

      const otherSession = history.lookupGeneratedDigest("Run npm test", {
        agent: "claude",
        projectKey: "proj-b",
        sessionId: "sess-b",
      });
      assert.equal(otherSession.matched, false);
    } finally {
      db.close();
    }
  });

  it("3b: marks ambiguous/missing Antigravity workspaces as unattributed, excludes them from searchProjectHistory, and requires >=2 distinct projects for global SOUL.md edit-delta promotion", async () => {
    const dir = makeTempDir("tab-w2-attr-");
    const agTranscript = join(dir, "transcript.jsonl");
    writeFileSync(
      agTranscript,
      [
        JSON.stringify({
          type: "USER_INPUT",
          step_index: 0,
          workspacePaths: ["/tmp/project-one", "/tmp/project-two"],
          content: "Check ambiguous billing config",
        }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          step_index: 1,
          content: "Checked.",
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    const parsed = await parseAntigravityTranscript(agTranscript);
    assert.equal(parsed.turns[0]?.projectUnattributed, true);

    const db = openTabDatabase(join(dir, "tab.db"));
    try {
      const history = new HistoryStore(db);
      const session: SessionRef = {
        agent: "antigravity",
        sessionId: "ag-ambig",
        cwd: "/tmp/project-one",
        projectKey: "proj-one",
        projectRoot: "/tmp/project-one",
      };
      history.ingestVisibleTurns(session, parsed.turns);
      assert.equal(history.searchProjectHistory("proj-one", "ambiguous billing").length, 0);
      assert.equal(history.searchProjectHistory(UNATTRIBUTED_PROJECT_KEY, "ambiguous billing").length, 0);

      // Edit-delta preference in a single project stays project-scoped, NOT promoted to global SOUL.md
      const predictionStore = new PredictionStore(db);
      const soulStore = new SoulStore({ soulPath: join(dir, "SOUL.md"), db });
      soulStore.ensureInitialized();
      const calibrator = new SoulCalibrator({ soulStore, historyStore: history, predictionStore });

      for (let i = 1; i <= 2; i++) {
        const predId = `p-single-${i}`;
        predictionStore.savePrediction({
          id: predId,
          agent: "claude",
          sessionId: `sess-single-${i}`,
          projectKey: "proj-only-one",
          decision: "SUGGEST",
          suggestion: "Run tests",
          suggestionSha256: "abc",
          kind: "verify",
          confidence: 0.9,
          reasoning: "verify",
          humanRequiredReason: null,
          safetyGateTriggered: null,
          cacheMetrics: makeSuggestPrediction("Run tests").cacheMetrics,
          stale: false,
          deliveryStatus: "clipboard",
          createdAt: `2026-12-26T00:0${i}:00.000Z`,
        });
        calibrator.observeNextUserTurn({
          agent: "claude",
          sessionId: `sess-single-${i}`,
          projectKey: "proj-only-one",
          projectRoot: "/tmp/proj-only-one",
          sourceMessageId: `msg-single-${i}`,
          messageIndex: i,
          text: "Run tests --verbose --bail",
          timestamp: `2026-12-26T00:0${i}:10.000Z`,
        });
      }
      const afterSingleProj = calibrator.calibrateFromHistory();
      assert.equal(afterSingleProj.promotedRules.length, 0);
      assert.ok(predictionStore.listProjectPreferences("proj-only-one").length >= 1);
    } finally {
      db.close();
    }
  });
});

describe("Wave 2 Item 5 [P1]: L1/L2 static gate checker", () => {
  it("catches multiline banned patterns while ignoring comments, and detects >500 LOC & orphaned runtime modules", async () => {
    const { scanBannedPatterns, runStaticGates } = await loadStaticGatesModule();
    const cleanCommented = `
      // fetch(url, { redirect: "error" })
      /* (await res.json()) as unknown as Foo; ctx.payload */
      const ok = "ctx.payload";
    `;
    assert.equal(scanBannedPatterns("src/clean.ts", cleanCommented).length, 0);

    const badSource = `
      const r = await fetch(
        url,
        {
          redirect: "error",
        },
      );
      const data = (await r.json()) as unknown as { ok: boolean };
      function forward(ctx: { payload: unknown }) {
        return ctx.payload;
      }
    `;
    const violations = scanBannedPatterns("src/bad.ts", badSource);
    const rules = new Set(violations.map((v) => v.rule));
    assert.ok(rules.has("no-fetch-redirect-error"));
    assert.ok(rules.has("no-unvalidated-response-json-cast"));
    assert.ok(rules.has("no-raw-ctx-payload-passthrough"));
    for (const v of violations) {
      assert.match(v.message, /\[banned\]/);
      assert.match(v.message, /\[replacement\]/);
      assert.match(v.message, /\[example path\]/);
    }

    // >500 LOC + orphaned module check in isolated temp repo
    const fakeRepo = makeTempDir("tab-static-gate-");
    mkdirSync(join(fakeRepo, "src"), { recursive: true });
    writeFileSync(join(fakeRepo, "src", "index.ts"), "export const ok = true;\n", "utf8");
    writeFileSync(
      join(fakeRepo, "src", "orphan.ts"),
      Array.from({ length: 505 }, (_, i) => `export const x${i} = ${i};`).join("\n"),
      "utf8",
    );
    const report = runStaticGates({
      repoRoot: fakeRepo,
      addedFiles: ["src/orphan.ts"],
    });
    assert.equal(report.passed, false);
    const gateRules = new Set(report.violations.map((v) => v.rule));
    assert.ok(gateRules.has("max-new-source-loc"));
    assert.ok(gateRules.has("no-orphaned-runtime-module"));
  });
});
