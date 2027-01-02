/**
 * Falsifiable unit & integration regression tests for the 6 Serial Patrol P1
 * defects on Draft PR #23 (`gA2U-yz6DlY` & `fgsL7drOPGQ`).
 */

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { ClaudeAdapter } from "../src/adapters/claude/index.ts";
import { AntigravityAdapter } from "../src/adapters/antigravity/index.ts";
import { AdapterRegistry } from "../src/adapters/registry.ts";
import type { AgentAdapter, BranchPredictionResponse } from "../src/adapters/types.ts";
import { runCli } from "../src/cli/index.ts";
import {
  createDefaultConfig,
  deriveProjectIdentity,
  resolveTabPaths,
  type PredictionResult,
  type SessionRef,
  type VisibleTurn,
} from "../src/core/index.ts";
import { ClipboardManager, type ClipboardRuntimeDeps } from "../src/clipboard/index.ts";
import { V2GovernanceGate } from "../src/governance/v2-gate.ts";
import { extractVisibleDialogue } from "../src/predictor/dialogue.ts";
import { TabOrchestrator } from "../src/predictor/orchestrator.ts";
import { parsePredictionOutput } from "../src/predictor/parser.ts";
import { buildPredictionSuffix } from "../src/predictor/prompt-builder.ts";
import { SoulCalibrator } from "../src/soul/calibrator.ts";
import { SoulStore } from "../src/soul/soul-store.ts";
import { HistoryStore, PredictionStore, openTabDatabase } from "../src/storage/index.ts";
import { diagnoseFailure } from "../src/ux/diagnostics.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

async function invokeCli(
  argv: string[],
  options: { env: NodeJS.ProcessEnv; cwd: string; registry?: AdapterRegistry },
): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  const code = await runCli(argv, {
    env: options.env,
    cwd: options.cwd,
    registry: options.registry,
    stdout: (chunk) => {
      stdout += chunk;
    },
    stderr: (chunk) => {
      stderr += chunk;
    },
  });
  return { code, stdout, stderr };
}

