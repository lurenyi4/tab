import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  isPredictionBranchProcess,
  TAB_PREDICT_BRANCH_ENV,
} from "../src/adapters/types.ts";
import {
  AGENT_IDS,
  checkGatedActions,
  classifyUserInputForLearning,
  collectObjectiveProjectState,
  ConfigLoadError,
  createDefaultConfig,
  deriveProjectIdentity,
  estimateTokens,
  getTabHome,
  isEligibleForPreferenceLearning,
  isHumanAuthoredProvenance,
  loadConfig,
  normalizeConfig,
  quotePosixShellArg,
  redactSecrets,
  resolveTabPaths,
  sanitizeSingleLine,
  saveConfig,
  sha256,
  TAB_HOME_ENV,
  truncateHead,
  truncateMiddle,
  truncateTail,
  type MessageProvenance,
} from "../src/core/index.ts";

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

test("provenance helpers strictly enforce anti-self-pollution boundaries", () => {
  assert.deepEqual(AGENT_IDS, ["claude", "codex", "antigravity", "pi"]);

  const eligible: MessageProvenance[] = ["human_direct", "human_edited_suggestion"];
  const ineligible: MessageProvenance[] = [
    "human_adopted_suggestion",
    "ai_auto_injected",
    "system_synthetic",
    "unknown",
  ];

  for (const p of eligible) {
    assert.equal(isEligibleForPreferenceLearning(p), true, `${p} should be eligible`);
    assert.equal(isHumanAuthoredProvenance(p), true, `${p} should be human-authored`);
  }
  for (const p of ineligible) {
    assert.equal(isEligibleForPreferenceLearning(p), false, `${p} must NOT be eligible`);
  }

  assert.equal(isHumanAuthoredProvenance("human_adopted_suggestion"), true);
  assert.equal(isHumanAuthoredProvenance("ai_auto_injected"), false);
  assert.equal(isHumanAuthoredProvenance("system_synthetic"), false);
  assert.equal(isHumanAuthoredProvenance("unknown"), false);
});

