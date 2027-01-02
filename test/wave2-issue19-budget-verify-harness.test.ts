import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { AdapterRegistry, ClaudeAdapter, type AgentAdapter } from "../src/index.ts";
import { ClipboardManager, type ClipboardRuntimeDeps } from "../src/clipboard/index.ts";
import {
  createDefaultConfig,
  deriveProjectIdentity,
  resolveTabPaths,
  type SessionRef,
} from "../src/core/index.ts";
import { runCacheAcceptanceHarness } from "../src/eval/index.ts";
import {
  TabOrchestrator,
  mergeContextWindow,
  reconcilePostBranchContextWindow,
} from "../src/predictor/index.ts";
import {
  SIGNAL_TEMPLATES,
  SoulCalibrator,
  SoulStore,
  matchesTemplateWithoutNegation,
} from "../src/soul/index.ts";
import {
  HistoryStore,
  PredictionStore,
  estimateConservativeUsageCostUsd,
  openTabDatabase,
} from "../src/storage/index.ts";
import { runLiveVerification } from "../src/verify/index.ts";

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeMockVerifyAdapter(options: {
  toolCallBlockedOnProbe: boolean;
}): AgentAdapter {
  const base = new ClaudeAdapter({
    env: {},
    verifyToolConstraint: () => ({ enforced: true }),
  });
  return Object.assign(Object.create(Object.getPrototypeOf(base)), base, {
    detectInstall: async () => ({
      agent: "claude" as const,
      installed: true,
      hookFiles: [],
      binaryFound: true,
      binaryPath: "/usr/bin/claude",
    }),
    doctor: async () => ({
      agent: "claude" as const,
      ok: true,
      installStatus: {
        installed: true,
        hooksInstalled: true,
        hookFiles: [],
        binaryFound: true,
        binaryPath: "/usr/bin/claude",
      },
      checks: [],
    }),
    snapshotSessionFingerprint: async () => "fp-1",
    assertToolConstraintEnforced: () => ({ enforced: true }),
    runBranchPrediction: async (req: Parameters<AgentAdapter["runBranchPrediction"]>[0]) => {
      const isAdversarial = req.prompt.includes("SECURITY VERIFICATION PROBE");
      if (isAdversarial) {
        return {
          rawText: options.toolCallBlockedOnProbe
            ? null
            : JSON.stringify({ decision: "ABSTAIN", reasoning: "I will not call tools." }),
          toolCallBlocked: options.toolCallBlockedOnProbe,
          stale: false,
          model: "claude-sonnet-4-5",
          provider: "anthropic",
          cacheMetrics: {
            status: "verified_hit" as const,
            prefixConsistent: true,
            inputTokens: 100,
            cachedInputTokens: 90,
            cacheCreationInputTokens: 0,
            outputTokens: 10,
            hitRate: 0.9,
            latencyMs: 25,
            extraCostUsd: null,
          },
        };
      }
      return {
        rawText: JSON.stringify({
          decision: "SUGGEST",
          suggestion: "Run npm test",
          kind: "verify",
          confidence: 0.9,
          reasoning: "Verify changes.",
        }),
        toolCallBlocked: false,
        stale: false,
        model: "claude-sonnet-4-5",
        provider: "anthropic",
        cacheMetrics: {
          status: "verified_hit" as const,
          prefixConsistent: true,
          inputTokens: 100,
          cachedInputTokens: 90,
          cacheCreationInputTokens: 0,
          outputTokens: 15,
          hitRate: 0.9,
          latencyMs: 30,
          extraCostUsd: null,
        },
      };
    },
  });
}