describe("P1-1: Enforce [noAI] opt-out across history, prompts, and SOUL learning", () => {
  it("excludes [noAI], <!-- noAI -->, and #noAI from HistoryStore ingestion and retrieval", () => {
    const db = openTabDatabase(":memory:");
    try {
      const historyStore = new HistoryStore(db);

      const res1 = historyStore.ingestMessage({
        agent: "claude",
        sessionId: "s1",
        projectKey: "proj-a",
        projectRoot: "/tmp/proj-a",
        sourceMessageId: "m1",
        messageIndex: 0,
        role: "user",
        text: "[noAI] Always run unit tests first before finishing private alpha",
        provenance: "human_direct",
      });
      const res2 = historyStore.ingestMessage({
        agent: "claude",
        sessionId: "s1",
        projectKey: "proj-a",
        projectRoot: "/tmp/proj-a",
        sourceMessageId: "m2",
        messageIndex: 1,
        role: "user",
        text: "<!-- noAI --> Confidential roadmap details beta",
        provenance: "human_direct",
      });
      const res3 = historyStore.ingestMessage({
        agent: "claude",
        sessionId: "s1",
        projectKey: "proj-a",
        projectRoot: "/tmp/proj-a",
        sourceMessageId: "m3",
        messageIndex: 2,
        role: "user",
        text: "Do not share this note #noAI gamma",
        provenance: "human_direct",
      });

      assert.equal(res1.inserted, false);
      assert.equal(res1.skippedReason, "no_ai_opt_out");
      assert.equal(res2.inserted, false);
      assert.equal(res2.skippedReason, "no_ai_opt_out");
      assert.equal(res3.inserted, false);
      assert.equal(res3.skippedReason, "no_ai_opt_out");
      assert.equal(historyStore.countMessages("proj-a"), 0);

      // Defense-in-depth: even if a legacy DB row contains [noAI], searchProjectHistory filters it out.
      db.run(
        `INSERT INTO messages (
          agent, session_id, project_key, project_root, source_message_id,
          message_index, role, text, fts_text, text_sha256,
          provenance, learning_eligible, learning_reason, timestamp, ingested_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          "claude",
          "s-legacy",
          "proj-a",
          "/tmp/proj-a",
          "legacy-1",
          0,
          "user",
          "[noAI] legacy confidential omega token",
          "noai legacy confidential omega token",
          "hash-legacy-1",
          "human_direct",
          1,
          "authentic_user_input",
          "2026-01-01T00:00:00.000Z",
          "2026-01-01T00:00:00.000Z",
        ],
      );

      assert.equal(historyStore.searchProjectHistory("proj-a", "omega").length, 0);
      assert.equal(historyStore.listLearningCandidates().length, 0);
    } finally {
      db.close();
    }
  });

  it("excludes [noAI] content from visible dialogue, prompt suffix, and SOUL learning", () => {
    const turns: VisibleTurn[] = [
      {
        turnIndex: 0,
        role: "user",
        provenance: "human_direct",
        text: "Fix the failing parser test",
      },
      {
        turnIndex: 1,
        role: "user",
        provenance: "human_direct",
        text: "[noAI] Never leak this private salary note",
      },
      {
        turnIndex: 2,
        role: "assistant",
        provenance: "system_synthetic",
        text: "I updated the parser.",
      },
    ];

    const review = extractVisibleDialogue(turns, {
      projectHistorySnippets: [
        { text: "Run targeted unit tests first" },
        { text: "<!-- noAI --> Secret board deck memo" },
      ],
    });
    assert.ok(!review.formatted.includes("private salary note"));
    assert.ok(!review.formatted.includes("Secret board deck memo"));
    assert.ok(review.formatted.includes("Fix the failing parser test"));

    const suffix = buildPredictionSuffix({
      soulPack: "- Prefer concise prompts\n- [noAI] Hidden manual rule\n",
      projectPreferences: [
        { judgment: "Prefer small diffs", action: "Keep edits minimal" },
        { judgment: "#noAI Private preference", action: "Never inject this" },
      ],
      projectHistorySnippets: [
        { text: "Verify callers across workspace" },
        { text: "[noAI] Private historical prompt" },
      ],
      visibleTurns: turns,
      pendingDialog: "<!-- noAI --> Private dialog prompt",
    });

    assert.ok(!suffix.prompt.includes("private salary note"));
    assert.ok(!suffix.prompt.includes("Hidden manual rule"));
    assert.ok(!suffix.prompt.includes("Private preference"));
    assert.ok(!suffix.prompt.includes("Private historical prompt"));
    assert.ok(!suffix.prompt.includes("Private dialog prompt"));
    assert.ok(suffix.prompt.includes("Prefer concise prompts"));

    // End-to-end SoulCalibrator: repeated [noAI] turns must NEVER promote a SOUL rule
    const dir = makeTempDir("tab-noai-soul-");
    const db = openTabDatabase(":memory:");
    try {
      const historyStore = new HistoryStore(db);
      const predictionStore = new PredictionStore(db);
      const soulStore = new SoulStore({ soulPath: join(dir, "SOUL.md"), db });
      soulStore.ensureInitialized();
      const calibrator = new SoulCalibrator({ soulStore, historyStore, predictionStore });

      for (let i = 1; i <= 3; i++) {
        const outcome = calibrator.observeNextUserTurn({
          agent: "claude",
          sessionId: `sess-${i}`,
          projectKey: `proj-${i}`,
          projectRoot: `/tmp/proj-${i}`,
          sourceMessageId: `msg-${i}`,
          messageIndex: i,
          text: `[noAI] Always run unit tests first before finishing`,
        });
        assert.equal(outcome.ingested, false);
        assert.equal(outcome.promotedRules.length, 0);
      }

      const batch = calibrator.calibrateFromHistory();
      assert.equal(batch.promotedRules.length, 0);
      assert.equal(soulStore.listRules().length, 0);
    } finally {
      db.close();
    }
  });
});

describe("P1-2: diagnoseFailure must never let contextHint override vendor_model errors", () => {
  it("classifies HTTP 429 / quota / provider model errors as vendor_model even when contextHint is 'hook'", () => {
    const d1 = diagnoseFailure("HTTP 429 rate limit exceeded", "hook");
    assert.equal(d1.boundary, "vendor_model");

    const d2 = diagnoseFailure("OpenAI API quota exceeded", "claude hook");
    assert.equal(d2.boundary, "vendor_model");

    const d3 = diagnoseFailure("Anthropic model overloaded", "hook");
    assert.equal(d3.boundary, "vendor_model");

    // Counterexample: ambiguous raw error still uses contextHint for disambiguation
    const d4 = diagnoseFailure("Command exited with code 1", "hook");
    assert.equal(d4.boundary, "local_cli_config");
    assert.match(d4.nextAction, /tab install/);
  });
});

describe("P1-3 & P1-6c: Claude settings.local.json & adapter doctor tool-constraint truthfulness", () => {
  it("fails closed in ClaudeCodeAdapter.assertToolConstraintEnforced and downgrades doctor() when .claude/settings.local.json sets disableAllHooks: true", async () => {
    const claudeDir = makeTempDir("tab-claude-cfg-");
    const repoDir = makeTempDir("tab-claude-repo-");

    const adapter = new ClaudeAdapter({
      claudeConfigDir: claudeDir,
      probeBinary: () => ({ found: true, binaryPath: "/usr/bin/claude", version: "2.1.300" }),
    });
    await adapter.install({ scope: "user", tabBinPath: "/usr/local/bin/tab" });

    // Baseline: before settings.local.json disables hooks, enforced=true and doctor overall=ready
    assert.equal(adapter.assertToolConstraintEnforced(repoDir).enforced, true);
    const baselineDoc = await adapter.doctor(repoDir);
    assert.equal(baselineDoc.overall, "ready");

    // Write higher-precedence project-local `.claude/settings.local.json` disabling all hooks
    mkdirSync(join(repoDir, ".claude"), { recursive: true });
    writeFileSync(
      join(repoDir, ".claude", "settings.local.json"),
      JSON.stringify({ disableAllHooks: true }, null, 2),
      "utf8",
    );

    const proof = adapter.assertToolConstraintEnforced(repoDir);
    assert.equal(proof.enforced, false);
    assert.match(proof.reason ?? "", /settings\.local\.json/);

    const degradedDoc = await adapter.doctor(repoDir);
    assert.equal(degradedDoc.overall, "degraded");
    const check = degradedDoc.checks.find((c) => c.name === "tool_constraint_enforced");
    assert.equal(check?.status, "fail");
    assert.match(check?.message ?? "", /settings\.local\.json/);
  });

  it("downgrades AntigravityAdapter.doctor() from ready to degraded when PreToolUse guard is not enforced", async () => {
    const geminiDir = makeTempDir("tab-agy-gemini-");
    const agyDataDir = makeTempDir("tab-agy-data-");
    const repoDir = makeTempDir("tab-agy-repo-");

    const adapter = new AntigravityAdapter({
      geminiConfigDir: geminiDir,
      dataDir: agyDataDir,
      probeBinary: () => ({ found: true, binaryPath: "/usr/bin/agy", version: "1.5.35" }),
    });
    await adapter.install({ scope: "user", tabBinPath: "/usr/local/bin/tab" });

    const readyDoc = await adapter.doctor(repoDir);
    assert.equal(readyDoc.overall, "ready");

    // Project-level `.agents/hooks.json` disables `tab-intent-predictor`
    mkdirSync(join(repoDir, ".agents"), { recursive: true });
    writeFileSync(
      join(repoDir, ".agents", "hooks.json"),
      JSON.stringify({ "tab-intent-predictor": { enabled: false, hooks: {} } }, null, 2),
      "utf8",
    );

    const degradedDoc = await adapter.doctor(repoDir);
    assert.equal(degradedDoc.overall, "degraded");
    const check = degradedDoc.checks.find((c) => c.name === "tool_constraint_enforced");
    assert.equal(check?.status, "fail");
  });
});

describe("P1-4: Read-only CLI commands must not mutate disk before tab init", () => {
  it("keeps $TAB_HOME non-existent across all read-only commands on a fresh temp dir", async () => {
    const baseDir = makeTempDir("tab-readonly-");
    const tabHome = join(baseDir, "fresh-tab-home");
    const repoDir = join(baseDir, "repo");
    mkdirSync(repoDir, { recursive: true });

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      TAB_HOME: tabHome,
    };
    const registry = new AdapterRegistry();

    const readOnlyCommands: string[][] = [
      ["doctor", "--cwd", repoDir, "--json"],
      ["soul", "show", "--json"],
      ["soul", "rules", "--json"],
      ["soul", "review", "--json"],
      ["v2", "status", "--json"],
      ["metrics", "--json"],
      ["clip", "latest", "--json"],
      ["clip", "list", "--json"],
      ["history", "stats", "--cwd", repoDir, "--json"],
      ["history", "search", "hello", "--cwd", repoDir, "--json"],
    ];

    for (const cmd of readOnlyCommands) {
      const res = await invokeCli(cmd, { env, cwd: repoDir, registry });
      assert.equal(res.code, 0, `Command \`tab ${cmd.join(" ")}\` failed: ${res.stderr}`);
      assert.equal(
        existsSync(tabHome),
        false,
        `Read-only command \`tab ${cmd.join(" ")}\` created $TAB_HOME on disk!`,
      );
    }
  });
});

