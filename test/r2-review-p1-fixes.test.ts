import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, rmSync, symlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";

import {
  AdapterRegistry,
  HistoryStore,
  PredictionStore,
  TabOrchestrator,
  UNATTRIBUTED_PROJECT_KEY,
  buildStatuslineReport,
  createDefaultConfig,
  deriveProjectIdentity,
  openTabDatabase,
  parseAntigravityTranscript,
  parseClaudeTranscript,
  parseCodexTranscript,
  parsePiTranscript,
  resolveStatuslineViewModel,
  resolveTabPaths,
  type AgentAdapter,
  type AgentId,
  type BranchPredictionResponse,
  type StatuslinePredictionSnapshot,
} from "../src/index.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initGitRepo(prefix: string): string {
  const dir = makeTempDir(prefix);
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "r2@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "R2 Test"], { cwd: dir });
  writeFileSync(join(dir, "index.ts"), "export const v = 1;\n", "utf8");
  execFileSync("git", ["add", "index.ts"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
  return dir;
}

function makeMockAdapter(
  id: AgentId,
  parseTranscript: AgentAdapter["parseTranscript"],
): AgentAdapter {
  return {
    id,
    capabilities: {
      agent: id,
      displayName: `Mock ${id}`,
      supportsNativeFork: true,
      supportsStandaloneBranchPrediction: true,
      supportsToolBlockingWithPrefixIntact: true,
      exposesCacheTokenMetrics: true,
      supportsStopHook: true,
      supportsAsyncStopHook: false,
      supportsV2ContinuationInject: true,
      knownCaveats: [],
    },
    async detect() {
      return {
        agent: id,
        installed: true,
        hookFiles: [],
        binaryFound: true,
        binaryPath: `/usr/bin/${id}`,
        version: "2.1.0",
      };
    },
    async doctor() {
      const installStatus = await this.detect();
      return {
        agent: id,
        capabilities: this.capabilities,
        installStatus,
        checks: [],
        overall: "ready",
      };
    },
    async planInstall() {
      return { agent: id, changes: [] };
    },
    async install() {
      return { agent: id, changes: [] };
    },
    async planUninstall() {
      return { agent: id, changes: [] };
    },
    async uninstall() {
      return { agent: id, changes: [] };
    },
    parseStopEvent() {
      return null;
    },
    parseTranscript,
    async snapshotSessionFingerprint() {
      return "fp-r2";
    },
    async runBranchPrediction(): Promise<BranchPredictionResponse> {
      return {
        rawText: JSON.stringify({
          decision: "SUGGEST",
          suggestion: "Run incremental integration tests",
          kind: "verify",
          confidence: 0.9,
          reasoning: "verify changes",
        }),
        toolCallBlocked: false,
        stale: false,
        model: "claude-sonnet-4-5",
        provider: "anthropic",
        cacheMetrics: {
          status: "verified_hit",
          prefixConsistent: true,
          inputTokens: 100,
          cachedInputTokens: 900,
          cacheCreationInputTokens: 0,
          outputTokens: 30,
          hitRate: 0.9,
          latencyMs: 50,
          extraCostUsd: 0.001,
        },
      };
    },
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("R2 P1-1: Incremental byte-offset reads & Antigravity history.jsonl preserve project attribution", () => {
  it("preserves line-0 header cwd across incremental (fromByteOffset > 0) Pi, Codex, and Claude parses, remains searchable, and matches generated_digests", async () => {
    const repoDir = initGitRepo("tab-r2-inc-repo-");
    const expectedProject = deriveProjectIdentity(repoDir);

    const cases: Array<{
      agent: "pi" | "codex" | "claude";
      parser: AgentAdapter["parseTranscript"];
      initialLines: string[];
      deltaLines: string[];
      adoptedText: string;
      searchableToken: string;
    }> = [
      {
        agent: "pi",
        parser: (p, opts) => parsePiTranscript(p, opts),
        initialLines: [
          JSON.stringify({ type: "session", id: "pi-sess-inc", cwd: repoDir }),
          JSON.stringify({
            type: "message",
            id: "u1",
            parentId: null,
            timestamp: "2026-12-31T10:00:00.000Z",
            message: { role: "user", content: [{ type: "text", text: "Initial pi setup task" }] },
          }),
          JSON.stringify({
            type: "message",
            id: "a1",
            parentId: "u1",
            timestamp: "2026-12-31T10:00:05.000Z",
            message: {
              role: "assistant",
              model: "claude-sonnet-4-5",
              provider: "anthropic",
              stopReason: "stop",
              content: [{ type: "text", text: "Pi setup complete." }],
            },
          }),
        ],
        deltaLines: [
          JSON.stringify({
            type: "message",
            id: "u2",
            parentId: "a1",
            timestamp: "2026-12-31T10:01:00.000Z",
            message: {
              role: "user",
              content: [{ type: "text", text: "Check quantum_pi_delta_token in parser" }],
            },
          }),
          JSON.stringify({
            type: "message",
            id: "a2",
            parentId: "u2",
            timestamp: "2026-12-31T10:01:05.000Z",
            message: {
              role: "assistant",
              model: "claude-sonnet-4-5",
              provider: "anthropic",
              stopReason: "stop",
              content: [{ type: "text", text: "Checked quantum_pi_delta_token." }],
            },
          }),
          JSON.stringify({
            type: "message",
            id: "u3",
            parentId: "a2",
            timestamp: "2026-12-31T10:02:00.000Z",
            message: {
              role: "user",
              content: [{ type: "text", text: "Run incremental integration tests" }],
            },
          }),
        ],
        adoptedText: "Run incremental integration tests",
        searchableToken: "quantum_pi_delta_token",
      },
      {
        agent: "codex",
        parser: (p, opts) => parseCodexTranscript(p, opts),
        initialLines: [
          JSON.stringify({
            type: "session_meta",
            payload: { id: "codex-sess-inc", cwd: repoDir },
          }),
          JSON.stringify({
            type: "event_msg",
            timestamp: "2026-12-31T10:00:00.000Z",
            ordinal: 1,
            payload: { type: "user_message", message: "Initial codex rollout task" },
          }),
          JSON.stringify({
            type: "event_msg",
            timestamp: "2026-12-31T10:00:05.000Z",
            ordinal: 2,
            payload: { type: "agent_message", phase: "final_answer", message: "Codex done." },
          }),
        ],
        deltaLines: [
          JSON.stringify({
            type: "event_msg",
            timestamp: "2026-12-31T10:01:00.000Z",
            ordinal: 3,
            payload: { type: "user_message", message: "Inspect quantum_codex_delta_token now" },
          }),
          JSON.stringify({
            type: "event_msg",
            timestamp: "2026-12-31T10:01:05.000Z",
            ordinal: 4,
            payload: { type: "agent_message", phase: "final_answer", message: "Inspected." },
          }),
          JSON.stringify({
            type: "event_msg",
            timestamp: "2026-12-31T10:02:00.000Z",
            ordinal: 5,
            payload: { type: "user_message", message: "Run incremental integration tests" },
          }),
        ],
        adoptedText: "Run incremental integration tests",
        searchableToken: "quantum_codex_delta_token",
      },
      {
        agent: "claude",
        parser: (p, opts) => parseClaudeTranscript(p, opts),
        initialLines: [
          JSON.stringify({
            type: "user",
            uuid: "cl-u1",
            sessionId: "claude-sess-inc",
            cwd: repoDir,
            timestamp: "2026-12-31T10:00:00.000Z",
            message: { role: "user", content: "Initial claude task" },
          }),
          JSON.stringify({
            type: "assistant",
            uuid: "cl-a1",
            sessionId: "claude-sess-inc",
            cwd: repoDir,
            timestamp: "2026-12-31T10:00:05.000Z",
            message: {
              id: "msg-1",
              model: "claude-sonnet-4-5",
              content: [{ type: "text", text: "Claude initial reply." }],
            },
          }),
        ],
        deltaLines: [
          // Delta lines intentionally omit per-line `cwd` to test inheritedCwd propagation
          JSON.stringify({
            type: "user",
            uuid: "cl-u2",
            sessionId: "claude-sess-inc",
            timestamp: "2026-12-31T10:01:00.000Z",
            message: { role: "user", content: "Verify quantum_claude_delta_token behavior" },
          }),
          JSON.stringify({
            type: "assistant",
            uuid: "cl-a2",
            sessionId: "claude-sess-inc",
            timestamp: "2026-12-31T10:01:05.000Z",
            message: {
              id: "msg-2",
              model: "claude-sonnet-4-5",
              content: [{ type: "text", text: "Verified." }],
            },
          }),
          JSON.stringify({
            type: "user",
            uuid: "cl-u3",
            sessionId: "claude-sess-inc",
            timestamp: "2026-12-31T10:02:00.000Z",
            message: { role: "user", content: "Run incremental integration tests" },
          }),
        ],
        adoptedText: "Run incremental integration tests",
        searchableToken: "quantum_claude_delta_token",
      },
    ];

    for (const tc of cases) {
      const tabHome = makeTempDir(`tab-r2-home-${tc.agent}-`);
      const paths = resolveTabPaths(tabHome);
      const db = openTabDatabase(paths.dbPath);
      const transcriptPath = join(tabHome, `${tc.agent}-session.jsonl`);
      writeFileSync(transcriptPath, `${tc.initialLines.join("\n")}\n`, "utf8");

      try {
        const registry = new AdapterRegistry();
        const seenOpts: Array<{ fromByteOffset?: number; inheritedCwd?: string }> = [];
        registry.register(
          makeMockAdapter(tc.agent, async (p, opts) => {
            seenOpts.push({
              fromByteOffset: opts?.fromByteOffset,
              inheritedCwd: opts?.inheritedCwd,
            });
            return tc.parser(p, opts);
          }),
        );

        const config = createDefaultConfig();
        config.clipboard.mode = "off";
        const orchestrator = new TabOrchestrator({
          db,
          paths,
          config,
          registry,
          now: () => new Date("2026-12-31T10:00:10.000Z"),
        });

        const sessionId = `${tc.agent}-sess-inc`;

        // Turn 1: full parse from byte 0, persists cursor.cwd
        await orchestrator.handleStopEvent({
          agent: tc.agent,
          sessionId,
          cwd: repoDir,
          transcriptPath,
          stopHookActive: false,
          isSubagent: false,
          hasBackgroundWork: false,
          receivedAt: "2026-12-31T10:00:10.000Z",
        });

        const history = new HistoryStore(db);
        const cursorAfterTurn1 = history.getTranscriptCursor(tc.agent, sessionId);
        assert.ok(cursorAfterTurn1, `${tc.agent}: cursor must exist after turn 1`);
        assert.equal(
          cursorAfterTurn1.cwd,
          expectedProject.cwd,
          `${tc.agent}: cursor must persist canonical header cwd`,
        );
        assert.ok(cursorAfterTurn1.byteOffset > 0);

        // Append turn 2+ lines (without header / without per-line cwd)
        appendFileSync(transcriptPath, `${tc.deltaLines.join("\n")}\n`, "utf8");

        // Turn 2: incremental parse (`fromByteOffset > 0`, `inheritedCwd === repoDir`)
        await orchestrator.handleStopEvent({
          agent: tc.agent,
          sessionId,
          cwd: repoDir,
          transcriptPath,
          stopHookActive: false,
          isSubagent: false,
          hasBackgroundWork: false,
          receivedAt: "2026-12-31T10:02:10.000Z",
        });

        assert.equal(seenOpts.length, 2, `${tc.agent}: expected 2 parseTranscript calls`);
        assert.ok(
          (seenOpts[1]?.fromByteOffset ?? 0) > 0,
          `${tc.agent}: second parse must use fromByteOffset > 0`,
        );
        assert.equal(
          seenOpts[1]?.inheritedCwd,
          expectedProject.cwd,
          `${tc.agent}: second parse must receive canonical inheritedCwd from cursor`,
        );

        // Verify delta turns were NOT misattributed to __unattributed__
        const storedMsgs = history.listSessionMessages(tc.agent, sessionId, { limit: 20 });
        const deltaSearchMsg = storedMsgs.find((m) => m.text.includes(tc.searchableToken));
        assert.ok(deltaSearchMsg, `${tc.agent}: delta message should be stored`);
        assert.equal(
          deltaSearchMsg.projectKey,
          expectedProject.projectKey,
          `${tc.agent}: delta message must retain real projectKey`,
        );
        assert.notEqual(deltaSearchMsg.projectKey, UNATTRIBUTED_PROJECT_KEY);

        // Verify searchable via searchProjectHistory(session.projectKey)
        const searchHits = history.searchProjectHistory(expectedProject.projectKey, tc.searchableToken, {
          role: "user",
        });
        assert.equal(
          searchHits.length,
          1,
          `${tc.agent}: incremental delta turn must be searchable under real projectKey`,
        );

        // Verify adopted suggestion matched scoped generated_digests (not misattributed to __unattributed__)
        const adoptedMsg = storedMsgs.find((m) => m.text === tc.adoptedText);
        assert.ok(adoptedMsg, `${tc.agent}: adopted message should be stored`);
        assert.equal(adoptedMsg.projectKey, expectedProject.projectKey);
        assert.equal(
          adoptedMsg.provenance,
          "human_adopted_suggestion",
          `${tc.agent}: adopted suggestion on incremental turn must match generated_digests paste firewall`,
        );
        assert.equal(adoptedMsg.learningEligible, false);
      } finally {
        db.close();
      }
    }
  });

  it("backfills projectKey/projectRoot and clears projectUnattributed when Antigravity history.jsonl resolves workspace", async () => {
    const repoDir = initGitRepo("tab-r2-agy-repo-");
    const expectedProject = deriveProjectIdentity(repoDir);
    const agyDataDir = makeTempDir("tab-r2-agy-data-");
    const convId = "conv-r2-history-fallback";
    const logsDir = join(agyDataDir, "brain", convId, ".system_generated", "logs");
    mkdirSync(logsDir, { recursive: true });

    const transcriptPath = join(logsDir, "transcript.jsonl");
    writeFileSync(
      transcriptPath,
      [
        JSON.stringify({
          type: "USER_INPUT",
          step_index: 1,
          created_at: "2026-12-31T10:00:00.000Z",
          content: "Refactor antigravity_history_token module",
        }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          step_index: 2,
          created_at: "2026-12-31T10:00:05.000Z",
          model: "gemini-2.5-pro",
          content: "Refactored antigravity_history_token module.",
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    writeFileSync(
      join(agyDataDir, "history.jsonl"),
      JSON.stringify({
        conversationId: convId,
        workspace: repoDir,
        display: "Refactor antigravity_history_token module",
        timestamp: Date.parse("2026-12-31T10:00:00.000Z"),
      }) + "\n",
      "utf8",
    );

    const parsed = await parseAntigravityTranscript(transcriptPath, { dataDir: agyDataDir });
    assert.equal(parsed.cwd, expectedProject.cwd);
    assert.equal(parsed.turns.length, 2);
    for (const turn of parsed.turns) {
      assert.equal(turn.projectUnattributed, undefined, "projectUnattributed must be cleared");
      assert.equal(turn.projectKey, expectedProject.projectKey);
      assert.equal(turn.projectRoot, expectedProject.projectRoot);
    }
    assert.equal(parsed.initialGoal?.projectUnattributed, undefined);
    assert.equal(parsed.initialGoal?.projectKey, expectedProject.projectKey);
  });

  it("canonicalizes top-level result.cwd across Antigravity (history & inline), Claude, Codex, and Pi when transcript records a symlink/junction path", async () => {
    const repoDir = initGitRepo("tab-r2-symlink-repo-");
    const expectedProject = deriveProjectIdentity(repoDir);
    const aliasParent = makeTempDir("tab-r2-symlink-alias-");
    const aliasDir = join(aliasParent, "repo-link");
    symlinkSync(repoDir, aliasDir, process.platform === "win32" ? "junction" : "dir");

    // Falsifiability guard: raw aliasDir differs from canonical expectedProject.cwd on every OS (including Linux).
    assert.notEqual(resolve(aliasDir), expectedProject.cwd);

    const fixtureRoot = makeTempDir("tab-r2-symlink-fixtures-");

    // 1. Antigravity (history.jsonl fallback)
    const agyDataDir = join(fixtureRoot, "agy-data");
    const convHistory = "conv-r2-symlink-history";
    const agyHistoryLogs = join(agyDataDir, "brain", convHistory, ".system_generated", "logs");
    mkdirSync(agyHistoryLogs, { recursive: true });
    const agyHistoryTranscript = join(agyHistoryLogs, "transcript.jsonl");
    writeFileSync(
      agyHistoryTranscript,
      JSON.stringify({
        type: "USER_INPUT",
        step_index: 1,
        created_at: "2026-12-31T10:00:00.000Z",
        content: "Check symlink canonicalization via history.jsonl",
      }) + "\n",
      "utf8",
    );
    writeFileSync(
      join(agyDataDir, "history.jsonl"),
      JSON.stringify({
        conversationId: convHistory,
        workspace: aliasDir,
        display: "Check symlink canonicalization via history.jsonl",
        timestamp: Date.parse("2026-12-31T10:00:00.000Z"),
      }) + "\n",
      "utf8",
    );
    const parsedAgyHistory = await parseAntigravityTranscript(agyHistoryTranscript, {
      dataDir: agyDataDir,
    });
    assert.equal(parsedAgyHistory.cwd, expectedProject.cwd);
    assert.equal(parsedAgyHistory.turns[0]?.cwd, expectedProject.cwd);
    assert.equal(parsedAgyHistory.turns[0]?.projectKey, expectedProject.projectKey);

    // 2. Antigravity (inline record cwd)
    const convInline = "conv-r2-symlink-inline";
    const agyInlineLogs = join(agyDataDir, "brain", convInline, ".system_generated", "logs");
    mkdirSync(agyInlineLogs, { recursive: true });
    const agyInlineTranscript = join(agyInlineLogs, "transcript.jsonl");
    writeFileSync(
      agyInlineTranscript,
      JSON.stringify({
        type: "USER_INPUT",
        step_index: 1,
        cwd: aliasDir,
        created_at: "2026-12-31T10:00:00.000Z",
        content: "Check symlink canonicalization via inline record",
      }) + "\n",
      "utf8",
    );
    const parsedAgyInline = await parseAntigravityTranscript(agyInlineTranscript, {
      dataDir: agyDataDir,
    });
    assert.equal(parsedAgyInline.cwd, expectedProject.cwd);
    assert.equal(parsedAgyInline.turns[0]?.cwd, expectedProject.cwd);

    // 3. Claude
    const claudeTranscript = join(fixtureRoot, "claude-symlink.jsonl");
    writeFileSync(
      claudeTranscript,
      JSON.stringify({
        type: "user",
        uuid: "u-symlink-1",
        sessionId: "claude-symlink",
        cwd: aliasDir,
        timestamp: "2026-12-31T10:00:00.000Z",
        message: { role: "user", content: "Check Claude symlink canonicalization" },
      }) + "\n",
      "utf8",
    );
    const parsedClaude = await parseClaudeTranscript(claudeTranscript);
    assert.equal(parsedClaude.cwd, expectedProject.cwd);
    assert.equal(parsedClaude.turns[0]?.cwd, expectedProject.cwd);

    // 4. Codex
    const codexTranscript = join(fixtureRoot, "rollout-2026-12-31T10-00-00-codex-symlink.jsonl");
    writeFileSync(
      codexTranscript,
      [
        JSON.stringify({
          type: "session_meta",
          payload: { id: "codex-symlink", cwd: aliasDir },
        }),
        JSON.stringify({
          type: "event_msg",
          timestamp: "2026-12-31T10:00:01.000Z",
          payload: { type: "user_message", message: "Check Codex symlink canonicalization" },
        }),
      ].join("\n") + "\n",
      "utf8",
    );
    const parsedCodex = await parseCodexTranscript(codexTranscript);
    assert.equal(parsedCodex.cwd, expectedProject.cwd);
    assert.equal(parsedCodex.turns[0]?.cwd, expectedProject.cwd);

    // 5. Pi
    const piTranscript = join(fixtureRoot, "2026-12-31_pi-symlink.jsonl");
    writeFileSync(
      piTranscript,
      [
        JSON.stringify({
          type: "session",
          id: "pi-symlink",
          cwd: aliasDir,
        }),
        JSON.stringify({
          type: "message",
          id: "u1",
          parentId: null,
          timestamp: "2026-12-31T10:00:01.000Z",
          message: {
            role: "user",
            content: [{ type: "text", text: "Check Pi symlink canonicalization" }],
          },
        }),
      ].join("\n") + "\n",
      "utf8",
    );
    const parsedPi = await parsePiTranscript(piTranscript);
    assert.equal(parsedPi.cwd, expectedProject.cwd);
    assert.equal(parsedPi.turns[0]?.cwd, expectedProject.cwd);
  });

  it("keeps turns fail-closed as projectUnattributed: true when no header cwd, no per-record cwd, and no history.jsonl match exist", async () => {
    const tmp = makeTempDir("tab-r2-unattr-");
    const agyDataDir = join(tmp, "agy-data");
    const convId = "conv-r2-no-cwd";
    const logsDir = join(agyDataDir, "brain", convId, ".system_generated", "logs");
    mkdirSync(logsDir, { recursive: true });

    const agyTranscript = join(logsDir, "transcript.jsonl");
    writeFileSync(
      agyTranscript,
      JSON.stringify({
        type: "USER_INPUT",
        step_index: 1,
        created_at: "2026-12-31T10:00:00.000Z",
        content: "Mystery unattributed turn",
      }) + "\n",
      "utf8",
    );

    const agyParsed = await parseAntigravityTranscript(agyTranscript, {
      dataDir: agyDataDir,
      env: { HOME: tmp },
    });
    assert.equal(agyParsed.cwd, undefined);
    assert.equal(agyParsed.turns.length, 1);
    assert.equal(agyParsed.turns[0]?.projectUnattributed, true);
    assert.equal(agyParsed.turns[0]?.projectKey, undefined);

    // Also verify Pi transcript without header cwd does NOT inherit session.cwd on incremental reads
    const piPath = join(tmp, "pi-no-cwd.jsonl");
    writeFileSync(
      piPath,
      JSON.stringify({
        type: "message",
        id: "u1",
        parentId: null,
        timestamp: "2026-12-31T10:00:00.000Z",
        message: { role: "user", content: [{ type: "text", text: "Unattributed pi turn 1" }] },
      }) + "\n",
      "utf8",
    );

    const tabHome = makeTempDir("tab-r2-unattr-home-");
    const paths = resolveTabPaths(tabHome);
    const db = openTabDatabase(paths.dbPath);
    const fakeRepo = initGitRepo("tab-r2-unattr-repo-");
    try {
      const registry = new AdapterRegistry();
      registry.register(makeMockAdapter("pi", (p, opts) => parsePiTranscript(p, opts)));
      const config = createDefaultConfig();
      config.clipboard.mode = "off";
      const orchestrator = new TabOrchestrator({ db, paths, config, registry });

      await orchestrator.handleStopEvent({
        agent: "pi",
        sessionId: "pi-no-cwd",
        cwd: fakeRepo,
        transcriptPath: piPath,
        stopHookActive: false,
        isSubagent: false,
        hasBackgroundWork: false,
        receivedAt: "2026-12-31T10:00:10.000Z",
      });

      const history = new HistoryStore(db);
      const cursor = history.getTranscriptCursor("pi", "pi-no-cwd");
      assert.equal(cursor?.cwd, null, "cursor.cwd must remain null when transcript has no cwd");

      appendFileSync(
        piPath,
        JSON.stringify({
          type: "message",
          id: "u2",
          parentId: "u1",
          timestamp: "2026-12-31T10:01:00.000Z",
          message: { role: "user", content: [{ type: "text", text: "Unattributed pi turn 2" }] },
        }) + "\n",
        "utf8",
      );

      await orchestrator.handleStopEvent({
        agent: "pi",
        sessionId: "pi-no-cwd",
        cwd: fakeRepo,
        transcriptPath: piPath,
        stopHookActive: false,
        isSubagent: false,
        hasBackgroundWork: false,
        receivedAt: "2026-12-31T10:01:10.000Z",
      });

      const stored = history.listSessionMessages("pi", "pi-no-cwd", { limit: 10 });
      const turn2 = stored.find((m) => m.text === "Unattributed pi turn 2");
      assert.ok(turn2);
      assert.equal(
        turn2.projectKey,
        UNATTRIBUTED_PROJECT_KEY,
        "transcript without header/record cwd must stay fail-closed as __unattributed__",
      );
    } finally {
      db.close();
    }
  });
});

describe("R2 P1-2: Statusline sqlite_readonly fallback fails closed without live clipboard ownership", () => {
  it("returns clipboardReady: false (state: queued) when statusline.json is absent or corrupt and falling back to tab.db", () => {
    const tabHome = makeTempDir("tab-r2-sl-home-");
    const repoDir = makeTempDir("tab-r2-sl-repo-");
    const env = { ...process.env, TAB_HOME: tabHome };
    const paths = resolveTabPaths(undefined, env);
    const projectKey = deriveProjectIdentity(repoDir).projectKey;
    const nowIso = new Date().toISOString();

    const db = openTabDatabase(paths.dbPath);
    try {
      const store = new PredictionStore(db);
      store.savePrediction({
        id: "sql-clip-pred-1",
        agent: "claude",
        sessionId: "sess-sql-clip",
        projectKey,
        decision: "SUGGEST",
        suggestion: "Run npm test",
        suggestionSha256: "deadbeef",
        kind: "verify",
        confidence: 0.91,
        reasoning: "verify tests",
        model: "claude-sonnet-4-5",
        cacheMetrics: {
          status: "verified_hit",
          prefixConsistent: true,
          inputTokens: 100,
          cachedInputTokens: 900,
          cacheCreationInputTokens: 0,
          outputTokens: 20,
          hitRate: 0.9,
          latencyMs: 120,
          extraCostUsd: null,
        },
        stale: false,
        deliveryStatus: "clipboard",
        createdAt: nowIso,
      });
    } finally {
      db.close();
    }

    // Case 1: statusline.json absent
    rmSync(paths.statuslineStatePath, { force: true });
    const absentReport = buildStatuslineReport({
      sessionId: "sess-sql-clip",
      paths,
      env,
      platform: "darwin",
    });
    assert.equal(absentReport.snapshotSource, "sqlite_readonly");
    assert.equal(absentReport.viewModel.clipboardReady, false);
    assert.equal(absentReport.viewModel.state, "queued");
    assert.equal(absentReport.viewModel.pasteHint, null);
    assert.ok(!absentReport.text.includes("to paste"), `must not claim pasteable: ${absentReport.text}`);

    // Case 2: statusline.json corrupt
    mkdirSync(dirname(paths.statuslineStatePath), { recursive: true });
    writeFileSync(paths.statuslineStatePath, "{not valid json", "utf8");
    const corruptReport = buildStatuslineReport({
      sessionId: "sess-sql-clip",
      paths,
      env,
      platform: "linux",
    });
    assert.equal(corruptReport.snapshotSource, "sqlite_readonly");
    assert.equal(corruptReport.viewModel.clipboardReady, false);
    assert.equal(corruptReport.viewModel.state, "queued");
    assert.equal(corruptReport.viewModel.pasteHint, null);
    assert.ok(!corruptReport.text.includes("to paste"), `must not claim pasteable: ${corruptReport.text}`);
  });

  it("resolveStatuslineViewModel fails closed when activeClipboard or clipboardOwnershipLive is omitted", () => {
    const snap: StatuslinePredictionSnapshot = {
      predictionId: "pred-unverified",
      agent: "claude",
      sessionId: "sess-1",
      projectKey: "proj-1",
      decision: "SUGGEST",
      deliveryStatus: "clipboard",
      suggestion: "Run npm test",
      kind: "verify",
      confidence: 0.9,
      model: "claude-sonnet-4-5",
      cacheMetrics: {
        status: "verified_hit",
        hitRate: 0.85,
        inputTokens: 150,
        cachedInputTokens: 850,
        cacheCreationInputTokens: 0,
        outputTokens: 20,
        latencyMs: 100,
        prefixConsistent: true,
      },
      clipboard: {
        written: true,
        status: "written",
        managerStatus: "written",
        backend: "pbcopy",
        writtenAt: "2026-12-31T12:00:00.000Z",
      },
      stale: false,
      createdAt: "2026-12-31T12:00:00.000Z",
      updatedAt: "2026-12-31T12:00:00.000Z",
    };

    const vmOmitted = resolveStatuslineViewModel({
      host: null,
      snapshot: snap,
      platform: "darwin",
      nowMs: Date.parse("2026-12-31T12:01:00.000Z"),
    });
    assert.equal(vmOmitted.clipboardReady, false);
    assert.equal(vmOmitted.state, "queued");

    const vmVerified = resolveStatuslineViewModel({
      host: null,
      snapshot: snap,
      activeClipboard: {
        predictionId: snap.predictionId,
        sessionId: snap.sessionId,
        backend: "pbcopy",
        writtenAt: snap.createdAt,
      },
      clipboardOwnershipLive: true,
      platform: "darwin",
      nowMs: Date.parse("2026-12-31T12:01:00.000Z"),
    });
    assert.equal(vmVerified.clipboardReady, true);
    assert.equal(vmVerified.state, "clipboard_ready");
  });
});
