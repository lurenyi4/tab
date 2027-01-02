import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, it } from "node:test";
import {
  AdapterRegistry,
  AntigravityAdapter,
  ClaudeAdapter,
  ClipboardManager,
  DEFAULT_PI_ACCEPT_SHORTCUT,
  PiAdapter,
  PredictionStore,
  TabOrchestrator,
  buildStatuslineReport,
  createPiRuntimeDeps,
  deriveProjectIdentity,
  displayWidth,
  formatFreshnessAge,
  formatPiStatusline,
  inspectAntigravitySettingsStatusLine,
  inspectClaudeSettingsHooks,
  openTabDatabase,
  parseHostStatuslineStdin,
  readStdinTextSafely,
  recordStatuslineSnapshot,
  renderStatuslineText,
  resolveStatuslineViewModel,
  resolveTabPaths,
  runCli,
  sanitizeStatuslineText,
  tabPiExtension,
  type PiAssistantMessage,
  type PiEventHandler,
  type PiExtensionAPI,
  type PiExtensionContext,
  type PiModel,
  type StatuslinePredictionSnapshot,
} from "../src/index.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeSnapshot(
  overrides: Partial<StatuslinePredictionSnapshot> = {},
): StatuslinePredictionSnapshot {
  const nowIso = "2026-12-31T12:00:00.000Z";
  return {
    predictionId: "pred-1",
    agent: "claude",
    sessionId: "sess-1",
    projectKey: "proj-1",
    decision: "SUGGEST",
    deliveryStatus: "clipboard",
    suggestion: "Run npm test and verify the diff",
    kind: "verify",
    confidence: 0.91,
    model: "claude-sonnet-4-5",
    provider: "anthropic",
    cacheMetrics: {
      status: "verified_hit",
      hitRate: 0.85,
      inputTokens: 150,
      cachedInputTokens: 850,
      cacheCreationInputTokens: 0,
      outputTokens: 40,
      latencyMs: 320,
      prefixConsistent: true,
    },
    clipboard: {
      written: true,
      status: "written",
      managerStatus: "written",
      backend: "pbcopy",
      writtenAt: nowIso,
    },
    stale: false,
    createdAt: nowIso,
    updatedAt: nowIso,
    ...overrides,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("statusline: Claude Code stdin parsing & honest KV cache metrics", () => {
  it("parses full Claude Code statusLine JSON and calculates real KV cache hit rate", () => {
    const stdin = JSON.stringify({
      session_id: "claude-sess-42",
      cwd: "/tmp/my-repo",
      model: { id: "claude-opus-4-6", display_name: "Opus 4.6" },
      workspace: { current_dir: "/tmp/my-repo", project_dir: "/tmp/my-repo" },
      cost: { total_cost_usd: 0.042 },
      context_window: {
        context_window_size: 200000,
        used_percentage: 42.4,
        current_usage: {
          input_tokens: 1000,
          cache_creation_input_tokens: 1000,
          cache_read_input_tokens: 8000,
          output_tokens: 250,
        },
      },
    });

    const { parsed, parseError } = parseHostStatuslineStdin(stdin);
    assert.equal(parseError, undefined);
    assert.ok(parsed);
    assert.equal(parsed.sessionId, "claude-sess-42");
    assert.equal(parsed.modelDisplayName, "Opus 4.6");
    assert.equal(parsed.contextUsedPercentage, 42.4);
    assert.equal(parsed.costUsd, 0.042);
    assert.ok(parsed.cache);
    assert.equal(parsed.cache.totalPromptTokens, 10000);
    assert.equal(parsed.cache.hitRate, 0.8);
  });

  it("never fabricates KV cache hit rate when counters are zero or missing, and handles malformed JSON", () => {
    const zeroTokens = parseHostStatuslineStdin(
      JSON.stringify({
        model: { display_name: "Sonnet" },
        context_window: {
          context_window_size: 200000,
          current_usage: { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        },
      }),
    );
    assert.equal(zeroTokens.parseError, undefined);
    assert.equal(zeroTokens.parsed?.cache?.hitRate, null);

    const malformed = parseHostStatuslineStdin("{not-valid-json");
    assert.equal(malformed.parsed, null);
    assert.match(malformed.parseError ?? "", /Invalid statusLine stdin JSON/);

    const nonObject = parseHostStatuslineStdin("[1, 2, 3]");
    assert.equal(nonObject.parsed, null);
    assert.match(nonObject.parseError ?? "", /object/);
  });

  it("returns hitRate: null when host omits cache-read counters (falling back to tab or KV n/a), while explicit 0 still reports 0%", () => {
    const nowMs = Date.parse("2026-12-31T12:01:00.000Z");

    // 1. Claude-style current_usage with input_tokens > 0 and omitted cache-read field
    const claudeOmitted = parseHostStatuslineStdin(
      JSON.stringify({
        model: { display_name: "Sonnet" },
        context_window: {
          context_window_size: 200000,
          current_usage: { input_tokens: 12000, output_tokens: 500 },
        },
      }),
    );
    assert.equal(claudeOmitted.parseError, undefined);
    assert.equal(claudeOmitted.parsed?.cache?.totalPromptTokens, 12000);
    assert.equal(claudeOmitted.parsed?.cache?.hitRate, null);

    // 2. Antigravity-style context_window with input_tokens > 0 and omitted cache-read field
    const agyOmitted = parseHostStatuslineStdin(
      JSON.stringify({
        terminal_width: 120,
        model: { display_name: "Gemini" },
        context_window: { input_tokens: 12000, context_window_size: 200000 },
      }),
    );
    assert.equal(agyOmitted.parseError, undefined);
    assert.equal(agyOmitted.parsed?.cache?.totalPromptTokens, 12000);
    assert.equal(agyOmitted.parsed?.cache?.hitRate, null);

    // Falls back to verified tabKvCacheHitRate when snapshot is present
    const vmWithTab = resolveStatuslineViewModel({
      host: claudeOmitted.parsed,
      snapshot: makeSnapshot(),
      platform: "darwin",
      nowMs,
    });
    assert.equal(vmWithTab.hostKvCacheHitRate, null);
    assert.equal(vmWithTab.tabKvCacheHitRate, 0.85);
    assert.equal(vmWithTab.kvCacheHitRate, 0.85);
    assert.equal(vmWithTab.kvCacheSource, "tab");
    assert.ok(renderStatuslineText(vmWithTab, { width: 120 }).includes("KV 85%"));

    // Renders KV n/a when no tab snapshot is present (never fabricates KV 0%)
    const vmNoTab = resolveStatuslineViewModel({
      host: agyOmitted.parsed,
      snapshot: null,
      platform: "darwin",
      nowMs,
    });
    assert.equal(vmNoTab.kvCacheHitRate, null);
    assert.equal(vmNoTab.kvCacheSource, "none");
    const renderedNoTab = renderStatuslineText(vmNoTab, { width: 120 });
    assert.ok(renderedNoTab.includes("KV n/a"));
    assert.equal(renderedNoTab.includes("KV 0%"), false);

    // 3. Explicit cache_read_input_tokens: 0 still truthfully reports 0%
    const explicitZero = parseHostStatuslineStdin(
      JSON.stringify({
        model: { display_name: "Sonnet" },
        context_window: {
          context_window_size: 200000,
          current_usage: { input_tokens: 12000, cache_read_input_tokens: 0, output_tokens: 500 },
        },
      }),
    );
    assert.equal(explicitZero.parseError, undefined);
    assert.equal(explicitZero.parsed?.cache?.hitRate, 0);
    const vmExplicitZero = resolveStatuslineViewModel({
      host: explicitZero.parsed,
      snapshot: makeSnapshot(),
      platform: "darwin",
      nowMs,
    });
    assert.equal(vmExplicitZero.hostKvCacheHitRate, 0);
    assert.equal(vmExplicitZero.kvCacheHitRate, 0);
    assert.equal(vmExplicitZero.kvCacheSource, "host");
    assert.ok(renderStatuslineText(vmExplicitZero, { width: 120 }).includes("KV 0%"));
  });
});

describe("statusline: truthful states, paste hints, sanitization & truncation", () => {
  it("shows platform-appropriate paste hints ONLY when clipboard was genuinely written and fresh", () => {
    const nowMs = Date.parse("2026-12-31T12:01:00.000Z");
    const snap = makeSnapshot();

    for (const [platform, shortcut] of [
      ["darwin", "Cmd+V"],
      ["linux", "Ctrl+Shift+V"],
      ["win32", "Ctrl+V"],
    ] as const) {
      const vm = resolveStatuslineViewModel({
        host: null,
        snapshot: snap,
        activeClipboard: {
          predictionId: snap.predictionId,
          sessionId: snap.sessionId,
          backend: "pbcopy",
          writtenAt: snap.createdAt,
        },
        clipboardOwnershipLive: true,
        platform,
        nowMs,
      });
      assert.equal(vm.state, "clipboard_ready");
      assert.equal(vm.clipboardReady, true);
      assert.equal(vm.pasteShortcut, shortcut);
      assert.ok(vm.pasteHint?.includes(shortcut));
      const rendered = renderStatuslineText(vm, { width: 120 });
      assert.ok(rendered.includes("KV 85%"));
      assert.ok(rendered.includes('Next: "Run npm test and verify the diff"'));
      assert.ok(rendered.includes(`copied — ${shortcut} to paste`));
    }
  });

  it("never claims clipboard-ready when clipboard failed, disabled, skipped, stale, abstained, or human_required", () => {
    const nowMs = Date.parse("2026-12-31T12:01:00.000Z");

    const cases: Array<{ name: string; snap: StatuslinePredictionSnapshot | null; expectedState: string; mustContain: string }> = [
      {
        name: "clipboard_failed",
        snap: makeSnapshot({
          deliveryStatus: "queue_only",
          clipboard: { written: false, status: "failed", reason: "pbcopy exited 1" },
        }),
        expectedState: "clipboard_failed",
        mustContain: "clipboard failed",
      },
      {
        name: "clipboard_disabled",
        snap: makeSnapshot({
          deliveryStatus: "queue_only",
          clipboard: { written: false, status: "skipped_disabled" },
        }),
        expectedState: "clipboard_disabled",
        mustContain: "clipboard off",
      },
      {
        name: "skipped_user_owns_clipboard",
        snap: makeSnapshot({
          deliveryStatus: "queue_only",
          clipboard: { written: false, status: "skipped_user_owns_clipboard" },
        }),
        expectedState: "queued",
        mustContain: "clipboard busy",
      },
      {
        name: "skipped_remote_ssh",
        snap: makeSnapshot({
          deliveryStatus: "queue_only",
          clipboard: { written: false, status: "skipped_remote_ssh" },
        }),
        expectedState: "queued",
        mustContain: "SSH",
      },
      {
        name: "stale_flag",
        snap: makeSnapshot({ stale: true, deliveryStatus: "stale" }),
        expectedState: "stale",
        mustContain: "stale",
      },
      {
        name: "stale_ttl_expired",
        snap: makeSnapshot({ createdAt: "2026-12-31T11:00:00.000Z" }),
        expectedState: "stale",
        mustContain: "stale",
      },
      {
        name: "human_required",
        snap: makeSnapshot({ decision: "HUMAN_REQUIRED", suggestion: null, deliveryStatus: "human_required" }),
        expectedState: "human_required",
        mustContain: "human input needed",
      },
      {
        name: "abstained",
        snap: makeSnapshot({ decision: "ABSTAIN", suggestion: null, deliveryStatus: "abstained" }),
        expectedState: "abstained",
        mustContain: "idle",
      },
      {
        name: "idle_no_snapshot",
        snap: null,
        expectedState: "idle",
        mustContain: "idle",
      },
    ];

    for (const tc of cases) {
      const vm = resolveStatuslineViewModel({
        host: null,
        snapshot: tc.snap,
        platform: "darwin",
        nowMs,
        staleTtlMs: 15 * 60 * 1000,
      });
      assert.equal(vm.state, tc.expectedState, `state mismatch for ${tc.name}`);
      assert.equal(vm.clipboardReady, false, `clipboardReady must be false for ${tc.name}`);
      assert.equal(vm.pasteHint, null, `pasteHint must be null for ${tc.name}`);
      const rendered = renderStatuslineText(vm, { width: 120 });
      assert.ok(!rendered.includes("to paste"), `must NOT claim paste-ready for ${tc.name}: ${rendered}`);
      assert.ok(rendered.toLowerCase().includes(tc.mustContain.toLowerCase()), `expected "${tc.mustContain}" in "${rendered}"`);
    }
  });

  it("sanitizes ANSI/OSC escapes and multiline text, and truncates cleanly to terminal width including CJK", () => {
    const dirty = "\x1b[31mFix\x1b[0m\n\t\x1b]0;evil-title\x07the\r\n  parser\x07 bug";
    assert.equal(sanitizeStatuslineText(dirty), "Fix the parser bug");

    const longCjk = makeSnapshot({
      suggestion: "请重构这个非常长的状态栏渲染函数并且补充完整的单元测试和边界用例覆盖验证",
    });
    const vm = resolveStatuslineViewModel({
      host: { modelDisplayName: "Opus 4.6", contextUsedPercentage: 38, cache: { inputTokens: 100, cacheReadTokens: 900, cacheCreationTokens: 0, outputTokens: 50, totalPromptTokens: 1000, hitRate: 0.9 } },
      snapshot: longCjk,
      platform: "darwin",
      nowMs: Date.parse("2026-12-31T12:01:00.000Z"),
    });
    const rendered = renderStatuslineText(vm, { width: 80 });
    assert.ok(!rendered.includes("\n"));
    assert.ok(!rendered.includes("\x1b"));
    assert.ok(displayWidth(rendered) <= 80, `width ${displayWidth(rendered)} exceeded 80: ${rendered}`);
    assert.ok(rendered.includes("…"));
    assert.ok(rendered.includes("KV 90%"));
  });
});

describe("statusline: CLI `tab statusline`, fast state lookup & SQLite read-only fallback", () => {
  it("runs standalone without creating tab.db, merges Claude stdin, enforces session scoping, and falls back to read-only SQLite", async () => {
    const tabHome = makeTempDir("tab-sl-home-");
    const repoDir = makeTempDir("tab-sl-repo-");
    const env = { ...process.env, TAB_HOME: tabHome };
    const paths = resolveTabPaths(undefined, env);

    // 1. Fresh uninitialized home: must NOT create tab.db
    let out = "";
    const codeIdle = await runCli(["statusline", "--json"], {
      env,
      stdinText: "",
      stdout: (s) => {
        out += s;
      },
    });
    assert.equal(codeIdle, 0);
    assert.equal(existsSync(paths.dbPath), false, "tab statusline must never create tab.db");
    const idleReport = JSON.parse(out);
    assert.equal(idleReport.viewModel.state, "idle");
    assert.equal(idleReport.snapshotSource, "none");

    // 2. Record snapshot for session-A and verify session-A matches while session-B stays isolated
    const projectKey = deriveProjectIdentity(repoDir).projectKey;
    const nowIso = new Date().toISOString();
    recordStatuslineSnapshot(paths, makeSnapshot({
      sessionId: "sess-A",
      projectKey,
      createdAt: nowIso,
      updatedAt: nowIso,
      clipboard: {
        written: true,
        status: "written",
        managerStatus: "written",
        backend: "pbcopy",
        writtenAt: nowIso,
        ownerPid: process.pid,
      },
    }));

    const stdinA = JSON.stringify({
      session_id: "sess-A",
      cwd: repoDir,
      model: { display_name: "Opus 4.6" },
      context_window: {
        context_window_size: 200000,
        used_percentage: 51,
        current_usage: { input_tokens: 1000, cache_read_input_tokens: 9000, cache_creation_input_tokens: 0 },
      },
    });
    let outA = "";
    const codeA = await runCli(["statusline", "--platform", "darwin", "--json"], {
      env,
      stdinText: stdinA,
      stdout: (s) => {
        outA += s;
      },
    });
    assert.equal(codeA, 0);
    const reportA = JSON.parse(outA);
    assert.equal(reportA.snapshotSource, "state_file");
    assert.equal(reportA.viewModel.clipboardReady, true);
    assert.equal(reportA.viewModel.kvCacheHitRate, 0.9);
    assert.ok(reportA.text.includes("Opus 4.6"));
    assert.ok(reportA.text.includes("Ctx 51%"));
    assert.ok(reportA.text.includes("KV 90%"));
    assert.ok(reportA.text.includes("Cmd+V to paste"));

    // Session-B must NOT inherit Session-A's clipboard-ready suggestion
    const reportB = buildStatuslineReport({
      stdinText: JSON.stringify({ session_id: "sess-B", cwd: repoDir, model: { display_name: "Sonnet" } }),
      paths,
      env,
    });
    assert.equal(reportB.viewModel.state, "idle");
    assert.equal(reportB.viewModel.clipboardReady, false);

    // 3. Malformed stdin still exits 0 and falls back cleanly
    let outBad = "";
    const codeBad = await runCli(["statusline", "--json"], {
      env,
      stdinText: "{broken json",
      stdout: (s) => {
        outBad += s;
      },
    });
    assert.equal(codeBad, 0);
    const badReport = JSON.parse(outBad);
    assert.ok(badReport.stdinParseError);
    assert.equal(badReport.viewModel.state, "clipboard_ready");

    // 4. Read-only SQLite fallback when statusline.json is absent
    rmSync(paths.statuslineStatePath, { force: true });
    const db = openTabDatabase(paths.dbPath);
    try {
      const store = new PredictionStore(db);
      store.savePrediction({
        id: "sql-pred-1",
        agent: "claude",
        sessionId: "sess-sql",
        projectKey,
        decision: "SUGGEST",
        suggestion: "Run npm run build",
        suggestionSha256: "abc",
        kind: "verify",
        confidence: 0.88,
        reasoning: "verify build",
        model: "claude-sonnet-4-5",
        cacheMetrics: {
          status: "verified_hit",
          prefixConsistent: true,
          inputTokens: 200,
          cachedInputTokens: 800,
          cacheCreationInputTokens: 0,
          outputTokens: 25,
          hitRate: 0.8,
          latencyMs: 200,
          extraCostUsd: null,
        },
        stale: false,
        deliveryStatus: "clipboard",
        createdAt: nowIso,
      });
    } finally {
      db.close();
    }

    const sqlReport = buildStatuslineReport({
      sessionId: "sess-sql",
      paths,
      env,
      platform: "linux",
    });
    assert.equal(sqlReport.snapshotSource, "sqlite_readonly");
    assert.equal(sqlReport.viewModel.clipboardReady, false);
    assert.equal(sqlReport.viewModel.state, "queued");
    assert.equal(sqlReport.viewModel.kvCacheHitRate, 0.8);
    assert.ok(!sqlReport.text.includes("to paste"));
  });
});

describe("statusline: Claude Code installer/doctor wiring & Pi extension native status", () => {
  it("installs, preserves custom user statusLine, supports --force-statusline/--no-statusline, and uninstalls cleanly", async () => {
    const claudeDir = makeTempDir("tab-claude-sl-");
    const settingsPath = join(claudeDir, "settings.json");

    // 1. Default install wires statusLine + hooks and reports ok in doctor
    const adapter = new ClaudeAdapter({
      claudeConfigDir: claudeDir,
      probeBinary: () => ({ found: true, binaryPath: "/usr/bin/claude", version: "2.1.358" }),
    });
    await adapter.install({ scope: "user", tabBinPath: "/usr/local/bin/tab" });
    const installed = JSON.parse(readFileSync(settingsPath, "utf8")) as Record<string, unknown>;
    assert.deepEqual(installed.statusLine, {
      type: "command",
      command: "/usr/local/bin/tab statusline",
    });
    const inspect1 = inspectClaudeSettingsHooks(settingsPath);
    assert.equal(inspect1.hasStatusLine, true);
    assert.equal(inspect1.hasCustomStatusLine, false);
    const doc1 = await adapter.doctor();
    assert.ok(doc1.checks.some((c) => c.name === "statusline_installed" && c.status === "ok"));

    // Idempotent second install
    const secondPlan = await adapter.planInstall({ scope: "user", tabBinPath: "/usr/local/bin/tab" });
    assert.equal(secondPlan.changes[0]?.action, "unchanged");

    // Clean uninstall removes tab-owned statusLine
    await adapter.uninstall({ scope: "user" });
    const afterUninstall = JSON.parse(readFileSync(settingsPath, "utf8")) as Record<string, unknown>;
    assert.equal("statusLine" in afterUninstall, false);

    // 2. Existing custom user statusLine is preserved safely with manualSteps note
    writeFileSync(
      settingsPath,
      JSON.stringify({
        theme: "dark",
        statusLine: { type: "command", command: "~/.claude/my-custom-statusline.sh" },
      }),
      "utf8",
    );
    const preservePlan = await adapter.install({ scope: "user", tabBinPath: "/usr/local/bin/tab" });
    assert.ok(preservePlan.manualSteps?.some((s) => s.includes("Preserved existing custom")));
    const afterPreserve = JSON.parse(readFileSync(settingsPath, "utf8")) as Record<string, unknown>;
    assert.deepEqual(afterPreserve.statusLine, {
      type: "command",
      command: "~/.claude/my-custom-statusline.sh",
    });
    const docCustom = await adapter.doctor();
    assert.ok(docCustom.checks.some((c) => c.name === "statusline_installed" && c.status === "info"));

    // Uninstall MUST NOT remove custom user statusLine
    await adapter.uninstall({ scope: "user" });
    const afterUninstallCustom = JSON.parse(readFileSync(settingsPath, "utf8")) as Record<string, unknown>;
    assert.deepEqual(afterUninstallCustom.statusLine, {
      type: "command",
      command: "~/.claude/my-custom-statusline.sh",
    });

    // 3. --force-statusline overwrites custom statusLine
    await adapter.install({
      scope: "user",
      tabBinPath: "/usr/local/bin/tab",
      installStatusline: "force",
    });
    const afterForce = JSON.parse(readFileSync(settingsPath, "utf8")) as Record<string, unknown>;
    assert.deepEqual(afterForce.statusLine, {
      type: "command",
      command: "/usr/local/bin/tab statusline",
    });
  });

  it("wires Pi extension setStatus with KV cache hit rate + truthful paste hint and clears on input/agent_start", async () => {
    const tabHome = makeTempDir("tab-pi-sl-home-");
    const repoDir = makeTempDir("tab-pi-sl-repo-");
    const env = { ...process.env, TAB_HOME: tabHome };
    const paths = resolveTabPaths(undefined, env);
    const db = openTabDatabase(paths.dbPath);

    try {
      const piStatuses: Array<{ id: string; text: string | undefined }> = [];
      const clipboard = new ClipboardManager({
        config: { mode: "always", allowRemoteSsh: false, osc52: false },
        db,
        deps: {
          platform: "darwin",
          env: {},
          hasCommand: (cmd) => cmd === "pbcopy" || cmd === "osascript",
          runCommand: async (cmd) => {
            if (cmd === "osascript") return { ok: true, exitCode: 0, stdout: "5\n" };
            return { ok: true, exitCode: 0, stdout: "" };
          },
          now: () => Date.now(),
        },
      });
      const registry = new AdapterRegistry([new PiAdapter({ env })]);
      const orchestrator = new TabOrchestrator({ registry, db, clipboard, paths, env });

      const handlers = new Map<string, PiEventHandler[]>();
      const mockPi: PiExtensionAPI = {
        on(event, handler) {
          const list = handlers.get(event) ?? [];
          list.push(handler);
          handlers.set(event, list);
        },
      };
      const piModel: PiModel = { id: "claude-sonnet-4-5", provider: "anthropic", api: "anthropic-messages" };
      const piCtx: PiExtensionContext = {
        cwd: repoDir,
        model: piModel,
        isIdle: () => true,
        ui: {
          setStatus(id, text) {
            piStatuses.push({ id, text });
          },
        },
        sessionManager: {
          getCwd: () => repoDir,
          getSessionId: () => "pi-sl-1",
          getSessionFile: () => undefined,
          getLeafId: () => "leaf-1",
          getBranch: () => [],
          buildSessionProjection: () => ({ entries: [], messages: [] }),
        },
        modelRegistry: {
          streamSimple: () => ({
            result: async (): Promise<PiAssistantMessage> => ({
              role: "assistant",
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    decision: "SUGGEST",
                    suggestion: "Run npm test now",
                    kind: "verify",
                    confidence: 0.92,
                    reasoning: "Code updated.",
                  }),
                },
              ],
              model: "claude-sonnet-4-5",
              provider: "anthropic",
              stopReason: "stop",
              usage: { input: 100, output: 30, cacheRead: 900, cacheWrite: 0, totalTokens: 1030 },
              timestamp: Date.now(),
            }),
          }),
        },
      };

      const controller = tabPiExtension(mockPi, createPiRuntimeDeps(orchestrator));
      for (const h of handlers.get("agent_settled") ?? []) {
        await h({ type: "agent_settled", aborted: false }, piCtx);
      }
      await controller.waitForPendingPrediction();

      const lastStatus = piStatuses[piStatuses.length - 1];
      assert.equal(lastStatus?.id, "tab-intent");
      assert.ok(lastStatus?.text?.includes("KV 90%"));
      assert.ok(lastStatus?.text?.includes('Next: "Run npm test now"'));
      assert.ok(lastStatus?.text?.includes("copied — "));
      assert.ok(lastStatus?.text?.includes("to paste"));

      // User input clears stale status immediately
      for (const h of handlers.get("input") ?? []) {
        await h({ type: "input" }, piCtx);
      }
      assert.equal(piStatuses[piStatuses.length - 1]?.text, undefined);

      // Direct formatter check when clipboard failed (must NOT claim copied/paste)
      const failedPi = formatPiStatusline(
        makeSnapshot({
          deliveryStatus: "queue_only",
          clipboard: { written: false, status: "failed" },
        }),
        { platform: "darwin", nowMs: Date.parse("2026-12-31T12:01:00.000Z") },
      );
      assert.ok(failedPi.includes("clipboard failed"));
      assert.ok(!failedPi.includes("to paste"));
    } finally {
      db.close();
    }
  });
});

