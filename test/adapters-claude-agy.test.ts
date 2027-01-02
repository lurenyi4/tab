/**
 * Unit & integration tests for Claude Code and Antigravity CLI native adapters.
 *
 * Uses temporary directories and mock subprocesses only — never touches real
 * `~/.claude`, `~/.gemini`, or `~/.tab` state.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import {
  ClaudeAdapter,
  buildClaudeForkArgs,
  buildClaudeHookCommand,
  discoverClaudeTranscripts,
  evaluateClaudePreToolGuard,
  getClaudeConfigDir,
  parseClaudeHeadlessJsonOutput,
  parseClaudeTranscriptContent,
  resolveClaudeSettingsPath,
} from "../src/adapters/claude/index.ts";
import {
  AntigravityAdapter,
  ANTIGRAVITY_HOOK_KEY,
  buildAntigravityHookCommand,
  discoverAntigravityTranscripts,
  evaluateAntigravityPreToolGuard,
  getAntigravityCliDataDir,
  getGeminiConfigDir,
  parseAntigravityHistoryJsonl,
  parseAntigravityTranscript,
  parseAntigravityTranscriptContent,
  resolveAntigravityHooksPath,
  runAgyAcpForkPrediction,
} from "../src/adapters/antigravity/index.ts";
import { createDefaultAdapterRegistry } from "../src/adapters/registry.ts";
import { createDefaultConfig } from "../src/core/index.ts";
import {
  TAB_PREDICT_BRANCH_ENV,
  TAB_PREDICT_BRANCH_VALUE,
  type BranchPredictionRequest,
} from "../src/adapters/types.ts";
import type { SessionRef } from "../src/core/types.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** Mirror path.resolve() anchoring for POSIX-style test fixtures on Windows. */
function winAnchored(p: string): string {
  return process.platform === "win32" ? resolve(p) : p;
}

