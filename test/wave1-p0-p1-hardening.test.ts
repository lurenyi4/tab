import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { AntigravityAdapter } from "../src/adapters/antigravity/index.ts";
import { buildAntigravityCacheMetrics } from "../src/adapters/antigravity/acp-client.ts";
import { ClaudeAdapter } from "../src/adapters/claude/index.ts";
import {
  isCompatiblePiModelIdentity,
  isCompatiblePiProviderIdentity,
  runPiInProcessBranchPrediction,
  type PiAssistantMessage,
  type PiExtensionContext,
  type PiLivePredictionHandle,
} from "../src/adapters/pi/extension.ts";
import {
  installPiExtension,
  isTabOwnedPiExtensionEntry,
  uninstallPiExtension,
} from "../src/adapters/pi/installer.ts";
import {
  redactJsonPayloadString,
  resolveTabPaths,
  sanitizePredictionRecord,
  type SessionRef,
} from "../src/core/index.ts";
import { analyzeFailureTaxonomy } from "../src/eval/anti-overfitting.ts";
import { runCacheAcceptanceHarness } from "../src/eval/cache-harness.ts";
import {
  extractReplaySamplesFromHistory,
  runOfflineReplay,
} from "../src/eval/replay.ts";
import { runSoulDriftEvaluation } from "../src/soul/drift-suite.ts";
import {
  formatPiStatusline,
  readStatuslineSnapshot,
  recordStatuslineSnapshot,
  resolveStatuslineViewModel,
  writeLatestSuggestionMonotonic,
} from "../src/statusline/index.ts";
import { parseHostStatuslineStdin } from "../src/statusline/parser.ts";
import { openTabDatabase } from "../src/storage/db.ts";
import { HistoryStore } from "../src/storage/history-store.ts";
import { PredictionStore } from "../src/storage/prediction-store.ts";
import { SoulStore } from "../src/soul/index.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeSession(overrides: Partial<SessionRef> = {}): SessionRef {
  return {
    agent: "claude",
    sessionId: "sess-hardening-1",
    cwd: "/tmp/demo-project",
    projectKey: "demo-project",
    projectRoot: "/tmp/demo-project",
    model: "claude-sonnet-4-6",
    ...overrides,
  };
}

function makeStatusCache() {
  return {
    status: "unverified" as const,
    prefixConsistent: true,
    inputTokens: null,
    cachedInputTokens: null,
    cacheCreationInputTokens: null,
    outputTokens: null,
    hitRate: null,
    latencyMs: 10,
  };
}

// ---------------------------------------------------------------------------
// Item 1 [P0]: Pre-launch host tool-constraint proof (fail-closed)
// ---------------------------------------------------------------------------

