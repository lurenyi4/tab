import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { runCli, type CliIo } from "../src/cli/index.ts";
import { TAB_CLI_COMMANDS } from "../src/cli/help.ts";
import { evaluateDisarmScopes } from "../src/governance/v2-gate.ts";
import type { DisarmedScope } from "../src/core/index.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

async function invokeCli(
  argv: string[],
  extra: Partial<CliIo> = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  const code = await runCli(argv, {
    ...extra,
    stdout: (chunk) => {
      stdout += chunk;
    },
    stderr: (chunk) => {
      stderr += chunk;
    },
  });
  return { code, stdout, stderr };
}

describe("P1 regression (2a464a41): centralized --help and -h handling for all CLI subcommands", () => {
  it("prints usage and exits 0 with empty stderr for every subcommand on both --help and -h", async () => {
    for (const cmd of TAB_CLI_COMMANDS) {
      for (const flag of ["--help", "-h"] as const) {
        const res = await invokeCli([cmd, flag]);
        assert.equal(
          res.code,
          0,
          `Expected exit 0 for \`tab ${cmd} ${flag}\`, got ${res.code} (stderr: ${res.stderr})`,
        );
        assert.equal(
          res.stderr,
          "",
          `Expected empty stderr for \`tab ${cmd} ${flag}\`, got: ${res.stderr}`,
        );
        assert.match(
          res.stdout,
          /Usage:/,
          `Expected Usage section in stdout for \`tab ${cmd} ${flag}\`, got: ${res.stdout}`,
        );
        assert.ok(
          res.stdout.includes(`tab ${cmd}`),
          `Expected stdout for \`tab ${cmd} ${flag}\` to mention \`tab ${cmd}\`, got: ${res.stdout}`,
        );
      }
    }
  });

  it("supports `tab help <command>` for all subcommands and falls back to top-level help for unknown targets", async () => {
    for (const cmd of TAB_CLI_COMMANDS) {
      const viaHelp = await invokeCli(["help", cmd]);
      const viaFlag = await invokeCli([cmd, "--help"]);
      assert.equal(viaHelp.code, 0);
      assert.equal(viaHelp.stderr, "");
      assert.equal(viaHelp.stdout, viaFlag.stdout);
    }

    const unknown = await invokeCli(["help", "nonexistent-subcommand"]);
    assert.equal(unknown.code, 0);
    assert.equal(unknown.stderr, "");
    assert.match(unknown.stdout, /tab-intent v/);
  });

  it("routes delegated `tab eval cache --help` and `tab eval drift --help` to accurate subcommand help", async () => {
    const evalCache = await invokeCli(["eval", "cache", "--help"]);
    const acceptHelp = await invokeCli(["accept", "--help"]);
    assert.equal(evalCache.code, 0);
    assert.equal(evalCache.stderr, "");
    assert.equal(evalCache.stdout, acceptHelp.stdout);
    assert.match(evalCache.stdout, /--min-hit-rate/);

    const evalDrift = await invokeCli(["eval", "drift", "-h"]);
    const soulHelp = await invokeCli(["soul", "--help"]);
    assert.equal(evalDrift.code, 0);
    assert.equal(evalDrift.stderr, "");
    assert.equal(evalDrift.stdout, soulHelp.stdout);
    assert.match(evalDrift.stdout, /--fixtures/);

    const helpEvalCache = await invokeCli(["help", "eval", "cache"]);
    assert.equal(helpEvalCache.code, 0);
    assert.equal(helpEvalCache.stdout, acceptHelp.stdout);
  });

  it("preserves `tab clip help` subcommand alias", async () => {
    const clipHelp = await invokeCli(["clip", "help"]);
    const clipFlag = await invokeCli(["clip", "--help"]);
    assert.equal(clipHelp.code, 0);
    assert.equal(clipHelp.stderr, "");
    assert.equal(clipHelp.stdout, clipFlag.stdout);
  });

  it("does not trigger help for `--help` passed after POSIX `--` separator", async () => {
    const tabHome = makeTempDir("tab-cli-help-sep-home-");
    const repoDir = makeTempDir("tab-cli-help-sep-repo-");
    const env = { ...process.env, TAB_HOME: tabHome };

    const res = await invokeCli(
      ["history", "search", "--cwd", repoDir, "--", "--help"],
      { env, cwd: repoDir },
    );
    assert.equal(res.code, 0, `stderr: ${res.stderr}`);
    assert.equal(res.stderr, "");
    assert.doesNotMatch(res.stdout, /^Usage:/m);
    assert.match(res.stdout, /No project-scoped matches for "--help"/);
  });

  it("preserves fail-closed deny output when TAB_PREDICT_BRANCH=1 on `tab hook pre-tool-guard claude --help`", async () => {
    const res = await invokeCli(
      ["hook", "pre-tool-guard", "claude", "--help"],
      { env: { ...process.env, TAB_PREDICT_BRANCH: "1" } },
    );
    assert.equal(res.code, 0);
    assert.equal(res.stderr, "");
    assert.doesNotMatch(res.stdout, /Usage:/);
    const parsed = JSON.parse(res.stdout) as {
      hookSpecificOutput?: { permissionDecision?: string };
      decision?: string;
    };
    assert.equal(
      parsed.hookSpecificOutput?.permissionDecision ?? parsed.decision,
      "deny",
    );
  });

  it("documents accurate V2 kill-switch scope syntax, resume-only --agent/--session, and arm/resume --all in `tab v2 --help`", async () => {
    const v2Help = await invokeCli(["v2", "--help"]);
    assert.equal(v2Help.code, 0);
    assert.equal(v2Help.stderr, "");
    assert.match(v2Help.stdout, /--scope <scope>.*\*.*project:<key\|path>.*session:<id>.*session:<agent>:<id>/);
    assert.doesNotMatch(v2Help.stdout, /agent:<id>/);
    assert.match(v2Help.stdout, /--agent <id>\s+Agent ID for `resume`/);
    assert.match(v2Help.stdout, /--session <id>\s+Session ID for `resume`/);
    assert.doesNotMatch(v2Help.stdout, /scoped disarm\/arm\/resume/);
    assert.match(v2Help.stdout, /--all.*`arm`.*`resume`/);

    const soulHelp = await invokeCli(["soul", "--help"]);
    assert.equal(soulHelp.code, 0);
    assert.match(soulHelp.stdout, /--reason <text>\s+Audit reason for `revert`\n/);
  });

  it("normalizes `--scope global` to `*` and rejects invalid scopes or --agent/--session on `tab v2 disarm`/`arm`", async () => {
    const tabHome = makeTempDir("tab-v2-scope-safety-home-");
    const repoDir = makeTempDir("tab-v2-scope-safety-repo-");
    const env = { ...process.env, TAB_HOME: tabHome };

    // 1. `--scope global` normalizes to `*` and actually disarms via evaluateDisarmScopes()
    const disarmGlobal = await invokeCli(["v2", "disarm", "--scope", "global", "--json"], {
      env,
      cwd: repoDir,
    });
    assert.equal(disarmGlobal.code, 0, disarmGlobal.stderr);
    const disarmGlobalPayload = JSON.parse(disarmGlobal.stdout) as {
      disarmed: boolean;
      entry: DisarmedScope;
    };
    assert.equal(disarmGlobalPayload.disarmed, true);
    assert.equal(disarmGlobalPayload.entry.scope, "*");
    const evalCheck = evaluateDisarmScopes([disarmGlobalPayload.entry], {
      agent: "claude",
      sessionId: "sess-1",
      projectKey: "proj-1",
      projectRoot: repoDir,
    });
    assert.equal(evalCheck.disarmed, true);
    assert.equal(evalCheck.matchedScope, "*");

    // 2. Passing `--agent` / `--session` to `v2 arm` MUST fail (exit 1) and MUST NOT remove `*`
    const armWithAgentSession = await invokeCli(
      ["v2", "arm", "--agent", "claude", "--session", "sess-1"],
      { env, cwd: repoDir },
    );
    assert.equal(armWithAgentSession.code, 1);
    assert.match(armWithAgentSession.stderr, /only supported by `tab v2 resume`/);
    assert.match(armWithAgentSession.stderr, /--scope session:claude:sess-1/);

    const statusStillDisarmed = await invokeCli(["v2", "status", "--json"], { env, cwd: repoDir });
    assert.equal(statusStillDisarmed.code, 0);
    const statusAfterRejectedArm = JSON.parse(statusStillDisarmed.stdout) as {
      disarmedScopes: DisarmedScope[];
    };
    assert.equal(statusAfterRejectedArm.disarmedScopes.length, 1);
    assert.equal(statusAfterRejectedArm.disarmedScopes[0]?.scope, "*");

    // 3. Passing `--agent` / `--session` to `v2 disarm` MUST fail (exit 1)
    const disarmWithAgent = await invokeCli(
      ["v2", "disarm", "--agent", "claude", "--session", "sess-2", "--json"],
      { env, cwd: repoDir },
    );
    assert.equal(disarmWithAgent.code, 1);
    const disarmWithAgentJson = JSON.parse(disarmWithAgent.stdout) as {
      disarmed: boolean;
      error: string;
    };
    assert.equal(disarmWithAgentJson.disarmed, false);
    assert.equal(disarmWithAgentJson.error, "unsupported_flag");

    // 4. Invalid scopes (`agent:claude`, empty, bare unknown token, trailing colon) MUST fail (exit 1)
    for (const badScope of ["agent:claude", "", "   ", "project:", "session:", "session:claude:", "foo"]) {
      const badRes = await invokeCli(["v2", "disarm", "--scope", badScope, "--json"], {
        env,
        cwd: repoDir,
      });
      assert.equal(badRes.code, 1, `Expected exit 1 for --scope "${badScope}"`);
      const parsed = JSON.parse(badRes.stdout) as { disarmed: boolean; error: string };
      assert.equal(parsed.disarmed, false);
      assert.equal(parsed.error, "invalid_scope");
    }

    // 5. `--scope global` on `v2 arm` normalizes to `*` and clears the global disarm
    const armGlobal = await invokeCli(["v2", "arm", "--scope", "global", "--json"], {
      env,
      cwd: repoDir,
    });
    assert.equal(armGlobal.code, 0, armGlobal.stderr);
    const armGlobalPayload = JSON.parse(armGlobal.stdout) as { armed: boolean; scope: string };
    assert.equal(armGlobalPayload.armed, true);
    assert.equal(armGlobalPayload.scope, "*");

    const statusCleared = await invokeCli(["v2", "status", "--json"], { env, cwd: repoDir });
    const statusClearedPayload = JSON.parse(statusCleared.stdout) as {
      disarmedScopes: DisarmedScope[];
    };
    assert.equal(statusClearedPayload.disarmedScopes.length, 0);

    // 6. Valid scopes (`project:<key>`, `session:<id>`, `session:<agent>:<id>`, absolute path) succeed
    for (const validScope of ["project:myproj", "session:s1", "session:claude:s1", repoDir]) {
      const dRes = await invokeCli(["v2", "disarm", "--scope", validScope, "--json"], {
        env,
        cwd: repoDir,
      });
      assert.equal(dRes.code, 0, `Expected exit 0 for disarm --scope "${validScope}": ${dRes.stderr}`);
      const aRes = await invokeCli(["v2", "arm", "--scope", validScope, "--json"], {
        env,
        cwd: repoDir,
      });
      assert.equal(aRes.code, 0, `Expected exit 0 for arm --scope "${validScope}": ${aRes.stderr}`);
    }
  });
});
