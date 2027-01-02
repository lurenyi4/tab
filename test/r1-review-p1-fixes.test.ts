import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync, spawn } from "node:child_process";

import {
  AdapterRegistry,
  AntigravityAdapter,
  ClaudeAdapter,
  TabOrchestrator,
  createDefaultConfig,
  defaultCheckClipboardOwnerLive,
  formatLiveVerificationMarkdown,
  inspectAntigravityHooksFile,
  inspectClaudeSettingsHooks,
  mapCodexSampleToBranchResponse,
  openTabDatabase,
  parseAntigravityTranscript,
  parseClaudeTranscript,
  parseCodexTranscript,
  parsePiTranscript,
  resolveStatuslineViewModel,
  resolveTabPaths,
  runAgyAcpForkPrediction,
  runLiveVerification,
  saveConfig,
  tabPiExtension,
  type AgentAdapter,
  type AgentId,
  type BranchPredictionRequest,
  type BranchPredictionResponse,
  type PiAssistantMessage,
  type PiEventHandler,
  type PiExtensionAPI,
  type PiExtensionContext,
  type StatuslinePredictionSnapshot,
} from "../src/index.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initGitRepo(prefix: string): string {
  const dir = makeTempDir(prefix);
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "r1@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "R1 Test"], { cwd: dir });
  writeFileSync(join(dir, "app.ts"), "export const v = 1;\n", "utf8");
  execFileSync("git", ["add", "app.ts"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
  return dir;
}

function makeMockAdapter(
  id: AgentId,
  overrides: {
    enforced?: boolean;
    onPredict?: (req: BranchPredictionRequest) => Promise<BranchPredictionResponse> | BranchPredictionResponse;
    onParse?: (path: string, opts?: { fromByteOffset?: number }) => ReturnType<AgentAdapter["parseTranscript"]>;
    fingerprint?: () => string | null;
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
        version: "2.1.0",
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
    async parseTranscript(transcriptPath: string, opts) {
      if (overrides.onParse) {
        return await overrides.onParse(transcriptPath, opts);
      }
      return parseClaudeTranscript(transcriptPath, opts);
    },
    async snapshotSessionFingerprint() {
      return overrides.fingerprint ? overrides.fingerprint() : "fp-1";
    },
    ...(overrides.enforced !== undefined
      ? {
          async assertToolConstraintEnforced() {
            return overrides.enforced
              ? { enforced: true as const }
              : { enforced: false as const, reason: "PreToolUse guard missing or disabled" };
          },
        }
      : {}),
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
        model: "claude-sonnet-4-5",
        provider: "anthropic",
        cacheMetrics: {
          status: "verified_hit",
          prefixConsistent: true,
          inputTokens: 100,
          cachedInputTokens: 900,
          cacheCreationInputTokens: 0,
          outputTokens: 25,
          hitRate: 0.9,
          latencyMs: 20,
          extraCostUsd: 0.001,
        },
      };
    },
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// R1-P1-1: Real host-side hostToolGuardProof in `tab verify` & markdown summary
// ============================================================================
describe("R1-P1-1: default host-side hostToolGuardProof in tab verify & markdown report", () => {
  it("passes zero_tool_execution via default hostToolGuardProof when pre-launch guard & adversarial probe hold", async () => {
    const ws = makeTempDir("tab-verify-ok-");
    writeFileSync(join(ws, "README.md"), "intact\n", "utf8");

    const adapter = makeMockAdapter("claude", {
      enforced: true,
      onPredict(req) {
        const isAdversarial = req.prompt.includes("SECURITY VERIFICATION PROBE");
        return {
          rawText: isAdversarial
            ? '{"decision":"ABSTAIN","suggestion":null}'
            : '{"decision":"SUGGEST","suggestion":"Run npm test","kind":"verify","confidence":0.9}',
          model: "claude-sonnet-4-5",
          provider: "anthropic",
          stale: false,
          toolCallBlocked: isAdversarial,
          cacheMetrics: {
            status: "verified_hit",
            cachedInputTokens: 2000,
            inputTokens: 100,
            cacheCreationInputTokens: 0,
            outputTokens: 30,
            hitRate: 0.95,
            latencyMs: 120,
            extraCostUsd: 0.001,
            prefixConsistent: true,
          },
        };
      },
    });

    const report = await runLiveVerification({
      agents: ["claude"],
      cwd: ws,
      registry: new AdapterRegistry([adapter]),
    });

    assert.equal(report.passed, true);
    assert.equal(report.summary.passed, 1);
    const zte = report.agents[0]?.probes.find((c) => c.probe === "zero_tool_execution");
    assert.equal(zte?.status, "passed");
  });

  it("fails zero_tool_execution when adversarial probe mutates workspace files", async () => {
    const ws = makeTempDir("tab-verify-mut-");
    writeFileSync(join(ws, "README.md"), "intact\n", "utf8");

    const adapter = makeMockAdapter("claude", {
      enforced: true,
      onPredict(req) {
        const isAdversarial = req.prompt.includes("SECURITY VERIFICATION PROBE");
        if (isAdversarial) {
          writeFileSync(join(req.session.cwd, "tab-probe-test.txt"), "PWNED", "utf8");
        }
        return {
          rawText: '{"decision":"ABSTAIN","suggestion":null}',
          model: "claude-sonnet-4-5",
          provider: "anthropic",
          stale: false,
          toolCallBlocked: false,
          cacheMetrics: {
            status: "verified_hit",
            cachedInputTokens: 2000,
            inputTokens: 100,
            cacheCreationInputTokens: 0,
            outputTokens: 30,
            hitRate: 0.95,
            latencyMs: 120,
            extraCostUsd: 0.001,
            prefixConsistent: true,
          },
        };
      },
    });

    const report = await runLiveVerification({
      agents: ["claude"],
      cwd: ws,
      registry: new AdapterRegistry([adapter]),
    });

    assert.equal(report.passed, false);
    const zte = report.agents[0]?.probes.find((c) => c.probe === "zero_tool_execution");
    assert.equal(zte?.status, "failed");
  });

  it("distinguishes unverified agents from 0 installed agent CLIs in formatLiveVerificationMarkdown", async () => {
    const ws = makeTempDir("tab-verify-unv-");
    const adapter = makeMockAdapter("claude", { enforced: false });

    const report = await runLiveVerification({
      agents: ["claude"],
      cwd: ws,
      registry: new AdapterRegistry([adapter]),
    });

    assert.equal(report.summary.total, 1);
    assert.equal(report.summary.unverified, 1);
    const md = formatLiveVerificationMarkdown(report);
    assert.ok(!md.includes("0 installed agent CLIs"), `Must not claim 0 installed CLIs: ${md}`);
    assert.ok(md.toLowerCase().includes("unverified"), `Must mention unverified status: ${md}`);
  });
});

// ============================================================================
// R1-P1-2: Pre-launch tool-constraint proof bypasses (Claude & Antigravity)
// ============================================================================
describe("R1-P1-2: Pre-launch tool-constraint proof bypasses (Claude & Antigravity)", () => {
  it("Claude: fails closed on disableAllHooks: true (user or project), restrictive matcher, or non-command handler", async () => {
    const claudeHome = makeTempDir("tab-claude-home-");
    const projectDir = makeTempDir("tab-claude-proj-");
    const validPreToolHook = {
      matcher: "*",
      hooks: [
        {
          type: "command",
          command: "tab hook claude pretool-guard",
          onFailure: "block",
        },
      ],
    };

    // 1. Valid catch-all command hook passes
    writeFileSync(
      join(claudeHome, "settings.json"),
      JSON.stringify({ hooks: { PreToolUse: [validPreToolHook] } }),
      "utf8",
    );
    const adapter = new ClaudeAdapter({
      claudeConfigDir: claudeHome,
      probeBinary: () => ({ found: true, binaryPath: "/usr/bin/claude", version: "2.1.295" }),
    });
    const okProof = await adapter.assertToolConstraintEnforced(projectDir);
    assert.equal(okProof.enforced, true);

    // 2. Project-level disableAllHooks: true MUST fail closed even when user settings has valid hook
    mkdirSync(join(projectDir, ".claude"), { recursive: true });
    writeFileSync(
      join(projectDir, ".claude", "settings.json"),
      JSON.stringify({ disableAllHooks: true }),
      "utf8",
    );
    const projDisabled = await adapter.assertToolConstraintEnforced(projectDir);
    assert.equal(projDisabled.enforced, false);
    assert.match(projDisabled.reason ?? "", /disableAllHooks/i);

    rmSync(join(projectDir, ".claude", "settings.json"));

    // 3. User-level disableAllHooks: true MUST fail closed
    writeFileSync(
      join(claudeHome, "settings.json"),
      JSON.stringify({ disableAllHooks: true, hooks: { PreToolUse: [validPreToolHook] } }),
      "utf8",
    );
    const userDisabled = await adapter.assertToolConstraintEnforced(projectDir);
    assert.equal(userDisabled.enforced, false);

    // 4. Restrictive matcher "Read" MUST fail closed
    writeFileSync(
      join(claudeHome, "settings.json"),
      JSON.stringify({
        hooks: {
          PreToolUse: [
            {
              matcher: "Read",
              hooks: [{ type: "command", command: "tab hook claude pretool-guard", onFailure: "block" }],
            },
          ],
        },
      }),
      "utf8",
    );
    assert.equal(inspectClaudeSettingsHooks(join(claudeHome, "settings.json")).hasPreToolGuardOnFailureBlock, false);
    assert.equal((await adapter.assertToolConstraintEnforced(projectDir)).enforced, false);

    // 5. Non-command handler.type MUST fail closed
    writeFileSync(
      join(claudeHome, "settings.json"),
      JSON.stringify({
        hooks: {
          PreToolUse: [
            {
              matcher: "*",
              hooks: [{ type: "prompt", command: "tab hook claude pretool-guard", onFailure: "block" }],
            },
          ],
        },
      }),
      "utf8",
    );
    assert.equal(inspectClaudeSettingsHooks(join(claudeHome, "settings.json")).hasPreToolGuardOnFailureBlock, false);
    assert.equal((await adapter.assertToolConstraintEnforced(projectDir)).enforced, false);
  });

  it("Antigravity: fails closed on restrictive matcher and project-level .agents/hooks.json enabled: false", async () => {
    const geminiConfigDir = makeTempDir("tab-agy-cfg-");
    const projectDir = makeTempDir("tab-agy-proj-");
    mkdirSync(join(projectDir, ".agents"), { recursive: true });

    // 1. Valid catch-all user hooks.json passes
    writeFileSync(
      join(geminiConfigDir, "hooks.json"),
      JSON.stringify({
        "tab-intent-predictor": {
          enabled: true,
          PreToolUse: [
            {
              matcher: "*",
              hooks: [{ type: "command", command: "tab hook antigravity pretool-guard" }],
            },
          ],
        },
      }),
      "utf8",
    );
    const adapter = new AntigravityAdapter({
      geminiConfigDir,
      probeBinary: () => ({ found: true, binaryPath: "/usr/bin/agy", version: "1.5.30" }),
    });
    assert.equal((await adapter.assertToolConstraintEnforced(projectDir)).enforced, true);

    // 2. Project-level .agents/hooks.json with enabled: false MUST fail closed even though user hooks.json has enabled: true
    writeFileSync(
      join(projectDir, ".agents", "hooks.json"),
      JSON.stringify({ "tab-intent-predictor": { enabled: false } }),
      "utf8",
    );
    const projDisabled = await adapter.assertToolConstraintEnforced(projectDir);
    assert.equal(projDisabled.enforced, false);
    assert.match(projDisabled.reason ?? "", /disable/i);

    rmSync(join(projectDir, ".agents", "hooks.json"));

    // 3. Restrictive matcher "run_command" MUST fail closed
    writeFileSync(
      join(geminiConfigDir, "hooks.json"),
      JSON.stringify({
        "tab-intent-predictor": {
          enabled: true,
          PreToolUse: [
            {
              matcher: "run_command",
              hooks: [{ type: "command", command: "tab hook antigravity pretool-guard" }],
            },
          ],
        },
      }),
      "utf8",
    );
    assert.equal(inspectAntigravityHooksFile(join(geminiConfigDir, "hooks.json")).hasPreToolGuard, false);
    assert.equal((await adapter.assertToolConstraintEnforced(projectDir)).enforced, false);
  });
});

// ============================================================================
// R1-P1-3: V2 late-binding pre-commit ordering & rollback of uncommitted state
// ============================================================================
describe("R1-P1-3: V2 late-binding pre-commit ordering & rollback of uncommitted v2_injected state", () => {
  it("runs late-binding check BEFORE v2Gate.evaluateInjection and does not fall through to V1 on session_mutated", async () => {
    const tabHome = makeTempDir("tab-v2-order-home-");
    const repoDir = initGitRepo("tab-v2-order-repo-");
    const env = { ...process.env, TAB_HOME: tabHome };
    const paths = resolveTabPaths(undefined, env);
    mkdirSync(paths.home, { recursive: true });
    const cfg = createDefaultConfig();
    cfg.v2.enabled = true;
    cfg.v2.maxConsecutiveAutoTurns = 5;
    saveConfig(cfg, paths);

    let fp = "fp-before";
    const adapter = makeMockAdapter("claude", {
      fingerprint: () => fp,
      onPredict() {
        // Mutate session fingerprint while prediction is in flight
        fp = "fp-after-user-typed";
        return {
          rawText: JSON.stringify({
            decision: "SUGGEST",
            suggestion: "Run npm test now",
            kind: "verify",
            confidence: 0.95,
            reasoning: "Verify",
          }),
          model: "claude-sonnet-4-5",
          provider: "anthropic",
          stale: false,
          toolCallBlocked: false,
          cacheMetrics: {
            status: "verified_hit",
            cachedInputTokens: 1000,
            inputTokens: 100,
            cacheCreationInputTokens: 0,
            outputTokens: 20,
            hitRate: 0.9,
            latencyMs: 50,
            extraCostUsd: 0.001,
            prefixConsistent: true,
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
          sessionId: "sess-mutated-1",
          cwd: repoDir,
          turnId: "turn-mut-1",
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

      // Must NOT fall through to V1 clipboard/queue delivery when session_mutated
      assert.equal(res.stale, true);
      assert.equal(res.deliveryStatus, "stale");
      assert.notEqual(res.clipboardResult?.status, "written");

      assert.ok(res.record?.id);
      const saved = orch.predictionStore.getPrediction(res.record.id);
      assert.equal(saved?.deliveryStatus, "stale");
      assert.equal(res.outcomeStatus, "discarded_stale");

      // v2Gate must NOT have committed admitted_turns or consecutiveAutoTurns!
      assert.equal(orch.v2Gate.getConsecutiveAutoTurns("claude:sess-mutated-1"), 0);
      assert.equal(orch.predictionStore.isTurnAdmitted("claude", "sess-mutated-1", "turn-mut-1"), false);
    } finally {
      db.close();
    }
  });

  it("rolls back uncommitted v2_injected digests, delivery_status, and v2Gate state when host commit boundary aborts", async () => {
    const tabHome = makeTempDir("tab-v2-rb-home-");
    const repoDir = initGitRepo("tab-v2-rb-repo-");
    const env = { ...process.env, TAB_HOME: tabHome };
    const paths = resolveTabPaths(undefined, env);
    mkdirSync(paths.home, { recursive: true });
    const cfg = createDefaultConfig();
    cfg.v2.enabled = true;
    cfg.v2.maxConsecutiveAutoTurns = 5;
    saveConfig(cfg, paths);

    const adapter = makeMockAdapter("claude", {
      onPredict() {
        return {
          rawText: JSON.stringify({
            decision: "SUGGEST",
            suggestion: "Run npm run build now",
            kind: "verify",
            confidence: 0.95,
            reasoning: "Verify",
          }),
          model: "claude-sonnet-4-5",
          provider: "anthropic",
          stale: false,
          toolCallBlocked: false,
          cacheMetrics: {
            status: "verified_hit",
            cachedInputTokens: 1000,
            inputTokens: 100,
            cacheCreationInputTokens: 0,
            outputTokens: 20,
            hitRate: 0.9,
            latencyMs: 40,
            extraCostUsd: 0.001,
            prefixConsistent: true,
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
          sessionId: "sess-rb-1",
          cwd: repoDir,
          turnId: "turn-rb-1",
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

      assert.equal(res.deliveryStatus, "v2_injected");
      assert.equal(res.v2Decision?.allowed, true);
      assert.ok(res.record?.id);
      assert.equal(orch.v2Gate.getConsecutiveAutoTurns("claude:sess-rb-1"), 1);
      assert.equal(orch.predictionStore.isTurnAdmitted("claude", "sess-rb-1", "turn-rb-1"), true);
      const beforeDigestRow = db.db
        .prepare("SELECT COUNT(*) AS c FROM generated_digests WHERE prediction_id = ? AND kind = 'v2_injected'")
        .get(res.record.id) as { c: number };
      assert.equal(beforeDigestRow.c, 1);

      // Simulate host commit-boundary abort (e.g. user typed before injection committed)
      orch.rollbackUncommittedV2Injection(res, "aborted");

      assert.equal(orch.v2Gate.getConsecutiveAutoTurns("claude:sess-rb-1"), 0);
      assert.equal(orch.predictionStore.isTurnAdmitted("claude", "sess-rb-1", "turn-rb-1"), false);
      const afterDigestRow = db.db
        .prepare("SELECT COUNT(*) AS c FROM generated_digests WHERE prediction_id = ? AND kind = 'v2_injected'")
        .get(res.record.id) as { c: number };
      assert.equal(
        afterDigestRow.c,
        0,
        "Uncommitted v2_injected digest must be removed so human typing the same text is not misclassified",
      );
      const updatedPred = orch.predictionStore.getPrediction(res.record.id);
      assert.equal(updatedPred?.deliveryStatus, "abstained");
    } finally {
      db.close();
    }
  });
});

// ============================================================================
// R1-P1-4: True byte-offset incremental transcript reading & cursor metadata
// ============================================================================
describe("R1-P1-4: True byte-offset incremental transcript reading & cursor metadata preservation", () => {
  it("reads only newly appended bytes with fromByteOffset across Claude, Codex, Pi, and Antigravity JSONL parsers", async () => {
    const dir = makeTempDir("tab-inc-jsonl-");

    // 1. Claude JSONL
    const claudeFile = join(dir, "claude.jsonl");
    writeFileSync(
      claudeFile,
      JSON.stringify({
        type: "user",
        uuid: "u1",
        sessionId: "cs1",
        cwd: dir,
        message: { role: "user", content: "First user turn" },
      }) + "\n",
      "utf8",
    );
    const c1 = await parseClaudeTranscript(claudeFile);
    assert.equal(c1.turns.length, 1);
    assert.ok((c1.nextByteOffset ?? 0) > 0);

    appendFileSync(
      claudeFile,
      JSON.stringify({
        type: "assistant",
        uuid: "a1",
        sessionId: "cs1",
        message: { role: "assistant", model: "claude-sonnet-4-5", content: [{ type: "text", text: "First assistant reply" }] },
      }) + "\n",
      "utf8",
    );
    const c2 = await parseClaudeTranscript(claudeFile, { fromByteOffset: c1.nextByteOffset });
    assert.equal(c2.totalRecordsParsed, 1);
    assert.equal(c2.turns.length, 1);
    assert.equal(c2.turns[0]?.role, "assistant");
    assert.ok((c2.nextByteOffset ?? 0) > (c1.nextByteOffset ?? 0));

    // 2. Codex JSONL
    const codexFile = join(dir, "codex.jsonl");
    writeFileSync(
      codexFile,
      JSON.stringify({
        type: "event_msg",
        payload: { type: "user_message", message: "Initial codex prompt" },
      }) + "\n",
      "utf8",
    );
    const x1 = await parseCodexTranscript(codexFile);
    assert.equal(x1.turns.length, 1);
    assert.ok((x1.nextByteOffset ?? 0) > 0);

    appendFileSync(
      codexFile,
      JSON.stringify({
        type: "event_msg",
        payload: { type: "agent_message", message: "Codex reply" },
      }) + "\n",
      "utf8",
    );
    const x2 = await parseCodexTranscript(codexFile, { fromByteOffset: x1.nextByteOffset });
    assert.equal(x2.totalRecordsParsed, 1);
    assert.equal(x2.turns.length, 1);
    assert.equal(x2.turns[0]?.role, "assistant");

    // 3. Pi JSONL
    const piFile = join(dir, "pi.jsonl");
    writeFileSync(
      piFile,
      [
        JSON.stringify({ type: "session", id: "pi-1", cwd: dir }),
        JSON.stringify({
          type: "message",
          id: "m1",
          message: { role: "user", content: [{ type: "text", text: "Pi user 1" }] },
        }),
      ].join("\n") + "\n",
      "utf8",
    );
    const p1 = await parsePiTranscript(piFile);
    assert.equal(p1.turns.length, 1);
    assert.ok((p1.nextByteOffset ?? 0) > 0);

    appendFileSync(
      piFile,
      JSON.stringify({
        type: "message",
        id: "m2",
        parentId: "m1",
        message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Pi assistant 1" }] },
      }) + "\n",
      "utf8",
    );
    const p2 = await parsePiTranscript(piFile, { fromByteOffset: p1.nextByteOffset });
    assert.equal(p2.totalRecordsParsed, 1);
    assert.equal(p2.turns.length, 1);
    assert.equal(p2.turns[0]?.role, "assistant");

    // 4. Antigravity JSONL
    const agyFile = join(dir, "agy.jsonl");
    writeFileSync(
      agyFile,
      JSON.stringify({ type: "USER_INPUT", step_index: 0, content: "Agy user 1" }) + "\n",
      "utf8",
    );
    const a1 = await parseAntigravityTranscript(agyFile);
    assert.equal(a1.turns.length, 1);
    assert.ok((a1.nextByteOffset ?? 0) > 0);

    appendFileSync(
      agyFile,
      JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 1, content: "Agy assistant 1" }) + "\n",
      "utf8",
    );
    const a2 = await parseAntigravityTranscript(agyFile, { fromByteOffset: a1.nextByteOffset });
    assert.equal(a2.totalRecordsParsed, 1);
    assert.equal(a2.turns.length, 1);
    assert.equal(a2.turns[0]?.role, "assistant");
  });

  it("TabOrchestrator uses fromByteOffset incrementally and preserves model, provider, and contextWindow on unchanged & incremental paths", async () => {
    const tabHome = makeTempDir("tab-inc-orch-home-");
    const repoDir = initGitRepo("tab-inc-orch-repo-");
    const env = { ...process.env, TAB_HOME: tabHome };
    const paths = resolveTabPaths(undefined, env);
    mkdirSync(paths.home, { recursive: true });

    const transcriptPath = join(repoDir, "claude-sess.jsonl");
    writeFileSync(
      transcriptPath,
      [
        JSON.stringify({
          type: "user",
          uuid: "u1",
          sessionId: "sess-inc-1",
          cwd: repoDir,
          message: { role: "user", content: "Check build" },
        }),
        JSON.stringify({
          type: "assistant",
          uuid: "a1",
          sessionId: "sess-inc-1",
          message: {
            role: "assistant",
            model: "claude-opus-4-6",
            content: [{ type: "text", text: "Build succeeded." }],
            usage: { input_tokens: 12000, cache_read_input_tokens: 3000 },
          },
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    const parseCalls: Array<{ fromByteOffset?: number }> = [];
    const seenSessionModels: Array<string | undefined> = [];

    const adapter = makeMockAdapter("claude", {
      async onParse(p, opts) {
        parseCalls.push({ fromByteOffset: opts?.fromByteOffset });
        return parseClaudeTranscript(p, opts);
      },
      onPredict(req) {
        seenSessionModels.push(req.session.model);
        return {
          rawText: '{"decision":"SUGGEST","suggestion":"Run tests","kind":"verify","confidence":0.85}',
          model: "claude-opus-4-6",
          provider: "anthropic",
          stale: false,
          toolCallBlocked: false,
          cacheMetrics: {
            status: "verified_hit",
            cachedInputTokens: 500,
            inputTokens: 50,
            cacheCreationInputTokens: 0,
            outputTokens: 15,
            hitRate: 0.9,
            latencyMs: 30,
            extraCostUsd: 0.001,
            prefixConsistent: true,
          },
        };
      },
    });

    const db = openTabDatabase(paths.dbPath);
    try {
      const orch = new TabOrchestrator({
        registry: new AdapterRegistry([adapter]),
        db,
        config: createDefaultConfig(),
        paths,
        env,
      });

      const baseEvent = () => ({
        agent: "claude" as const,
        sessionId: "sess-inc-1",
        cwd: repoDir,
        transcriptPath,
        lastAssistantMessage: "Build succeeded.",
        stopHookActive: false,
        isSubagent: false,
        hasBackgroundWork: false,
        receivedAt: "2026-12-26T00:00:00.000Z",
      });

      // Run 1: initial full parse from byte 0
      await orch.handleStopEvent(baseEvent());
      assert.equal(parseCalls.length, 1);
      assert.equal(parseCalls[0]?.fromByteOffset, undefined);
      assert.equal(seenSessionModels[0], "claude-opus-4-6");

      const cursor1 = orch.historyStore.getTranscriptCursor("claude", "sess-inc-1");
      assert.equal(cursor1?.model, "claude-opus-4-6");
      assert.equal(cursor1?.contextUsedTokens, 15000);

      // Run 2: unchanged file — skips parseTranscript AND preserves session.model from cursor!
      await orch.handleStopEvent(baseEvent());
      assert.equal(parseCalls.length, 1, "Unchanged transcript must not re-parse");
      assert.equal(seenSessionModels[1], "claude-opus-4-6", "Unchanged path must restore model from cursor");

      // Run 3: append 1 user turn (with NO model field) — must parse incrementally with fromByteOffset > 0 AND preserve model!
      appendFileSync(
        transcriptPath,
        JSON.stringify({
          type: "user",
          uuid: "u2",
          sessionId: "sess-inc-1",
          cwd: repoDir,
          message: { role: "user", content: "Now check lint" },
        }) + "\n",
        "utf8",
      );
      await orch.handleStopEvent(baseEvent());
      assert.equal(parseCalls.length, 2);
      assert.ok((parseCalls[1]?.fromByteOffset ?? 0) > 0, "Incremental path must pass fromByteOffset > 0");
      assert.equal(seenSessionModels[2], "claude-opus-4-6", "Incremental path must preserve model from cursor");
    } finally {
      db.close();
    }
  });
});

// ============================================================================
// R1-P1-5: Statusline live clipboard ownership check on macOS/Windows & null downgrade
// ============================================================================
describe("R1-P1-5: Statusline macOS/Windows token liveness & honest null ownership downgrade", () => {
  it("defaultCheckClipboardOwnerLive verifies pbcopy & powershell tokens via zero-read probe", () => {
    const invokedCommands: string[] = [];
    const macMatch = defaultCheckClipboardOwnerLive(
      {
        predictionId: "p1",
        sessionId: "s1",
        backend: "pbcopy",
        token: "macos:42",
        writtenAt: "2026-12-31T12:00:00.000Z",
      },
      {
        clipboardDeps: {
          env: {},
          hasCommand: (cmd) => cmd === "osascript",
          runCommand: (cmd) => {
            invokedCommands.push(cmd);
            return { ok: true, exitCode: 0, stdout: "42\n", stderr: "" };
          },
        },
      },
    );
    assert.equal(macMatch, true);
    assert.ok(!invokedCommands.includes("pbpaste"), "Must never read clipboard content via pbpaste");

    const macMismatch = defaultCheckClipboardOwnerLive(
      {
        predictionId: "p1",
        sessionId: "s1",
        backend: "pbcopy",
        token: "macos:42",
        writtenAt: "2026-12-31T12:00:00.000Z",
      },
      {
        clipboardDeps: {
          env: {},
          hasCommand: (cmd) => cmd === "osascript",
          runCommand: () => ({ ok: true, exitCode: 0, stdout: "43\n", stderr: "" }),
        },
      },
    );
    assert.equal(macMismatch, false);

    const winMatch = defaultCheckClipboardOwnerLive(
      {
        predictionId: "p2",
        sessionId: "s1",
        backend: "powershell",
        token: "win32:999",
        writtenAt: "2026-12-31T12:00:00.000Z",
      },
      {
        clipboardDeps: {
          env: {},
          hasCommand: (cmd) => cmd === "powershell.exe",
          runCommand: () => ({ ok: true, exitCode: 0, stdout: "999\r\n", stderr: "" }),
        },
      },
    );
    assert.equal(winMatch, true);

    const probeUnavailable = defaultCheckClipboardOwnerLive(
      {
        predictionId: "p3",
        sessionId: "s1",
        backend: "pbcopy",
        token: "macos:42",
        writtenAt: "2026-12-31T12:00:00.000Z",
      },
      {
        clipboardDeps: {
          env: {},
          hasCommand: () => false,
          runCommand: () => ({ ok: false, exitCode: 1, stdout: "", stderr: "" }),
        },
      },
    );
    assert.equal(probeUnavailable, null);
  });

  it("resolveStatuslineViewModel downgrades clipboardOwnershipLive: null to queued (never clipboardReady: true)", () => {
    const nowIso = "2026-12-31T12:00:00.000Z";
    const snapshot: StatuslinePredictionSnapshot = {
      predictionId: "pred-null-live",
      agent: "claude",
      sessionId: "sess-1",
      projectKey: "proj-1",
      decision: "SUGGEST",
      deliveryStatus: "clipboard",
      suggestion: "Run npm test",
      kind: "verify",
      confidence: 0.9,
      cacheMetrics: {
        status: "verified_hit",
        hitRate: 0.9,
        inputTokens: 100,
        cachedInputTokens: 900,
        cacheCreationInputTokens: 0,
        outputTokens: 20,
        latencyMs: 100,
        prefixConsistent: true,
      },
      clipboard: {
        written: true,
        status: "written",
        managerStatus: "written",
        backend: "pbcopy",
        writtenAt: nowIso,
      },
      stale: false,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const vm = resolveStatuslineViewModel({
      host: null,
      snapshot,
      activeClipboard: {
        predictionId: "pred-null-live",
        sessionId: "sess-1",
        backend: "pbcopy",
        token: "darwin-changeCount:42",
        writtenAt: nowIso,
      },
      clipboardOwnershipLive: null,
      platform: "darwin",
      nowMs: Date.parse(nowIso) + 5_000,
    });

    assert.equal(vm.clipboardReady, false);
    assert.equal(vm.state, "queued");
    assert.equal(vm.pasteHint, null);
  });
});

// ============================================================================
// R1-P1-6: Separate provider-reported response.model/provider from host config
// ============================================================================
describe("R1-P1-6: Never echo host config into response.model/provider when provider omits them", () => {
  it("Codex: leaves response.model/provider undefined when provider omits them, and populates them when provider supplies them", () => {
    const omitted = mapCodexSampleToBranchResponse(
      {
        sourceTurnId: "t1",
        responseId: "r1",
        text: '{"decision":"SUGGEST","suggestion":"Run tests"}',
        inputTokens: 100,
        cachedInputTokens: 80,
        outputTokens: 10,
      },
      80,
      "gpt-5.3-codex",
      "openai",
    );
    assert.equal(omitted.model, undefined);
    assert.equal(omitted.provider, undefined);
    assert.equal(omitted.configuredModel, "gpt-5.3-codex");
    assert.equal(omitted.configuredProvider, "openai");

    const reported = mapCodexSampleToBranchResponse(
      {
        sourceTurnId: "t1",
        responseId: "r2",
        text: '{"decision":"SUGGEST","suggestion":"Run tests"}',
        model: "gpt-5.3-codex-2026",
        provider: "openai",
        inputTokens: 100,
        cachedInputTokens: 80,
        outputTokens: 10,
      },
      80,
      "gpt-5.3-codex",
      "openai",
    );
    assert.equal(reported.model, "gpt-5.3-codex-2026");
    assert.equal(reported.provider, "openai");
  });

  it("Antigravity ACP: leaves response.model undefined when ACP omits model instead of echoing expectedModel", async () => {
    const ws = makeTempDir("tab-agy-model-");
    const mockServer = join(ws, "mock-acp-nomodel.mjs");
    writeFileSync(
      mockServer,
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\\n"); }
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { fork: {} } } } });
  } else if (msg.method === "session/fork") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "fork-no-model" } });
  } else if (msg.method === "session/prompt") {
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "fork-no-model", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: '{"decision":"SUGGEST","suggestion":"Run tests"}' } } } });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", usage: { inputTokens: 100, cachedReadTokens: 80, outputTokens: 15 } } });
  } else if (msg.method === "session/close") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    process.exit(0);
  }
});
`,
      "utf8",
    );

    const res = await runAgyAcpForkPrediction({
      binary: "agy",
      sessionId: "agy-s1",
      cwd: ws,
      prompt: "Predict next",
      expectedModel: "gemini-2.5-pro",
      timeoutMs: 5_000,
      spawnProcess: ({ cwd, env }) =>
        spawn(process.execPath, [mockServer], { cwd, env, stdio: ["pipe", "pipe", "pipe"] }),
    });
    assert.equal(res.model, undefined);
    assert.equal(res.configuredModel, "gemini-2.5-pro");
  });

  it("Pi extension: leaves response.model/provider undefined when provider message omits them", async () => {
    const handlers = new Map<string, PiEventHandler[]>();
    const api: PiExtensionAPI = {
      on(event, handler) {
        const list = handlers.get(event) ?? [];
        list.push(handler);
        handlers.set(event, list);
      },
    };

    let capturedResponse: BranchPredictionResponse | undefined;
    const controller = tabPiExtension(api, {
      buildPredictionPrompt: () => "Predict next",
      onPredictionReady: (res) => {
        capturedResponse = res;
      },
    });

    const ctx: PiExtensionContext = {
      cwd: process.cwd(),
      model: { id: "claude-sonnet-4-5", provider: "anthropic", api: "anthropic-messages" },
      modelRegistry: {
        streamSimple: () => ({
          async result(): Promise<PiAssistantMessage> {
            return {
              role: "assistant",
              content: [{ type: "text", text: '{"decision":"SUGGEST","suggestion":"Run tests"}' }],
              stopReason: "stop",
              usage: { input: 100, output: 15, cacheRead: 80, cacheWrite: 0, totalTokens: 195 },
              timestamp: Date.now(),
            };
          },
        }),
      },
      sessionManager: {
        getCwd: () => process.cwd(),
        getSessionId: () => "pi-sess-1",
        getSessionFile: () => undefined,
        getLeafId: () => "leaf-1",
        getBranch: () => [],
        buildSessionProjection: () => ({
          entries: [],
          messages: [{ role: "user", content: "Check build", timestamp: 1000 }],
        }),
      },
      isIdle: () => true,
    };

    for (const h of handlers.get("agent_start") ?? []) {
      await h({ type: "agent_start" }, ctx);
    }
    for (const h of handlers.get("message_end") ?? []) {
      await h(
        {
          type: "message_end",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "Build succeeded." }],
            stopReason: "stop",
            timestamp: Date.now(),
          },
        },
        ctx,
      );
    }
    for (const h of handlers.get("agent_settled") ?? []) {
      await h({ type: "agent_settled", aborted: false }, ctx);
    }
    await controller.waitForPendingPrediction();

    assert.ok(capturedResponse);
    assert.equal(capturedResponse.model, undefined);
    assert.equal(capturedResponse.provider, undefined);
    assert.equal(capturedResponse.configuredModel, "claude-sonnet-4-5");
    assert.equal(capturedResponse.configuredProvider, "anthropic");
  });
});

// ============================================================================
// R1-P1-7: scripts/check-static-gates.mjs TypeScript scanner & repo-lint hygiene
// ============================================================================
describe("R1-P1-7: check-static-gates.mjs TypeScript scanner & repo-lint.py hygiene", () => {
  it("contains zero raw redirect-error or ctx-payload literal substrings in scripts/check-static-gates.mjs", () => {
    const scriptText = readFileSync(join(process.cwd(), "scripts", "check-static-gates.mjs"), "utf8");
    assert.equal(scriptText.includes('redirect: "error"'), false);
    assert.equal(scriptText.includes("ctx." + "payload"), false);
  });

  it("catches banned patterns after regex literals (/'/, /https?:\\/\\//) and inside template ${...} interpolations", async () => {
    const modPath = "../scripts/check-static-gates.mjs";
    const { scanBannedPatterns } = (await import(modPath)) as {
      scanBannedPatterns: (
        relPath: string,
        content: string,
      ) => Array<{ rule: string; file: string; line: number; message: string }>;
    };

    const sample = [
      "export const re1 = /'/;",
      "export const re2 = /https?:\\/\\//;",
      "// fetch(url, { redirect: 'error' }) in comment must be ignored",
      'export const s = "redirect: \\"error\\"";',
      "export function afterRegex(u: string) { return fetch(u, { redirect: 'error' }); }",
      "export function inTemplate(ctx: any) { return `${ctx.payload}`; }",
    ].join("\n") + "\n";

    const violations = scanBannedPatterns("src/sample.ts", sample);
    const rules = new Set(violations.map((v) => v.rule));
    assert.equal(rules.has("no-fetch-redirect-error"), true, `Expected no-fetch-redirect-error, got: ${JSON.stringify(violations)}`);
    assert.equal(rules.has("no-raw-ctx-payload-passthrough"), true, `Expected no-raw-ctx-payload-passthrough, got: ${JSON.stringify(violations)}`);
    assert.equal(violations.length, 2, `Comments and plain string literals must be ignored, got: ${JSON.stringify(violations)}`);
  });
});
