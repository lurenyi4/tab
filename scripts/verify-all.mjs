#!/usr/bin/env node
/**
 * Unified Fail-Fast Local Acceptance Gate (`npm run verify:all`).
 *
 * Executes all 4 acceptance phases in strict fail-closed order:
 *   Phase 1: Static lint/guardrails + typecheck + build
 *            (`npm run lint:static`, `npm run typecheck`, `npm run build`)
 *   Phase 2: Full unit/integration test suite (`npm test` — zero subset filters)
 *   Phase 3: Full offline CLI / KV-Cache acceptance suite (`npm run accept:cache`)
 *   Phase 4: Clean-artifact outside-repo cold-start smoke (`npm run verify:coldstart`)
 *
 * Any non-zero exit immediately aborts subsequent phases and exits non-zero.
 */

import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildWinBatchCommandLine, selectWinBatchFromWhereOutput } from "./verify-coldstart.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const DEFAULT_REPO_ROOT = resolve(__dirname, "..");

export const VERIFY_ALL_PHASES = Object.freeze([
  Object.freeze({
    id: "phase1_static_typecheck_build",
    label: "Phase 1: Static lint/guardrails + typecheck + build",
    steps: Object.freeze([
      Object.freeze({ name: "lint:static", args: Object.freeze(["run", "lint:static"]) }),
      Object.freeze({ name: "typecheck", args: Object.freeze(["run", "typecheck"]) }),
      Object.freeze({ name: "build", args: Object.freeze(["run", "build"]) }),
    ]),
  }),
  Object.freeze({
    id: "phase2_unit_integration_tests",
    label: "Phase 2: Full unit/integration test suite",
    steps: Object.freeze([
      Object.freeze({ name: "test", args: Object.freeze(["test"]) }),
    ]),
  }),
  Object.freeze({
    id: "phase3_cli_acceptance",
    label: "Phase 3: Full CLI / KV-Cache acceptance suite",
    steps: Object.freeze([
      Object.freeze({ name: "accept:cache", args: Object.freeze(["run", "accept:cache"]) }),
    ]),
  }),
  Object.freeze({
    id: "phase4_coldstart",
    label: "Phase 4: Clean-artifact outside-repo cold-start verification",
    steps: Object.freeze([
      Object.freeze({ name: "verify:coldstart", args: Object.freeze(["run", "verify:coldstart"]) }),
    ]),
  }),
]);

function defaultRunNpmStep(args, cwd) {
  const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
  let res;
  if (process.platform === "win32") {
    const comspec = process.env.ComSpec || process.env.COMSPEC || "cmd.exe";
    let resolvedCmd = npmCmd;
    const located = spawnSync("where", [npmCmd], {
      encoding: "utf8",
      timeout: 5000,
      windowsHide: true,
    });
    if (!located.error && located.status === 0 && typeof located.stdout === "string") {
      const candidate = selectWinBatchFromWhereOutput(located.stdout);
      if (candidate) resolvedCmd = candidate;
    }
    const commandLine = buildWinBatchCommandLine(resolvedCmd, args);
    res = spawnSync(comspec, ["/d", "/s", "/c", `"${commandLine}"`], {
      cwd,
      stdio: "inherit",
      windowsVerbatimArguments: true,
    });
  } else {
    res = spawnSync(npmCmd, args, {
      cwd,
      stdio: "inherit",
    });
  }
  if (res.error) {
    return { status: 1, error: res.error.message };
  }
  return { status: res.status ?? 1 };
}

/**
 * Execute all 4 `verify:all` phases in strict fail-fast order.
 * Accepts injectable `runStep` / `phases` / `log` for falsifiable contract testing.
 */
export function runVerifyAll(options = {}) {
  const cwd = options.cwd ?? DEFAULT_REPO_ROOT;
  const phases = options.phases ?? VERIFY_ALL_PHASES;
  const runStep = options.runStep ?? defaultRunNpmStep;
  const log = options.log ?? ((msg) => process.stdout.write(`${msg}\n`));
  const logError = options.logError ?? ((msg) => process.stderr.write(`${msg}\n`));

  const executedPhases = [];
  const executedSteps = [];

  for (const phase of phases) {
    log(`\n=== ${phase.label} ===`);
    executedPhases.push(phase.id);
    for (const step of phase.steps) {
      log(`> npm ${step.args.join(" ")}`);
      executedSteps.push({ phaseId: phase.id, name: step.name, args: [...step.args] });
      const result = runStep([...step.args], cwd, { phase, step });
      const exitCode = typeof result?.status === "number" ? result.status : 1;
      if (exitCode !== 0) {
        logError(
          `[verify:all] FAIL-CLOSED: ${phase.id} step "${step.name}" exited with code ${exitCode}. Aborting remaining phases.`,
        );
        return {
          ok: false,
          exitCode,
          failedPhaseId: phase.id,
          failedStepName: step.name,
          executedPhases,
          executedSteps,
        };
      }
    }
  }

  log(`\n[verify:all] All ${phases.length} phases passed.`);
  return {
    ok: true,
    exitCode: 0,
    failedPhaseId: null,
    failedStepName: null,
    executedPhases,
    executedSteps,
  };
}

const isMain =
  typeof process.argv[1] === "string" &&
  (process.platform === "win32"
    ? resolve(process.argv[1]).toLowerCase() === __filename.toLowerCase()
    : resolve(process.argv[1]) === __filename);

if (isMain) {
  const result = runVerifyAll();
  process.exit(result.exitCode);
}
