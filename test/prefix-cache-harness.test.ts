import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import {
  buildPredictionSuffix,
  computeSharedBytePrefix,
  computeStaticInstructionHash,
  detectVolatilePrefixLeaks,
  formatCacheAcceptanceMarkdown,
  normalizeProviderCacheUsage,
  openTabDatabase,
  PredictionStore,
  resolveTabPaths,
  runCacheAcceptanceHarness,
  runCli,
  STATIC_PREDICTION_INSTRUCTIONS,
  verifyPrefixStability,
  type BuiltPredictionSuffix,
  type ObjectiveProjectState,
  type VisibleTurn,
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

describe("prefix-cache discipline & accept:cache verification harness", () => {
  it("produces byte-identical cacheable prefixes across evolving turns, CRLF SOUL packs, and unsorted git state", () => {
    const soulPackLf = [
      "## Global Developer Profile (SOUL.md)",
      "### Testing & Verification",
      "- After modifying source files, run targeted tests before claiming completion.",
    ].join("\n");
    const soulPackCrlf = soulPackLf.replace(/\n/g, "\r\n") + "   \r\n";

    const turnsA: VisibleTurn[] = [
      {
        turnIndex: 0,
        role: "user",
        text: "Fix pagination bug in src/api.ts",
        provenance: "human_direct",
        timestamp: "2026-12-20T10:00:00.000Z",
      },
      {
        turnIndex: 1,
        role: "assistant",
        text: "Updated src/api.ts cursor calculation.",
        provenance: "unknown",
        timestamp: "2026-12-20T10:01:00.000Z",
      },
    ];
    const turnsB: VisibleTurn[] = [
      ...turnsA,
      {
        turnIndex: 2,
        role: "user",
        text: "Now run the unit tests and check edge cases.",
        provenance: "human_direct",
        timestamp: "2026-12-20T10:02:00.000Z",
      },
      {
        turnIndex: 3,
        role: "assistant",
        text: "Ran tests; 12 passed, 0 failed.",
        provenance: "unknown",
        timestamp: "2026-12-20T10:03:00.000Z",
      },
    ];

    const stateA: ObjectiveProjectState = {
      cwd: "/tmp/demo",
      projectKey: "proj-demo",
      projectRoot: "/tmp/demo",
      isGitRepo: true,
      branch: "feat/pagination",
      headCommitHash: "abc1234",
      headCommitSubject: "fix: cursor",
      stagedCount: 2,
      unstagedCount: 2,
      untrackedCount: 2,
      stagedFiles: ["src/z.ts", "src/a.ts"],
      unstagedFiles: ["src/b.ts", "src/a.ts"],
      untrackedFiles: ["tmp/2.txt", "tmp/1.txt"],
      filesTruncated: false,
      recentCommits: [{ hash: "abc1234", subject: "fix: cursor" }],
      collectedAt: "2026-12-20T10:01:00.000Z",
    };
    const stateB: ObjectiveProjectState = {
      cwd: "/tmp/demo",
      projectKey: "proj-demo",
      projectRoot: "/tmp/demo",
      isGitRepo: true,
      branch: "feat/pagination",
      headCommitHash: "def5678",
      headCommitSubject: "test: add pagination tests",
      stagedCount: 2,
      unstagedCount: 3,
      untrackedCount: 2,
      stagedFiles: ["src/a.ts", "src/z.ts"],
      unstagedFiles: ["src/a.ts", "src/b.ts", "src/c.ts"],
      untrackedFiles: ["tmp/1.txt", "tmp/2.txt"],
      filesTruncated: false,
      recentCommits: [{ hash: "def5678", subject: "test: add pagination tests" }],
      collectedAt: "2026-12-20T10:03:00.000Z",
    };

    const builtA = buildPredictionSuffix({
      visibleTurns: turnsA,
      soulPack: soulPackLf,
      objectiveProjectState: stateA,
      projectHistorySnippets: [{ text: "Earlier note about cursors", timestamp: "2026-12-19T10:00:00.000Z" }],
    });
    const builtB = buildPredictionSuffix({
      visibleTurns: turnsB,
      soulPack: soulPackCrlf,
      objectiveProjectState: stateB,
      projectHistorySnippets: [
        { text: "Earlier note about cursors", timestamp: "2026-12-19T10:00:00.000Z" },
        { text: "Another snippet", timestamp: "2026-12-19T11:00:00.000Z" },
      ],
    });

    assert.equal(builtA.cacheablePrefixHash, builtB.cacheablePrefixHash);
    assert.equal(builtA.cacheablePrefixByteLength, builtB.cacheablePrefixByteLength);
    assert.equal(builtA.volatilePrefixViolations.length, 0);
    assert.equal(builtB.volatilePrefixViolations.length, 0);
    assert.ok(builtA.prompt.includes("src/a.ts") && builtA.prompt.includes("src/z.ts"));
    assert.ok(builtA.prompt.indexOf("src/a.ts") < builtA.prompt.indexOf("src/z.ts"));

    const stability = verifyPrefixStability([builtA, builtB]);
    assert.equal(stability.stable, true);
    assert.equal(stability.prefixByteMatchRatio, 1.0);
    assert.equal(stability.volatileViolations.length, 0);

    const shared = computeSharedBytePrefix(builtA.prompt, builtB.prompt);
    assert.ok(shared.sharedBytes >= builtA.cacheablePrefixByteLength);
  });

  it("detects volatile leaks inside cacheable prefixes and fails verifyPrefixStability on drift", () => {
    const leakyText =
      "Static header\n2026-12-20T12:34:56.789Z\nSession 550e8400-e29b-41d4-a716-446655440000\nEpoch 1766234096123";
    const violations = detectVolatilePrefixLeaks(leakyText);
    assert.ok(violations.some((v) => v.includes("iso_timestamp")));
    assert.ok(violations.some((v) => v.includes("uuid")));
    assert.ok(violations.some((v) => v.includes("epoch_ms")));

    const turn1 = buildPredictionSuffix({
      visibleTurns: [
        {
          turnIndex: 0,
          role: "user",
          text: "Hello",
          provenance: "human_direct",
          timestamp: "2026-12-20T10:00:00.000Z",
        },
      ],
      soulPack: "## SOUL\n- Run tests after edits.",
    });
    const turn2Leaky = buildPredictionSuffix({
      visibleTurns: [
        {
          turnIndex: 0,
          role: "user",
          text: "Hello",
          provenance: "human_direct",
          timestamp: "2026-12-20T10:00:00.000Z",
        },
      ],
      soulPack: "## SOUL\n- Run tests after edits. Updated 2026-12-20T10:05:00.000Z",
    });

    assert.ok(turn2Leaky.volatilePrefixViolations.length > 0);
    const stability = verifyPrefixStability([turn1, turn2Leaky]);
    assert.equal(stability.stable, false);
    assert.ok(stability.volatileViolations.length > 0);
    assert.ok(stability.prefixByteMatchRatio < 1.0);
  });

  it("passes deterministic offline accept:cache harness and verifies adversarial drift detection", () => {
    const report = runCacheAcceptanceHarness({
      mode: "offline_deterministic",
    });

    assert.equal(report.passed, true);
    assert.ok(report.prefixStability);
    assert.equal(report.prefixStability.stable, true);
    assert.equal(report.prefixStability.prefixByteMatchRatio, 1.0);
    assert.equal(report.prefixStability.volatileViolations.length, 0);
    assert.ok(report.summary.warmCacheHitRate !== null && report.summary.warmCacheHitRate >= 0.7);
    assert.equal(report.adversarialDriftCaught, true);
    assert.equal(report.failures.length, 0);

    const md = formatCacheAcceptanceMarkdown(report);
    assert.ok(md.includes("Prefix-Cache Acceptance Verification (PASS)"));
    assert.ok(md.includes("Adversarial Drift Detection:** VERIFIED"));
  });

  it("fails offline accept:cache harness when custom turns have prefix drift or volatile leaks", () => {
    const baseTurn = buildPredictionSuffix({
      visibleTurns: [
        {
          turnIndex: 0,
          role: "user",
          text: "Implement feature A",
          provenance: "human_direct",
          timestamp: "2026-12-20T10:00:00.000Z",
        },
      ],
      soulPack: "## SOUL\n- Keep diffs small.",
    });
    const driftedTurn: BuiltPredictionSuffix = buildPredictionSuffix({
      visibleTurns: [
        {
          turnIndex: 0,
          role: "user",
          text: "Implement feature A",
          provenance: "human_direct",
          timestamp: "2026-12-20T10:00:00.000Z",
        },
      ],
      soulPack: "## SOUL\n- Generated at 2026-12-20T10:01:00.000Z",
    });

    const report = runCacheAcceptanceHarness({
      mode: "offline_deterministic",
      customTurns: [baseTurn, driftedTurn],
    });

    assert.equal(report.passed, false);
    assert.ok(report.failures.length >= 1);
  });

  it("normalizes Claude, Codex, Pi, and Antigravity usage payloads and evaluates live_telemetry thresholds honestly", () => {
    const claude = normalizeProviderCacheUsage({
      agent: "claude",
      usage: {
        input_tokens: 200,
        cache_read_input_tokens: 1800,
        cache_creation_input_tokens: 0,
        output_tokens: 50,
      },
    });
    assert.equal(claude.status, "verified_hit");
    assert.equal(claude.cachedInputTokens, 1800);
    assert.ok(claude.hitRate !== null && Math.abs(claude.hitRate - 0.9) < 1e-6);

    const codex = normalizeProviderCacheUsage({
      agent: "codex",
      usage: { inputTokens: 2000, cachedInputTokens: 1600, outputTokens: 40 },
    });
    assert.equal(codex.status, "verified_hit");
    assert.ok(codex.hitRate !== null && Math.abs(codex.hitRate - 0.8) < 1e-6);

    const pi = normalizeProviderCacheUsage({
      agent: "pi",
      usage: { input: 300, cacheRead: 1700, cacheWrite: 0, output: 30 },
    });
    assert.equal(pi.status, "verified_hit");
    assert.ok(pi.hitRate !== null && Math.abs(pi.hitRate - 0.85) < 1e-6);

    const agy = normalizeProviderCacheUsage({
      agent: "antigravity",
      usage: { inputTokens: 1000, cachedReadTokens: 750, outputTokens: 25 },
    });
    assert.equal(agy.status, "verified_hit");
    assert.ok(agy.hitRate !== null && Math.abs(agy.hitRate - 0.75) < 1e-6);

    const livePass = runCacheAcceptanceHarness({
      mode: "live_telemetry",
      telemetryPayloads: [
        { usage: { input_tokens: 2000, cache_read_input_tokens: 0, cache_creation_input_tokens: 2000 } },
        { usage: { input_tokens: 200, cache_read_input_tokens: 1800, cache_creation_input_tokens: 0 } },
        { usage: { inputTokens: 2000, cachedInputTokens: 1600 } },
      ],
      thresholds: { minWarmCacheHitRate: 0.75, requireVerifiedTelemetry: true },
    });
    assert.equal(livePass.passed, true);
    assert.ok(livePass.summary.warmCacheHitRate !== null && livePass.summary.warmCacheHitRate >= 0.8);

    // Honest failure when telemetry is unverified and requireVerifiedTelemetry is true
    const unverifiedFail = runCacheAcceptanceHarness({
      mode: "live_telemetry",
      telemetryPayloads: [{ status: "unverified", inputTokens: null, cachedInputTokens: null }],
      thresholds: { requireVerifiedTelemetry: true },
    });
    assert.equal(unverifiedFail.passed, false);
    assert.equal(unverifiedFail.summary.warmCacheHitRate, null);
    assert.ok(unverifiedFail.failures.some((f) => f.includes("verified")));
  });

  it("supports CLI `tab accept cache` across offline, file, and SQLite db modes", async () => {
    const tempHome = makeTempDir("tab-accept-cache-");
    const env = { ...process.env, TAB_HOME: tempHome };

    // 1. Offline CLI via runCli
    let stdout = "";
    const offlineCode = await runCli(["accept", "cache", "--json"], {
      env,
      stdout: (s) => {
        stdout += s;
      },
    });
    assert.equal(offlineCode, 0);
    const offlineReport = JSON.parse(stdout);
    assert.equal(offlineReport.passed, true);
    assert.equal(offlineReport.mode, "offline_deterministic");

    // 2. External telemetry JSON file
    const telemetryFile = join(tempHome, "telemetry.json");
    writeFileSync(
      telemetryFile,
      JSON.stringify([
        { agent: "claude", usage: { input_tokens: 1500, cache_read_input_tokens: 0, cache_creation_input_tokens: 1500 } },
        { agent: "claude", usage: { input_tokens: 150, cache_read_input_tokens: 1350, cache_creation_input_tokens: 0 } },
      ]),
      "utf8",
    );
    let fileOut = "";
    const fileCode = await runCli(
      ["accept", "cache", "--mode", "file", "--telemetry", telemetryFile, "--min-hit-rate", "0.8", "--json"],
      {
        env,
        stdout: (s) => {
          fileOut += s;
        },
      },
    );
    assert.equal(fileCode, 0);
    const fileReport = JSON.parse(fileOut);
    assert.equal(fileReport.passed, true);
    assert.equal(fileReport.mode, "live_telemetry");

    // 3. SQLite DB telemetry mode
    const paths = resolveTabPaths(undefined, env);
    const db = openTabDatabase(paths.dbPath);
    try {
      const store = new PredictionStore(db);
      store.savePrediction({
        id: "pred-cache-1",
        agent: "codex",
        sessionId: "sess-cache",
        turnId: "turn-1",
        projectKey: "proj-cache",
        decision: "SUGGEST",
        suggestion: "Run tests",
        suggestionSha256: "abc123",
        kind: "verify",
        confidence: 0.9,
        reasoning: "verify",
        cacheMetrics: {
          status: "verified_hit",
          prefixConsistent: true,
          inputTokens: 2000,
          cachedInputTokens: 1700,
          cacheCreationInputTokens: 0,
          outputTokens: 30,
          hitRate: 0.85,
          latencyMs: 250,
          extraCostUsd: null,
        },
        deliveryStatus: "clipboard",
        stale: false,
        createdAt: "2026-12-20T10:00:00.000Z",
      });
    } finally {
      db.close();
    }

    let dbOut = "";
    const dbCode = await runCli(["accept", "cache", "--mode", "db", "--min-hit-rate", "0.7", "--json"], {
      env,
      stdout: (s) => {
        dbOut += s;
      },
    });
    assert.equal(dbCode, 0);
    const dbReport = JSON.parse(dbOut);
    assert.equal(dbReport.passed, true);
    assert.equal(dbReport.summary.verifiedSamples, 1);

    // 4. Real built CLI subprocess check
    const cliEntry = resolve(process.cwd(), "dist/cli/index.js");
    const subOut = execFileSync(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", cliEntry, "accept", "cache", "--json"],
      { env, encoding: "utf8" },
    );
    const parsedSub = JSON.parse(subOut);
    assert.equal(parsedSub.passed, true);
    assert.equal(parsedSub.summary.verifiedSamples, 0);
    assert.equal(parsedSub.summary.unverifiedSamples, parsedSub.summary.turnsEvaluated);

    // 5. P1#4: --require-verified MUST fail CLOSED in offline mode
    let reqVerOut = "";
    const reqVerCode = await runCli(["accept", "cache", "--mode", "offline", "--require-verified", "--json"], {
      env,
      stdout: (s) => {
        reqVerOut += s;
      },
    });
    assert.equal(reqVerCode, 1);
    const reqVerReport = JSON.parse(reqVerOut);
    assert.equal(reqVerReport.passed, false);
    assert.equal(reqVerReport.summary.verifiedSamples, 0);
    assert.ok(reqVerReport.failures.some((f: string) => f.includes("require-verified")));
  });

  it("P1#5 + P1#6: normalizes additive CacheMetrics/SQLite records + Antigravity cachedWriteTokens and fails closed on 0 warm turns", () => {
    // Additive CacheMetrics (inputTokens = uncached 200, cachedInputTokens = 800, cacheCreation = 0 => total 1000, hitRate 0.8)
    const fromCacheMetrics = normalizeProviderCacheUsage({
      cacheMetrics: {
        status: "verified_hit",
        inputTokens: 200,
        cachedInputTokens: 800,
        cacheCreationInputTokens: 0,
        outputTokens: 40,
        prefixConsistent: true,
      },
    });
    assert.equal(fromCacheMetrics.inputTokens, 1000);
    assert.equal(fromCacheMetrics.cachedInputTokens, 800);
    assert.equal(fromCacheMetrics.hitRate, 0.8);

    // Flat SQLite CacheTelemetryRecord (inputTokens = uncached 150, cached = 750, create = 100 => total 1000, hitRate 0.75)
    const fromFlatDb = normalizeProviderCacheUsage({
      status: "verified_hit",
      inputTokens: 150,
      cachedInputTokens: 750,
      cacheCreationInputTokens: 100,
      outputTokens: 30,
      prefixConsistent: true,
    });
    assert.equal(fromFlatDb.inputTokens, 1000);
    assert.equal(fromFlatDb.hitRate, 0.75);

    // Antigravity cachedWriteTokens extraction
    const agy = normalizeProviderCacheUsage({
      agent: "antigravity",
      usage: {
        inputTokens: 2000,
        cachedReadTokens: 1500,
        cachedWriteTokens: 120,
        outputTokens: 50,
      },
    });
    assert.equal(agy.cachedInputTokens, 1500);
    assert.equal(agy.cacheCreationInputTokens, 120);
    assert.equal(agy.inputTokens, 2000);
    assert.equal(agy.hitRate, 0.75);

    // P1#6: live_telemetry with ONLY a single cold cache-creation turn (0 warm turns => warmCacheHitRate === null) MUST fail closed
    const coldOnlyReport = runCacheAcceptanceHarness({
      mode: "live_telemetry",
      telemetryPayloads: [
        {
          agent: "claude",
          usage: {
            input_tokens: 200,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 1800,
            output_tokens: 40,
          },
        },
      ],
    });
    assert.equal(coldOnlyReport.passed, false);
    assert.equal(coldOnlyReport.summary.warmCacheHitRate, null);
    assert.ok(coldOnlyReport.failures.some((f) => f.includes("No warm cache turns")));
  });

  it("P2#1 + P2#2: rewinds UTF-8 shared prefix cleanly for CJK/emoji without U+FFFD and preserves git/history on custom soulPack", () => {
    // CJK characters sharing first 2 UTF-8 bytes: "一" (E4 B8 80) vs "丁" (E4 B8 81)
    const cjk = computeSharedBytePrefix("前缀一", "前缀丁");
    const cjkSlice = Buffer.from("前缀一", "utf8").subarray(0, cjk.sharedBytes).toString("utf8");
    assert.equal(cjkSlice, "前缀");
    assert.ok(!cjkSlice.includes("\uFFFD"));

    // 4-byte emoji sharing first 3 UTF-8 bytes: "A😀" (41 F0 9F 98 80) vs "A😁" (41 F0 9F 98 81)
    const emoji = computeSharedBytePrefix("A😀", "A😁");
    const emojiSlice = Buffer.from("A😀", "utf8").subarray(0, emoji.sharedBytes).toString("utf8");
    assert.equal(emojiSlice, "A");
    assert.ok(!emojiSlice.includes("\uFFFD"));

    const stability = verifyPrefixStability(["前缀一", "前缀丁"]);
    assert.equal(stability.minSharedPrefixBytes, Buffer.byteLength("前缀", "utf8"));

    // P2#2: custom soulPack still uses realistic multi-turn session with git state and project history
    const customReport = runCacheAcceptanceHarness({
      mode: "offline_deterministic",
      soulPack: "### Testing\n- Run targeted unit tests before finishing.",
    });
    assert.equal(customReport.passed, true);
    assert.equal(customReport.summary.turnsEvaluated, 4);
    assert.equal(customReport.summary.verifiedSamples, 0);
    assert.equal(customReport.summary.unverifiedSamples, 4);
    // Realistic turns have significantly more prompt bytes than stripped minimal turns
    assert.ok(customReport.turns[0]!.totalPromptBytes > 2000);
  });

  it("incorporates Diamond Delivery principles into STATIC_PREDICTION_INSTRUCTIONS with zero volatile leaks and 100% prefix stability", () => {
    // Verify core Diamond Delivery principles are present in static instructions
    assert.ok(STATIC_PREDICTION_INSTRUCTIONS.includes("Situation first:"));
    assert.ok(STATIC_PREDICTION_INSTRUCTIONS.includes("discussion is NOT authorization to code or mutate state"));
    assert.ok(STATIC_PREDICTION_INSTRUCTIONS.includes("Diamond Refraction:"));
    assert.ok(
      STATIC_PREDICTION_INSTRUCTIONS.includes(
        "situation/scope -> verifiable signal -> preference hypothesis -> concrete next action",
      ),
    );
    assert.ok(STATIC_PREDICTION_INSTRUCTIONS.includes("Root cause & facts:"));
    assert.ok(STATIC_PREDICTION_INSTRUCTIONS.includes("real end-to-end verification"));

    // Strictly zero volatile tokens in static instructions
    assert.deepEqual(detectVolatilePrefixLeaks(STATIC_PREDICTION_INSTRUCTIONS), []);

    // Byte-for-byte deterministic across repeated suffix builds with evolving turns
    const h1 = computeStaticInstructionHash();
    const h2 = computeStaticInstructionHash();
    assert.equal(h1, h2);

    const t1 = buildPredictionSuffix({
      soulPack: "### Code Quality\n- Prefer fixing root causes over surface patches.",
      visibleTurns: [
        {
          turnIndex: 0,
          role: "user",
          text: "Why does the cache invalidate on every run?",
          provenance: "human_direct",
          timestamp: "2026-12-20T10:00:00.000Z",
        },
      ],
    });
    const t2 = buildPredictionSuffix({
      soulPack: "### Code Quality\n- Prefer fixing root causes over surface patches.",
      visibleTurns: [
        {
          turnIndex: 0,
          role: "user",
          text: "Why does the cache invalidate on every run?",
          provenance: "human_direct",
          timestamp: "2026-12-20T10:00:00.000Z",
        },
        {
          turnIndex: 1,
          role: "assistant",
          text: "I added a quick workaround patch.",
          provenance: "unknown",
          timestamp: "2026-12-20T10:01:00.000Z",
        },
      ],
    });

    assert.equal(t1.staticInstructionHash, h1);
    assert.equal(t2.staticInstructionHash, h1);
    assert.deepEqual(t1.volatilePrefixViolations, []);
    assert.deepEqual(t2.volatilePrefixViolations, []);

    const stability = verifyPrefixStability([t1, t2]);
    assert.equal(stability.stable, true);
    assert.equal(stability.prefixByteMatchRatio, 1.0);
    assert.equal(stability.uniquePrefixHashCount, 1);
    assert.deepEqual(stability.volatileViolations, []);
  });
});