describe("P1-5: Redact secrets & strip [noAI] in parsed suggestion/alternates and gate V2/clipboard", () => {
  const FAKE_SECRET = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz123456";

  it("redacts secrets and strips [noAI] on suggestion and alternates[].text in parsePredictionOutput", () => {
    const raw = JSON.stringify({
      decision: "SUGGEST",
      suggestion: `Run curl with ${FAKE_SECRET} [noAI]`,
      kind: "verify",
      confidence: 0.9,
      reasoning: `Checked key ${FAKE_SECRET}`,
      humanRequiredReason: null,
      alternates: [
        {
          text: `Export token ${FAKE_SECRET} <!-- noAI -->`,
          kind: "continue",
          rationale: `Uses ${FAKE_SECRET}`,
        },
      ],
    });

    const parsed = parsePredictionOutput(raw);
    assert.equal(parsed.decision, "SUGGEST");
    assert.ok(parsed.suggestion);
    assert.ok(!parsed.suggestion.includes(FAKE_SECRET));
    assert.ok(!/\[noai\]/i.test(parsed.suggestion));
    assert.ok(parsed.suggestion.includes("[REDACTED_API_KEY]"));
    assert.ok(parsed.parseWarnings.includes("redacted_secret_in_suggestion"));
    assert.ok(parsed.parseWarnings.includes("stripped_no_ai_marker_in_suggestion"));

    assert.equal(parsed.alternates?.length, 1);
    assert.ok(!parsed.alternates![0]!.text.includes(FAKE_SECRET));
    assert.ok(!/noai/i.test(parsed.alternates![0]!.text));
    assert.ok(parsed.alternates![0]!.text.includes("[REDACTED_API_KEY]"));
  });

  it("blocks V2 auto-injection on raw or redacted secrets and never writes raw secrets to clipboard", async () => {
    const config = createDefaultConfig();
    config.v2.enabled = true;
    config.v2.v1ReliabilityOverride = { acknowledged: true, reason: "test override" };

    const gate = new V2GovernanceGate();
    const rawSecretPred: PredictionResult = {
      decision: "SUGGEST",
      suggestion: `Use key ${FAKE_SECRET} to run tests`,
      kind: "verify",
      confidence: 0.95,
      reasoning: "Next step",
      humanRequiredReason: null,
      safetyGateTriggered: null,
      cacheMetrics: {
        status: "verified_hit",
        prefixConsistent: true,
        inputTokens: 100,
        cachedInputTokens: 90,
        cacheCreationInputTokens: 0,
        outputTokens: 20,
        hitRate: 0.9,
        latencyMs: 50,
        extraCostUsd: 0,
      },
    };

    const gateDecision = gate.evaluateInjection({
      config,
      agent: "claude",
      sessionId: "sess-sec",
      projectKey: "proj-sec",
      turnId: "turn-1",
      prediction: rawSecretPred,
      v1ReliabilityOverride: config.v2.v1ReliabilityOverride,
      contextRemainingRatio: 0.8,
      repoStateHash: "hash-1",
    });
    assert.equal(gateDecision.allowed, false);
    assert.equal(gateDecision.reason, "secret_detected");

    // End-to-end TabOrchestrator: raw secret from adapter must neither V2-inject nor write raw secret to clipboard
    const dir = makeTempDir("tab-orch-sec-");
    const env: NodeJS.ProcessEnv = { ...process.env, TAB_HOME: dir };
    const paths = resolveTabPaths(undefined, env);
    const db = openTabDatabase(":memory:");
    const writtenClipboardTexts: string[] = [];

    const mockDeps: ClipboardRuntimeDeps = {
      platform: "darwin",
      env: {},
      hasCommand: (cmd) => cmd === "pbcopy" || cmd === "pbpaste",
      runCommand: (cmd, _args, opts) => {
        if (cmd === "pbcopy" && typeof opts?.input === "string") {
          writtenClipboardTexts.push(opts.input);
        }
        return { ok: true, exitCode: 0, stdout: writtenClipboardTexts.at(-1) ?? "", stderr: "" };
      },
    };

    const mockAdapter: AgentAdapter = {
      id: "claude",
      capabilities: {
        agent: "claude",
        displayName: "Claude Mock",
        supportsNativeFork: false,
        supportsStandaloneBranchPrediction: true,
        supportsToolBlockingWithPrefixIntact: true,
        exposesCacheTokenMetrics: true,
        supportsStopHook: true,
        supportsAsyncStopHook: true,
        supportsV2ContinuationInject: true,
        knownCaveats: [],
      },
      detect: async () => ({ agent: "claude", installed: true, hookFiles: [], binaryFound: true }),
      doctor: async () => ({
        agent: "claude",
        capabilities: mockAdapter.capabilities,
        installStatus: { agent: "claude", installed: true, hookFiles: [], binaryFound: true },
        checks: [],
        overall: "ready",
      }),
      planInstall: async () => ({ agent: "claude", scope: "user", dryRun: true, changes: [] }),
      install: async () => ({ agent: "claude", scope: "user", dryRun: false, changes: [] }),
      planUninstall: async () => ({ agent: "claude", scope: "user", dryRun: true, changes: [] }),
      uninstall: async () => ({ agent: "claude", scope: "user", dryRun: false, changes: [] }),
      parseStopEvent: () => null,
      parseTranscript: async () => ({
        agent: "claude",
        sessionId: "sess-orch-sec",
        turns: [],
        lastAssistantReply: null,
        totalRecordsParsed: 0,
        nextByteOffset: 0,
        fileSize: 0,
        lastRecordId: undefined,
        truncated: false,
        compacted: false,
        warnings: [],
      }),
      discoverTranscripts: async () => [],
      snapshotSessionFingerprint: async () => "fp-1",
      runBranchPrediction: async (): Promise<BranchPredictionResponse> => ({
        rawText: JSON.stringify({
          decision: "SUGGEST",
          suggestion: `Run test with ${FAKE_SECRET}`,
          kind: "verify",
          confidence: 0.92,
          reasoning: "Verify with token",
          humanRequiredReason: null,
        }),
        toolCallBlocked: false,
        stale: false,
        cacheMetrics: rawSecretPred.cacheMetrics,
      }),
      formatStopHookOutput: () => ({ stdout: "{}", exitCode: 0 }),
    };

    try {
      const registry = new AdapterRegistry();
      registry.register(mockAdapter);
      const clipboard = new ClipboardManager({ config: config.clipboard, deps: mockDeps, db });
      const orchestrator = new TabOrchestrator({
        registry,
        db,
        paths,
        config,
        env,
        clipboard,
      });
      const identity = deriveProjectIdentity(dir);
      const session: SessionRef = {
        agent: "claude",
        sessionId: "sess-orch-sec",
        cwd: identity.cwd,
        projectKey: identity.projectKey,
        projectRoot: identity.projectRoot,
        turnId: "turn-sec-1",
      };

      const run = await orchestrator.predictForSession(session, mockAdapter, {
        syncV2: true,
        v1ReliabilityOverride: config.v2.v1ReliabilityOverride,
        contextWindow: { usedTokens: 1000, maxTokens: 100_000 },
      });

      assert.equal(run.v2Decision?.allowed, false);
      assert.equal(run.v2Decision?.reason, "secret_detected");
      assert.equal(run.stopHookDecision.mode, "v1_observe");
      for (const clipText of writtenClipboardTexts) {
        assert.ok(!clipText.includes(FAKE_SECRET), "Raw secret leaked to clipboard!");
      }
    } finally {
      db.close();
    }
  });
});