describe("Wave 1 Item 1 [P0]: Pre-launch host tool-constraint proof", () => {
  it("ClaudeAdapter fails closed BEFORE spawning when PreToolUse guard is missing, lacks onFailure=block, or version < 2.1.295", async () => {
    const cfgDir = makeTempDir("tab-w1-claude-cfg-");
    const projectDir = makeTempDir("tab-w1-claude-proj-");
    let spawns = 0;

    const makeAdapter = (version: string | undefined, found = true) =>
      new ClaudeAdapter({
        claudeConfigDir: cfgDir,
        env: { PATH: "/usr/bin:/bin", CLAUDE_CONFIG_DIR: cfgDir },
        probeBinary: () => ({ found, path: found ? "/usr/local/bin/claude" : undefined, version }),
        commandRunner: async () => {
          spawns++;
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              type: "result",
              subtype: "success",
              is_error: false,
              result: '{"decision":"SUGGEST","suggestion":"Run tests","confidence":0.9}',
            }),
            stderr: "",
            aborted: false,
            timedOut: false,
          };
        },
      });

    // (a) No settings.json installed -> fail closed, 0 spawns
    const resMissing = await makeAdapter("2.1.295 (Claude Code)").runBranchPrediction({
      session: makeSession({ cwd: projectDir }),
      prompt: "predict",
      timeoutMs: 5000,
    });
    assert.equal(spawns, 0);
    assert.equal(resMissing.rawText, null);
    assert.ok(resMissing.error?.includes("PreToolUse"));

    // (b) PreToolUse present WITHOUT onFailure: "block" -> fail closed, 0 spawns
    writeFileSync(
      join(cfgDir, "settings.json"),
      JSON.stringify({
        hooks: {
          PreToolUse: [
            {
              matcher: "",
              hooks: [{ type: "command", command: "tab hook claude pretool-guard" }],
            },
          ],
        },
      }),
      "utf8",
    );
    const resNoBlock = await makeAdapter("2.1.295 (Claude Code)").runBranchPrediction({
      session: makeSession({ cwd: projectDir }),
      prompt: "predict",
      timeoutMs: 5000,
    });
    assert.equal(spawns, 0);
    assert.equal(resNoBlock.rawText, null);
    assert.ok(resNoBlock.error?.includes("onFailure"));

    // (c) Valid PreToolUse with onFailure: "block", but Claude version < 2.1.295 -> fail closed, 0 spawns
    writeFileSync(
      join(cfgDir, "settings.json"),
      JSON.stringify({
        hooks: {
          PreToolUse: [
            {
              matcher: "",
              hooks: [{ type: "command", command: "tab hook claude pretool-guard", onFailure: "block" }],
            },
          ],
        },
      }),
      "utf8",
    );
    const resOldVer = await makeAdapter("2.1.294 (Claude Code)").runBranchPrediction({
      session: makeSession({ cwd: projectDir }),
      prompt: "predict",
      timeoutMs: 5000,
    });
    assert.equal(spawns, 0);
    assert.equal(resOldVer.rawText, null);
    assert.ok(resOldVer.error?.includes("2.1.295"));

    // (d) Binary missing -> fail closed, 0 spawns
    const resNoBin = await makeAdapter(undefined, false).runBranchPrediction({
      session: makeSession({ cwd: projectDir }),
      prompt: "predict",
      timeoutMs: 5000,
    });
    assert.equal(spawns, 0);
    assert.equal(resNoBin.rawText, null);

    // (e) Valid PreToolUse with onFailure: "block" AND version >= 2.1.295 -> spawns!
    const resOk = await makeAdapter("2.1.295 (Claude Code)").runBranchPrediction({
      session: makeSession({ cwd: projectDir }),
      prompt: "predict",
      timeoutMs: 5000,
    });
    assert.equal(spawns, 1);
    assert.ok(resOk.rawText?.includes("Run tests"));
  });

  it("AntigravityAdapter fails closed BEFORE spawning when hooks.json lacks enabled=true pretool-guard or version < 1.5.30", async () => {
    const geminiConfigDir = makeTempDir("tab-w1-agy-gemini-cfg-");
    const projectDir = makeTempDir("tab-w1-agy-proj-");
    let spawns = 0;

    const makeAdapter = (version: string | undefined, found = true) =>
      new AntigravityAdapter({
        geminiConfigDir,
        env: { PATH: "/usr/bin:/bin" },
        probeBinary: () => ({ found, path: found ? "/usr/local/bin/agy" : undefined, version }),
        spawnProcess: () => {
          spawns++;
          throw new Error("should_only_reach_spawn_when_verified");
        },
      });

    // (a) No hooks.json -> fail closed, 0 spawns
    const resMissing = await makeAdapter("1.5.30").runBranchPrediction({
      session: makeSession({ agent: "antigravity", cwd: projectDir }),
      prompt: "predict",
      timeoutMs: 5000,
    });
    assert.equal(spawns, 0);
    assert.equal(resMissing.rawText, null);
    assert.ok(resMissing.error?.toLowerCase().includes("pretool"));

    // (b) hooks.json has pretool-guard but enabled: false -> fail closed, 0 spawns
    writeFileSync(
      join(geminiConfigDir, "hooks.json"),
      JSON.stringify({
        "tab-intent-predictor": {
          enabled: false,
          PreToolUse: [
            {
              matcher: "",
              hooks: [{ type: "command", command: "tab hook antigravity pretool-guard" }],
            },
          ],
        },
      }),
      "utf8",
    );
    const resDisabled = await makeAdapter("1.5.30").runBranchPrediction({
      session: makeSession({ agent: "antigravity", cwd: projectDir }),
      prompt: "predict",
      timeoutMs: 5000,
    });
    assert.equal(spawns, 0);
    assert.equal(resDisabled.rawText, null);

    // (c) hooks.json has enabled: true + pretool-guard, but agy version < 1.5.30 -> fail closed, 0 spawns
    writeFileSync(
      join(geminiConfigDir, "hooks.json"),
      JSON.stringify({
        "tab-intent-predictor": {
          enabled: true,
          PreToolUse: [
            {
              matcher: "",
              hooks: [{ type: "command", command: "tab hook antigravity pretool-guard" }],
            },
          ],
        },
      }),
      "utf8",
    );
    const resOld = await makeAdapter("1.5.29").runBranchPrediction({
      session: makeSession({ agent: "antigravity", cwd: projectDir }),
      prompt: "predict",
      timeoutMs: 5000,
    });
    assert.equal(spawns, 0);
    assert.equal(resOld.rawText, null);
    assert.ok(resOld.error?.includes("1.5.30"));

    // (d) Valid enabled: true + pretool-guard AND version >= 1.5.30 -> reaches spawnProcess
    await makeAdapter("1.5.30").runBranchPrediction({
      session: makeSession({ agent: "antigravity", cwd: projectDir }),
      prompt: "predict",
      timeoutMs: 5000,
    });
    assert.equal(spawns, 1);
  });
});

