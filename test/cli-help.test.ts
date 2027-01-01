import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { runCli, type CliIo } from "../src/cli/index.ts";
import { TAB_CLI_COMMANDS } from "../src/cli/help.ts";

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
});