describe("P1-6a & P1-6b: cmdV2 arm SQLite blocking check and deriveRuleStatus explicit confirmed", () => {
  it("reports armed: false when SQLite state still holds a broader '*' disarm scope", async () => {
    const tabHome = makeTempDir("tab-v2-arm-");
    const repoDir = makeTempDir("tab-v2-repo-");
    const env: NodeJS.ProcessEnv = { ...process.env, TAB_HOME: tabHome };
    const registry = new AdapterRegistry();

    // Disarm both global "*" and a narrower project scope in SQLite
    const d1 = await invokeCli(["v2", "disarm", "--scope", "*", "--json"], {
      env,
      cwd: repoDir,
      registry,
    });
    assert.equal(d1.code, 0, d1.stderr);

    const d2 = await invokeCli(["v2", "disarm", "--scope", "project:demo", "--json"], {
      env,
      cwd: repoDir,
      registry,
    });
    assert.equal(d2.code, 0, d2.stderr);

    // Arm only the narrower scope: SQLite still holds "*", so armed MUST be false!
    const armRes = await invokeCli(["v2", "arm", "--scope", "project:demo", "--json"], {
      env,
      cwd: repoDir,
      registry,
    });
    assert.equal(armRes.code, 0, armRes.stderr);
    const armJson = JSON.parse(armRes.stdout) as {
      armed: boolean;
      stillDisarmedByState?: boolean;
      blockingPersistedScopes?: Array<{ scope: string }>;
      warning?: string;
    };
    assert.equal(armJson.armed, false);
    assert.equal(armJson.stillDisarmedByState, true);
    assert.ok(armJson.blockingPersistedScopes?.some((s) => s.scope === "*"));
    assert.match(armJson.warning ?? "", /SQLite state/);
  });

  it("persists status: 'confirmed' when explicit status is confirmed even with 2 evidence items in 1 project", () => {
    const dir = makeTempDir("tab-soul-confirmed-");
    const soulStore = new SoulStore({ soulPath: join(dir, "SOUL.md") });
    soulStore.ensureInitialized();

    const result = soulStore.proposeOrApplyRule(
      {
        id: "rule_verify_tests_before_finish",
        section: "testing_verification",
        slot: "verification.targeted_tests",
        appliesWhen: "After implementing code changes",
        judgment: "Prefer running targeted tests before finishing",
        action: "Suggest running the narrowest relevant test command first",
        status: "confirmed",
        evidence: [
          {
            agent: "claude",
            sessionId: "s1",
            messageIndex: 1,
            projectKey: "proj-only-one",
            timestamp: "2026-01-01T00:00:00.000Z",
          },
          {
            agent: "claude",
            sessionId: "s2",
            messageIndex: 2,
            projectKey: "proj-only-one",
            timestamp: "2026-01-02T00:00:00.000Z",
          },
        ],
      },
    );

    assert.equal(result.rule?.status, "confirmed");
    const persisted = soulStore.listRules().find((r) => r.id === "rule_verify_tests_before_finish");
    assert.equal(persisted?.status, "confirmed");
  });
});