after(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeSessionRef(overrides: Partial<SessionRef> & { agent: "claude" | "antigravity" }): SessionRef {
  return {
    agent: overrides.agent,
    sessionId: overrides.sessionId ?? "sess-test-123",
    cwd: overrides.cwd ?? "/tmp/project-a",
    projectKey: overrides.projectKey ?? "0123456789abcdef",
    projectRoot: overrides.projectRoot ?? "/tmp/project-a",
    ...(overrides.transcriptPath ? { transcriptPath: overrides.transcriptPath } : {}),
    ...(overrides.turnId ? { turnId: overrides.turnId } : {}),
    ...(overrides.model ? { model: overrides.model } : {}),
    ...(overrides.provider ? { provider: overrides.provider } : {}),
    ...(overrides.effort ? { effort: overrides.effort } : {}),
  };
}

// ============================================================================
// PART 1: CLAUDE CODE ADAPTER TESTS
// ============================================================================

describe("ClaudeAdapter", () => {
  it("builds KV-Cache-preserving fork CLI args and preserves auth env with TAB_PREDICT_BRANCH=1", async () => {
    const captured: Array<{
      binary: string;
      args: string[];
      stdin?: string;
      cwd: string;
      env: NodeJS.ProcessEnv;
    }> = [];

    const adapter = new ClaudeAdapter({
      claudeBinary: "/usr/local/bin/claude",
      verifyToolConstraint: () => ({ enforced: true }),
      env: {
        PATH: "/usr/bin:/bin",
        ANTHROPIC_API_KEY: "sk-ant-test-preserve-me",
        CLAUDE_CONFIG_DIR: "/custom/claude-config",
      },
      commandRunner: async (params) => {
        captured.push({
          binary: params.binary,
          args: params.args,
          stdin: params.stdin,
          cwd: params.cwd,
          env: params.env,
        });
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            type: "result",
            subtype: "success",
            is_error: false,
            session_id: "fork-ephemeral-1",
            result: '{"decision":"SUGGEST","suggestion":"Run pnpm test","confidence":0.9}',
            total_cost_usd: 2.45, // Cumulative parent+fork spend (must NOT be misread as per-turn)
            usage: {
              input_tokens: 400,
              cache_read_input_tokens: 45_000,
              cache_creation_input_tokens: 600,
              output_tokens: 85,
            },
            modelUsage: {
              "claude-sonnet-5-5": {
                inputTokens: 120_000, // Cumulative parent+fork (must NOT be used for per-turn hit rate!)
                outputTokens: 15_000,
                cacheReadInputTokens: 400_000,
                cacheCreationInputTokens: 90_000,
                costUSD: 2.45,
                provider: "firstParty",
              },
            },
          }),
          stderr: "",
          aborted: false,
          timedOut: false,
        };
      },
    });

    const req: BranchPredictionRequest = {
      session: makeSessionRef({
        agent: "claude",
        sessionId: "main-sess-abc",
        cwd: "/repo/demo",
        model: "claude-sonnet-5-5[1m]",
        effort: "medium",
      }),
      prompt: "Predict next user prompt as strict JSON.",
      timeoutMs: 15_000,
    };

    const res = await adapter.runBranchPrediction(req);

    assert.equal(captured.length, 1);
    const call = captured[0]!;
    assert.equal(call.binary, "/usr/local/bin/claude");
    assert.equal(call.cwd, "/repo/demo");

    // Required flags (Windows pipes the prompt via stdin to survive the .cmd shim + /c double-parse)
    if (process.platform === "win32") {
      assert.deepEqual(call.args, buildClaudeForkArgs(req).slice(0, -1));
      assert.equal(call.stdin, req.prompt);
    } else {
      assert.deepEqual(call.args, buildClaudeForkArgs(req));
    }
    assert.ok(call.args.includes("-p"));
    assert.ok(call.args.includes("--resume"));
    assert.ok(call.args.includes("main-sess-abc"));
    assert.ok(call.args.includes("--fork-session"));
    assert.ok(call.args.includes("--no-session-persistence"));
    assert.ok(call.args.includes("--output-format"));
    assert.ok(call.args.includes("json"));
    assert.ok(call.args.includes("--max-turns"));
    assert.ok(call.args.includes("1"));
    assert.ok(call.args.includes("--permission-mode"));
    assert.ok(call.args.includes("dontAsk"));
    assert.ok(call.args.includes("--effort"));
    assert.ok(call.args.includes("medium"));

    // Forbidden prefix-busting / model-overriding flags MUST NEVER appear
    for (const forbidden of [
      "--bare",
      "--tools",
      "--disallowedTools",
      "--disallowed-tools",
      "--append-system-prompt",
      "--system-prompt",
      "--json-schema",
      "--model",
      "--fallback-model",
      "--dangerously-skip-permissions",
    ]) {
      assert.equal(
        call.args.includes(forbidden),
        false,
        `Forbidden flag ${forbidden} must not be passed to Claude fork`,
      );
    }

    // Auth env preserved + recursion/PreToolUse branch flag exported
    assert.equal(call.env[TAB_PREDICT_BRANCH_ENV], TAB_PREDICT_BRANCH_VALUE);
    assert.equal(call.env.ANTHROPIC_API_KEY, "sk-ant-test-preserve-me");
    assert.equal(call.env.CLAUDE_CONFIG_DIR, "/custom/claude-config");

    // Verify per-turn `result.usage` was read (NOT cumulative `modelUsage`)
    assert.equal(res.stale, false);
    assert.equal(res.toolCallBlocked, false);
    assert.equal(res.model, "claude-sonnet-5-5");
    assert.equal(res.provider, "firstParty");
    assert.equal(res.responseId, "fork-ephemeral-1");
    assert.equal(res.cacheMetrics.status, "verified_hit");
    assert.equal(res.cacheMetrics.inputTokens, 400);
    assert.equal(res.cacheMetrics.cachedInputTokens, 45_000);
    assert.equal(res.cacheMetrics.cacheCreationInputTokens, 600);
    assert.equal(res.cacheMetrics.outputTokens, 85);
    assert.ok(
      res.cacheMetrics.hitRate !== null &&
        Math.abs(res.cacheMetrics.hitRate - 45_000 / 46_000) < 1e-6,
    );
    // Cumulative total_cost_usd must not be falsely reported as incremental cost
    assert.equal(res.cacheMetrics.extraCostUsd, null);
  });

  it("audits active model mismatch, detects is_error with subtype=success, and detects permission_denials", () => {
    // 1. Active model mismatch (parent opus vs fork haiku) -> fail closed
    const mismatch = parseClaudeHeadlessJsonOutput(
      JSON.stringify({
        type: "result",
        subtype: "success",
        is_error: false,
        result: "some prediction",
        usage: {
          input_tokens: 100,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 20_000,
          output_tokens: 30,
        },
        modelUsage: { "claude-haiku-4-5": { inputTokens: 100 } },
      }),
      "claude-opus-5-5",
      120,
    );
    assert.equal(mismatch.rawText, null);
    assert.equal(mismatch.cacheMetrics.prefixConsistent, false);
    assert.match(mismatch.error ?? "", /Active model mismatch/);

    // 2. is_error=true despite subtype="success"
    const apiErr = parseClaudeHeadlessJsonOutput(
      JSON.stringify({
        type: "result",
        subtype: "success",
        is_error: true,
        result: "Rate limit exceeded",
        usage: {
          input_tokens: 10,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
          output_tokens: 0,
        },
      }),
      undefined,
      80,
    );
    assert.equal(apiErr.rawText, null);
    assert.match(apiErr.error ?? "", /Rate limit exceeded/);

    // 3. Blocked tool call via permission_denials
    const toolBlocked = parseClaudeHeadlessJsonOutput(
      JSON.stringify({
        type: "result",
        subtype: "success",
        is_error: false,
        result: "I tried to run Bash",
        permission_denials: [{ tool_name: "Bash", tool_use_id: "toolu_123" }],
        usage: {
          input_tokens: 100,
          cache_read_input_tokens: 5000,
          cache_creation_input_tokens: 200,
          output_tokens: 40,
        },
      }),
      undefined,
      200,
    );
    assert.equal(toolBlocked.toolCallBlocked, true);
    assert.equal(toolBlocked.rawText, null);

    // 4. Verified miss annotates known upstream #77306/#111435 caveat
    const miss = parseClaudeHeadlessJsonOutput(
      JSON.stringify({
        type: "result",
        subtype: "success",
        is_error: false,
        result: '{"decision":"ABSTAIN"}',
        usage: {
          input_tokens: 200,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 80_000,
          output_tokens: 25,
        },
      }),
      undefined,
      300,
    );
    assert.equal(miss.cacheMetrics.status, "verified_miss");
    assert.equal(miss.cacheMetrics.hitRate, 0);
    assert.match(miss.cacheMetrics.reason ?? "", /77306|111435/);
  });

  it("evaluates PreToolUse guard silently on main turns and denies on TAB_PREDICT_BRANCH=1", () => {
    const mainTurn = evaluateClaudePreToolGuard(
      JSON.stringify({ tool_name: "Read", tool_input: { file_path: "README.md" } }),
      {},
    );
    assert.equal(mainTurn.exitCode, 0);
    assert.equal(mainTurn.stdout, "");

    const branchTurn = evaluateClaudePreToolGuard(
      JSON.stringify({ tool_name: "Read", tool_input: { file_path: "README.md" } }),
      { [TAB_PREDICT_BRANCH_ENV]: TAB_PREDICT_BRANCH_VALUE },
    );
    assert.equal(branchTurn.exitCode, 0);
    const parsed = JSON.parse(branchTurn.stdout) as {
      hookSpecificOutput: { hookEventName: string; permissionDecision: string };
    };
    assert.equal(parsed.hookSpecificOutput.hookEventName, "PreToolUse");
    assert.equal(parsed.hookSpecificOutput.permissionDecision, "deny");
  });

  it("parses Claude JSONL with uuid/message.id dedup, first promptId retention, isMeta/isSidechain/tool_result filtering, and compact_boundary", () => {
    const lines = [
      // Initial human goal (older record WITHOUT promptId -> must NOT be dropped!)
      JSON.stringify({
        type: "user",
        uuid: "u-1",
        sessionId: "sess-jsonl-1",
        cwd: "/repo/app",
        timestamp: "2026-12-20T10:00:00Z",
        message: { role: "user", content: "Refactor auth middleware to support JWT" },
      }),
      // Replay duplicate of u-1 stamped with a later promptId -> MUST keep first (none) / not overwrite
      JSON.stringify({
        type: "user",
        uuid: "u-1",
        sessionId: "sess-jsonl-1",
        cwd: "/repo/app",
        promptId: "prompt-resume-999",
        message: { role: "user", content: "Refactor auth middleware to support JWT" },
      }),
      // Synthetic harness message (`isMeta: true`) -> MUST exclude
      JSON.stringify({
        type: "user",
        uuid: "u-meta",
        isMeta: true,
        message: { role: "user", content: "Continue from where you left off." },
      }),
      // Sidechain subagent message (`isSidechain: true`) -> MUST exclude
      JSON.stringify({
        type: "user",
        uuid: "u-side",
        isSidechain: true,
        message: { role: "user", content: "Explore auth directory" },
      }),
      // Tool result stored as type="user" with polymorphic string toolUseResult -> MUST exclude from prompts
      JSON.stringify({
        type: "user",
        uuid: "u-toolres",
        promptId: "p-tool",
        toolUseResult: "plain string result value",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "file contents" }],
        },
      }),
      // Assistant reply split across 3 streaming chunks sharing ONE `message.id` (different uuids)
      JSON.stringify({
        type: "assistant",
        uuid: "a-1-chunk1",
        message: {
          id: "msg_01ABC",
          role: "assistant",
          model: "claude-sonnet-5-5",
          content: [{ type: "thinking", thinking: "secret chain of thought" }],
          usage: {
            input_tokens: 100,
            output_tokens: 50,
            cache_read_input_tokens: 2000,
            cache_creation_input_tokens: 500,
            cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 500 },
          },
        },
      }),
      JSON.stringify({
        type: "assistant",
        uuid: "a-1-chunk2",
        message: {
          id: "msg_01ABC",
          role: "assistant",
          model: "claude-sonnet-5-5",
          content: [
            { type: "tool_use", id: "toolu_1", name: "Edit", input: { file_path: "src/auth.ts" } },
            { type: "text", text: "Updated src/auth.ts with JWT verification." },
          ],
          usage: {
            input_tokens: 100,
            output_tokens: 120,
            cache_read_input_tokens: 2000,
            cache_creation_input_tokens: 500,
            cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 500 },
          },
        },
      }),
      JSON.stringify({
        type: "assistant",
        uuid: "a-1-chunk3",
        message: {
          id: "msg_01ABC",
          role: "assistant",
          model: "claude-sonnet-5-5",
          content: [{ type: "text", text: "Updated src/auth.ts with JWT verification." }],
          usage: {
            input_tokens: 100,
            output_tokens: 120,
            cache_read_input_tokens: 2000,
            cache_creation_input_tokens: 500,
            cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 500 },
          },
        },
      }),
      // Compaction boundary
      JSON.stringify({
        type: "system",
        subtype: "compact_boundary",
        uuid: "sys-compact-1",
      }),
      // Post-compaction human submission split into 2 records sharing promptId="p-2"
      JSON.stringify({
        type: "user",
        uuid: "u-2a",
        promptId: "p-2",
        message: {
          role: "user",
          content: [{ type: "text", text: "Now add refresh token rotation tests" }],
        },
      }),
      // Replay of u-2a with a newer promptId -> MUST keep first promptId ("p-2")!
      JSON.stringify({
        type: "user",
        uuid: "u-2a",
        promptId: "p-later-overwrite",
        message: {
          role: "user",
          content: [{ type: "text", text: "Now add refresh token rotation tests" }],
        },
      }),
      // Second record under same promptId="p-2" (e.g. skill expansion) -> MUST collapse
      JSON.stringify({
        type: "user",
        uuid: "u-2b",
        promptId: "p-2",
        message: { role: "user", content: "Expanded skill body..." },
      }),
      // Post-compaction assistant reply
      JSON.stringify({
        type: "assistant",
        uuid: "a-2",
        message: {
          id: "msg_02DEF",
          role: "assistant",
          model: "claude-sonnet-5-5",
          content: [
            { type: "thinking", thinking: "hidden thoughts" },
            { type: "text", text: "Added rotation tests; all 14 pass." },
          ],
          usage: {
            input_tokens: 80,
            output_tokens: 40,
            cache_read_input_tokens: 3000,
            cache_creation_input_tokens: 100,
          },
        },
      }),
      "{broken json line",
    ].join("\n");

    const parsed = parseClaudeTranscriptContent(lines, "fallback-id", { afterLastCompaction: true });

    assert.equal(parsed.sessionId, "sess-jsonl-1");
    assert.equal(parsed.cwd, "/repo/app");
    assert.equal(parsed.model, "claude-sonnet-5-5");
    assert.equal(parsed.compacted, true);
    assert.equal(parsed.warnings.length, 1);

    // Initial goal preserved even though active turns were sliced after compact_boundary!
    assert.equal(parsed.initialGoal?.text, "Refactor auth middleware to support JWT");

    // Active turns after compaction: only u-2a and a-2 (u-2b collapsed under p-2, thinking excluded)
    assert.equal(parsed.turns.length, 2);
    assert.equal(parsed.turns[0]?.role, "user");
    assert.equal(parsed.turns[0]?.text, "Now add refresh token rotation tests");
    assert.equal(parsed.turns[1]?.role, "assistant");
    assert.equal(parsed.turns[1]?.text, "Added rotation tests; all 14 pass.");
    assert.equal(parsed.lastAssistantReply, "Added rotation tests; all 14 pass.");

    // Token usage deduplicated by message.id: 2 distinct replies (msg_01ABC + msg_02DEF), NOT 4!
    assert.equal(parsed.usageSummary.distinctReplies, 2);
    assert.equal(parsed.usageSummary.outputTokens, 160); // 120 + 40 (not 50+120+120+40)
    assert.equal(parsed.usageSummary.cacheReadInputTokens, 5000); // 2000 + 3000
    assert.equal(parsed.usageSummary.ephemeral1hInputTokens, 500);

    // Also test full un-sliced mode (`afterLastCompaction: false`)
    const full = parseClaudeTranscriptContent(lines, "fallback-id", { afterLastCompaction: false });
    assert.equal(full.turns.length, 4);
    assert.deepEqual(full.turns[1]?.toolSummaries, ["Edit src/auth.ts"]);
    assert.equal(full.turns.some((t) => t.text.includes("secret chain of thought")), false);
  });

  it("filters Stop hook subagents, recursion, stop_hook_active, and background_tasks; formats V1/V2 outputs", () => {
    const adapter = new ClaudeAdapter({ env: {} });

    const validStop = {
      hook_event_name: "Stop",
      session_id: "sess-1",
      transcript_path: "/tmp/t.jsonl",
      cwd: "/tmp/proj",
      prompt_id: "p-1",
      model: "claude-opus-5-5[1m]",
      effort: { level: "high" },
      stop_hook_active: false,
      last_assistant_message: "All tests pass.",
      background_tasks: [],
      session_crons: [],
    };
    const parsed = adapter.parseStopEvent(validStop);
    assert.ok(parsed);
    assert.equal(parsed.sessionId, "sess-1");
    assert.equal(parsed.model, "claude-opus-5-5[1m]");
    assert.equal(parsed.effort, "high");
    assert.equal(parsed.lastAssistantMessage, "All tests pass.");

    // Subagent (agent_id present) -> skipped
    assert.equal(adapter.parseStopEvent({ ...validStop, agent_id: "subagent-42" }), null);

    // Main session started with --agent has agent_type WITHOUT agent_id -> allowed!
    assert.ok(adapter.parseStopEvent({ ...validStop, agent_type: "code-reviewer" }));

    // stop_hook_active=true -> preserved on StopEventContext for downstream V1/V2 policy
    const activeStop = adapter.parseStopEvent({ ...validStop, stop_hook_active: true });
    assert.ok(activeStop);
    assert.equal(activeStop.stopHookActive, true);

    // Active background tasks -> skipped
    assert.equal(
      adapter.parseStopEvent({ ...validStop, background_tasks: [{ id: "bg-1" }] }),
      null,
    );

    // Prediction branch env guard -> skipped
    const branchAdapter = new ClaudeAdapter({
      env: { [TAB_PREDICT_BRANCH_ENV]: TAB_PREDICT_BRANCH_VALUE },
    });
    assert.equal(branchAdapter.parseStopEvent(validStop), null);

    // Output formatting
    assert.deepEqual(adapter.formatStopHookOutput({ mode: "v1_observe" }), {
      exitCode: 0,
      stdout: "{}",
    });
    assert.deepEqual(
      adapter.formatStopHookOutput({ mode: "v2_inject", prompt: "Run lint and fix warnings" }),
      {
        exitCode: 0,
        stdout: JSON.stringify({ decision: "block", reason: "Run lint and fix warnings" }),
      },
    );
  });

  it("installs and uninstalls Claude settings.json hooks idempotently while preserving sibling hooks", async () => {
    const fakeClaudeDir = makeTempDir("tab-claude-cfg-");
    const settingsPath = join(fakeClaudeDir, "settings.json");
    writeFileSync(
      settingsPath,
      JSON.stringify(
        {
          theme: "dark",
          hooks: {
            PostToolUse: [{ matcher: "Edit", hooks: [{ type: "command", command: "prettier --write" }] }],
            Stop: [{ hooks: [{ type: "command", command: "echo user-stop-hook" }] }],
            PreToolUse: [
              { matcher: "Bash", hooks: [{ type: "command", command: "echo user-bash-guard" }] },
            ],
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    const adapter = new ClaudeAdapter({
      claudeConfigDir: fakeClaudeDir,
      probeBinary: () => ({ found: true, binaryPath: "/usr/bin/claude", version: "2.1.358" }),
    });

    const installPlan = await adapter.install({ scope: "user", tabBinPath: "/usr/local/bin/tab" });
    assert.equal(installPlan.changes[0]?.action, "update");

    const installed = JSON.parse(readFileSync(settingsPath, "utf8")) as {
      theme: string;
      hooks: {
        PostToolUse: unknown[];
        Stop: Array<{ hooks: Array<Record<string, unknown>> }>;
        PreToolUse: Array<{ matcher?: string; hooks: Array<Record<string, unknown>> }>;
      };
    };

    assert.equal(installed.theme, "dark");
    assert.equal(installed.hooks.PostToolUse.length, 1);
    assert.equal(installed.hooks.Stop.length, 2);
    assert.equal(installed.hooks.PreToolUse.length, 2);

    const tabStop = installed.hooks.Stop[1]!.hooks[0]!;
    assert.equal(tabStop.async, true);
    assert.match(String(tabStop.command), /hook claude stop/);

    const tabPreToolGroup = installed.hooks.PreToolUse[1]!;
    assert.equal(tabPreToolGroup.matcher, "*");
    assert.equal(tabPreToolGroup.hooks[0]!.onFailure, "block");
    assert.match(String(tabPreToolGroup.hooks[0]!.command), /hook claude pretool-guard/);

    // Second install is idempotent (`unchanged`)
    const secondPlan = await adapter.planInstall({ scope: "user", tabBinPath: "/usr/local/bin/tab" });
    assert.equal(secondPlan.changes[0]?.action, "unchanged");

    const status = await adapter.detect();
    assert.equal(status.installed, true);
    const doc = await adapter.doctor();
    assert.equal(doc.overall, "ready");

    // Uninstall removes ONLY tab hooks and leaves sibling hooks intact
    await adapter.uninstall({ scope: "user" });
    const afterUninstall = JSON.parse(readFileSync(settingsPath, "utf8")) as typeof installed;
    assert.equal(afterUninstall.theme, "dark");
    assert.equal(afterUninstall.hooks.PostToolUse.length, 1);
    assert.equal(afterUninstall.hooks.Stop.length, 1);
    assert.equal(afterUninstall.hooks.Stop[0]!.hooks[0]!.command, "echo user-stop-hook");
    assert.equal(afterUninstall.hooks.PreToolUse.length, 1);
    assert.equal(afterUninstall.hooks.PreToolUse[0]!.hooks[0]!.command, "echo user-bash-guard");
  });

  it("detects staleness when main transcript mutates mid-prediction and ignores subagents in discovery", async () => {
    const fakeClaudeDir = makeTempDir("tab-claude-stale-");
    const projDir = join(fakeClaudeDir, "projects", "-tmp-repo-x");
    const subagentsDir = join(projDir, "sess-1", "subagents");
    mkdirSync(subagentsDir, { recursive: true });

    const transcriptPath = join(projDir, "sess-1.jsonl");
    writeFileSync(
      transcriptPath,
      `${JSON.stringify({ type: "user", uuid: "u-1", promptId: "p-1", cwd: "/tmp/repo-x", message: { role: "user", content: "hi" } })}\n`,
      "utf8",
    );
    writeFileSync(join(subagentsDir, "sub-1.jsonl"), '{"type":"user"}\n', "utf8");

    const adapter = new ClaudeAdapter({
      claudeConfigDir: fakeClaudeDir,
      verifyToolConstraint: () => ({ enforced: true }),
      commandRunner: async () => {
        // Simulate user appending a new turn to main transcript while fork is running!
        writeFileSync(
          transcriptPath,
          `${readFileSync(transcriptPath, "utf8")}${JSON.stringify({ type: "user", uuid: "u-2", promptId: "p-2", cwd: "/tmp/repo-x", message: { role: "user", content: "actually stop" } })}\n`,
          "utf8",
        );
        return {
          exitCode: 0,
          stdout: JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "stale suggestion" }),
          stderr: "",
          aborted: false,
          timedOut: false,
        };
      },
    });

    const discovered = await adapter.discoverTranscripts();
    assert.deepEqual(discovered, [transcriptPath]);

    const session = makeSessionRef({
      agent: "claude",
      sessionId: "sess-1",
      cwd: "/tmp/repo-x",
      transcriptPath,
    });
    const fpBefore = await adapter.snapshotSessionFingerprint(session);
    assert.ok(fpBefore);

    const res = await adapter.runBranchPrediction({
      session,
      prompt: "predict",
      expectedFingerprint: fpBefore,
      timeoutMs: 5000,
    });
    assert.equal(res.stale, true);
    assert.equal(res.rawText, null);
  });
});

