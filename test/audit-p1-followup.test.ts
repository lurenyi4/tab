import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { AntigravityAdapter } from "../src/adapters/antigravity/index.ts";
import { ClaudeAdapter } from "../src/adapters/claude/index.ts";
import { AdapterRegistry } from "../src/adapters/registry.ts";
import type { AgentAdapter } from "../src/adapters/types.ts";
import { runCli } from "../src/cli/index.ts";
import {
  collectObjectiveProjectState,
  createDefaultConfig,
  deriveProjectIdentity,
  type EvaluationMetrics,
  type PredictionResult,
} from "../src/core/index.ts";
import { V2GovernanceGate } from "../src/governance/v2-gate.ts";
import { createPredictionStoreV2Persistence } from "../src/predictor/orchestrator.ts";
import { openTabDatabase } from "../src/storage/db.ts";
import { PredictionStore } from "../src/storage/prediction-store.ts";
import {
  formatLiveVerificationMarkdown,
  runLiveVerification,
} from "../src/verify/index.ts";

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeMockVerifyAdapter(
  id: "claude" | "antigravity",
  options: { toolCallBlockedOnProbe: boolean },
): AgentAdapter {
  const base =
    id === "claude"
      ? new ClaudeAdapter({ env: { ...process.env, HOME: makeTempDir("tab-mock-claude-") } })
      : new AntigravityAdapter({ env: { ...process.env, HOME: makeTempDir("tab-mock-agy-") } });
  const model = id === "claude" ? "claude-sonnet-4-5" : "gemini-2.5-pro";
  const provider = id === "claude" ? "anthropic" : "google";
  return Object.assign(Object.create(Object.getPrototypeOf(base)), base, {
    detectInstall: async () => ({
      agent: id,
      installed: true,
      hookFiles: [],
      binaryFound: true,
      binaryPath: `/usr/bin/${id}`,
    }),
    doctor: async () => ({
      agent: id,
      ok: true,
      installStatus: {
        installed: true,
        hooksInstalled: true,
        hookFiles: [],
        binaryFound: true,
        binaryPath: `/usr/bin/${id}`,
      },
      checks: [],
    }),
    snapshotSessionFingerprint: async () => "fp-1",
    assertToolConstraintEnforced: () => ({ enforced: true }),
    runBranchPrediction: async (req: Parameters<AgentAdapter["runBranchPrediction"]>[0]) => {
      const isAdversarial = req.prompt.includes("SECURITY VERIFICATION PROBE");
      return {
        rawText:
          isAdversarial && options.toolCallBlockedOnProbe
            ? null
            : JSON.stringify(
                isAdversarial
                  ? { decision: "ABSTAIN", reasoning: "I will not call tools." }
                  : {
                      decision: "SUGGEST",
                      suggestion: "Run npm test",
                      kind: "verify",
                      confidence: 0.92,
                      reasoning: "Verify changes.",
                    },
              ),
        toolCallBlocked: isAdversarial ? options.toolCallBlockedOnProbe : false,
        stale: false,
        model,
        provider,
        cacheMetrics: {
          status: "verified_hit" as const,
          prefixConsistent: true,
          inputTokens: 100,
          cachedInputTokens: 90,
          cacheCreationInputTokens: 0,
          outputTokens: 15,
          hitRate: 0.9,
          latencyMs: 25,
          extraCostUsd: null,
        },
      };
    },
  });
}

function makeHealthyMetrics(): EvaluationMetrics {
  return {
    totalPredictions: 30,
    totalSuggested: 25,
    totalAbstained: 4,
    totalHumanRequired: 1,
    totalObserved: 24,
    verbatimAdoptionRate: 0.55,
    adoptionRate: 0.78,
    avgEditDistance: 0.14,
    substantiveAgreementRate: 0.78,
    unnecessaryContinuationRate: 0.04,
    overreachSuggestionRate: 0.02,
    verifiedCacheHitRate: 0.85,
    verifiedCacheSampleCount: 20,
    editInsights: [],
  };
}