describe("CR R1-1: Fail-closed malformed settings JSON in Claude and Antigravity adapters", () => {
  it("fails closed in ClaudeAdapter.assertToolConstraintEnforced and doctor() on malformed .claude/settings.local.json or .claude/settings.json", async () => {
    const claudeDir = makeTempDir("tab-claude-malformed-cfg-");
    const repoDir = makeTempDir("tab-claude-malformed-repo-");

    const adapter = new ClaudeAdapter({
      claudeConfigDir: claudeDir,
      probeBinary: () => ({ found: true, binaryPath: "/usr/bin/claude", version: "2.1.300" }),
    });
    await adapter.install({ scope: "user", tabBinPath: "/usr/local/bin/tab" });
    assert.equal(adapter.assertToolConstraintEnforced(repoDir).enforced, true);

    // Malformed .claude/settings.local.json must fail closed instead of falling back to user settings
    mkdirSync(join(repoDir, ".claude"), { recursive: true });
    const localSettingsPath = join(repoDir, ".claude", "settings.local.json");
    writeFileSync(localSettingsPath, "{ invalid json", "utf8");

    const localProof = adapter.assertToolConstraintEnforced(repoDir);
    assert.equal(localProof.enforced, false);
    assert.match(localProof.reason ?? "", /malformed JSON/i);
    assert.match(localProof.reason ?? "", /settings\.local\.json/);

    const localDoc = await adapter.doctor(repoDir);
    assert.equal(localDoc.overall, "degraded");
    assert.equal(
      localDoc.checks.find((c) => c.name === "tool_constraint_enforced")?.status,
      "fail",
    );

    // Remove malformed local settings; malformed project .claude/settings.json must also fail closed
    rmSync(localSettingsPath);
    writeFileSync(join(repoDir, ".claude", "settings.json"), "[not-an-object]", "utf8");
    const projProof = adapter.assertToolConstraintEnforced(repoDir);
    assert.equal(projProof.enforced, false);
    assert.match(projProof.reason ?? "", /malformed JSON/i);
  });

  it("fails closed in AntigravityAdapter.assertToolConstraintEnforced on malformed .agents/hooks.json", async () => {
    const geminiDir = makeTempDir("tab-agy-malformed-gemini-");
    const agyDataDir = makeTempDir("tab-agy-malformed-data-");
    const repoDir = makeTempDir("tab-agy-malformed-repo-");

    const adapter = new AntigravityAdapter({
      geminiConfigDir: geminiDir,
      dataDir: agyDataDir,
      probeBinary: () => ({ found: true, binaryPath: "/usr/bin/agy", version: "1.5.35" }),
    });
    await adapter.install({ scope: "user", tabBinPath: "/usr/local/bin/tab" });
    assert.equal(adapter.assertToolConstraintEnforced(repoDir).enforced, true);

    mkdirSync(join(repoDir, ".agents"), { recursive: true });
    writeFileSync(join(repoDir, ".agents", "hooks.json"), "{ broken json", "utf8");

    const proof = adapter.assertToolConstraintEnforced(repoDir);
    assert.equal(proof.enforced, false);
    assert.match(proof.reason ?? "", /malformed JSON/i);
    assert.match(proof.reason ?? "", /hooks\.json/);
  });
});