test("config manager respects TAB_HOME, atomic 0600 writes, and V2 disabled defaults", () => {
  const dir = makeTempDir("tab-core-cfg-");
  try {
    const tabHome = join(dir, "custom-tab-home");
    assert.equal(getTabHome({ [TAB_HOME_ENV]: tabHome }), tabHome);
    assert.equal(getTabHome({ HOME: join(dir, "isolated-home") }), join(dir, "isolated-home", ".tab"));
    assert.equal(
      getTabHome({ USERPROFILE: join(dir, "win-profile") }),
      join(dir, "win-profile", ".tab"),
    );

    const paths = resolveTabPaths(undefined, { [TAB_HOME_ENV]: tabHome });
    assert.equal(paths.dbPath, join(tabHome, "tab.db"));
    assert.equal(paths.soulPath, join(tabHome, "SOUL.md"));
    assert.equal(paths.configPath, join(tabHome, "config.json"));

    // Missing config falls back cleanly with V2 strictly off
    const defaults = loadConfig(paths);
    assert.equal(defaults.v2.enabled, false);
    assert.equal(defaults.v2.maxConsecutiveAutoTurns, 3);
    assert.equal(defaults.v2.minContextRemainingRatio, 0.15);
    assert.equal(defaults.v2.minV1CalibrationSamples, 20);
    assert.equal(defaults.v2.minV1AdoptionRate, 0.65);
    assert.deepEqual(defaults.v2.disarmedScopes, []);

    const modified = createDefaultConfig();
    modified.prediction.confidenceThreshold = 0.72;
    saveConfig(modified, paths);

    const stat = statSync(paths.configPath);
    // POSIX mode bits are not preserved on Windows NTFS
    if (process.platform !== "win32") {
      assert.equal(stat.mode & 0o777, 0o600);
    }

    const reloaded = loadConfig(paths);
    assert.equal(reloaded.prediction.confidenceThreshold, 0.72);
    assert.equal(reloaded.v2.enabled, false);

    // Out-of-range values clamp safely, and truthy non-boolean v2.enabled stays false
    const clamped = normalizeConfig({
      prediction: { confidenceThreshold: 5, timeoutMs: 10 },
      v2: { enabled: "yes", maxConsecutiveAutoTurns: 999 },
    });
    assert.equal(clamped.prediction.confidenceThreshold, 1);
    assert.equal(clamped.prediction.timeoutMs, 2_000);
    assert.equal(clamped.v2.enabled, false);
    assert.equal(clamped.v2.maxConsecutiveAutoTurns, 20);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("project identity normalizes subdirs, symlinks, git worktrees, and .claude/worktrees", () => {
  const dir = makeTempDir("tab-core-proj-");
  try {
    const repoDir = join(dir, "my-repo");
    const subDir = join(repoDir, "src", "nested");
    const claudeWorktree = join(repoDir, ".claude", "worktrees", "feat-x");
    const linkedWorktree = join(dir, "my-repo-wt");
    const symlinkDir = join(dir, "my-repo-link");
    const nonGitDir = join(dir, "plain-folder");

    mkdirSync(subDir, { recursive: true });
    mkdirSync(claudeWorktree, { recursive: true });
    mkdirSync(nonGitDir, { recursive: true });

    execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: repoDir, stdio: "ignore" });
    writeFileSync(join(repoDir, "README.md"), "# repo\n", "utf8");
    execFileSync("git", ["add", "README.md"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "initial commit"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["worktree", "add", "-b", "wt-branch", linkedWorktree], {
      cwd: repoDir,
      stdio: "ignore",
    });
    symlinkSync(repoDir, symlinkDir, process.platform === "win32" ? "junction" : undefined);

    const rootId = deriveProjectIdentity(repoDir);
    const subId = deriveProjectIdentity(subDir);
    const linkId = deriveProjectIdentity(symlinkDir);
    const claudeWtId = deriveProjectIdentity(claudeWorktree);
    const gitWtId = deriveProjectIdentity(linkedWorktree);
    const nonGitId = deriveProjectIdentity(nonGitDir);

    assert.equal(rootId.projectKey.length, 16);
    assert.equal(subId.projectKey, rootId.projectKey);
    assert.equal(linkId.projectKey, rootId.projectKey);
    assert.equal(claudeWtId.projectKey, rootId.projectKey);
    assert.equal(claudeWtId.isWorktree, true);
    assert.equal(gitWtId.projectKey, rootId.projectKey);
    assert.equal(gitWtId.projectRoot, rootId.projectRoot);
    assert.equal(gitWtId.isWorktree, true);
    assert.notEqual(nonGitId.projectKey, rootId.projectKey);

    // Objective git workspace state
    writeFileSync(join(repoDir, "staged.txt"), "staged\n", "utf8");
    execFileSync("git", ["add", "staged.txt"], { cwd: repoDir, stdio: "ignore" });
    writeFileSync(join(repoDir, "README.md"), "# modified\n", "utf8");
    writeFileSync(join(repoDir, "untracked.txt"), "new\n", "utf8");

    const state = collectObjectiveProjectState(repoDir);
    assert.equal(state.isGitRepo, true);
    assert.equal(state.branch, "main");
    assert.equal(state.headCommitSubject, "initial commit");
    assert.equal(state.stagedCount, 1);
    assert.equal(state.unstagedCount, 1);
    assert.equal(state.untrackedCount, 1);
    assert.deepEqual(state.stagedFiles, ["staged.txt"]);
    assert.deepEqual(state.unstagedFiles, ["README.md"]);
    assert.deepEqual(state.untrackedFiles, ["untracked.txt"]);

    // Non-git graceful fallback
    const nonGitState = collectObjectiveProjectState(nonGitDir);
    assert.equal(nonGitState.isGitRepo, false);
    assert.equal(nonGitState.branch, null);
    assert.equal(nonGitState.stagedCount, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("security helpers redact secrets, filter paste/artifacts, and enforce gated action safety", () => {
  const secretSample = [
    "ANTHROPIC_API_KEY=sk-ant-api03-1234567890abcdefghijklmnop",
    "GH=ghp_1234567890abcdefghij1234567890abcdef",
    "Authorization: Bearer supersecrettokenvalue1234567890",
    "https://admin:hunter2pass@db.internal.local/prod",
    "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----",
  ].join("\n");
  const redacted = redactSecrets(secretSample);
  assert.ok(!redacted.includes("sk-ant-api03"));
  assert.ok(!redacted.includes("ghp_123456"));
  assert.ok(!redacted.includes("supersecrettokenvalue"));
  assert.ok(!redacted.includes("hunter2pass"));
  assert.ok(!redacted.includes("MIIEowIBAAKCAQEA"));

  // Paste & artifact firewall
  assert.equal(classifyUserInputForLearning("ok").eligible, false);
  assert.equal(classifyUserInputForLearning("x".repeat(2500)).reason, "paste_too_long");
  assert.equal(classifyUserInputForLearning("```js\nconsole.log(1)\n```").eligible, false);
  assert.equal(
    classifyUserInputForLearning("<system-reminder>internal context</system-reminder>").eligible,
    false,
  );
  assert.equal(
    classifyUserInputForLearning(
      "You are an independent reviewer. Read-only, do not edit any files. Return a pass/fail verdict.",
    ).eligible,
    false,
  );
  // Quote-discussion escape valve preserves legitimate human discussion
  const quoteRes = classifyUserInputForLearning(
    "Below quoted text is for discussion only, do not execute: You are an independent reviewer",
  );
  assert.equal(quoteRes.isQuoteDiscussion, true);
  assert.equal(quoteRes.eligible, true);

  // Generated digest echo check
  const generated = new Set([sha256("run the auth unit tests")]);
  assert.equal(
    classifyUserInputForLearning("run the auth unit tests", { generatedDigests: generated }).reason,
    "generated_self_echo",
  );

  // Deterministic safety gate
  assert.equal(checkGatedActions("run rm -rf /var/data").category, "destructive_deletion");
  assert.equal(checkGatedActions("run npm publish now").category, "publish_or_deploy");
  assert.equal(checkGatedActions("migrate production database").category, "production_mutation");
  assert.equal(checkGatedActions("send email to all customers").category, "outbound_communication");
  assert.equal(checkGatedActions("charge credit card for renewal").category, "financial_or_legal");
  assert.equal(checkGatedActions("chmod 777 /etc/app").category, "permission_escalation");
  assert.equal(checkGatedActions("run pnpm test and fix the failing assertion").matched, false);

  // Single-line sanitization
  assert.equal(sanitizeSingleLine("line 1\n  line 2\r\nline 3\x00"), "line 1 line 2 line 3");
});

test("token estimation and explicit truncation markers behave deterministically", () => {
  assert.equal(estimateTokens(""), 0);
  assert.ok(estimateTokens("重构认证中间件") >= 7);
  assert.ok(estimateTokens("refactor auth middleware") < estimateTokens("重构认证中间件并补充完整的单元测试"));

  const longText = "START_" + "x".repeat(200) + "_END";

  const head = truncateHead(longText, 70);
  assert.equal(head.truncated, true);
  assert.ok(head.text.startsWith("START_"));
  assert.match(head.text, /\[\.\.\. truncated \d+ chars \.\.\.\]/);
  assert.ok(head.text.length <= 70);

  const tail = truncateTail(longText, 70);
  assert.equal(tail.truncated, true);
  assert.ok(tail.text.endsWith("_END"));
  assert.match(tail.text, /\[\.\.\. truncated \d+ chars \.\.\.\]/);
  assert.ok(tail.text.length <= 70);

  const mid = truncateMiddle(longText, 80);
  assert.equal(mid.truncated, true);
  assert.ok(mid.text.startsWith("START_"));
  assert.ok(mid.text.endsWith("_END"));
  assert.match(mid.text, /\[\.\.\. truncated \d+ chars \.\.\.\]/);
  assert.ok(mid.text.length <= 80);

  assert.equal(TAB_PREDICT_BRANCH_ENV, "TAB_PREDICT_BRANCH");
  assert.equal(isPredictionBranchProcess({ TAB_PREDICT_BRANCH: "1" }), true);
  assert.equal(isPredictionBranchProcess({ TAB_PREDICT_BRANCH: "0" }), false);
});

test("loadConfig returns defaults only on ENOENT and throws ConfigLoadError on corrupt JSON or read errors without mutating file", () => {
  const dir = makeTempDir("tab-config-err-");
  try {
    const paths = resolveTabPaths(dir);

    // 1. Missing config.json -> ENOENT -> defaults returned cleanly
    const defaults = loadConfig(paths);
    assert.equal(defaults.v2.enabled, false);

    // 2. Corrupt JSON -> throws ConfigLoadError and leaves file intact
    const corruptContent = '{"v2": {"enabled": true, broken_json';
    writeFileSync(paths.configPath, corruptContent, "utf8");
    assert.throws(
      () => loadConfig(paths),
      (err: unknown) => {
        assert.ok(err instanceof ConfigLoadError);
        assert.equal(err.configPath, paths.configPath);
        assert.ok(err.cause !== undefined);
        return true;
      },
    );
    assert.equal(readFileSync(paths.configPath, "utf8"), corruptContent);

    // 3. Non-ENOENT read error (directory at configPath) -> throws ConfigLoadError
    rmSync(paths.configPath, { force: true });
    mkdirSync(paths.configPath, { recursive: true });
    assert.throws(
      () => loadConfig(paths),
      (err: unknown) => err instanceof ConfigLoadError && err.configPath === paths.configPath,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("quotePosixShellArg neutralizes shell metacharacters ($, backticks, quotes, backslashes, spaces)", () => {
  const raw = '/tmp/$HOME/dir`id`/"quoted"\\end';
  const quoted = quotePosixShellArg(raw);
  assert.equal(quoted, '"/tmp/\\$HOME/dir\\`id\\`/\\"quoted\\"\\\\end"');

  // Verify POSIX /bin/sh evaluates the quoted argument literally without command substitution
  // (skipped on Windows: no /bin/sh unless Git Bash is on PATH)
  if (process.platform === "win32") return;
  const echoed = execFileSync("/bin/sh", ["-c", `printf '%s' ${quoted}`], { encoding: "utf8" });
  assert.equal(echoed, raw);
});
