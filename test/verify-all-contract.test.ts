import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";

const REPO_ROOT = resolve(import.meta.dirname, "..");

interface VerifyStep {
  name: string;
  args: readonly string[];
}

interface VerifyPhase {
  id: string;
  label: string;
  steps: readonly VerifyStep[];
}

interface VerifyAllResult {
  ok: boolean;
  exitCode: number;
  failedPhaseId: string | null;
  failedStepName: string | null;
  executedPhases: string[];
  executedSteps: Array<{ phaseId: string; name: string; args: string[] }>;
}

interface VerifyAllModule {
  VERIFY_ALL_PHASES: readonly VerifyPhase[];
  runVerifyAll: (options?: {
    cwd?: string;
    phases?: readonly VerifyPhase[];
    runStep?: (args: string[], cwd: string) => { status: number };
    log?: (msg: string) => void;
    logError?: (msg: string) => void;
  }) => VerifyAllResult;
}

async function loadVerifyAllModule(): Promise<VerifyAllModule> {
  const url = pathToFileURL(resolve(REPO_ROOT, "scripts/verify-all.mjs")).href;
  return (await import(url)) as VerifyAllModule;
}

describe("Part C: Unified verify:all 4-phase local acceptance contract", () => {
  it("declares verify:all in package.json and configures all 4 phases in strict order without subset filters", async () => {
    const { VERIFY_ALL_PHASES } = await loadVerifyAllModule();
    const pkg = JSON.parse(readFileSync(resolve(REPO_ROOT, "package.json"), "utf8")) as {
      scripts?: Record<string, string>;
    };
    assert.ok(
      typeof pkg.scripts?.["verify:all"] === "string" &&
        pkg.scripts["verify:all"].includes("verify-all.mjs"),
      "package.json must wire scripts['verify:all'] to scripts/verify-all.mjs",
    );

    assert.equal(VERIFY_ALL_PHASES.length, 4);
    assert.deepEqual(
      VERIFY_ALL_PHASES.map((p) => p.id),
      [
        "phase1_static_typecheck_build",
        "phase2_unit_integration_tests",
        "phase3_cli_acceptance",
        "phase4_coldstart",
      ],
    );

    assert.deepEqual(
      VERIFY_ALL_PHASES[0]!.steps.map((s) => s.name),
      ["lint:static", "typecheck", "build"],
    );
    assert.deepEqual(VERIFY_ALL_PHASES[1]!.steps[0]!.args, ["test"]);
    assert.deepEqual(VERIFY_ALL_PHASES[2]!.steps[0]!.args, ["run", "accept:cache"]);
    assert.deepEqual(VERIFY_ALL_PHASES[3]!.steps[0]!.args, ["run", "verify:coldstart"]);

    for (const phase of VERIFY_ALL_PHASES) {
      for (const step of phase.steps) {
        const joined = step.args.join(" ");
        assert.ok(
          !joined.includes("--grep") && !joined.includes("--test-name-pattern"),
          `verify:all step "${step.name}" must never use subset filters`,
        );
      }
    }
  });

  it("executes all 4 phases in order on success and aborts fail-closed when an earlier phase fails", async () => {
    const { runVerifyAll } = await loadVerifyAllModule();

    const okCalls: string[] = [];
    const okResult = runVerifyAll({
      runStep: (args) => {
        okCalls.push(args.join(" "));
        return { status: 0 };
      },
      log: () => {},
      logError: () => {},
    });
    assert.equal(okResult.ok, true);
    assert.equal(okResult.exitCode, 0);
    assert.equal(okResult.failedPhaseId, null);
    assert.deepEqual(okCalls, [
      "run lint:static",
      "run typecheck",
      "run build",
      "test",
      "run accept:cache",
      "run verify:coldstart",
    ]);

    const failPhase1Calls: string[] = [];
    const failPhase1 = runVerifyAll({
      runStep: (args) => {
        const cmd = args.join(" ");
        failPhase1Calls.push(cmd);
        return { status: cmd === "run typecheck" ? 2 : 0 };
      },
      log: () => {},
      logError: () => {},
    });
    assert.equal(failPhase1.ok, false);
    assert.equal(failPhase1.exitCode, 2);
    assert.equal(failPhase1.failedPhaseId, "phase1_static_typecheck_build");
    assert.equal(failPhase1.failedStepName, "typecheck");
    assert.deepEqual(failPhase1Calls, ["run lint:static", "run typecheck"]);

    const failPhase2Calls: string[] = [];
    const failPhase2 = runVerifyAll({
      runStep: (args) => {
        const cmd = args.join(" ");
        failPhase2Calls.push(cmd);
        return { status: cmd === "test" ? 1 : 0 };
      },
      log: () => {},
      logError: () => {},
    });
    assert.equal(failPhase2.ok, false);
    assert.equal(failPhase2.exitCode, 1);
    assert.equal(failPhase2.failedPhaseId, "phase2_unit_integration_tests");
    assert.equal(failPhase2.failedStepName, "test");
    assert.deepEqual(failPhase2Calls, ["run lint:static", "run typecheck", "run build", "test"]);
  });
});