// ---------------------------------------------------------------------------
// Item 2 [P1]: Clipboard & Statusline truthfulness + monotonic sequence guard
// ---------------------------------------------------------------------------

describe("Wave 1 Item 2 [P1]: Clipboard & Statusline truthfulness + monotonic sequence guard", () => {
  it("downgrades Session A from clipboard_ready to queued when Session B overwrites activeClipboard or ownerPid dies", () => {
    const dir = makeTempDir("tab-w1-status-");
    const statusPaths = {
      statuslineStatePath: join(dir, "statusline-state.json"),
      dbPath: join(dir, "tab.sqlite"),
    };

    // Session A writes clipboard
    recordStatuslineSnapshot(statusPaths, {
      predictionId: "pred-a-1",
      predictionSequence: 1,
      agent: "claude",
      sessionId: "sess-a",
      projectKey: "proj-a",
      decision: "SUGGEST",
      suggestion: "Run unit tests for A",
      kind: "verify",
      confidence: 0.9,
      deliveryStatus: "clipboard",
      clipboard: {
        written: true,
        status: "written",
        backend: "pbcopy",
        token: "tok-a",
        ownerPid: process.pid,
      },
      cacheMetrics: makeStatusCache(),
      stale: false,
      createdAt: "2026-12-20T10:00:00.000Z",
      updatedAt: "2026-12-20T10:00:00.000Z",
    });

    const readA1 = readStatuslineSnapshot(statusPaths, { sessionId: "sess-a" });
    assert.equal(readA1.activeClipboard?.predictionId, "pred-a-1");

    const nowMs = Date.parse("2026-12-20T10:00:10.000Z");
    const vmA1 = resolveStatuslineViewModel({
      host: { sessionId: "sess-a", cwd: "/tmp/demo" },
      snapshot: readA1.snapshot,
      activeClipboard: readA1.activeClipboard,
      clipboardOwnershipLive: true,
      nowMs,
    });
    assert.equal(vmA1.state, "clipboard_ready");

    // Dead ownerPid downgrades Session A to queued
    const vmADead = resolveStatuslineViewModel({
      host: { sessionId: "sess-a", cwd: "/tmp/demo" },
      snapshot: readA1.snapshot,
      activeClipboard: readA1.activeClipboard,
      clipboardOwnershipLive: false,
      nowMs,
    });
    assert.equal(vmADead.state, "queued");

    // Session B writes clipboard -> overwrites activeClipboard
    recordStatuslineSnapshot(statusPaths, {
      predictionId: "pred-b-1",
      predictionSequence: 2,
      agent: "claude",
      sessionId: "sess-b",
      projectKey: "proj-b",
      decision: "SUGGEST",
      suggestion: "Run unit tests for B",
      kind: "verify",
      confidence: 0.9,
      deliveryStatus: "clipboard",
      clipboard: {
        written: true,
        status: "written",
        backend: "pbcopy",
        token: "tok-b",
        ownerPid: process.pid,
      },
      cacheMetrics: makeStatusCache(),
      stale: false,
      createdAt: "2026-12-20T10:00:05.000Z",
      updatedAt: "2026-12-20T10:00:05.000Z",
    });

    const readA2 = readStatuslineSnapshot(statusPaths, { sessionId: "sess-a" });
    assert.equal(readA2.activeClipboard?.predictionId, "pred-b-1");
    assert.ok(readA2.snapshot);

    // Session A MUST no longer claim clipboard_ready!
    const vmA2 = resolveStatuslineViewModel({
      host: { sessionId: "sess-a", cwd: "/tmp/demo" },
      snapshot: readA2.snapshot,
      activeClipboard: readA2.activeClipboard,
      clipboardOwnershipLive: true,
      nowMs,
    });
    assert.equal(vmA2.state, "queued");

    // Pi statusline also downgrades Session A when activeClipboard belongs to Session B
    const piLine = formatPiStatusline(readA2.snapshot, {
      activeClipboard: readA2.activeClipboard,
      clipboardOwnershipLive: true,
    });
    assert.ok(piLine && !piLine.includes("copied") && !piLine.includes("clipboard ready"));
  });

  it("enforces monotonic predictionSequence on statusline-state.json and latest.json", () => {
    const dir = makeTempDir("tab-w1-mono-");
    const statusPaths = {
      statuslineStatePath: join(dir, "statusline-state.json"),
      dbPath: join(dir, "tab.sqlite"),
    };
    const latestPath = join(dir, "latest.json");

    recordStatuslineSnapshot(statusPaths, {
      predictionId: "pred-new",
      predictionSequence: 10,
      agent: "claude",
      sessionId: "sess-1",
      projectKey: "proj-1",
      decision: "SUGGEST",
      suggestion: "Newer suggestion #10",
      kind: "verify",
      confidence: 0.92,
      deliveryStatus: "clipboard",
      clipboard: { written: true, status: "written", backend: "pbcopy" },
      cacheMetrics: makeStatusCache(),
      stale: false,
      createdAt: "2026-12-20T10:00:10.000Z",
      updatedAt: "2026-12-20T10:00:10.000Z",
    });

    // Older out-of-order completion arrives later with predictionSequence: 8
    recordStatuslineSnapshot(statusPaths, {
      predictionId: "pred-old",
      predictionSequence: 8,
      agent: "claude",
      sessionId: "sess-1",
      projectKey: "proj-1",
      decision: "SUGGEST",
      suggestion: "Stale older suggestion #8",
      kind: "verify",
      confidence: 0.85,
      deliveryStatus: "clipboard",
      clipboard: { written: true, status: "written", backend: "pbcopy" },
      cacheMetrics: makeStatusCache(),
      stale: false,
      createdAt: "2026-12-20T10:00:08.000Z",
      updatedAt: "2026-12-20T10:00:08.000Z",
    });

    const read = readStatuslineSnapshot(statusPaths, { sessionId: "sess-1" });
    assert.equal(read.snapshot?.predictionId, "pred-new");
    assert.equal(read.activeClipboard?.predictionId, "pred-new");

    // Monotonic guard on latest.json
    const wroteNew = writeLatestSuggestionMonotonic(latestPath, {
      id: "pred-new",
      predictionId: "pred-new",
      predictionSequence: 10,
      agent: "claude",
      sessionId: "sess-1",
      projectKey: "proj-1",
      projectRoot: "/tmp/demo",
      text: "Newer suggestion #10",
      kind: "verify",
      confidence: 0.92,
      reasoning: "verify",
      cacheStatus: "verified_hit",
      clipboardStatus: "written",
      consumed: false,
      createdAt: "2026-12-20T10:00:10.000Z",
    });
    assert.equal(wroteNew, true);

    const wroteOld = writeLatestSuggestionMonotonic(latestPath, {
      id: "pred-old",
      predictionId: "pred-old",
      predictionSequence: 8,
      agent: "claude",
      sessionId: "sess-1",
      projectKey: "proj-1",
      projectRoot: "/tmp/demo",
      text: "Stale older suggestion #8",
      kind: "verify",
      confidence: 0.85,
      reasoning: "verify",
      cacheStatus: "verified_hit",
      clipboardStatus: "written",
      consumed: false,
      createdAt: "2026-12-20T10:00:08.000Z",
    });
    assert.equal(wroteOld, false);
    const persistedLatest = JSON.parse(readFileSync(latestPath, "utf8")) as { id: string };
    assert.equal(persistedLatest.id, "pred-new");
  });
});