describe("CR R1-2 & R1-3: Remaining read-only CLI disk-mutation guards and tab soul show --json parity", () => {
  it("never creates $TAB_HOME on unknown subcommands, soul history/drift/calibrate --dry-run, or tab eval / eval drift", async () => {
    const baseDir = makeTempDir("tab-r1-readonly-");
    const tabHome = join(baseDir, "fresh-tab-home");
    const repoDir = join(baseDir, "repo");
    mkdirSync(repoDir, { recursive: true });

    const env: NodeJS.ProcessEnv = { ...process.env, TAB_HOME: tabHome };
    const registry = new AdapterRegistry();

    // Unknown subcommands must fail cleanly without creating $TAB_HOME
    for (const badCmd of [
      ["soul", "nonexistent-subcmd"],
      ["clip", "nonexistent-subcmd"],
      ["v2", "nonexistent-subcmd"],
    ]) {
      const res = await invokeCli(badCmd, { env, cwd: repoDir, registry });
      assert.equal(res.code, 1, `Expected exit code 1 for \`tab ${badCmd.join(" ")}\``);
      assert.equal(
        existsSync(tabHome),
        false,
        `Unknown subcommand \`tab ${badCmd.join(" ")}\` mutated disk!`,
      );
    }

    // Remaining read-only commands must never create $TAB_HOME, tab.db, or SOUL.md
    for (const roCmd of [
      ["soul", "history", "--json"],
      ["soul", "calibrate", "--dry-run", "--json"],
      ["soul", "drift", "--json"],
      ["eval", "--cwd", repoDir, "--json"],
      ["eval", "drift", "--json"],
    ]) {
      const res = await invokeCli(roCmd, { env, cwd: repoDir, registry });
      assert.equal(
        existsSync(tabHome),
        false,
        `Read-only command \`tab ${roCmd.join(" ")}\` created $TAB_HOME on disk!`,
      );
      if (roCmd[0] === "soul" && roCmd[1] === "history") {
        assert.equal(res.code, 0, res.stderr);
        const parsed = JSON.parse(res.stdout) as { count: number; revisions: unknown[] };
        assert.equal(parsed.count, 0);
        assert.deepEqual(parsed.revisions, []);
      } else if (roCmd[0] === "soul" && roCmd[1] === "calibrate") {
        assert.equal(res.code, 0, res.stderr);
        const parsed = JSON.parse(res.stdout) as { candidatesScanned: number; sweptUnobserved: number };
        assert.equal(parsed.candidatesScanned, 0);
        assert.equal(parsed.sweptUnobserved, 0);
      } else if (roCmd[0] === "eval" && roCmd[1] !== "drift") {
        assert.equal(res.code, 0, res.stderr);
        const parsed = JSON.parse(res.stdout) as { totalSamples?: number; summary?: unknown };
        assert.ok(parsed && typeof parsed === "object");
      }
    }
  });

  it("emits identical RuntimePackResult object and initialized boolean across uninitialized and initialized tab soul show --json", async () => {
    const baseDir = makeTempDir("tab-soul-show-parity-");
    const tabHome = join(baseDir, "tab-home");
    const repoDir = join(baseDir, "repo");
    mkdirSync(repoDir, { recursive: true });
    const env: NodeJS.ProcessEnv = { ...process.env, TAB_HOME: tabHome };
    const registry = new AdapterRegistry();

    // 1) Completely uninitialized (no DB, no SOUL.md)
    const uninitRes = await invokeCli(["soul", "show", "--json"], { env, cwd: repoDir, registry });
    assert.equal(uninitRes.code, 0, uninitRes.stderr);
    assert.equal(existsSync(tabHome), false);
    const uninitJson = JSON.parse(uninitRes.stdout) as {
      soulPath: string;
      initialized: boolean;
      markdown: string;
      runtimePack: Record<string, unknown>;
    };
    assert.equal(uninitJson.initialized, false);
    assert.equal(uninitJson.markdown, "");
    assert.equal(typeof uninitJson.runtimePack, "object");
    assert.notEqual(uninitJson.runtimePack, null);
    assert.equal(typeof uninitJson.runtimePack.text, "string");
    assert.ok(Array.isArray(uninitJson.runtimePack.includedRuleIds));

    // 2) DB exists, but SOUL.md does not exist yet
    const paths = resolveTabPaths(undefined, env);
    mkdirSync(tabHome, { recursive: true });
    const db = openTabDatabase(paths.dbPath);
    db.close();

    const dbOnlyRes = await invokeCli(["soul", "show", "--json"], { env, cwd: repoDir, registry });
    assert.equal(dbOnlyRes.code, 0, dbOnlyRes.stderr);
    const dbOnlyJson = JSON.parse(dbOnlyRes.stdout) as typeof uninitJson;
    assert.equal(dbOnlyJson.initialized, false);
    assert.equal(typeof dbOnlyJson.runtimePack, "object");
    assert.deepEqual(Object.keys(dbOnlyJson).sort(), Object.keys(uninitJson).sort());

    const dbOnlyText = await invokeCli(["soul", "show"], { env, cwd: repoDir, registry });
    assert.equal(dbOnlyText.code, 0, dbOnlyText.stderr);
    assert.match(dbOnlyText.stdout, /not initialized yet/i);

    // 3) Both DB and SOUL.md exist
    const soulStore = new SoulStore({ soulPath: paths.soulPath });
    soulStore.ensureInitialized();
    const initRes = await invokeCli(["soul", "show", "--json"], { env, cwd: repoDir, registry });
    assert.equal(initRes.code, 0, initRes.stderr);
    const initJson = JSON.parse(initRes.stdout) as typeof uninitJson;
    assert.equal(initJson.initialized, true);
    assert.equal(typeof initJson.runtimePack, "object");
    assert.deepEqual(Object.keys(initJson).sort(), Object.keys(uninitJson).sort());
  });
});

describe("CR R1-4: SoulStore.proposeOrApplyRule preserves confirmed status on subsequent updates", () => {
  it("never demotes a confirmed rule to emerging on single-project updates, while still allowing explicit deprecation", () => {
    const dir = makeTempDir("tab-soul-keep-confirmed-");
    const soulStore = new SoulStore({ soulPath: join(dir, "SOUL.md") });
    soulStore.ensureInitialized();

    const created = soulStore.proposeOrApplyRule({
      id: "rule_keep_confirmed_test",
      section: "testing_verification",
      slot: "verification.keep_confirmed",
      appliesWhen: "After implementing changes",
      judgment: "Run targeted tests first",
      action: "Suggest the narrowest relevant test command",
      status: "confirmed",
      evidence: [
        {
          agent: "claude",
          sessionId: "s1",
          messageIndex: 1,
          projectKey: "proj-single",
          timestamp: "2026-01-01T00:00:00.000Z",
        },
        {
          agent: "claude",
          sessionId: "s2",
          messageIndex: 2,
          projectKey: "proj-single",
          timestamp: "2026-01-02T00:00:00.000Z",
        },
      ],
    });
    assert.equal(created.rule?.status, "confirmed");

    // Subsequent calibration update with no explicit status in the same single project
    const updated = soulStore.proposeOrApplyRule({
      id: "rule_keep_confirmed_test",
      section: "testing_verification",
      slot: "verification.keep_confirmed",
      appliesWhen: "After implementing changes",
      judgment: "Run targeted tests first",
      action: "Suggest the narrowest relevant test command",
      evidence: [
        {
          agent: "claude",
          sessionId: "s3",
          messageIndex: 3,
          projectKey: "proj-single",
          timestamp: "2026-01-03T00:00:00.000Z",
        },
      ],
    });
    assert.equal(updated.rule?.status, "confirmed");
    assert.equal(
      soulStore.listRules().find((r) => r.id === "rule_keep_confirmed_test")?.status,
      "confirmed",
    );

    // Explicit deprecation must still override confirmed status
    const deprecated = soulStore.proposeOrApplyRule({
      id: "rule_keep_confirmed_test",
      section: "testing_verification",
      slot: "verification.keep_confirmed",
      appliesWhen: "After implementing changes",
      judgment: "Run targeted tests first",
      action: "Suggest the narrowest relevant test command",
      status: "deprecated",
      evidence: [
        {
          agent: "claude",
          sessionId: "s4",
          messageIndex: 4,
          projectKey: "proj-single",
          timestamp: "2026-01-04T00:00:00.000Z",
        },
      ],
    });
    assert.equal(deprecated.rule?.status, "deprecated");
  });
});