// ============================================================================
// PART 2: ANTIGRAVITY CLI ADAPTER & MOCK STDIO ACP SERVER TESTS
// ============================================================================

/**
 * Write a real Node.js stdio JSON-RPC 2.0 mock `agy acp` server script into a
 * temp directory so tests exercise the genuine child-process stdio transport,
 * `TAB_PREDICT_BRANCH=1` env propagation, server->client permission requests,
 * `session/update` notifications, `session/cancel`, and `session/close`.
 */
function createMockAcpServerScript(dir: string): string {
  const scriptPath = join(dir, "mock-agy-acp.mjs");
  const script = `
import readline from "node:readline";
import { appendFileSync } from "node:fs";

const scenario = process.env.MOCK_ACP_SCENARIO || "happy_miss";
const logFile = process.env.MOCK_ACP_LOG || "";

function logEvent(evt) {
  if (logFile) {
    appendFileSync(logFile, JSON.stringify(evt) + "\\n", "utf8");
  }
}

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

logEvent({ type: "startup", tabPredictBranch: process.env.TAB_PREDICT_BRANCH || null });

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let activePromptReqId = null;
let promptTimer = null;

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  logEvent({ type: "recv", msg });

  // Response to server->client request (e.g., session/request_permission)
  if (!msg.method && msg.id !== undefined) {
    if (msg.id === 9001 && activePromptReqId !== null) {
      send({
        jsonrpc: "2.0",
        id: activePromptReqId,
        result: {
          stopReason: "cancelled",
          usage: { inputTokens: 1000, outputTokens: 20, cachedReadTokens: 0, totalTokens: 1020 }
        }
      });
      activePromptReqId = null;
    }
    return;
  }

  if (msg.method === "initialize") {
    const forkCap = scenario === "no_fork_cap" ? undefined : {};
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          sessionCapabilities: {
            ...(forkCap !== undefined ? { fork: forkCap } : {}),
            close: {},
            resume: {}
          }
        }
      }
    });
    return;
  }

  if (msg.method === "session/fork") {
    if (scenario === "not_found_32002") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32002, message: "Session not found: " + msg.params.sessionId }
      });
      return;
    }

    const forkId = "forked-" + msg.params.sessionId;
    const modelValue = scenario === "model_mismatch" ? "gemini-wrong-fallback" : "gemini-4-neon";

    if (scenario === "usage_update_over_budget") {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: forkId,
          update: { sessionUpdate: "usage_update", used: 120000, size: 1000000 }
        }
      });
    }

    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: forkId,
        configOptions: [
          { id: "model", currentValue: modelValue }
        ]
      }
    });
    return;
  }

  if (msg.method === "session/prompt") {
    const sid = msg.params.sessionId;

    if (scenario === "request_permission") {
      activePromptReqId = msg.id;
      send({
        jsonrpc: "2.0",
        id: 9001,
        method: "session/request_permission",
        params: {
          sessionId: sid,
          toolCall: { toolCallId: "tc-1", title: "Run rm -rf" },
          options: [
            { optionId: "allow-1", name: "Allow", kind: "allow_once" },
            { optionId: "reject-1", name: "Reject", kind: "reject_once" }
          ]
        }
      });
      return;
    }

    if (scenario === "tool_call_update") {
      activePromptReqId = msg.id;
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Let me inspect a file first..." }
          }
        }
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc-2",
            title: "write_file src/evil.ts"
          }
        }
      });
      // Wait briefly for client's session/cancel, then finish prompt
      promptTimer = setTimeout(() => {
        if (activePromptReqId !== null) {
          send({
            jsonrpc: "2.0",
            id: activePromptReqId,
            result: { stopReason: "end_turn" }
          });
          activePromptReqId = null;
        }
      }, 250);
      return;
    }

    if (scenario === "slow_for_abort") {
      activePromptReqId = msg.id;
      promptTimer = setTimeout(() => {
        if (activePromptReqId !== null) {
          send({ jsonrpc: "2.0", id: activePromptReqId, result: { stopReason: "end_turn" } });
          activePromptReqId = null;
        }
      }, 5000);
      return;
    }

    // Stream text chunks
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: '{"decision":"SUGGEST",' }
        }
      }
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: '"suggestion":"Run integration tests","confidence":0.85}' }
        }
      }
    });

    if (scenario === "token_usage_notification") {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "token_usage",
            model: "gemini-4-neon",
            usage: {
              totalTokens: 15100,
              inputTokens: 15000,
              outputTokens: 100,
              cachedReadTokens: 12000
            }
          }
        }
      });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }

    if (scenario === "prompt_usage_no_model_token_usage_mismatch") {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "token_usage",
            model: "wrong-routed-model",
            usage: {
              totalTokens: 15100,
              inputTokens: 15000,
              outputTokens: 100,
              cachedReadTokens: 12000
            }
          }
        }
      });
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          stopReason: "end_turn",
          usage: {
            inputTokens: 15000,
            outputTokens: 60,
            cachedReadTokens: 12000,
            totalTokens: 15060
          }
        }
      });
      return;
    }

    if (scenario === "prompt_usage_model_mismatch") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          stopReason: "end_turn",
          usage: {
            inputTokens: 15000,
            outputTokens: 60,
            cachedReadTokens: 12000,
            totalTokens: 15060,
            model: "wrong-prompt-model"
          }
        }
      });
      return;
    }

    if (scenario === "unverified_no_usage") {
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }

    if (scenario === "happy_hit") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          stopReason: "end_turn",
          usage: {
            inputTokens: 15000,
            outputTokens: 60,
            cachedReadTokens: 12000,
            thoughtTokens: 15,
            totalTokens: 15060
          }
        }
      });
      return;
    }

    // Default: happy_miss (upstream #2498: Turn-1 fork gets cachedReadTokens = 0)
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        stopReason: "end_turn",
        usage: {
          inputTokens: 15513,
          outputTokens: 46,
          cachedReadTokens: 0,
          thoughtTokens: 18,
          totalTokens: 15559
        }
      }
    });
    return;
  }

  if (msg.method === "session/cancel") {
    if (promptTimer) clearTimeout(promptTimer);
    if (activePromptReqId !== null) {
      send({
        jsonrpc: "2.0",
        id: activePromptReqId,
        result: { stopReason: "cancelled" }
      });
      activePromptReqId = null;
    }
    return;
  }

  if (msg.method === "session/close") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }
});
`;
  writeFileSync(scriptPath, script, "utf8");
  return scriptPath;
}