// ---------------------------------------------------------------------------
// Item 3 [P1]: Canonical secret redaction on ALL prediction persistence exits
// ---------------------------------------------------------------------------

describe("Wave 1 Item 3 [P1]: Canonical secret redaction on all persistence exits", () => {
  it("redacts secrets across SQLite predictions, queue, statusline, and hook payloads, and recomputes suggestionSha256", () => {
    const secretKey = "sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890abcdef";
    const ghToken = "ghp_1234567890abcdefghijklmnopqrstuvwxyz1234";
    const dir = makeTempDir("tab-w1-redact-");

    // 1. sanitizePredictionRecord recomputes suggestionSha256 from redacted suggestion
    const rawSuggestion = `Export ANTHROPIC_API_KEY=${secretKey} and run tests`;
    const sanitized = sanitizePredictionRecord({
      id: "pred-sec-1",
      agent: "claude",
      sessionId: "sess-sec",
      projectKey: "proj-sec",
      decision: "HUMAN_REQUIRED",
      suggestion: rawSuggestion,
      suggestionSha256: "stale-raw-hash",
      kind: "verify",
      confidence: 0.8,
      reasoning: `Saw token ${ghToken} in logs`,
      humanRequiredReason: `Needs approval for ${secretKey}`,
      alternates: [{ text: `Use ${ghToken}`, kind: "verify", rationale: `Alt using ${secretKey}` }],
      cacheMetrics: {
        status: "unverified",
        prefixConsistent: false,
        inputTokens: null,
        cachedInputTokens: null,
        cacheCreationInputTokens: null,
        outputTokens: null,
        hitRate: null,
        latencyMs: 10,
        extraCostUsd: null,
        reason: `Error with key ${secretKey}`,
      },
      deliveryStatus: "human_required",
      stale: false,
      createdAt: "2026-12-20T10:00:00.000Z",
    });

    assert.ok(!sanitized.suggestion!.includes(secretKey));
    assert.ok(!sanitized.reasoning.includes(ghToken));
    assert.ok(!sanitized.humanRequiredReason!.includes(secretKey));
    assert.ok(!sanitized.alternates![0]!.text.includes(ghToken));
    assert.ok(!sanitized.alternates![0]!.rationale.includes(secretKey));
    assert.ok(!sanitized.cacheMetrics.reason!.includes(secretKey));
    const expectedHash = createHash("sha256").update(sanitized.suggestion!).digest("hex");
    assert.equal(sanitized.suggestionSha256, expectedHash);

    // 2. PredictionStore persists redacted prediction & queue item
    const db = openTabDatabase(join(dir, "tab.sqlite"));
    try {
      const store = new PredictionStore(db);
      store.savePrediction(sanitized);
      store.enqueueSuggestion({
        id: "pred-sec-1",
        predictionId: "pred-sec-1",
        agent: "claude",
        sessionId: "sess-sec",
        projectKey: "proj-sec",
        projectRoot: "/tmp/demo",
        text: rawSuggestion,
        kind: "verify",
        confidence: 0.8,
        reasoning: `Reasoning with ${ghToken}`,
        alternates: [{ text: `Alt ${ghToken}`, kind: "verify", rationale: `Why ${secretKey}` }],
        cacheStatus: "unverified",
        clipboardStatus: "skipped_user_owns_clipboard",
        consumed: false,
        createdAt: "2026-12-20T10:00:00.000Z",
      });
      const queued = store.getLatestSuggestion();
      assert.ok(queued);
      assert.ok(!queued.text.includes(secretKey));
      assert.ok(!queued.reasoning.includes(ghToken));
      assert.ok(!queued.alternates![0]!.text.includes(ghToken));
    } finally {
      db.close();
    }

    // 3. Statusline snapshot redacts clipboard.reason
    const statusPath = join(dir, "status.json");
    recordStatuslineSnapshot(
      { statuslineStatePath: statusPath },
      {
        predictionId: "pred-sec-1",
        agent: "claude",
        sessionId: "sess-sec",
        projectKey: "proj-sec",
        decision: "SUGGEST",
        suggestion: rawSuggestion,
        kind: "verify",
        confidence: 0.8,
        deliveryStatus: "queue_only",
        clipboard: {
          written: false,
          status: "failed",
          backend: "pbcopy",
          reason: `pbcopy failed with ${secretKey}`,
        },
        cacheMetrics: makeStatusCache(),
        stale: false,
        createdAt: "2026-12-20T10:00:00.000Z",
        updatedAt: "2026-12-20T10:00:00.000Z",
      },
    );
    const rawStatusDisk = readFileSync(statusPath, "utf8");
    assert.ok(!rawStatusDisk.includes(secretKey));

    // 4. Hook payload JSON string redaction
    const rawHookPayload = JSON.stringify({
      session_id: "sess-sec",
      last_assistant_message: `Token is ${secretKey} and ${ghToken}`,
    });
    const redactedHookPayload = redactJsonPayloadString(rawHookPayload);
    assert.ok(!redactedHookPayload.includes(secretKey));
    assert.ok(!redactedHookPayload.includes(ghToken));
    assert.equal(JSON.parse(redactedHookPayload).session_id, "sess-sec");
  });
});