describe("CR R1-5: HistoryStore session readers exclude legacy [noAI] rows", () => {
  it("filters [noAI] rows in listSessionMessages and scans past legacy [noAI] rows in getLatestSessionUserMessage", () => {
    const db = openTabDatabase(":memory:");
    try {
      const historyStore = new HistoryStore(db);

      historyStore.ingestMessage({
        agent: "claude",
        sessionId: "sess-noai",
        projectKey: "proj-noai",
        projectRoot: "/tmp/proj-noai",
        sourceMessageId: "m-1",
        messageIndex: 0,
        role: "user",
        text: "Run the parser tests first",
        provenance: "human_direct",
      });
      historyStore.ingestMessage({
        agent: "claude",
        sessionId: "sess-noai",
        projectKey: "proj-noai",
        projectRoot: "/tmp/proj-noai",
        sourceMessageId: "m-2",
        messageIndex: 1,
        role: "assistant",
        text: "Parser tests passed.",
        provenance: "system_synthetic",
      });

      // Inject legacy [noAI] rows directly into SQLite (including as the very latest user message)
      db.run(
        `INSERT INTO messages (
          agent, session_id, project_key, project_root, source_message_id,
          message_index, role, text, fts_text, text_sha256,
          provenance, learning_eligible, learning_reason, timestamp, ingested_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          "claude",
          "sess-noai",
          "proj-noai",
          "/tmp/proj-noai",
          "legacy-noai-1",
          2,
          "user",
          "[noAI] Secret board discussion",
          "noai secret board discussion",
          "hash-noai-1",
          "human_direct",
          0,
          "no_ai_opt_out",
          "2026-01-01T00:01:00.000Z",
          "2026-01-01T00:01:00.000Z",
        ],
      );
      db.run(
        `INSERT INTO messages (
          agent, session_id, project_key, project_root, source_message_id,
          message_index, role, text, fts_text, text_sha256,
          provenance, learning_eligible, learning_reason, timestamp, ingested_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          "claude",
          "sess-noai",
          "proj-noai",
          "/tmp/proj-noai",
          "legacy-noai-2",
          3,
          "user",
          "<!-- noAI --> Private HR memo",
          "noai private hr memo",
          "hash-noai-2",
          "human_direct",
          0,
          "no_ai_opt_out",
          "2026-01-01T00:02:00.000Z",
          "2026-01-01T00:02:00.000Z",
        ],
      );

      const sessionMsgs = historyStore.listSessionMessages("claude", "sess-noai");
      assert.equal(sessionMsgs.length, 2);
      assert.equal(sessionMsgs[0]?.text, "Run the parser tests first");
      assert.equal(sessionMsgs[1]?.text, "Parser tests passed.");
      assert.ok(sessionMsgs.every((m) => !/noai/i.test(m.text)));

      const latestUser = historyStore.getLatestSessionUserMessage("claude", "sess-noai");
      assert.equal(latestUser?.text, "Run the parser tests first");

      // Session containing ONLY legacy [noAI] user rows must return null
      db.run(
        `INSERT INTO messages (
          agent, session_id, project_key, project_root, source_message_id,
          message_index, role, text, fts_text, text_sha256,
          provenance, learning_eligible, learning_reason, timestamp, ingested_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          "claude",
          "sess-only-noai",
          "proj-noai",
          "/tmp/proj-noai",
          "legacy-only-1",
          0,
          "user",
          "Confidential #noAI",
          "confidential noai",
          "hash-only-1",
          "human_direct",
          0,
          "no_ai_opt_out",
          "2026-01-01T00:03:00.000Z",
          "2026-01-01T00:03:00.000Z",
        ],
      );
      assert.equal(historyStore.getLatestSessionUserMessage("claude", "sess-only-noai"), null);
    } finally {
      db.close();
    }
  });
});

describe("CR R1-6: cmdV2 arm hierarchical blocking-scope check", () => {
  it("reports armed: false when a broader parent project path or agent-agnostic session scope still blocks the target scope", async () => {
    const tabHome = makeTempDir("tab-v2-hier-home-");
    const parentDir = makeTempDir("tab-v2-hier-parent-");
    const childDir = join(parentDir, "packages", "web");
    const siblingDir = join(parentDir, "packages", "api");
    mkdirSync(childDir, { recursive: true });
    mkdirSync(siblingDir, { recursive: true });

    const env: NodeJS.ProcessEnv = { ...process.env, TAB_HOME: tabHome };
    const registry = new AdapterRegistry();

    // 1) Parent project path covers child project path
    assert.equal(
      (await invokeCli(["v2", "disarm", "--scope", `project:${parentDir}`, "--json"], {
        env,
        cwd: parentDir,
        registry,
      })).code,
      0,
    );
    assert.equal(
      (await invokeCli(["v2", "disarm", "--scope", `project:${childDir}`, "--json"], {
        env,
        cwd: parentDir,
        registry,
      })).code,
      0,
    );

    const armChildRes = await invokeCli(["v2", "arm", "--scope", `project:${childDir}`, "--json"], {
      env,
      cwd: parentDir,
      registry,
    });
    assert.equal(armChildRes.code, 0, armChildRes.stderr);
    const armChildJson = JSON.parse(armChildRes.stdout) as {
      armed: boolean;
      stillDisarmedByState?: boolean;
      blockingPersistedScopes?: Array<{ scope: string }>;
    };
    assert.equal(armChildJson.armed, false);
    assert.equal(armChildJson.stillDisarmedByState, true);
    assert.ok(
      armChildJson.blockingPersistedScopes?.some((s) => s.scope === `project:${parentDir}`),
    );

    // Clear all before session hierarchy check
    assert.equal(
      (await invokeCli(["v2", "arm", "--all", "--json"], { env, cwd: parentDir, registry })).code,
      0,
    );

    // 2) Agent-agnostic `session:<id>` covers `session:<agent>:<id>`
    assert.equal(
      (await invokeCli(["v2", "disarm", "--scope", "session:sess-42", "--json"], {
        env,
        cwd: parentDir,
        registry,
      })).code,
      0,
    );
    const armAgentSess = await invokeCli(
      ["v2", "arm", "--scope", "session:claude:sess-42", "--json"],
      { env, cwd: parentDir, registry },
    );
    assert.equal(armAgentSess.code, 0, armAgentSess.stderr);
    const armAgentSessJson = JSON.parse(armAgentSess.stdout) as {
      armed: boolean;
      stillDisarmedByState?: boolean;
      blockingPersistedScopes?: Array<{ scope: string }>;
    };
    assert.equal(armAgentSessJson.armed, false);
    assert.equal(armAgentSessJson.stillDisarmedByState, true);
    assert.ok(armAgentSessJson.blockingPersistedScopes?.some((s) => s.scope === "session:sess-42"));

    // Counterexample: different agent scope `session:codex:sess-99` does NOT block `session:claude:sess-99`
    assert.equal(
      (await invokeCli(["v2", "arm", "--all", "--json"], { env, cwd: parentDir, registry })).code,
      0,
    );
    assert.equal(
      (await invokeCli(["v2", "disarm", "--scope", "session:codex:sess-99", "--json"], {
        env,
        cwd: parentDir,
        registry,
      })).code,
      0,
    );
    const armOtherAgent = await invokeCli(
      ["v2", "arm", "--scope", "session:claude:sess-99", "--json"],
      { env, cwd: parentDir, registry },
    );
    assert.equal(armOtherAgent.code, 0, armOtherAgent.stderr);
    const armOtherAgentJson = JSON.parse(armOtherAgent.stdout) as { armed: boolean };
    assert.equal(armOtherAgentJson.armed, true);
  });
});

describe("CR R2-1: cmdAccept read-only disk-mutation guards (--mode db and --mode offline)", () => {
  it("leaves $TAB_HOME non-existent before tab init for accept cache --mode db and --mode offline", async () => {
    const baseDir = makeTempDir("tab-r2-accept-readonly-");
    const tabHome = join(baseDir, "fresh-tab-home");
    const repoDir = join(baseDir, "repo");
    mkdirSync(repoDir, { recursive: true });

    const env: NodeJS.ProcessEnv = { ...process.env, TAB_HOME: tabHome };
    const registry = new AdapterRegistry();

    const dbRes = await invokeCli(["accept", "cache", "--mode", "db", "--json"], {
      env,
      cwd: repoDir,
      registry,
    });
    assert.equal(
      existsSync(tabHome),
      false,
      "Read-only `tab accept cache --mode db` must not create $TAB_HOME or tab.db before tab init",
    );
    const dbJson = JSON.parse(dbRes.stdout) as { mode: string; passed: boolean };
    assert.equal(dbJson.mode, "live_telemetry");

    const offlineRes = await invokeCli(["accept", "cache", "--mode", "offline", "--json"], {
      env,
      cwd: repoDir,
      registry,
    });
    assert.equal(offlineRes.code, 0, offlineRes.stderr);
    assert.equal(
      existsSync(tabHome),
      false,
      "Read-only `tab accept cache --mode offline` must not create $TAB_HOME before tab init",
    );
    const offlineJson = JSON.parse(offlineRes.stdout) as { mode: string; passed: boolean };
    assert.equal(offlineJson.mode, "offline_deterministic");
    assert.equal(offlineJson.passed, true);
  });

  it("leaves SOUL.md, soul-state.json, and soul_revisions untouched when accept cache --mode offline runs with tab.db present but SOUL.md missing", async () => {
    const baseDir = makeTempDir("tab-r2-accept-offline-soul-");
    const tabHome = join(baseDir, "tab-home");
    const repoDir = join(baseDir, "repo");
    mkdirSync(tabHome, { recursive: true });
    mkdirSync(repoDir, { recursive: true });

    const env: NodeJS.ProcessEnv = { ...process.env, TAB_HOME: tabHome };
    const paths = resolveTabPaths(undefined, env);
    const setupDb = openTabDatabase(paths.dbPath);
    setupDb.close();

    assert.equal(existsSync(paths.soulPath), false);
    const soulStatePath = join(paths.stateDir, "soul-state.json");
    assert.equal(existsSync(soulStatePath), false);

    const registry = new AdapterRegistry();
    const offlineRes = await invokeCli(["accept", "cache", "--mode", "offline", "--json"], {
      env,
      cwd: repoDir,
      registry,
    });
    assert.equal(offlineRes.code, 0, offlineRes.stderr);
    assert.equal(
      existsSync(paths.soulPath),
      false,
      "`tab accept cache --mode offline` must not create SOUL.md",
    );
    assert.equal(
      existsSync(soulStatePath),
      false,
      "`tab accept cache --mode offline` must not create soul-state.json",
    );

    const checkDb = openTabDatabase(paths.dbPath);
    try {
      const revRow = checkDb.get<{ count: number }>(
        "SELECT COUNT(*) AS count FROM soul_revisions",
      );
      assert.equal(revRow?.count ?? 0, 0, "`tab accept cache --mode offline` must not insert soul_revisions");
    } finally {
      checkDb.close();
    }
  });
});