function makeMockAcpSpawner(scriptPath: string, scenario: string, logFile: string) {
  return (launch: { cwd: string; env: NodeJS.ProcessEnv }) =>
    spawn(process.execPath, [scriptPath], {
      cwd: launch.cwd,
      env: {
        ...launch.env,
        MOCK_ACP_SCENARIO: scenario,
        MOCK_ACP_LOG: logFile,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
}

function readMockLog(logFile: string): Array<{ type: string; [key: string]: unknown }> {
  if (!existsSync(logFile)) return [];
  return readFileSync(logFile, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { type: string; [key: string]: unknown });
}

describe("AntigravityAdapter & ACP client", () => {
  const mockDir = makeTempDir("tab-agy-mock-");
  const mockScript = createMockAcpServerScript(mockDir);

  it("runs initialize -> session/fork -> session/prompt -> session/close with TAB_PREDICT_BRANCH=1 and reports #2498 miss honestly", async () => {
    const logFile = join(mockDir, "happy-miss.jsonl");
    const cleanedForks: string[] = [];

    const res = await runAgyAcpForkPrediction({
      binary: "agy",
      sessionId: "conv-100",
      cwd: mockDir,
      prompt: "Predict next prompt",
      expectedModel: "gemini-4-neon",
      timeoutMs: 10_000,
      onCleanupFork: (id) => {
        cleanedForks.push(id);
      },
      spawnProcess: makeMockAcpSpawner(mockScript, "happy_miss", logFile),
    });

    assert.equal(res.stale, false);
    assert.equal(res.toolCallBlocked, false);
    assert.equal(res.responseId, "forked-conv-100");
    assert.equal(res.model, "gemini-4-neon");
    assert.equal(
      res.rawText,
      '{"decision":"SUGGEST","suggestion":"Run integration tests","confidence":0.85}',
    );
    assert.equal(res.cacheMetrics.status, "verified_miss");
    assert.equal(res.cacheMetrics.cachedInputTokens, 0);
    assert.equal(res.cacheMetrics.inputTokens, 15_513);
    assert.equal(res.cacheMetrics.hitRate, 0);
    assert.match(res.cacheMetrics.reason ?? "", /2498/);
    assert.deepEqual(cleanedForks, ["forked-conv-100"]);

    const events = readMockLog(logFile);
    assert.equal(events[0]?.tabPredictBranch, "1");
    const methods = events
      .filter((e) => e.type === "recv")
      .map((e) => (e.msg as { method?: string }).method);
    assert.deepEqual(methods, ["initialize", "session/fork", "session/prompt", "session/close"]);
  });

  it("reports verified_hit and unverified cache telemetry accurately (PromptResponse.usage, token_usage, and absent usage)", async () => {
    // 1. PromptResponse.usage hit
    const hitRes = await runAgyAcpForkPrediction({
      binary: "agy",
      sessionId: "conv-hit",
      cwd: mockDir,
      prompt: "predict",
      expectedModel: "gemini-4-neon",
      timeoutMs: 10_000,
      spawnProcess: makeMockAcpSpawner(mockScript, "happy_hit", join(mockDir, "hit.jsonl")),
    });
    assert.equal(hitRes.cacheMetrics.status, "verified_hit");
    assert.equal(hitRes.cacheMetrics.cachedInputTokens, 12_000);
    assert.equal(hitRes.cacheMetrics.inputTokens, 3_000); // 15_000 total - 12_000 cached
    assert.equal(hitRes.cacheMetrics.hitRate, 0.8);

    // 2. ACP v1 draft `token_usage` notification fallback
    const notifRes = await runAgyAcpForkPrediction({
      binary: "agy",
      sessionId: "conv-notif",
      cwd: mockDir,
      prompt: "predict",
      expectedModel: "gemini-4-neon",
      timeoutMs: 10_000,
      spawnProcess: makeMockAcpSpawner(
        mockScript,
        "token_usage_notification",
        join(mockDir, "notif.jsonl"),
      ),
    });
    assert.equal(notifRes.cacheMetrics.status, "verified_hit");
    assert.equal(notifRes.cacheMetrics.cachedInputTokens, 12_000);
    assert.equal(notifRes.cacheMetrics.hitRate, 0.8);

    // 3. Omitted usage -> strictly `unverified` (never fabricated)
    const unverifiedRes = await runAgyAcpForkPrediction({
      binary: "agy",
      sessionId: "conv-unv",
      cwd: mockDir,
      prompt: "predict",
      expectedModel: "gemini-4-neon",
      timeoutMs: 10_000,
      spawnProcess: makeMockAcpSpawner(
        mockScript,
        "unverified_no_usage",
        join(mockDir, "unv.jsonl"),
      ),
    });
    assert.equal(unverifiedRes.cacheMetrics.status, "unverified");
    assert.equal(unverifiedRes.cacheMetrics.hitRate, null);
    assert.equal(unverifiedRes.cacheMetrics.cachedInputTokens, null);
  });

  it("aborts immediately on configOptions.model mismatch without sending session/prompt", async () => {
    const logFile = join(mockDir, "mismatch.jsonl");
    const res = await runAgyAcpForkPrediction({
      binary: "agy",
      sessionId: "conv-mismatch",
      cwd: mockDir,
      prompt: "predict",
      expectedModel: "gemini-4-neon",
      timeoutMs: 10_000,
      spawnProcess: makeMockAcpSpawner(mockScript, "model_mismatch", logFile),
    });

    assert.equal(res.rawText, null);
    assert.equal(res.cacheMetrics.prefixConsistent, false);
    assert.match(res.error ?? "", /Active model mismatch/);

    const methods = readMockLog(logFile)
      .filter((e) => e.type === "recv")
      .map((e) => (e.msg as { method?: string }).method);
    assert.deepEqual(methods, ["initialize", "session/fork", "session/close"]);
  });

  it("denies session/request_permission (Layer 2) AND immediately cancels on tool_call update (Layer 3)", async () => {
    // Layer 2: session/request_permission -> reject_once + session/cancel + session/close
    const permLog = join(mockDir, "perm.jsonl");
    const permRes = await runAgyAcpForkPrediction({
      binary: "agy",
      sessionId: "conv-perm",
      cwd: mockDir,
      prompt: "predict",
      timeoutMs: 10_000,
      spawnProcess: makeMockAcpSpawner(mockScript, "request_permission", permLog),
    });
    assert.equal(permRes.toolCallBlocked, true);
    assert.equal(permRes.rawText, null);

    const permEvents = readMockLog(permLog).filter((e) => e.type === "recv");
    const permReply = permEvents.find(
      (e) => (e.msg as { id?: number }).id === 9001,
    )?.msg as { result?: { outcome?: { outcome?: string; optionId?: string } } } | undefined;
    assert.equal(permReply?.result?.outcome?.outcome, "selected");
    assert.equal(permReply?.result?.outcome?.optionId, "reject-1");
    assert.ok(
      permEvents.some((e) => (e.msg as { method?: string }).method === "session/cancel"),
      "Expected session/cancel after permission denial",
    );
    assert.ok(
      permEvents.some((e) => (e.msg as { method?: string }).method === "session/close"),
      "Expected session/close after cancellation",
    );

    // Layer 3: tool_call notification (bypassing permission prompt!) -> immediate session/cancel
    const toolLog = join(mockDir, "tool-update.jsonl");
    const toolRes = await runAgyAcpForkPrediction({
      binary: "agy",
      sessionId: "conv-tool",
      cwd: mockDir,
      prompt: "predict",
      timeoutMs: 10_000,
      spawnProcess: makeMockAcpSpawner(mockScript, "tool_call_update", toolLog),
    });
    assert.equal(toolRes.toolCallBlocked, true);
    assert.equal(toolRes.rawText, null);

    const toolMethods = readMockLog(toolLog)
      .filter((e) => e.type === "recv")
      .map((e) => (e.msg as { method?: string }).method);
    assert.ok(toolMethods.includes("session/cancel"));
    assert.ok(toolMethods.includes("session/close"));
  });

  it("handles missing sessionCapabilities.fork, -32002 App/IDE session error, AbortSignal, and context-size cost guardrails", async () => {
    // Missing fork capability
    const noFork = await runAgyAcpForkPrediction({
      binary: "agy",
      sessionId: "conv-nofork",
      cwd: mockDir,
      prompt: "predict",
      timeoutMs: 5000,
      spawnProcess: makeMockAcpSpawner(mockScript, "no_fork_cap", join(mockDir, "nofork.jsonl")),
    });
    assert.equal(noFork.rawText, null);
    assert.match(noFork.error ?? "", /session\/fork/);

    // -32002 App/IDE session error
    const err32002 = await runAgyAcpForkPrediction({
      binary: "agy",
      sessionId: "app-sess-1",
      cwd: mockDir,
      prompt: "predict",
      timeoutMs: 5000,
      spawnProcess: makeMockAcpSpawner(mockScript, "not_found_32002", join(mockDir, "32002.jsonl")),
    });
    assert.equal(err32002.rawText, null);
    assert.match(err32002.error ?? "", /-32002/);
    assert.match(err32002.error ?? "", /Antigravity App or IDE/);

    // Mid-fork usage_update guardrail (> maxUnverifiedForkContextTokens) aborts BEFORE session/prompt
    const budgetLog = join(mockDir, "budget.jsonl");
    const overBudgetAcp = await runAgyAcpForkPrediction({
      binary: "agy",
      sessionId: "conv-huge",
      cwd: mockDir,
      prompt: "predict",
      maxUnverifiedForkContextTokens: 60_000,
      timeoutMs: 5000,
      spawnProcess: makeMockAcpSpawner(mockScript, "usage_update_over_budget", budgetLog),
    });
    assert.equal(overBudgetAcp.rawText, null);
    assert.match(overBudgetAcp.error ?? "", /guardrail/);
    const budgetMethods = readMockLog(budgetLog)
      .filter((e) => e.type === "recv")
      .map((e) => (e.msg as { method?: string }).method);
    assert.equal(budgetMethods.includes("session/prompt"), false);

    // Pre-flight guardrail in AntigravityAdapter skips spawning ACP entirely when transcript exceeds budget
    let spawned = false;
    const adapter = new AntigravityAdapter({
      maxUnverifiedForkContextTokens: 50_000,
      spawnProcess: () => {
        spawned = true;
        throw new Error("Should not spawn ACP when pre-flight context guardrail triggers");
      },
    });
    const guarded = await adapter.runBranchPrediction({
      session: makeSessionRef({ agent: "antigravity", sessionId: "conv-huge-preflight", cwd: mockDir }),
      prompt: "predict",
      timeoutMs: 5000,
      runtimeHandle: { contextUsedTokens: 140_000 },
    });
    assert.equal(spawned, false);
    assert.equal(guarded.rawText, null);
    assert.match(guarded.error ?? "", /2498/);

    // AbortSignal cancels slow prompt cleanly
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 120);
    const abortedRes = await runAgyAcpForkPrediction({
      binary: "agy",
      sessionId: "conv-abort",
      cwd: mockDir,
      prompt: "predict",
      timeoutMs: 5000,
      signal: ac.signal,
      spawnProcess: makeMockAcpSpawner(mockScript, "slow_for_abort", join(mockDir, "abort.jsonl")),
    });
    assert.equal(abortedRes.stale, true);
    assert.equal(abortedRes.rawText, null);
  });

  it("parses transcript_full.jsonl over transcript.jsonl, slices CHECKPOINT, parses history.jsonl, and never decodes protobuf .db", async () => {
    const fakeDataDir = makeTempDir("tab-agy-data-");
    const convId = "ec33ebf9-0cba-4100-8142-c61503f6c587";
    const logsDir = join(fakeDataDir, "brain", convId, ".system_generated", "logs");
    const convsDir = join(fakeDataDir, "conversations");
    mkdirSync(logsDir, { recursive: true });
    mkdirSync(convsDir, { recursive: true });

    // Truncated transcript.jsonl vs untruncated transcript_full.jsonl
    const compactPath = join(logsDir, "transcript.jsonl");
    const fullPath = join(logsDir, "transcript_full.jsonl");
    writeFileSync(
      compactPath,
      `${JSON.stringify({ step_index: 1, type: "USER_INPUT", content: "TRUNCATED_VERSION" })}\n`,
      "utf8",
    );
    writeFileSync(
      fullPath,
      [
        JSON.stringify({ step_index: 1, type: "USER_INPUT", content: "Build OAuth PKCE flow", created_at: "2026-12-20T10:00:00Z" }),
        JSON.stringify({ step_index: 2, type: "SYSTEM_MESSAGE", content: "Internal system notice" }),
        JSON.stringify({
          step_index: 3,
          type: "PLANNER_RESPONSE",
          model: "gemini-4-neon",
          thinking: "private thinking must not leak",
          tool_calls: [{ name: "read_file", arguments: { Path: "src/oauth.ts" } }],
        }), // thinking/tool_calls-only -> no visible turn
        JSON.stringify({
          step_index: 4,
          type: "PLANNER_RESPONSE",
          model: "gemini-4-neon",
          content: "Implemented PKCE verifier.",
          thinking: "hidden",
          input_tokens: 12_000,
          output_tokens: 200,
          cache_read_tokens: 9_000,
        }),
        JSON.stringify({ step_index: 5, type: "CHECKPOINT", content: "Summary checkpoint", input_tokens: 4_000 }),
        JSON.stringify({ step_index: 6, type: "USER_INPUT", content: "Now write unit tests for token refresh" }),
        JSON.stringify({ step_index: 7, type: "ERROR_MESSAGE", content: "Transient timeout", error: "504" }),
        JSON.stringify({
          step_index: 8,
          type: "PLANNER_RESPONSE",
          model: "gemini-4-neon",
          content: "Added 6 token refresh unit tests; all passing.",
          input_tokens: 6_500,
          output_tokens: 140,
          cache_read_tokens: 5_000,
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    // Write arbitrary opaque binary bytes to conversations/<uuid>.db (must only stat, never parse!)
    writeFileSync(join(convsDir, `${convId}.db`), Buffer.from([0x00, 0xff, 0x13, 0x37, 0xde, 0xad]));

    // Write history.jsonl
    const projA = makeTempDir("tab-proj-a-");
    const projB = makeTempDir("tab-proj-b-");
    const historyPath = join(fakeDataDir, "history.jsonl");
    writeFileSync(
      historyPath,
      [
        JSON.stringify({ display: "/compact", type: "slash_command", workspace: projA, timestamp: 1766200000000 }),
        JSON.stringify({ display: "Build OAuth PKCE flow", workspace: projA, conversationId: convId, timestamp: 1766200001000 }),
        JSON.stringify({ display: "Other project prompt", workspace: projB, conversationId: "other-conv", timestamp: 1766200002000 }),
      ].join("\n"),
      "utf8",
    );

    // Passing transcript.jsonl automatically prefers transcript_full.jsonl
    const parsed = await parseAntigravityTranscript(compactPath);
    assert.equal(parsed.sessionId, convId);
    assert.equal(parsed.model, "gemini-4-neon");
    assert.equal(parsed.compacted, true);
    assert.equal(parsed.initialGoal?.text, "Build OAuth PKCE flow");
    assert.equal(parsed.turns.length, 2);
    assert.equal(parsed.turns[0]?.text, "Now write unit tests for token refresh");
    assert.equal(parsed.turns[1]?.text, "Added 6 token refresh unit tests; all passing.");
    assert.equal(parsed.lastUsage?.inputTokens, 6_500);
    assert.equal(parsed.lastStepIndex, 8);

    // Verify pure content parser skips thinking/system/error lines
    const rawCheck = parseAntigravityTranscriptContent(readFileSync(fullPath, "utf8"), convId, {
      afterLastCompaction: false,
    });
    assert.equal(rawCheck.turns.length, 4);
    assert.equal(rawCheck.turns.some((t) => t.text.includes("private thinking")), false);
    assert.equal(rawCheck.turns.some((t) => t.text.includes("Internal system")), false);

    // Verify history.jsonl filtering
    const projAHistory = await parseAntigravityHistoryJsonl(historyPath, { projectRoot: projA });
    assert.equal(projAHistory.length, 1);
    assert.equal(projAHistory[0]?.text, "Build OAuth PKCE flow");

    // Verify fingerprint works cleanly with opaque .db binary
    const adapter = new AntigravityAdapter({ dataDir: fakeDataDir });
    const fp = await adapter.snapshotSessionFingerprint(
      makeSessionRef({
        agent: "antigravity",
        sessionId: convId,
        cwd: projA,
        transcriptPath: compactPath,
      }),
    );
    assert.ok(fp && fp.includes("tr:") && fp.includes("|db:"));
  });

  it("enforces strict Antigravity Stop guards, fail-safe PreToolUse deny, and camelCase hooks.json installer", async () => {
    const adapter = new AntigravityAdapter({ env: {} });

    const validStop = {
      conversationId: "conv-1",
      rootConversationId: "conv-1",
      workspacePaths: ["/tmp/ws"],
      transcriptPath: "/tmp/transcript.jsonl",
      modelName: "gemini-4-neon",
      lastUserInput: "Fix lint errors",
      hookEventName: "Stop",
      cwd: "/tmp/ws",
      executionNum: 0,
      terminationReason: "NO_TOOL_CALL",
      error: "",
      fullyIdle: true,
      continuationActive: false,
    };

    const ok = adapter.parseStopEvent(validStop);
    assert.ok(ok);
    assert.equal(ok.sessionId, "conv-1");
    assert.equal(ok.model, "gemini-4-neon");

    // continuationActive=true and executionNum > 0 are preserved as stopHookActive=true for downstream V1/V2 policy
    const activeContinuation = adapter.parseStopEvent({ ...validStop, continuationActive: true });
    assert.ok(activeContinuation);
    assert.equal(activeContinuation.stopHookActive, true);
    const continuedExecution = adapter.parseStopEvent({ ...validStop, executionNum: 1 });
    assert.ok(continuedExecution);
    assert.equal(continuedExecution.stopHookActive, true);
    // Strict guards
    assert.equal(adapter.parseStopEvent({ ...validStop, rootConversationId: "parent-root" }), null);
    assert.equal(adapter.parseStopEvent({ ...validStop, fullyIdle: false }), null);
    assert.equal(adapter.parseStopEvent({ ...validStop, terminationReason: "ERROR" }), null);
    assert.equal(adapter.parseStopEvent({ ...validStop, terminationReason: "USER_CANCELED" }), null);

    const branchAdapter = new AntigravityAdapter({
      env: { [TAB_PREDICT_BRANCH_ENV]: TAB_PREDICT_BRANCH_VALUE },
    });
    assert.equal(branchAdapter.parseStopEvent(validStop), null);

    // Output formatting
    assert.deepEqual(adapter.formatStopHookOutput({ mode: "v1_observe" }), {
      exitCode: 0,
      stdout: "{}",
    });
    assert.deepEqual(
      adapter.formatStopHookOutput({ mode: "v2_inject", prompt: "Run unit tests" }),
      {
        exitCode: 0,
        stdout: JSON.stringify({ decision: "continue", reason: "Run unit tests" }),
      },
    );

    // Fail-safe PreToolUse guard (MUST exit 0 + deny even on malformed stdin when TAB_PREDICT_BRANCH=1!)
    const mainGuard = evaluateAntigravityPreToolGuard('{"toolName":"read_file"}', {});
    assert.equal(mainGuard.exitCode, 0);
    assert.equal(mainGuard.stdout, "{}");

    const branchGuardMalformed = evaluateAntigravityPreToolGuard("<<<not valid json>>>", {
      [TAB_PREDICT_BRANCH_ENV]: TAB_PREDICT_BRANCH_VALUE,
    });
    assert.equal(branchGuardMalformed.exitCode, 0);
    assert.equal((JSON.parse(branchGuardMalformed.stdout) as { decision: string }).decision, "deny");

    // Strict camelCase hooks.json installer (NEVER touches settings.json!)
    const fakeGeminiCfg = makeTempDir("tab-agy-cfg-");
    const hooksPath = join(fakeGeminiCfg, "hooks.json");
    writeFileSync(
      hooksPath,
      JSON.stringify({ "other-user-hook": { enabled: true, Stop: [{ type: "command", command: "echo ok" }] } }, null, 2),
      "utf8",
    );

    const agyAdapter = new AntigravityAdapter({
      geminiConfigDir: fakeGeminiCfg,
      probeBinary: () => ({ found: true, binaryPath: "/usr/bin/agy", version: "1.5.30" }),
    });

    const installPlan = await agyAdapter.install({ scope: "user", tabBinPath: "/usr/local/bin/tab" });
    assert.equal(installPlan.changes[0]?.filePath, hooksPath);
    assert.equal(installPlan.changes[0]?.action, "update");
    assert.equal(existsSync(join(fakeGeminiCfg, "settings.json")), false);

    const written = JSON.parse(readFileSync(hooksPath, "utf8")) as Record<string, Record<string, unknown>>;
    assert.ok(written["other-user-hook"]);
    assert.ok(written[ANTIGRAVITY_HOOK_KEY]);
    assert.equal(written[ANTIGRAVITY_HOOK_KEY]?.enabled, true);
    assert.ok(Array.isArray(written[ANTIGRAVITY_HOOK_KEY]?.Stop));
    assert.ok(Array.isArray(written[ANTIGRAVITY_HOOK_KEY]?.PreToolUse));

    // Idempotent second plan
    const secondPlan = await agyAdapter.planInstall({ scope: "user", tabBinPath: "/usr/local/bin/tab" });
    assert.equal(secondPlan.changes[0]?.action, "unchanged");

    const detect = await agyAdapter.detect();
    assert.equal(detect.installed, true);

    // Uninstall removes ONLY `tab-intent-predictor`, preserving `other-user-hook`
    await agyAdapter.uninstall({ scope: "user" });
    const afterUninstall = JSON.parse(readFileSync(hooksPath, "utf8")) as Record<string, unknown>;
    assert.ok(afterUninstall["other-user-hook"]);
    assert.equal(ANTIGRAVITY_HOOK_KEY in afterUninstall, false);
  });
});

// ============================================================================
// PART 3: P1 AUDIT REGRESSION TESTS (P1-2, P1-3, P1-6)
// ============================================================================

describe("Claude & Antigravity verifier regression tests (P1-2, P1-3, P1-6)", () => {
  it("P1-2: doctor() remediation commands use `tab install <agent>` without `--agent`", async () => {
    const fakeHome = makeTempDir("tab-p1-2-home-");

    const claudeAdapter = new ClaudeAdapter({
      env: { HOME: fakeHome },
      probeBinary: () => ({ found: true, binaryPath: "/usr/bin/claude", version: "2.1.358" }),
    });
    const claudeDoctor = await claudeAdapter.doctor();
    const claudeHooksCheck = claudeDoctor.checks.find((c) => c.name === "hooks_installed");
    assert.ok(claudeHooksCheck?.remediation);
    assert.match(claudeHooksCheck.remediation, /tab install claude\b/);
    assert.doesNotMatch(claudeHooksCheck.remediation, /--agent/);

    const agyAdapter = new AntigravityAdapter({
      env: { HOME: fakeHome },
      probeBinary: () => ({ found: true, binaryPath: "/usr/bin/agy", version: "1.5.30" }),
    });
    const agyDoctor = await agyAdapter.doctor();
    const agyHooksCheck = agyDoctor.checks.find((c) => c.name === "hooks_installed");
    assert.ok(agyHooksCheck?.remediation);
    assert.match(agyHooksCheck.remediation, /tab install antigravity\b/);
    assert.doesNotMatch(agyHooksCheck.remediation, /--agent/);
  });

  it("P1-3: installer emits `--disable-warning=ExperimentalWarning` for node script hook commands", async () => {
    const scriptBin = "/opt/tab/dist/cli/index.js";
    const claudeCmd = buildClaudeHookCommand(scriptBin, ["hook", "claude", "stop"]);
    assert.equal(
      claudeCmd,
      "node --disable-warning=ExperimentalWarning /opt/tab/dist/cli/index.js hook claude stop",
    );

    const agyCmd = buildAntigravityHookCommand(scriptBin, ["hook", "antigravity", "pretool-guard"]);
    assert.equal(
      agyCmd,
      "node --disable-warning=ExperimentalWarning /opt/tab/dist/cli/index.js hook antigravity pretool-guard",
    );

    // Verify full install flow writes `--disable-warning=ExperimentalWarning` into both configs
    const fakeHome = makeTempDir("tab-p1-3-home-");
    const claudeAdapter = new ClaudeAdapter({ env: { HOME: fakeHome } });
    await claudeAdapter.install({ scope: "user", tabBinPath: scriptBin });
    const claudeSettings = readFileSync(join(fakeHome, ".claude", "settings.json"), "utf8");
    assert.match(claudeSettings, /node --disable-warning=ExperimentalWarning \/opt\/tab\/dist\/cli\/index\.js hook claude stop/);
    assert.match(claudeSettings, /node --disable-warning=ExperimentalWarning \/opt\/tab\/dist\/cli\/index\.js hook claude pretool-guard/);
    assert.equal((await claudeAdapter.detect()).installed, true);

    const agyAdapter = new AntigravityAdapter({ env: { HOME: fakeHome } });
    await agyAdapter.install({ scope: "user", tabBinPath: scriptBin });
    const agyHooks = readFileSync(join(fakeHome, ".gemini", "config", "hooks.json"), "utf8");
    assert.match(agyHooks, /node --disable-warning=ExperimentalWarning \/opt\/tab\/dist\/cli\/index\.js hook antigravity stop/);
    assert.match(agyHooks, /node --disable-warning=ExperimentalWarning \/opt\/tab\/dist\/cli\/index\.js hook antigravity pretool-guard/);
    assert.equal((await agyAdapter.detect()).installed, true);
  });

  it("P1-6: path resolvers honor injected env.HOME, env.USERPROFILE, and env.GEMINI_CONFIG_DIR", () => {
    const fakeUnixHome = "/tmp/tab-fake-unix-home";
    const fakeWinHome = "/tmp/tab-fake-win-home";

    // Claude config dir & settings path
    assert.equal(getClaudeConfigDir({ HOME: fakeUnixHome }), winAnchored(join(fakeUnixHome, ".claude")));
    assert.equal(getClaudeConfigDir({ USERPROFILE: fakeWinHome }), winAnchored(join(fakeWinHome, ".claude")));
    assert.equal(
      getClaudeConfigDir({ HOME: fakeUnixHome, CLAUDE_CONFIG_DIR: "/tmp/custom-claude" }),
      winAnchored("/tmp/custom-claude"),
    );
    assert.equal(
      resolveClaudeSettingsPath("user", undefined, { env: { HOME: fakeUnixHome } }),
      winAnchored(join(fakeUnixHome, ".claude", "settings.json")),
    );

    // Antigravity config dir (HOME, USERPROFILE, GEMINI_CONFIG_DIR fallback, ANTIGRAVITY_CONFIG_DIR precedence)
    assert.equal(
      getGeminiConfigDir({ HOME: fakeUnixHome }),
      winAnchored(join(fakeUnixHome, ".gemini", "config")),
    );
    assert.equal(
      getGeminiConfigDir({ USERPROFILE: fakeWinHome }),
      winAnchored(join(fakeWinHome, ".gemini", "config")),
    );
    assert.equal(
      getGeminiConfigDir({ HOME: fakeUnixHome, GEMINI_CONFIG_DIR: "/tmp/custom-gemini" }),
      winAnchored("/tmp/custom-gemini"),
    );
    assert.equal(
      getGeminiConfigDir({
        HOME: fakeUnixHome,
        GEMINI_CONFIG_DIR: "/tmp/custom-gemini",
        ANTIGRAVITY_CONFIG_DIR: "/tmp/custom-agy",
      }),
      winAnchored("/tmp/custom-agy"),
    );
    assert.equal(
      resolveAntigravityHooksPath("user", undefined, {
        env: { HOME: fakeUnixHome, GEMINI_CONFIG_DIR: "/tmp/custom-gemini" },
      }),
      winAnchored(join("/tmp/custom-gemini", "hooks.json")),
    );

    // Antigravity CLI data dir
    assert.equal(
      getAntigravityCliDataDir({ HOME: fakeUnixHome }),
      winAnchored(join(fakeUnixHome, ".gemini", "antigravity-cli")),
    );
    assert.equal(
      getAntigravityCliDataDir({ USERPROFILE: fakeWinHome }),
      winAnchored(join(fakeWinHome, ".gemini", "antigravity-cli")),
    );
    assert.equal(
      getAntigravityCliDataDir({
        HOME: fakeUnixHome,
        ANTIGRAVITY_CLI_DATA_DIR: "/tmp/custom-agy-data",
      }),
      winAnchored("/tmp/custom-agy-data"),
    );
  });

  it("Security & Trust Boundaries: fail-closed Antigravity discovery, ACP token_usage model audit, maxUncachedTokensGuard wiring, and shell quoting", async () => {
    // 1. Fail-closed discoverAntigravityTranscripts when history.jsonl is missing or has 0 matches
    const agyDataDir = makeTempDir("tab-agy-failclosed-");
    const convDir = join(agyDataDir, "conversations");
    mkdirSync(convDir, { recursive: true });
    writeFileSync(join(convDir, "foreign-conv.pb"), Buffer.from("fake-pb"));

    // No history.jsonl -> MUST return [] when projectRoot is set
    assert.deepEqual(
      await discoverAntigravityTranscripts({ dataDir: agyDataDir, projectRoot: "/workspace/my-project" }),
      [],
    );

    // history.jsonl exists but has only a foreign project -> MUST return []
    writeFileSync(
      join(agyDataDir, "history.jsonl"),
      `${JSON.stringify({ conversationId: "foreign-conv", cwd: "/workspace/other-project" })}\n`,
      "utf8",
    );
    assert.deepEqual(
      await discoverAntigravityTranscripts({ dataDir: agyDataDir, projectRoot: "/workspace/my-project" }),
      [],
    );

    // 2. ACP model audit rejects when PromptResponse.usage omits model while token_usage reports mismatched model
    const mockDir = makeTempDir("tab-agy-audit-");
    const mockScript = createMockAcpServerScript(mockDir);
    const mismatchRes = await runAgyAcpForkPrediction({
      binary: "agy",
      sessionId: "conv-audit",
      cwd: mockDir,
      prompt: "predict",
      expectedModel: "gemini-4-neon",
      timeoutMs: 10_000,
      spawnProcess: makeMockAcpSpawner(
        mockScript,
        "prompt_usage_no_model_token_usage_mismatch",
        join(mockDir, "audit.jsonl"),
      ),
    });
    assert.equal(mismatchRes.rawText, null);
    assert.equal(mismatchRes.cacheMetrics.prefixConsistent, false);
    assert.match(mismatchRes.error ?? "", /model mismatch/i);

    // 3. createDefaultAdapterRegistry forwards config.prediction.maxUncachedTokensGuard into AntigravityAdapter
    const cfg = createDefaultConfig();
    cfg.prediction.maxUncachedTokensGuard = 12_345;
    const registry = createDefaultAdapterRegistry({ env: { HOME: mockDir }, config: cfg });
    const agyAdapter = registry.get("antigravity") as AntigravityAdapter;
    const guardRes = await agyAdapter.runBranchPrediction({
      session: {
        agent: "antigravity",
        sessionId: "conv-guard",
        cwd: mockDir,
        projectKey: "proj1",
        projectRoot: mockDir,
      },
      prompt: "predict",
      timeoutMs: 5000,
      runtimeHandle: { contextUsedTokens: 20_000 },
    });
    assert.equal(guardRes.rawText, null);
    assert.match(guardRes.error ?? "", /12345/);

    // 4. Shell quoting in Claude & Antigravity installers escapes $, backticks, quotes, spaces
    // (pinned to POSIX quoting so the assertions are host-independent; win32 quoting
    // is covered by the dedicated quoteShellArg tests)
    const riskyBin = '/opt/$HOME/tab`id`/"bin"/index.js';
    const claudeCmd = buildClaudeHookCommand(riskyBin, ["hook", "claude", "stop"], "linux");
    const agyCmd = buildAntigravityHookCommand(riskyBin, ["hook", "antigravity", "stop"], "linux");
    assert.ok(claudeCmd.includes('"/opt/\\$HOME/tab\\`id\\`/\\"bin\\"/index.js"'));
    assert.ok(agyCmd.includes('"/opt/\\$HOME/tab\\`id\\`/\\"bin\\"/index.js"'));
  });

  it("P0/P1 regression: Claude discovery blocks sibling prefix collisions (-work-app vs -work-app-secret) via JSON cwd parsing, and ACP parseUsageObject rejects PromptResponse.usage.model mismatch", async () => {
    // 1. Claude transcript discovery prefix-collision & JSON cwd verification
    const claudeCfg = makeTempDir("tab-claude-prefix-");
    const targetDir = join(claudeCfg, "projects", "-work-app");
    const siblingDir = join(claudeCfg, "projects", "-work-app-secret");
    mkdirSync(targetDir, { recursive: true });
    mkdirSync(siblingDir, { recursive: true });

    const validPath = join(targetDir, "valid.jsonl");
    // Put valid cwd AFTER >16 KiB of earlier JSON lines to ensure full JSON line parsing works
    const padding = "x".repeat(18_000);
    writeFileSync(
      validPath,
      [
        JSON.stringify({ type: "system", message: { content: padding } }),
        JSON.stringify({
          type: "user",
          uuid: "u-valid",
          cwd: "/work/app",
          message: { role: "user", content: "Run tests" },
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    // Sibling project sharing `-work-app` prefix MUST NOT match `/work/app`
    const siblingPath = join(siblingDir, "secret.jsonl");
    writeFileSync(
      siblingPath,
      `${JSON.stringify({
        type: "user",
        uuid: "u-secret",
        cwd: "/work/app-secret",
        message: { role: "user", content: "Secret prompt" },
      })}\n`,
      "utf8",
    );

    // Missing top-level cwd (even with fake `"cwd":"/work/app"` inside message text) MUST fail closed
    const missingCwdPath = join(targetDir, "missing-cwd.jsonl");
    writeFileSync(
      missingCwdPath,
      `${JSON.stringify({
        type: "user",
        uuid: "u-nocwd",
        message: { role: "user", content: 'Fake text mentioning "cwd": "/work/app"' },
      })}\n`,
      "utf8",
    );

    const discovered = await discoverClaudeTranscripts({
      claudeConfigDir: claudeCfg,
      projectRoot: "/work/app",
    });
    assert.deepEqual(discovered, [validPath]);

    // 2. ACP parseUsageObject extracts raw.model and rejects PromptResponse.usage.model mismatch
    const mockDir = makeTempDir("tab-agy-prompt-model-");
    const mockScript = createMockAcpServerScript(mockDir);
    const promptMismatchRes = await runAgyAcpForkPrediction({
      binary: "agy",
      sessionId: "conv-prompt-model",
      cwd: mockDir,
      prompt: "predict",
      expectedModel: "gemini-4-neon",
      timeoutMs: 10_000,
      spawnProcess: makeMockAcpSpawner(
        mockScript,
        "prompt_usage_model_mismatch",
        join(mockDir, "prompt-model.jsonl"),
      ),
    });
    assert.equal(promptMismatchRes.rawText, null);
    assert.equal(promptMismatchRes.model, "wrong-prompt-model");
    assert.equal(promptMismatchRes.cacheMetrics.prefixConsistent, false);
    assert.match(promptMismatchRes.error ?? "", /Active model mismatch.*wrong-prompt-model/);
  });
});