describe("statusline: Antigravity native statusLine installer & stdin JSON", () => {
  it("installs, preserves custom user statusLine, supports --force-statusline/--no-statusline, and cleanly uninstalls in ~/.gemini/antigravity-cli/settings.json", async () => {
    const fakeHome = makeTempDir("tab-agy-sl-home-");
    const geminiConfigDir = join(fakeHome, ".gemini", "config");
    const agySettingsDir = join(fakeHome, ".gemini", "antigravity-cli");
    const settingsPath = join(agySettingsDir, "settings.json");

    const adapter = new AntigravityAdapter({
      env: { HOME: fakeHome },
      probeBinary: () => ({ found: true, binaryPath: "/usr/bin/agy", version: "1.5.30" }),
    });

    // 1. Default install creates hooks.json AND ~/.gemini/antigravity-cli/settings.json statusLine
    const plan1 = await adapter.install({ scope: "user", tabBinPath: "/usr/local/bin/tab" });
    assert.equal(plan1.changes.length, 2);
    assert.equal(plan1.changes[0]?.filePath, join(geminiConfigDir, "hooks.json"));
    assert.equal(plan1.changes[1]?.filePath, settingsPath);
    assert.equal(existsSync(settingsPath), true);

    const installed = JSON.parse(readFileSync(settingsPath, "utf8")) as Record<string, unknown>;
    assert.deepEqual(installed.statusLine, {
      type: "command",
      command: "/usr/local/bin/tab statusline --agent antigravity",
      enabled: true,
      stack_with_default: true,
    });
    const inspect1 = inspectAntigravitySettingsStatusLine(settingsPath);
    assert.equal(inspect1.hasStatusLine, true);
    assert.equal(inspect1.enabled, true);
    assert.equal(inspect1.hasCustomStatusLine, false);

    const doc1 = await adapter.doctor();
    assert.ok(doc1.checks.some((c) => c.name === "statusline_installed" && c.status === "ok"));

    // Idempotent second plan
    const plan2 = await adapter.planInstall({ scope: "user", tabBinPath: "/usr/local/bin/tab" });
    assert.equal(plan2.changes[0]?.action, "unchanged");
    assert.equal(plan2.changes[1]?.action, "unchanged");

    // Clean uninstall removes tab-owned statusLine while preserving sibling keys
    writeFileSync(
      settingsPath,
      JSON.stringify({ ...installed, theme: "midnight", telemetry: false }, null, 2),
      "utf8",
    );
    await adapter.uninstall({ scope: "user" });
    const afterUninstall = JSON.parse(readFileSync(settingsPath, "utf8")) as Record<string, unknown>;
    assert.equal("statusLine" in afterUninstall, false);
    assert.equal(afterUninstall.theme, "midnight");
    assert.equal(afterUninstall.telemetry, false);

    // 2. Existing custom user statusLine is preserved safely with manualSteps
    writeFileSync(
      settingsPath,
      JSON.stringify({
        theme: "midnight",
        statusLine: { type: "command", command: "~/bin/my-agy-status.sh", enabled: true },
      }),
      "utf8",
    );
    const preservePlan = await adapter.install({ scope: "user", tabBinPath: "/usr/local/bin/tab" });
    assert.ok(preservePlan.manualSteps?.some((s) => s.includes("Preserved existing custom Antigravity")));
    const afterPreserve = JSON.parse(readFileSync(settingsPath, "utf8")) as Record<string, unknown>;
    assert.deepEqual(afterPreserve.statusLine, {
      type: "command",
      command: "~/bin/my-agy-status.sh",
      enabled: true,
    });
    const docCustom = await adapter.doctor();
    assert.ok(docCustom.checks.some((c) => c.name === "statusline_installed" && c.status === "info"));

    // Uninstall MUST NOT remove custom user statusLine
    await adapter.uninstall({ scope: "user" });
    const afterUninstallCustom = JSON.parse(readFileSync(settingsPath, "utf8")) as Record<string, unknown>;
    assert.deepEqual(afterUninstallCustom.statusLine, {
      type: "command",
      command: "~/bin/my-agy-status.sh",
      enabled: true,
    });

    // 3. --force-statusline replaces custom statusLine while preserving theme
    await adapter.install({
      scope: "user",
      tabBinPath: "/usr/local/bin/tab",
      installStatusline: "force",
    });
    const afterForce = JSON.parse(readFileSync(settingsPath, "utf8")) as Record<string, unknown>;
    assert.equal(afterForce.theme, "midnight");
    assert.deepEqual(afterForce.statusLine, {
      type: "command",
      command: "/usr/local/bin/tab statusline --agent antigravity",
      enabled: true,
      stack_with_default: true,
    });

    // 4. --no-statusline leaves settings.json untouched
    await adapter.uninstall({ scope: "user" });
    const noSlPlan = await adapter.install({
      scope: "user",
      tabBinPath: "/usr/local/bin/tab",
      installStatusline: false,
    });
    assert.equal(noSlPlan.changes.length, 1);
    const afterNoSl = JSON.parse(readFileSync(settingsPath, "utf8")) as Record<string, unknown>;
    assert.equal("statusLine" in afterNoSl, false);
  });

  it("parses Antigravity stdin JSON (terminal_width, model, plan_tier, vcs, workspace, context_window, quota) and auto-detects agent", () => {
    const tabHome = makeTempDir("tab-agy-stdin-home-");
    const repoDir = makeTempDir("tab-agy-stdin-repo-");
    const env = { ...process.env, TAB_HOME: tabHome };
    const paths = resolveTabPaths(undefined, env);
    const projectKey = deriveProjectIdentity(repoDir).projectKey;
    const nowMs = Date.parse("2026-12-31T12:02:00.000Z");

    recordStatuslineSnapshot(
      paths,
      makeSnapshot({
        agent: "antigravity",
        sessionId: "agy-conv-7",
        projectKey,
        createdAt: "2026-12-31T12:01:00.000Z",
        updatedAt: "2026-12-31T12:01:00.000Z",
      }),
    );

    const agyStdin = JSON.stringify({
      terminal_width: 96,
      conversation_id: "agy-conv-7",
      model: { id: "gemini-2.5-pro", display_name: "Gemini 2.5 Pro" },
      plan_tier: "pro",
      vcs: { branch: "feat/statusline", dirty: true },
      workspace: { current_dir: repoDir },
      context_window: {
        context_window_size: 1000000,
        used_percentage: 18,
        current_usage: {
          input_tokens: 2000,
          cached_read_tokens: 8000,
          output_tokens: 150,
        },
      },
      quota: { remaining_percentage: 92 },
    });

    const parsedRes = parseHostStatuslineStdin(agyStdin);
    assert.equal(parsedRes.parseError, undefined);
    assert.equal(parsedRes.parsed?.detectedAgent, "antigravity");
    assert.equal(parsedRes.parsed?.terminalWidth, 96);
    assert.equal(parsedRes.parsed?.planTier, "pro");
    assert.equal(parsedRes.parsed?.vcs?.branch, "feat/statusline");
    assert.equal(parsedRes.parsed?.vcs?.dirty, true);
    assert.equal(parsedRes.parsed?.quota?.remainingPercentage, 92);
    assert.equal(parsedRes.parsed?.cache?.hitRate, 0.8);

    const report = buildStatuslineReport({
      stdinText: agyStdin,
      paths,
      env,
      platform: "darwin",
      nowMs,
      isClipboardOwnerLive: () => true,
    });
    assert.equal(report.effectiveWidth, 96);
    assert.equal(report.snapshot?.agent, "antigravity");
    assert.equal(report.viewModel.kvCacheAgeLabel, "1m");
    assert.ok(report.text.includes("KV 80% (1m)"));
    assert.ok(report.text.includes("Cmd+V"));
    assert.ok(displayWidth(report.text) <= 96);
  });

  it("prints Claude Code, Antigravity, and Pi statusline integrations in CLI help without Codex/tmux", async () => {
    let helpOut = "";
    const code = await runCli(["statusline", "--help"], {
      stdout: (s) => {
        helpOut += s;
      },
    });
    assert.equal(code, 0);
    assert.match(helpOut, /Claude Code/);
    assert.match(helpOut, /Antigravity/);
    assert.match(helpOut, /Pi:/);
    assert.doesNotMatch(helpOut, /codex/i);
    assert.doesNotMatch(helpOut, /tmux/i);
  });
});