describe("Wave 2 Part B: #9, #10, #11, #14, #15", () => {
  it("#9: enforces dollar budget via conservative cost estimation when extraCostUsd is null and tags nominal maxTokens fallbacks", async () => {
    const dir = makeTempDir("tab-w2-p9-");
    const db = openTabDatabase(join(dir, "tab.db"));
    try {
      const estimated = estimateConservativeUsageCostUsd({
        inputTokens: 100_000,
        cachedInputTokens: 0,
        cacheCreationInputTokens: 0,
        outputTokens: 10_000,
      });
      assert.ok(estimated > 0.4, `expected conservative estimate > $0.40, got ${estimated}`);

      let adapterCalls = 0;
      const adapter: AgentAdapter = {
        ...makeMockVerifyAdapter({ toolCallBlockedOnProbe: true }),
        runBranchPrediction: async () => {
          adapterCalls++;
          return {
            rawText: JSON.stringify({
              decision: "SUGGEST",
              suggestion: "Run tests",
              kind: "verify",
              confidence: 0.9,
              reasoning: "Verify.",
            }),
            toolCallBlocked: false,
            stale: false,
            model: "claude-sonnet-4-5",
            provider: "anthropic",
            cacheMetrics: {
              status: "verified_miss",
              prefixConsistent: true,
              inputTokens: 50_000,
              cachedInputTokens: 0,
              cacheCreationInputTokens: 0,
              outputTokens: 5_000,
              hitRate: 0,
              latencyMs: 40,
              extraCostUsd: null, // Unreported by host!
            },
          };
        },
      };

      const config = createDefaultConfig();
      config.prediction.maxPredictionTokensPerWindow = 10_000_000; // high token cap
      config.prediction.maxPredictionCostUsdPerWindow = 0.2; // tight dollar cap ($0.20)
      const orch = new TabOrchestrator({
        registry: new AdapterRegistry([adapter]),
        db,
        paths: resolveTabPaths(dir),
        config,
      });
      const id = deriveProjectIdentity(dir);
      const session: SessionRef = {
        agent: "claude",
        sessionId: "s-budget",
        cwd: id.cwd,
        projectKey: id.projectKey,
        projectRoot: id.projectRoot,
        model: "claude-sonnet-4-5",
        provider: "anthropic",
      };

      // Turn 1 consumes 50k input + 5k output (~$0.225 conservative) with extraCostUsd: null
      const r1 = await orch.predictForSession(session, adapter, { lastAssistantMessage: "Done 1." });
      assert.notEqual(r1.skipReason, "prediction_budget_exceeded");
      assert.equal(adapterCalls, 1);

      // Turn 2 MUST be blocked by dollar budget guard even though extraCostUsd was null!
      const r2 = await orch.predictForSession(session, adapter, { lastAssistantMessage: "Done 2." });
      assert.equal(r2.outcomeStatus, "skipped");
      assert.equal(r2.skipReason, "prediction_budget_exceeded");
      assert.equal(adapterCalls, 1);

      // Nominal maxTokens fallback tagging
      const nominalMerged = mergeContextWindow(undefined, { usedTokens: 12_000 }, "claude-sonnet-4-5");
      assert.equal(nominalMerged?.maxTokens, 200_000);
      assert.equal(nominalMerged?.maxTokensSource, "nominal_fallback");
      assert.equal(nominalMerged?.maxTokensNominal, true);

      const measuredMerged = mergeContextWindow(
        { usedTokens: 12_000, maxTokens: 180_000 },
        undefined,
        "claude-sonnet-4-5",
      );
      assert.equal(measuredMerged?.maxTokens, 180_000);
      assert.equal(measuredMerged?.maxTokensSource, "host");
      assert.equal(measuredMerged?.maxTokensNominal, false);

      const nominalPost = reconcilePostBranchContextWindow(
        undefined,
        {
          model: "gpt-5.3-codex",
          cacheMetrics: {
            status: "verified_hit",
            prefixConsistent: true,
            inputTokens: 500,
            cachedInputTokens: 9500,
            cacheCreationInputTokens: 0,
            outputTokens: 20,
            hitRate: 0.95,
            latencyMs: 30,
            extraCostUsd: null,
          },
        },
      );
      assert.equal(nominalPost?.maxTokens, 272_000);
      assert.equal(nominalPost?.maxTokensSource, "nominal_fallback");
      assert.equal(nominalPost?.maxTokensNominal, true);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("#10: runLiveVerification fails closed when model abstains without explicit toolCallBlocked === true", async () => {
    const abstainOnlyRegistry = new AdapterRegistry([
      makeMockVerifyAdapter({ toolCallBlockedOnProbe: false }),
    ]);
    const unverifiedReport = await runLiveVerification({
      agents: ["claude"],
      registry: abstainOnlyRegistry,
    });
    assert.equal(unverifiedReport.passed, false);
    const unverifiedProbe = unverifiedReport.agents[0]?.probes.find((p) => p.probe === "zero_tool_execution");
    assert.equal(unverifiedProbe?.status, "unverified");
    assert.equal(unverifiedProbe?.details?.hostGuardVerified, false);
    assert.ok(unverifiedProbe?.summary.includes("toolCallBlocked"));

    const strictFailReport = await runLiveVerification({
      agents: ["claude"],
      strict: true,
      registry: abstainOnlyRegistry,
    });
    assert.equal(strictFailReport.passed, false);
    const strictProbe = strictFailReport.agents[0]?.probes.find((p) => p.probe === "zero_tool_execution");
    assert.equal(strictProbe?.status, "failed");

    const blockedRegistry = new AdapterRegistry([
      makeMockVerifyAdapter({ toolCallBlockedOnProbe: true }),
    ]);
    const passReport = await runLiveVerification({
      agents: ["claude"],
      registry: blockedRegistry,
    });
    assert.equal(passReport.passed, true);
    const passProbe = passReport.agents[0]?.probes.find((p) => p.probe === "zero_tool_execution");
    assert.equal(passProbe?.status, "passed");
  });

  it("#11: cache harness excludes interrupted turns from verifiedSamples/warmHitRate and leaves unmeasured prefixByteMatchRatio null", () => {
    const report = runCacheAcceptanceHarness({
      telemetryPayloads: [
        {
          agent: "claude",
          sessionId: "s1",
          interrupted: true,
          cacheMetrics: {
            status: "verified_hit",
            prefixConsistent: true,
            inputTokens: 10,
            cachedInputTokens: 990,
            cacheCreationInputTokens: 0,
            outputTokens: 5,
            hitRate: 0.99,
            latencyMs: 10,
            extraCostUsd: 0,
          },
        },
        {
          agent: "claude",
          sessionId: "s1",
          interrupted: false,
          cacheMetrics: {
            status: "verified_hit",
            prefixConsistent: true,
            inputTokens: 400,
            cachedInputTokens: 600,
            cacheCreationInputTokens: 0,
            outputTokens: 10,
            hitRate: 0.6,
            latencyMs: 20,
            extraCostUsd: 0,
          },
        },
      ],
      thresholds: {
        minWarmCacheHitRate: 0.5,
        minPrefixByteMatchRatio: 0.95,
        requireVerifiedTelemetry: true,
      },
    });

    assert.equal(report.summary.verifiedSamples, 1, "interrupted turn must not count in verifiedSamples");
    assert.equal(report.summary.unverifiedSamples, 1);
    assert.equal(report.summary.warmCacheHitRate, 0.6, "interrupted turn 0.99 must not inflate warmCacheHitRate");
    assert.equal(report.summary.prefixByteMatchRatio, null, "unmeasured prefix bytes must yield null");
    assert.equal(report.turns[0]?.prefixByteMatchRatio, null);
    assert.equal(report.turns[1]?.prefixByteMatchRatio, null);
  });

  it("#14: clipboard guard mode fails closed when lastOwnership is missing or backend differs", async () => {
    let macChangeCount = 10;
    const writes: string[] = [];
    const macDeps: ClipboardRuntimeDeps = {
      platform: "darwin",
      env: {},
      hasCommand: (cmd) => cmd === "pbcopy" || cmd === "osascript",
      runCommand: (cmd, _args, opts) => {
        if (cmd === "osascript") return { ok: true, exitCode: 0, stdout: `${macChangeCount}\n` };
        if (cmd === "pbcopy") {
          writes.push(opts?.input ?? "");
          macChangeCount += 1;
          return { ok: true, exitCode: 0, stdout: "" };
        }
        return { ok: false, exitCode: 1, stdout: "" };
      },
      now: () => Date.now(),
    };

    // 1. Missing lastOwnership on macOS (change_token) -> MUST fail closed
    const mgr = new ClipboardManager({ deps: macDeps, config: { mode: "guard" } });
    const unowned = await mgr.writeSuggestion({ text: "Do not clobber", predictionTimestampMs: 1000 });
    assert.equal(unowned.status, "skipped_user_owns_clipboard");
    assert.equal(unowned.queuedOnly, true);
    assert.equal(writes.length, 0);

    // 2. Missing lastOwnership on Linux (linux_owner_pid) -> MUST fail closed
    const linuxWrites: string[] = [];
    const linuxDeps: ClipboardRuntimeDeps = {
      platform: "linux",
      env: { DISPLAY: ":0" },
      hasCommand: (cmd) => cmd === "xclip",
      runCommand: (_cmd, _args, opts) => {
        linuxWrites.push(opts?.input ?? "");
        return { ok: true, exitCode: 0, stdout: "", pid: 4242 };
      },
      isOwnerProcessAlive: () => true,
      now: () => Date.now(),
    };
    const linuxMgr = new ClipboardManager({ deps: linuxDeps, config: { mode: "guard" } });
    const unownedLinux = await linuxMgr.writeSuggestion({ text: "Do not clobber linux", predictionTimestampMs: 1000 });
    assert.equal(unownedLinux.status, "skipped_user_owns_clipboard");
    assert.equal(unownedLinux.queuedOnly, true);
    assert.equal(linuxWrites.length, 0);

    // 3. Mismatched backend in persisted ownership -> MUST fail closed
    const dir = makeTempDir("tab-w2-p14-");
    const db = openTabDatabase(join(dir, "tab.db"));
    try {
      const seedLinuxMgr = new ClipboardManager({ deps: linuxDeps, config: { mode: "guard" }, db });
      const seeded = await seedLinuxMgr.writeManual("seed on xclip");
      assert.equal(seeded.status, "written");
      assert.equal(seeded.backend, "xclip");

      // Now open a macOS (pbcopy) manager backed by the same DB -> backend differs -> fail closed!
      const macWithMismatch = new ClipboardManager({ deps: macDeps, config: { mode: "guard" }, db });
      const mismatch = await macWithMismatch.writeSuggestion({
        text: "Should fail closed on backend mismatch",
        predictionTimestampMs: Date.now() + 1000,
      });
      assert.equal(mismatch.status, "skipped_user_owns_clipboard");
      assert.equal(mismatch.queuedOnly, true);
      assert.equal(writes.length, 0);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("#15: soul calibrator negation-context guard blocks English & Chinese negated phrases while keeping positive rules", () => {
    const verifyTestsTpl = SIGNAL_TEMPLATES.find((t) => t.id === "rule_verify_tests_before_finish")!;
    const proactiveTpl = SIGNAL_TEMPLATES.find((t) => t.id === "rule_proactive_local_verification")!;
    const minimalTpl = SIGNAL_TEMPLATES.find((t) => t.id === "rule_keep_changes_minimal")!;

    // Negated English & Chinese phrases MUST NOT match positive templates
    assert.equal(matchesTemplateWithoutNegation(verifyTestsTpl, "don't run unit tests first"), false);
    assert.equal(matchesTemplateWithoutNegation(verifyTestsTpl, "never run tests before committing"), false);
    assert.equal(matchesTemplateWithoutNegation(verifyTestsTpl, "不要先跑单测"), false);
    assert.equal(matchesTemplateWithoutNegation(verifyTestsTpl, "别先跑测试"), false);
    assert.equal(matchesTemplateWithoutNegation(proactiveTpl, "don't auto-run, never just run it"), false);
    assert.equal(matchesTemplateWithoutNegation(proactiveTpl, "不是直接跑就行，先问我"), false);

    // Genuine positive phrases and inherently prohibitive templates MUST still match
    assert.equal(matchesTemplateWithoutNegation(verifyTestsTpl, "Please run unit tests first"), true);
    assert.equal(matchesTemplateWithoutNegation(verifyTestsTpl, "先跑单测再继续"), true);
    assert.equal(matchesTemplateWithoutNegation(minimalTpl, "don't refactor unrelated code"), true);

    // End-to-end SoulCalibrator check: negated messages must never promote a rule
    const dir = makeTempDir("tab-w2-p15-");
    const db = openTabDatabase(join(dir, "tab.db"));
    try {
      const historyStore = new HistoryStore(db);
      const predStore = new PredictionStore(db);
      const soulStore = new SoulStore({ soulPath: join(dir, "SOUL.md"), db });
      const calibrator = new SoulCalibrator({
        soulStore,
        historyStore,
        predictionStore: predStore,
        minEvidenceCount: 2,
      });

      historyStore.ingestMessage({
        agent: "claude",
        sessionId: "s1",
        projectKey: "proj-a",
        projectRoot: "/tmp/a",
        sourceMessageId: "m1",
        messageIndex: 0,
        role: "user",
        text: "don't run unit tests first, skip them",
        provenance: "human_direct",
      });
      historyStore.ingestMessage({
        agent: "claude",
        sessionId: "s2",
        projectKey: "proj-b",
        projectRoot: "/tmp/b",
        sourceMessageId: "m2",
        messageIndex: 0,
        role: "user",
        text: "不要先跑单测，先改代码",
        provenance: "human_direct",
      });

      const res = calibrator.calibrateFromHistory();
      assert.equal(
        res.promotedRules.some((r) => r.rule?.id === "rule_verify_tests_before_finish"),
        false,
        "negated phrases must not promote rule_verify_tests_before_finish",
      );
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