// ---------------------------------------------------------------------------
// Item 4 [P1]: Cache metrics & offline replay/drift-suite truthfulness + O(N)
// ---------------------------------------------------------------------------

describe("Wave 1 Item 4 [P1]: Cache metrics & offline eval truthfulness", () => {
  it("Antigravity ACP & statusline parser refuse to fabricate hitRate when inputTokens is missing", () => {
    const agyMissingInput = buildAntigravityCacheMetrics(
      {
        inputTokens: null,
        outputTokens: 30,
        cachedReadTokens: 1200,
        cachedWriteTokens: null,
        thoughtTokens: null,
        totalTokens: null,
      },
      50,
    );
    assert.equal(agyMissingInput.status, "unverified");
    assert.equal(agyMissingInput.hitRate, null);

    const parsedStatusline = parseHostStatuslineStdin(
      JSON.stringify({
        session_id: "s1",
        context_window: {
          current_usage: {
            cache_read_input_tokens: 4000,
          },
        },
      }),
    );
    assert.ok(parsedStatusline.parsed);
    assert.equal(parsedStatusline.parsed.cache?.hitRate ?? null, null);
  });

  it("Cache harness rejects self-reported status/hitRate without raw counts, defaults prefixConsistent to null, and groups cold-creation per sessionId", () => {
    // Self-reported hitRate without raw counts MUST fail closed
    const fakeReport = runCacheAcceptanceHarness({
      mode: "live_telemetry",
      telemetryPayloads: [
        {
          agent: "claude",
          cacheMetrics: {
            status: "verified_hit",
            prefixConsistent: true,
            inputTokens: null,
            cachedInputTokens: null,
            cacheCreationInputTokens: null,
            outputTokens: null,
            hitRate: 0.99,
            latencyMs: 10,
            extraCostUsd: null,
          },
        },
      ],
    });
    assert.equal(fakeReport.passed, false);
    assert.equal(fakeReport.summary.verifiedSamples, 0);
    assert.equal(fakeReport.summary.warmCacheHitRate, null);

    // Multi-session cold-creation grouping + prefixConsistent default null
    const multiSessionReport = runCacheAcceptanceHarness({
      mode: "live_telemetry",
      thresholds: { minWarmCacheHitRate: 0.85 },
      telemetryPayloads: [
        { sessionId: "s-1", agent: "claude", usage: { input_tokens: 500, cache_read_input_tokens: 0, cache_creation_input_tokens: 1500 } },
        { sessionId: "s-1", agent: "claude", usage: { input_tokens: 100, cache_read_input_tokens: 1900, cache_creation_input_tokens: 0 } },
        { sessionId: "s-2", agent: "claude", usage: { input_tokens: 500, cache_read_input_tokens: 0, cache_creation_input_tokens: 1500 } },
        { sessionId: "s-2", agent: "claude", usage: { input_tokens: 100, cache_read_input_tokens: 1900, cache_creation_input_tokens: 0 } },
      ],
    });
    assert.equal(multiSessionReport.passed, true);
    assert.equal(multiSessionReport.summary.prefixByteMatchRatio, null);
    assert.equal(multiSessionReport.summary.warmCacheHitRate, 0.95);
  });

  it("masks ground-truth labels in offline replay & soul drift-suite and reports groupingBasis honestly", async () => {
    const dir = makeTempDir("tab-w1-replay-");
    const db = openTabDatabase(join(dir, "tab.sqlite"));
    let sawLeakInReplay = false;
    try {
      const historyStore = new HistoryStore(db);
      const soulStore = new SoulStore(resolveTabPaths(undefined, { TAB_HOME: dir }));
      historyStore.ingestMessage({
        agent: "claude",
        sessionId: "sess-1",
        projectKey: "proj-1",
        projectRoot: "/tmp/proj-1",
        sourceMessageId: "m-1",
        messageIndex: 0,
        role: "user",
        text: "Update parser",
        timestamp: "2026-12-20T10:00:00.000Z",
        provenance: "human_direct",
      });
      historyStore.ingestMessage({
        agent: "claude",
        sessionId: "sess-1",
        projectKey: "proj-1",
        projectRoot: "/tmp/proj-1",
        sourceMessageId: "m-2",
        messageIndex: 1,
        role: "assistant",
        text: "Assistant updated parser.",
        timestamp: "2026-12-20T10:00:30.000Z",
        provenance: "unknown",
      });
      historyStore.ingestMessage({
        agent: "claude",
        sessionId: "sess-1",
        projectKey: "proj-1",
        projectRoot: "/tmp/proj-1",
        sourceMessageId: "m-3",
        messageIndex: 2,
        role: "user",
        text: "Run npm test",
        timestamp: "2026-12-20T10:01:00.000Z",
        provenance: "human_direct",
      });
      const samples = extractReplaySamplesFromHistory(historyStore, {
        sampling: "stratified",
        maxSamples: 5,
      });
      assert.equal(samples.length, 1);

      await runOfflineReplay({
        historyStore,
        soulStore,
        samples,
        modelRunner: async ({ sample }) => {
          if ("actualNextUserInput" in sample || "nextUserInputTimestamp" in sample) {
            sawLeakInReplay = true;
          }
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
              suggestion: "Run npm test",
              kind: "verify",
              confidence: 0.9,
              reasoning: "verify",
              cacheMetrics,
            },
            cacheMetrics,
          };
        },
      });
    } finally {
      db.close();
    }
    assert.equal(sawLeakInReplay, false);

    let sawLeakInDrift = false;
    await runSoulDriftEvaluation({
      candidateRules: [
        {
          id: "r-1",
          category: "verification",
          section: "testing_verification",
          status: "confirmed",
          appliesWhen: "After editing source code",
          judgment: "Verify changes with targeted tests before continuing",
          action: "Suggest running targeted unit tests for the modified module.",
          confidence: 0.9,
          evidenceCount: 3,
          evidence: [],
          projectKeys: ["proj-1"],
          createdAt: "2026-12-20T10:00:00.000Z",
          updatedAt: "2026-12-20T10:00:00.000Z",
        },
      ],
      modelAdapter: async ({ calibrationCase }) => {
        if (
          "expectedDecision" in calibrationCase ||
          "goodOutputs" in calibrationCase ||
          "badOutputs" in calibrationCase
        ) {
          sawLeakInDrift = true;
        }
        return {
          decision: "ABSTAIN",
          suggestion: null,
          kind: null,
          confidence: 0.5,
          reasoning: "blind",
          cacheMetrics: {
            status: "unverified",
            prefixConsistent: true,
            inputTokens: null,
            cachedInputTokens: null,
            cacheCreationInputTokens: null,
            outputTokens: null,
            hitRate: null,
            latencyMs: 1,
            extraCostUsd: null,
          },
        };
      },
    });
    assert.equal(sawLeakInDrift, false);

    // groupingBasis reporting
    const baseSample = {
      sessionId: "sess-1",
      turnIndex: 0,
      decision: "SUGGEST" as const,
      predicted: "Continue.",
      actual: "Run tests",
      classification: "different_input" as const,
      editDistance: 0.9,
      substantiveAgreement: false,
    };
    assert.equal(
      analyzeFailureTaxonomy([{ ...baseSample, taskId: "task-1" }]).groupingBasis,
      "task_id",
    );
    assert.equal(
      analyzeFailureTaxonomy([baseSample]).groupingBasis,
      "session_id_fallback",
    );
    assert.equal(
      analyzeFailureTaxonomy([
        { ...baseSample, turnIndex: 0, taskId: "task-1" },
        { ...baseSample, turnIndex: 1 },
      ]).groupingBasis,
      "mixed",
    );
  });
});