describe("statusline: responsive width truncation, freshness indicator, stalled-stdin guard & Pi shortcut", () => {
  it("always preserves KV cache hit % and truthful paste hint intact across narrow terminal widths", () => {
    const nowMs = Date.parse("2026-12-31T12:00:42.000Z");
    const snap = makeSnapshot({
      suggestion: "Refactor the entire authentication middleware pipeline and add integration tests for every route",
    });
    const vm = resolveStatuslineViewModel({
      host: {
        modelDisplayName: "Claude Opus 4.6",
        contextUsedPercentage: 64,
        cache: {
          inputTokens: 1000,
          cacheReadTokens: 9000,
          cacheCreationTokens: 0,
          outputTokens: 100,
          totalPromptTokens: 10000,
          hitRate: 0.9,
        },
      },
      snapshot: snap,
      activeClipboard: {
        predictionId: snap.predictionId,
        sessionId: snap.sessionId,
        backend: "pbcopy",
        writtenAt: snap.createdAt,
      },
      clipboardOwnershipLive: true,
      platform: "darwin",
      nowMs,
    });

    assert.equal(vm.kvCacheAgeLabel, "42s");
    assert.equal(formatFreshnessAge(0), "0s");
    assert.equal(formatFreshnessAge(125_000), "2m");
    assert.equal(formatFreshnessAge(7_200_000), "2h");

    // Host-only without snapshot must NOT fabricate a freshness age
    const hostOnlyVm = resolveStatuslineViewModel({
      host: {
        modelDisplayName: "Opus 4.6",
        cache: { inputTokens: 100, cacheReadTokens: 900, cacheCreationTokens: 0, outputTokens: 20, totalPromptTokens: 1000, hitRate: 0.9 },
      },
      snapshot: null,
      platform: "darwin",
      nowMs,
    });
    assert.equal(hostOnlyVm.kvCacheAgeLabel, null);

    for (const width of [65, 50, 40, 28]) {
      const rendered = renderStatuslineText(vm, { width });
      assert.ok(
        displayWidth(rendered) <= width,
        `rendered width ${displayWidth(rendered)} exceeded ${width}: ${rendered}`,
      );
      assert.ok(rendered.includes("KV 90%"), `KV cache hit % clipped at width ${width}: ${rendered}`);
      assert.ok(rendered.includes("Cmd+V"), `paste hint clipped at width ${width}: ${rendered}`);
    }
  });

  it("times out cleanly on a stalled non-TTY stdin pipe without hanging (unit + CLI subprocess)", async () => {
    // 1. Direct unit test with a PassThrough stream that never closes
    const stalled = new PassThrough();
    let paused = false;
    const origPause = stalled.pause.bind(stalled);
    stalled.pause = () => {
      paused = true;
      return origPause();
    };
    const started = Date.now();
    const text = await readStdinTextSafely(60, stalled);
    const elapsed = Date.now() - started;
    assert.equal(text, "");
    assert.equal(paused, true);
    assert.ok(elapsed < 1000, `stalled stdin took too long: ${elapsed}ms`);

    // 2. Subprocess CLI test: open stdin pipe that never sends EOF must still exit 0 promptly
    const cliDist = join(process.cwd(), "dist", "cli", "index.js");
    if (existsSync(cliDist)) {
      const tabHome = makeTempDir("tab-stalled-cli-");
      const subStarted = Date.now();
      const result = await new Promise<{ code: number | null; stdout: string }>((resolvePromise, rejectPromise) => {
        const child = spawn(process.execPath, [cliDist, "statusline", "--json"], {
          env: { ...process.env, TAB_HOME: tabHome },
          stdio: ["pipe", "pipe", "pipe"],
        });
        let stdout = "";
        child.stdout.on("data", (d: Buffer) => {
          stdout += d.toString("utf8");
        });
        const killTimer = setTimeout(() => {
          child.kill("SIGKILL");
          rejectPromise(new Error("CLI hung on stalled stdin pipe"));
        }, 3000);
        child.on("close", (code) => {
          clearTimeout(killTimer);
          resolvePromise({ code, stdout });
        });
        // Intentionally do NOT call child.stdin.end() to simulate a stalled host pipe!
      });
      const subElapsed = Date.now() - subStarted;
      assert.equal(result.code, 0);
      const parsed = JSON.parse(result.stdout);
      assert.equal(parsed.viewModel.state, "idle");
      assert.ok(subElapsed < 2500, `stalled CLI subprocess took ${subElapsed}ms`);
    }
  });

  it("supports optional Pi shortcut (alt+y) to accept latest prediction into setEditorText and clears status on session_shutdown", async () => {
    const tabHome = makeTempDir("tab-pi-shortcut-home-");
    const repoDir = makeTempDir("tab-pi-shortcut-repo-");
    const env = { ...process.env, TAB_HOME: tabHome };
    const paths = resolveTabPaths(undefined, env);
    const db = openTabDatabase(paths.dbPath);

    try {
      const handlers = new Map<string, PiEventHandler[]>();
      const shortcuts = new Map<string, (ctx: PiExtensionContext) => void | Promise<void>>();
      const statuses: Array<string | undefined> = [];
      let editorText = "";

      const mockPi: PiExtensionAPI = {
        on(event, handler) {
          const list = handlers.get(event) ?? [];
          list.push(handler);
          handlers.set(event, list);
        },
        registerShortcut(key, opts) {
          shortcuts.set(key, opts.handler);
        },
      };

      const registry = new AdapterRegistry([new PiAdapter({ env })]);
      const orchestrator = new TabOrchestrator({ registry, db, paths, env });

      const piCtx: PiExtensionContext = {
        cwd: repoDir,
        model: { id: "claude-sonnet-4-5", provider: "anthropic", api: "anthropic-messages" },
        isIdle: () => true,
        ui: {
          setStatus(_id, text) {
            statuses.push(text);
          },
          setEditorText(text) {
            editorText = text;
          },
        },
        sessionManager: {
          getCwd: () => repoDir,
          getSessionId: () => "pi-shortcut-1",
          getSessionFile: () => undefined,
          getLeafId: () => "leaf-1",
          getBranch: () => [],
          buildSessionProjection: () => ({ entries: [], messages: [] }),
        },
        modelRegistry: {
          streamSimple: () => ({
            result: async (): Promise<PiAssistantMessage> => ({
              role: "assistant",
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    decision: "SUGGEST",
                    suggestion: "git diff --stat",
                    kind: "verify",
                    confidence: 0.9,
                    reasoning: "Check diff",
                  }),
                },
              ],
              model: "claude-sonnet-4-5",
              provider: "anthropic",
              stopReason: "stop",
              usage: { input: 100, output: 20, cacheRead: 900, cacheWrite: 0, totalTokens: 1020 },
              timestamp: Date.now(),
            }),
          }),
        },
      };

      const controller = tabPiExtension(mockPi, createPiRuntimeDeps(orchestrator));
      assert.ok(shortcuts.has(DEFAULT_PI_ACCEPT_SHORTCUT));

      for (const h of handlers.get("agent_settled") ?? []) {
        await h({ type: "agent_settled", aborted: false }, piCtx);
      }
      await controller.waitForPendingPrediction();
      assert.ok(statuses[statuses.length - 1]?.includes("git diff --stat"));

      // Trigger shortcut -> inserts directly into Pi editor and clears status
      await shortcuts.get(DEFAULT_PI_ACCEPT_SHORTCUT)?.(piCtx);
      assert.equal(editorText, "git diff --stat");
      assert.equal(statuses[statuses.length - 1], undefined);

      // Re-set a status and verify session_shutdown clears it
      statuses.push("stale-status");
      for (const h of handlers.get("session_shutdown") ?? []) {
        await h({ type: "session_shutdown" }, piCtx);
      }
      assert.equal(statuses[statuses.length - 1], undefined);
    } finally {
      db.close();
    }
  });
});