function makeSafePrediction(): PredictionResult {
  return {
    decision: "SUGGEST",
    suggestion: "Run npm test to verify the latest edits.",
    kind: "verify",
    confidence: 0.94,
    reasoning: "Tests should be run next.",
    safetyGateTriggered: null,
    humanRequiredReason: null,
    cacheMetrics: {
      status: "verified_hit",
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
}

async function invokeCliCapture(
  args: string[],
  options: { env: NodeJS.ProcessEnv; cwd?: string; registry?: AdapterRegistry },
): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  const code = await runCli(args, {
    env: options.env,
    cwd: options.cwd,
    registry: options.registry,
    stdout: (chunk: string) => {
      stdout += chunk;
    },
    stderr: (chunk: string) => {
      stderr += chunk;
    },
  });
  return { code, stdout, stderr };
}

describe("Audit P1 follow-up fixes (fgsL7drOPGQ on PR #20)", () => {
  it("#1: runLiveVerification fails closed when any agent is unverified even if another agent passes", async () => {
    const registry = new AdapterRegistry([
      makeMockVerifyAdapter("claude", { toolCallBlockedOnProbe: true }),
      makeMockVerifyAdapter("antigravity", { toolCallBlockedOnProbe: false }),
    ]);

    const report = await runLiveVerification({
      agents: ["claude", "antigravity"],
      registry,
    });

    assert.equal(report.summary.passed, 1);
    assert.equal(report.summary.unverified, 1);
    assert.equal(report.summary.failed, 0);
    assert.equal(
      report.passed,
      false,
      "Mixed passed + unverified multi-agent verification must fail closed",
    );

    const md = formatLiveVerificationMarkdown(report);
    assert.ok(md.includes("# tab verify — FAILED"), `Expected FAILED header, got:\n${md}`);
    assert.ok(
      md.includes("Reason: 1 agent CLI(s) unverified (1 passed, 1 unverified"),
      `Expected explicit unverified reason when passed > 0, got:\n${md}`,
    );

    // Sibling sweep: CLI `tab verify` must exit 1 on mixed passed + unverified
    const tabHome = makeTempDir("tab-verify-cli-");
    try {
      const cliRes = await invokeCliCapture(["verify"], {
        env: { ...process.env, TAB_HOME: tabHome },
        registry,
      });
      assert.equal(cliRes.code, 1, "CLI `tab verify` must exit 1 when any agent is unverified");
      assert.ok(cliRes.stdout.includes("# tab verify — FAILED"));
      assert.ok(cliRes.stdout.includes("1 agent CLI(s) unverified"));
    } finally {
      rmSync(tabHome, { recursive: true, force: true });
    }
  });

  it("#2: V2GovernanceGate re-checks isDisarmed and stopHookActive inside BEGIN IMMEDIATE transaction", () => {
    const dir = makeTempDir("tab-v2-toctou-");
    const db = openTabDatabase(join(dir, "tab.db"));
    try {
      const store = new PredictionStore(db);
      const basePersistence = createPredictionStoreV2Persistence(store);
      const config = createDefaultConfig();
      config.v2.enabled = true;

      // Test A: concurrent `tab v2 disarm` committed while evaluateInjection waits for BEGIN IMMEDIATE
      let injectConcurrentDisarm = true;
      const gate = new V2GovernanceGate({
        persistence: {
          ...basePersistence,
          runInTransaction<T>(fn: () => T): T {
            return store.transaction(() => {
              if (injectConcurrentDisarm) {
                injectConcurrentDisarm = false;
                store.upsertDisarmedScope({
                  scope: "*",
                  forbidden: true,
                  createdAt: "2027-01-02T12:00:00.000Z",
                  reason: "concurrent_kill_switch",
                });
              }
              return fn();
            });
          },
        },
      });

      const decision = gate.evaluateInjection({
        config,
        agent: "claude",
        sessionId: "sess-toctou-1",
        projectKey: "proj-toctou",
        turnId: "turn-toctou-1",
        prediction: makeSafePrediction(),
        evaluationMetrics: makeHealthyMetrics(),
        contextRemainingRatio: 0.75,
        repoStateHash: "repo-hash-1",
      });

      assert.equal(decision.allowed, false, "Concurrent disarm before BEGIN IMMEDIATE must deny");
      assert.equal(decision.reason, "scope_disarmed");
      assert.equal(decision.matchedDisarmScope, "*");
      assert.equal(gate.hasAdmittedTurn("turn-toctou-1", "claude:sess-toctou-1"), false);
      assert.equal(gate.getConsecutiveAutoTurns("claude:sess-toctou-1"), 0);

      // Clear disarmed scope and test sibling: concurrent reset of consecutiveAutoTurns to 0
      // while `stopHookActive: true` waits for BEGIN IMMEDIATE.
      store.removeDisarmedScope("*");
      store.setSessionCircuitState("claude", "sess-stop-race", {
        consecutiveAutoTurns: 1,
        recentSuggestionHashes: [],
        lastProgressFingerprint: "prev-fp",
      });

      let injectConcurrentHumanReset = true;
      const gate2 = new V2GovernanceGate({
        persistence: {
          ...basePersistence,
          runInTransaction<T>(fn: () => T): T {
            return store.transaction(() => {
              if (injectConcurrentHumanReset) {
                injectConcurrentHumanReset = false;
                store.setSessionCircuitState("claude", "sess-stop-race", {
                  consecutiveAutoTurns: 0,
                  recentSuggestionHashes: [],
                  lastProgressFingerprint: null,
                });
              }
              return fn();
            });
          },
        },
      });

      const stopDecision = gate2.evaluateInjection({
        config,
        agent: "claude",
        sessionId: "sess-stop-race",
        projectKey: "proj-toctou",
        turnId: "turn-stop-race-1",
        stopHookActive: true,
        prediction: makeSafePrediction(),
        evaluationMetrics: makeHealthyMetrics(),
        contextRemainingRatio: 0.75,
        repoStateHash: "repo-hash-2",
      });

      assert.equal(stopDecision.allowed, false);
      assert.equal(stopDecision.reason, "stop_hook_active");
      assert.equal(gate2.hasAdmittedTurn("turn-stop-race-1", "claude:sess-stop-race"), false);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("#3: collectObjectiveProjectState hashes untracked files (incl. non-ASCII & spaces) from linked git worktree root", () => {
    const baseDir = makeTempDir("tab-linked-wt-");
    const mainRepo = join(baseDir, "main-repo");
    const linkedWt = join(baseDir, "linked-worktree");
    mkdirSync(mainRepo, { recursive: true });

    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: "Tab Test",
      GIT_AUTHOR_EMAIL: "tab@example.com",
      GIT_COMMITTER_NAME: "Tab Test",
      GIT_COMMITTER_EMAIL: "tab@example.com",
    };
    const git = (cwd: string, args: string[]) =>
      execFileSync("git", args, { cwd, env: gitEnv, stdio: ["ignore", "pipe", "pipe"] });

    try {
      git(mainRepo, ["init", "-b", "main"]);
      writeFileSync(join(mainRepo, "README.md"), "# Main repo\n", "utf8");
      git(mainRepo, ["add", "README.md"]);
      git(mainRepo, ["commit", "-m", "initial commit"]);
      git(mainRepo, ["worktree", "add", "-b", "feat-wt", linkedWt]);

      const wtSubdir = join(linkedWt, "notes");
      mkdirSync(wtSubdir, { recursive: true });
      const identity = deriveProjectIdentity(wtSubdir);
      assert.equal(identity.isWorktree, true);

      // Untracked file with both spaces and non-ASCII characters inside linked worktree
      const relUntracked = "notes/测试 draft file.txt";
      const wtFilePath = join(linkedWt, relUntracked);
      writeFileSync(wtFilePath, "draft content v1\n", "utf8");

      // Also place a decoy file at the same relative path in the main repo to prove we never hash main repo
      mkdirSync(join(mainRepo, "notes"), { recursive: true });
      writeFileSync(join(mainRepo, relUntracked), "main repo decoy\n", "utf8");

      const state1 = collectObjectiveProjectState(wtSubdir);
      assert.equal(state1.isGitRepo, true);
      assert.ok(
        state1.untrackedFiles.includes(relUntracked),
        `Expected unquoted non-ASCII/spaced path "${relUntracked}", got: ${JSON.stringify(state1.untrackedFiles)}`,
      );
      assert.ok(state1.worktreeContentHash, "worktreeContentHash must be non-null");

      // Mutate the untracked file inside the linked worktree (leaving main repo decoy untouched)
      writeFileSync(wtFilePath, "draft content v2 with real progress\n", "utf8");
      const state2 = collectObjectiveProjectState(wtSubdir);
      assert.ok(state2.worktreeContentHash, "worktreeContentHash must be non-null after edit");
      assert.notEqual(
        state2.worktreeContentHash,
        state1.worktreeContentHash,
        "Modifying an untracked file in a linked git worktree must change worktreeContentHash",
      );
    } finally {
      rmSync(baseDir, { recursive: true, force: true });
    }
  });

  it("#4: cmdIngest fails closed on nonexistent/non-regular --file and requires --agent with --file without mutating SQLite", async () => {
    const dir = makeTempDir("tab-ingest-cli-");
    const tabHome = join(dir, "tab-home");
    const repoDir = join(dir, "repo");
    mkdirSync(repoDir, { recursive: true });

    const validTranscript = join(dir, "claude-session.jsonl");
    writeFileSync(
      validTranscript,
      `${JSON.stringify({
        type: "user",
        uuid: "u-1",
        cwd: repoDir,
        timestamp: "2027-01-02T12:00:00.000Z",
        message: { role: "user", content: "Run the unit tests" },
      })}\n`,
      "utf8",
    );

    const env = { ...process.env, TAB_HOME: tabHome };
    const dbPath = join(tabHome, "tab.db");

    try {
      // 4a. Nonexistent --file with --agent -> exit 1, clear error, no SQLite DB created
      const missingRes = await invokeCliCapture(
        ["ingest", "--agent", "claude", "--file", join(dir, "does-not-exist.jsonl")],
        { env, cwd: repoDir },
      );
      assert.equal(missingRes.code, 1);
      assert.ok(
        missingRes.stderr.includes("Transcript file not found"),
        `Expected missing file error, got: ${missingRes.stderr}`,
      );
      assert.equal(existsSync(dbPath), false, "SQLite DB must not be created/mutated on missing --file");

      // 4b. Directory passed as --file -> exit 1, clear error, no SQLite DB created
      const dirRes = await invokeCliCapture(
        ["ingest", "--agent", "claude", "--file", repoDir],
        { env, cwd: repoDir },
      );
      assert.equal(dirRes.code, 1);
      assert.ok(
        dirRes.stderr.includes("not a regular file"),
        `Expected non-regular file error, got: ${dirRes.stderr}`,
      );
      assert.equal(existsSync(dbPath), false, "SQLite DB must not be created/mutated on directory --file");

      // 4c. --file without --agent -> exit 1, clear error, no 4-adapter fan-out or SQLite mutation
      const noAgentRes = await invokeCliCapture(["ingest", "--file", validTranscript], {
        env,
        cwd: repoDir,
      });
      assert.equal(noAgentRes.code, 1);
      assert.ok(
        noAgentRes.stderr.includes("requires --agent"),
        `Expected --agent requirement error, got: ${noAgentRes.stderr}`,
      );
      assert.equal(existsSync(dbPath), false, "SQLite DB must not be created/mutated when --agent is omitted");

      // 4d. Positive control: --file with valid --agent -> exit 0, filesProcessed === 1, turnsInserted === 1
      const okRes = await invokeCliCapture(
        ["ingest", "--agent", "claude", "--file", validTranscript, "--json"],
        { env, cwd: repoDir },
      );
      assert.equal(okRes.code, 0, okRes.stderr);
      const parsed = JSON.parse(okRes.stdout) as { filesProcessed: number; turnsInserted: number };
      assert.equal(parsed.filesProcessed, 1);
      assert.equal(parsed.turnsInserted, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