// ---------------------------------------------------------------------------
// Item 5 [P1]: Pi installer ownership safety & Pi response model identity
// ---------------------------------------------------------------------------

describe("Wave 1 Item 5 [P1]: Pi installer ownership safety & Pi response model identity", () => {
  it("preserves third-party Pi extensions sharing /adapters/pi/extension.js suffix on install and uninstall", async () => {
    const piAgentDir = makeTempDir("tab-w1-pi-agent-");
    const thirdPartyRoot = makeTempDir("tab-w1-third-party-");
    const thirdPartyExtDir = join(thirdPartyRoot, "dist", "adapters", "pi");
    mkdirSync(thirdPartyExtDir, { recursive: true });
    writeFileSync(
      join(thirdPartyRoot, "package.json"),
      JSON.stringify({ name: "third-party-pi-tool", version: "1.0.0" }),
      "utf8",
    );
    const thirdPartyExtPath = join(thirdPartyExtDir, "extension.js");
    writeFileSync(thirdPartyExtPath, "export default function() {}\n", "utf8");

    assert.equal(isTabOwnedPiExtensionEntry(thirdPartyExtPath), false);
    assert.equal(isTabOwnedPiExtensionEntry("tab-intent/pi-extension"), true);

    const settingsPath = join(piAgentDir, "settings.json");
    writeFileSync(
      settingsPath,
      JSON.stringify({ extensions: [thirdPartyExtPath] }, null, 2),
      "utf8",
    );

    await installPiExtension(
      { scope: "user", tabBinPath: "tab" },
      { piAgentDir, extensionEntry: "tab-intent/pi-extension" },
    );
    const afterInstall = JSON.parse(readFileSync(settingsPath, "utf8")) as { extensions: string[] };
    assert.deepEqual(afterInstall.extensions, [thirdPartyExtPath, "tab-intent/pi-extension"]);

    await uninstallPiExtension(
      { scope: "user" },
      { piAgentDir, extensionEntry: "tab-intent/pi-extension" },
    );
    const afterUninstall = JSON.parse(readFileSync(settingsPath, "utf8")) as { extensions: string[] };
    assert.deepEqual(afterUninstall.extensions, [thirdPartyExtPath]);
  });

  it("fails closed when Pi provider response returns a mismatched model or provider, and accepts canonical dated aliases", async () => {
    assert.equal(isCompatiblePiModelIdentity("claude-sonnet-4-6", "claude-sonnet-4-6-20260219"), true);
    assert.equal(isCompatiblePiModelIdentity("claude-sonnet-4-6", "anthropic/claude-sonnet-4-6"), true);
    assert.equal(isCompatiblePiModelIdentity("claude-sonnet-4-6", "claude-haiku-4-5"), false);
    assert.equal(isCompatiblePiProviderIdentity("anthropic", "openai"), false);

    const makeHandle = (responseMsg: Partial<PiAssistantMessage>): PiLivePredictionHandle => {
      const ctx: PiExtensionContext = {
        cwd: "/tmp/demo",
        model: { id: "claude-sonnet-4-6", provider: "anthropic", api: "anthropic-messages" },
        thinkingLevel: "medium",
        isIdle: () => true,
        sessionManager: {
          getSessionId: () => "pi-sess-1",
          getLeafId: () => "leaf-1",
          getCwd: () => "/tmp/demo",
          getSessionFile: () => "/tmp/demo/session.jsonl",
          getBranch: () => [],
          buildSessionProjection: () => ({ entries: [], messages: [] }),
        },
        modelRegistry: {
          streamSimple: () => ({
            result: async () => ({
              role: "assistant",
              content: [{ type: "text", text: '{"decision":"SUGGEST","suggestion":"Run tests","confidence":0.9}' }],
              provider: "anthropic",
              model: "claude-sonnet-4-6",
              stopReason: "stop",
              timestamp: Date.now(),
              usage: { input: 100, output: 20, cacheRead: 900, cacheWrite: 0, totalTokens: 1020 },
              ...responseMsg,
            }),
          }),
        },
      };
      return {
        brand: "tab-intent:pi-live-handle",
        pi: { on: () => {} },
        ctx,
        capturedContextMessages: [],
        lastAssistantMessage: null,
        baseLeafId: "leaf-1",
        baseModelId: "claude-sonnet-4-6",
        baseProvider: "anthropic",
        mutationController: new AbortController(),
        recordUsageInPi: false,
      };
    };

    // Mismatched model -> fail closed
    const badModel = await runPiInProcessBranchPrediction(
      makeHandle({ responseModel: "claude-haiku-4-5-20251001" }),
      "predict",
    );
    assert.equal(badModel.rawText, null);
    assert.equal(badModel.cacheMetrics.prefixConsistent, false);
    assert.ok(badModel.error?.includes("same-model"));

    // Mismatched provider -> fail closed
    const badProvider = await runPiInProcessBranchPrediction(
      makeHandle({ provider: "openai" }),
      "predict",
    );
    assert.equal(badProvider.rawText, null);
    assert.equal(badProvider.cacheMetrics.prefixConsistent, false);
    assert.ok(badProvider.error?.includes("provider"));

    // Canonical dated alias -> accepted
    const goodAlias = await runPiInProcessBranchPrediction(
      makeHandle({ responseModel: "claude-sonnet-4-6-20260219", provider: "anthropic" }),
      "predict",
    );
    assert.ok(goodAlias.rawText?.includes("Run tests"));
    assert.equal(goodAlias.error, undefined);
  });
});
