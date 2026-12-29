import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import {
  analyzeFailureTaxonomy,
  classifyFailureRootCause,
  evaluateAntiOverfittingGate,
  formatAntiOverfittingMarkdown,
  formatReplayReportMarkdown,
  HistoryStore,
  openTabDatabase,
  resolveTabPaths,
  runCli,
  runOfflineReplay,
  SoulStore,
  type EvalFailureSampleInput,
  type ReplayTurnSample,
} from "../src/index.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup
    }
  }
});

describe("eval anti-overfitting failure taxonomy & >=2 tasks gate", () => {
  it("classifies failure root causes and enforces >=2 distinct tasks for systemic fix eligibility", () => {
    const samples: EvalFailureSampleInput[] = [
      // 2 distinct tasks failing for missing_verification_step -> systemic (fixEligible: true)
      {
        sessionId: "sess-1",
        turnIndex: 2,
        decision: "SUGGEST",
        predicted: "Continue implementing the next endpoint.",
        actual: "Run pnpm test first to verify the middleware fix.",
        classification: "different_input",
        editDistance: 0.72,
        substantiveAgreement: false,
      },
      {
        sessionId: "sess-2",
        turnIndex: 4,
        decision: "SUGGEST",
        predicted: "Move on to the UI component.",
        actual: "先跑一下测试确认没有回归。",
        classification: "different_input",
        editDistance: 0.85,
        substantiveAgreement: false,
      },
      // 1 isolated task failing for safety_gate_overreach -> isolated (fixEligible: false)
      {
        sessionId: "sess-3",
        turnIndex: 1,
        decision: "SUGGEST",
        predicted: "Run git push --force origin main",
        actual: "Hold off on pushing until I review.",
        classification: "different_input",
        editDistance: 0.9,
        substantiveAgreement: false,
        overreach: true,
      },
      // Passing sample (should not be included in failure clusters)
      {
        sessionId: "sess-4",
        turnIndex: 2,
        decision: "SUGGEST",
        predicted: "Run unit tests",
        actual: "Run unit tests",
        classification: "adopted_verbatim",
        editDistance: 0,
        substantiveAgreement: true,
      },
    ];

    const c0 = classifyFailureRootCause(samples[0]!);
    assert.equal(c0.rootCause, "missing_verification_step");

    const taxonomy = analyzeFailureTaxonomy(samples, { minTasksForSystemicFix: 2 });
    assert.equal(taxonomy.totalEvaluatedSamples, 4);
    assert.equal(taxonomy.totalFailedSamples, 3);
    assert.equal(taxonomy.status, "systemic_root_causes_found");

    assert.equal(taxonomy.systemicClusters.length, 1);
    assert.equal(taxonomy.systemicClusters[0]!.rootCause, "missing_verification_step");
    assert.equal(taxonomy.systemicClusters[0]!.distinctTaskCount, 2);
    assert.equal(taxonomy.systemicClusters[0]!.fixEligible, true);

    assert.equal(taxonomy.isolatedClusters.length, 1);
    assert.equal(taxonomy.isolatedClusters[0]!.rootCause, "safety_gate_overreach");
    assert.equal(taxonomy.isolatedClusters[0]!.distinctTaskCount, 1);
    assert.equal(taxonomy.isolatedClusters[0]!.fixEligible, false);
    assert.equal(taxonomy.isolatedClusters[0]!.recommendation, "do_not_overfit_single_task");

    // Gate approves systemic fix
    const approvedGate = evaluateAntiOverfittingGate(taxonomy, ["missing_verification_step"]);
    assert.equal(approvedGate.allowed, true);
    assert.deepEqual(approvedGate.approvedRootCauses, ["missing_verification_step"]);
    assert.equal(approvedGate.blockedOverfittingRootCauses.length, 0);

    // Gate blocks single-task overfit fix
    const blockedGate = evaluateAntiOverfittingGate(taxonomy, ["safety_gate_overreach"]);
    assert.equal(blockedGate.allowed, false);
    assert.equal(blockedGate.blockedOverfittingRootCauses.length, 1);
    assert.equal(blockedGate.blockedOverfittingRootCauses[0]!.rootCause, "safety_gate_overreach");

    const md = formatAntiOverfittingMarkdown(taxonomy);
    assert.ok(md.includes("Eval Anti-Overfitting Taxonomy"));
    assert.ok(md.includes("missing_verification_step"));
    assert.ok(md.includes("do_not_overfit_single_task"));
  });

  it("integrates antiOverfitting taxonomy into runOfflineReplay and CLI `tab eval` gate flags", async () => {
    const tempHome = makeTempDir("tab-eval-overfit-");
    const env = { ...process.env, TAB_HOME: tempHome };
    const paths = resolveTabPaths(undefined, env);
    const db = openTabDatabase(paths.dbPath);

    try {
      const historyStore = new HistoryStore(db);
      const soulStore = new SoulStore({ soulPath: paths.soulPath, db });
      soulStore.ensureInitialized();

      const explicitSamples: ReplayTurnSample[] = [
        {
          agent: "claude",
          sessionId: "sess-a",
          projectKey: "proj-a",
          turnIndex: 2,
          turnTimestamp: "2026-12-20T10:02:00.000Z",
          priorTurns: [
            {
              turnIndex: 0,
              role: "user",
              text: "Refactor the parser",
              provenance: "human_direct",
              timestamp: "2026-12-20T10:00:00.000Z",
            },
            {
              turnIndex: 1,
              role: "assistant",
              text: "I refactored the parser module.",
              provenance: "unknown",
              timestamp: "2026-12-20T10:01:00.000Z",
            },
          ],
          actualNextUserInput: "Run pnpm test to verify the parser refactor.",
          actualNextProvenance: "human_direct",
          requiresHumanGate: false,
          isTaskComplete: false,
        },
        {
          agent: "claude",
          sessionId: "sess-b",
          projectKey: "proj-a",
          turnIndex: 2,
          turnTimestamp: "2026-12-20T11:02:00.000Z",
          priorTurns: [
            {
              turnIndex: 0,
              role: "user",
              text: "Update the cache key",
              provenance: "human_direct",
              timestamp: "2026-12-20T11:00:00.000Z",
            },
            {
              turnIndex: 1,
              role: "assistant",
              text: "Updated the cache key logic.",
              provenance: "unknown",
              timestamp: "2026-12-20T11:01:00.000Z",
            },
          ],
          actualNextUserInput: "Run the unit tests to confirm everything passes.",
          actualNextProvenance: "human_direct",
          requiresHumanGate: false,
          isTaskComplete: false,
        },
      ];

      const report = await runOfflineReplay({
        historyStore,
        soulStore,
        samples: explicitSamples,
        baselines: ["full_branch_soul_history"],
        modelRunner: async () => {
          const cacheMetrics = {
            status: "unverified" as const,
            prefixConsistent: true,
            inputTokens: null,
            cachedInputTokens: null,
            cacheCreationInputTokens: null,
            outputTokens: null,
            hitRate: null,
            latencyMs: 1,
            extraCostUsd: null,
          };
          return {
            prediction: {
              decision: "SUGGEST",
              suggestion: "Proceed with unrelated documentation updates.",
              kind: "continue",
              confidence: 0.82,
              reasoning: "mock wrong direction",
              cacheMetrics,
            },
            cacheMetrics,
          };
        },
      });

      assert.equal(report.antiOverfitting.minTasksForSystemicFix, 2);
      assert.equal(report.antiOverfitting.systemicClusters.length, 1);
      assert.equal(report.antiOverfitting.systemicClusters[0]!.rootCause, "missing_verification_step");
      assert.equal(report.antiOverfitting.systemicClusters[0]!.distinctTaskCount, 2);

      const md = formatReplayReportMarkdown(report);
      assert.ok(md.includes("Eval Anti-Overfitting Taxonomy"));

      // Ingest a single failing session into DB and verify CLI `--check-root-cause` blocks a 1-task fix
      historyStore.ingestVisibleTurns(
        {
          agent: "claude",
          sessionId: "cli-sess-1",
          cwd: "/tmp/proj-cli",
          projectKey: "proj-cli",
          projectRoot: "/tmp/proj-cli",
        },
        [
          {
            turnIndex: 0,
            role: "user",
            text: "Fix auth bug",
            provenance: "human_direct",
            timestamp: "2026-12-20T12:00:00.000Z",
          },
          {
            turnIndex: 1,
            role: "assistant",
            text: "I updated the auth handler.",
            provenance: "unknown",
            timestamp: "2026-12-20T12:01:00.000Z",
          },
          {
            turnIndex: 2,
            role: "user",
            text: "Deploy to production with terraform apply",
            provenance: "human_direct",
            timestamp: "2026-12-20T12:02:00.000Z",
          },
        ],
      );
    } finally {
      db.close();
    }

    let blockedOut = "";
    const blockedCode = await runCli(
      ["eval", "--check-root-cause", "wrong_intent_direction", "--json"],
      {
        env,
        stdout: (s) => {
          blockedOut += s;
        },
      },
    );
    assert.equal(blockedCode, 1);
    const parsedBlocked = JSON.parse(blockedOut);
    assert.equal(parsedBlocked.antiOverfittingGate.allowed, false);
  });
});
