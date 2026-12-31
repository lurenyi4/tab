#!/usr/bin/env node
/**
 * Cold-start end-to-end verification gate:
 * 1. Packs the repository via `npm pack` into a clean temp dir outside the repo.
 * 2. Installs the packed tarball into a separate clean temp dir with an isolated TAB_HOME.
 * 3. Runs the installed `tab` binary end-to-end to verify:
 *    - Fresh `tab init --json` -> `tab soul show --json` has 0 leaked tokens,
 *      `runtimePack.text === ""`, `estimatedTokens === 0`, `includedManualNotes === false`,
 *      and exactly 1 `<!-- tab:soul:start -->` / `<!-- tab:soul:end -->` marker line in `SOUL.md`.
 *    - `tab soul drift --json` on fresh init honestly fails (exit 1, passed=false,
 *      liftOverBaseline=0, liftOverPlatitude=0).
 *    - Adding a user-authored `# ` heading outside managed markers preserves the heading
 *      in `runtimePack` with 0 leaked boilerplate (`testing_verification` absent) and
 *      `tab soul drift --json` still honestly fails (exit 1, passed=false, liftOverBaseline=0).
 * 4. Cleans up all temp directories unconditionally and exits 0 on pass, non-zero on failure.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const repoRoot = resolve(__dirname, "..");

const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";

function quoteWinCmdArg(value) {
  const safe = String(value).replace(/[\0\r\n]/g, "");
  if (safe.length === 0) return '""';
  if (/^[A-Za-z0-9_.:\\/@+-]+$/.test(safe)) {
    return safe;
  }
  const parts = [];
  for (const token of safe.split(/(["%!])/)) {
    if (token.length === 0) continue;
    if (token === '"') {
      parts.push('\\^"');
    } else if (token === "%" || token === "!") {
      parts.push(`^${token}`);
    } else {
      const escaped = token.replace(/(\\+)$/, "$1$1");
      parts.push(`"${escaped}"`);
    }
  }
  return parts.join("");
}

export function selectWinBatchFromWhereOutput(stdout) {
  if (typeof stdout !== "string" || stdout.length === 0) return null;
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length > 0 && /\.(cmd|bat)$/i.test(line)) {
      return line;
    }
  }
  return null;
}

export function buildWinBatchCommandLine(cmd, args) {
  const safeCmd = String(cmd).replace(/[\0\r\n]/g, "");
  const isBareSafe = !/[\\/]/.test(safeCmd) && /^[A-Za-z0-9_.-]+$/.test(safeCmd);
  const shim = isBareSafe ? safeCmd : `"${safeCmd.replace(/"/g, '""')}"`;
  return [shim, ...args.map((a) => quoteWinCmdArg(a))].join(" ");
}

function runCommand(cmd, args, options = {}) {
  const isWinBatch = process.platform === "win32" && /\.(cmd|bat)$/i.test(cmd);
  let res;
  if (isWinBatch) {
    const comspec =
      options.env?.ComSpec ||
      options.env?.COMSPEC ||
      process.env.ComSpec ||
      process.env.COMSPEC ||
      "cmd.exe";
    let resolvedCmd = cmd;
    if (!/[\\/]/.test(cmd)) {
      const located = spawnSync("where", [cmd], {
        encoding: "utf8",
        env: options.env ?? process.env,
        timeout: 5000,
        windowsHide: true,
      });
      if (!located.error && located.status === 0 && typeof located.stdout === "string") {
        const candidate = selectWinBatchFromWhereOutput(located.stdout);
        if (candidate) {
          resolvedCmd = candidate;
        }
      }
    }
    const commandLine = buildWinBatchCommandLine(resolvedCmd, args);
    res = spawnSync(comspec, ["/d", "/s", "/c", `"${commandLine}"`], {
      encoding: "utf8",
      ...options,
      windowsVerbatimArguments: true,
    });
  } else {
    res = spawnSync(cmd, args, {
      encoding: "utf8",
      ...options,
    });
  }
  if (res.error) {
    throw res.error;
  }
  return res;
}

function parseJsonOutput(label, res) {
  try {
    return JSON.parse(res.stdout);
  } catch (err) {
    throw new Error(
      `Failed to parse JSON from ${label} (exit=${res.status}):\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}\nerror: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function countExactLines(content, expected) {
  return content
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .filter((line) => line.trim() === expected).length;
}

function assertOutsideRepo(dirPath, label) {
  const resolved = resolve(dirPath);
  const rootPrefix = repoRoot.endsWith(sep) ? repoRoot : `${repoRoot}${sep}`;
  assert.ok(
    resolved !== repoRoot && !resolved.startsWith(rootPrefix),
    `${label} (${resolved}) must be outside repository root (${repoRoot})`,
  );
}

function runColdstartVerification() {
  const packDir = mkdtempSync(join(tmpdir(), "tab-coldstart-pack-"));
  const installDir = mkdtempSync(join(tmpdir(), "tab-coldstart-install-"));
  const tabHome = mkdtempSync(join(tmpdir(), "tab-coldstart-home-"));

  try {
  assertOutsideRepo(packDir, "packDir");
  assertOutsideRepo(installDir, "installDir");
  assertOutsideRepo(tabHome, "tabHome");

  // 1. Pack current repo into clean temp dir outside repo
  const packRes = runCommand(npmCmd, ["pack", "--pack-destination", packDir], {
    cwd: repoRoot,
  });
  assert.equal(
    packRes.status,
    0,
    `npm pack failed (exit=${packRes.status}):\n${packRes.stdout}\n${packRes.stderr}`,
  );

  const tarballs = readdirSync(packDir).filter((f) => f.endsWith(".tgz"));
  assert.equal(
    tarballs.length,
    1,
    `Expected exactly 1 packed .tgz tarball in ${packDir}, found: ${tarballs.join(", ")}`,
  );
  const tarballPath = join(packDir, tarballs[0]);

  // 2. Install tarball into a separate clean temp dir
  writeFileSync(
    join(installDir, "package.json"),
    `${JSON.stringify({ name: "tab-coldstart-sandbox", private: true }, null, 2)}\n`,
    "utf8",
  );
  const installRes = runCommand(
    npmCmd,
    ["install", "--no-audit", "--no-fund", tarballPath],
    { cwd: installDir },
  );
  assert.equal(
    installRes.status,
    0,
    `npm install failed (exit=${installRes.status}):\n${installRes.stdout}\n${installRes.stderr}`,
  );

  const tabBin = join(
    installDir,
    "node_modules",
    ".bin",
    process.platform === "win32" ? "tab.cmd" : "tab",
  );
  assert.ok(existsSync(tabBin), `Installed tab binary not found at ${tabBin}`);

  const isolatedEnv = {
    ...process.env,
    TAB_HOME: tabHome,
  };

  const runTab = (args) =>
    runCommand(tabBin, args, {
      cwd: installDir,
      env: isolatedEnv,
    });

  // 3a. Fresh `tab init --json` -> `tab soul show --json`
  const initRes = runTab(["init", "--json"]);
  assert.equal(
    initRes.status,
    0,
    `tab init --json failed (exit=${initRes.status}):\n${initRes.stdout}\n${initRes.stderr}`,
  );
  const initJson = parseJsonOutput("tab init --json", initRes);
  assert.ok(
    typeof initJson.soulPath === "string" && existsSync(initJson.soulPath),
    `Expected soulPath to exist after init, got: ${JSON.stringify(initJson)}`,
  );

  const showFreshRes = runTab(["soul", "show", "--json"]);
  assert.equal(
    showFreshRes.status,
    0,
    `tab soul show --json (fresh) failed (exit=${showFreshRes.status}):\n${showFreshRes.stdout}\n${showFreshRes.stderr}`,
  );
  const showFreshJson = parseJsonOutput("tab soul show --json (fresh)", showFreshRes);
  assert.equal(showFreshJson.runtimePack.text, "", "Fresh runtimePack.text must be empty");
  assert.equal(
    showFreshJson.runtimePack.estimatedTokens,
    0,
    "Fresh runtimePack.estimatedTokens must be 0",
  );
  assert.equal(
    showFreshJson.runtimePack.includedManualNotes,
    false,
    "Fresh runtimePack.includedManualNotes must be false",
  );

  const freshSoulMd = readFileSync(initJson.soulPath, "utf8");
  assert.equal(
    countExactLines(freshSoulMd, "<!-- tab:soul:start -->"),
    1,
    "SOUL.md must contain exactly 1 <!-- tab:soul:start --> line",
  );
  assert.equal(
    countExactLines(freshSoulMd, "<!-- tab:soul:end -->"),
    1,
    "SOUL.md must contain exactly 1 <!-- tab:soul:end --> line",
  );

  // 3b. `tab soul drift --json` on fresh init
  const driftFreshRes = runTab(["soul", "drift", "--json"]);
  assert.equal(
    driftFreshRes.status,
    1,
    `Expected tab soul drift --json on fresh init to exit 1, got ${driftFreshRes.status}`,
  );
  const driftFreshJson = parseJsonOutput("tab soul drift --json (fresh)", driftFreshRes);
  assert.equal(driftFreshJson.passed, false, "Fresh drift report must fail (passed === false)");
  assert.equal(
    driftFreshJson.liftOverBaseline,
    0,
    "Fresh drift report liftOverBaseline must be 0",
  );
  assert.equal(
    driftFreshJson.liftOverPlatitude,
    0,
    "Fresh drift report liftOverPlatitude must be 0",
  );

  // 3c. Add a user-authored `# ` heading outside the managed markers
  const userHeading = "# User Custom Notes Outside Managed Block";
  const updatedSoulMd = `${freshSoulMd.trimEnd()}\n\n${userHeading}\n`;
  writeFileSync(initJson.soulPath, updatedSoulMd, "utf8");

  const showWithHeadingRes = runTab(["soul", "show", "--json"]);
  assert.equal(
    showWithHeadingRes.status,
    0,
    `tab soul show --json (with user heading) failed (exit=${showWithHeadingRes.status}):\n${showWithHeadingRes.stdout}\n${showWithHeadingRes.stderr}`,
  );
  const showWithHeadingJson = parseJsonOutput(
    "tab soul show --json (with user heading)",
    showWithHeadingRes,
  );
  assert.equal(
    showWithHeadingJson.runtimePack.includedManualNotes,
    true,
    "User-authored heading outside markers must set includedManualNotes === true",
  );
  assert.ok(
    showWithHeadingJson.runtimePack.text.includes(userHeading),
    `User-authored heading "${userHeading}" must be preserved in runtimePack.text`,
  );
  assert.ok(
    !showWithHeadingJson.runtimePack.text.includes("testing_verification"),
    "runtimePack.text must not leak boilerplate slug `testing_verification`",
  );

  const driftWithHeadingRes = runTab(["soul", "drift", "--json"]);
  assert.equal(
    driftWithHeadingRes.status,
    1,
    `Expected tab soul drift --json with only a user heading to exit 1, got ${driftWithHeadingRes.status}`,
  );
  const driftWithHeadingJson = parseJsonOutput(
    "tab soul drift --json (with user heading)",
    driftWithHeadingRes,
  );
  assert.equal(
    driftWithHeadingJson.passed,
    false,
    "Drift report with only a user heading must still fail (passed === false)",
  );
  assert.equal(
    driftWithHeadingJson.liftOverBaseline,
    0,
    "Drift report with only a user heading must have liftOverBaseline === 0",
  );

  console.log(
    JSON.stringify({
      ok: true,
      tarball: tarballs[0],
      checks: [
        "pack-outside-repo",
        "isolated-install",
        "fresh-init-zero-leak",
        "fresh-drift-honest-fail",
        "user-heading-preserved-no-boilerplate-leak",
        "user-heading-drift-honest-fail",
      ],
    }),
  );
} finally {
  rmSync(packDir, { recursive: true, force: true });
  rmSync(installDir, { recursive: true, force: true });
  rmSync(tabHome, { recursive: true, force: true });
}
}

const isMain =
  typeof process.argv[1] === "string" &&
  (process.platform === "win32"
    ? resolve(process.argv[1]).toLowerCase() === __filename.toLowerCase()
    : resolve(process.argv[1]) === __filename);

if (isMain) {
  runColdstartVerification();
}
