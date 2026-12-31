import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  AdapterRegistry,
  AntigravityAdapter,
  ClaudeAdapter,
  DEFAULT_PI_ACCEPT_SHORTCUT,
  DEFAULT_STATUSLINE_TTL_MS,
  PiAdapter,
  TabOrchestrator,
  createPiRuntimeDeps,
  getAntigravitySettingsDir,
  isTabAntigravityStatusLineCommand,
  isTabClaudeStatusLineCommand,
  openTabDatabase,
  resolveAntigravitySettingsPath,
  resolveTabPaths,
  runCli,
  tabPiExtension,
  type PiAssistantMessage,
  type PiEventHandler,
  type PiExtensionAPI,
  type PiExtensionContext,
  type PiModel,
} from "../src/index.ts";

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

describe("P0/P1 regression #1: Antigravity settings.json isolation & project-scope gate", () => {
  it("derives isolated sibling antigravity-cli dir from geminiConfigDir / env config dirs and never touches real homedir()", async () => {
    const realHostSettings = join(homedir(), ".gemini", "antigravity-cli", "settings.json");
    const hostExistedBefore = existsSync(realHostSettings);
    const hostMtimeBefore = hostExistedBefore ? statSync(realHostSettings).mtimeMs : null;
    const hostContentBefore = hostExistedBefore ? readFileSync(realHostSettings, "utf8") : null;

    const root = makeTempDir("tab-agy-iso-");
    const customConfigDir = join(root, "custom-gemini", "config");
    const expectedSiblingSettings = join(root, "custom-gemini", "antigravity-cli", "settings.json");

    // 1. Explicit geminiConfigDir with empty env must stay isolated
    assert.equal(
      resolveAntigravitySettingsPath({ geminiConfigDir: customConfigDir, env: {} }),
      expectedSiblingSettings,
    );

    const adapter = new AntigravityAdapter({
      geminiConfigDir: customConfigDir,
      env: {},
      probeBinary: () => ({ found: true, binaryPath: "/usr/bin/agy", version: "1.5.30" }),
    });
    await adapter.install({ scope: "user", tabBinPath: "/usr/local/bin/tab" });
    assert.equal(existsSync(expectedSiblingSettings), true);
    await adapter.uninstall({ scope: "user" });

    // 2. Env ANTIGRAVITY_CONFIG_DIR / GEMINI_CONFIG_DIR also derive sibling dir
    const envDir = join(root, "env-gemini", "config");
    assert.equal(
      getAntigravitySettingsDir({ ANTIGRAVITY_CONFIG_DIR: envDir }),
      join(root, "env-gemini", "antigravity-cli"),
    );
    assert.equal(
      getAntigravitySettingsDir({ GEMINI_CONFIG_DIR: envDir }),
      join(root, "env-gemini", "antigravity-cli"),
    );
    // Explicit settings override still wins over config dir
    const explicitSettingsDir = join(root, "explicit-settings");
    assert.equal(
      getAntigravitySettingsDir(
        { ANTIGRAVITY_CONFIG_DIR: envDir, ANTIGRAVITY_SETTINGS_DIR: explicitSettingsDir },
      ),
      explicitSettingsDir,
    );

    // Real homedir() settings.json must be completely untouched
    if (!hostExistedBefore) {
      assert.equal(
        existsSync(realHostSettings),
        false,
        `Real host ${realHostSettings} must NEVER be created during isolated install/uninstall`,
      );
    } else {
      assert.equal(statSync(realHostSettings).mtimeMs, hostMtimeBefore);
      assert.equal(readFileSync(realHostSettings, "utf8"), hostContentBefore);
    }
  });

  it("gates user-global Antigravity settings.json statusLine strictly on scope === 'user'", async () => {
    const fakeHome = makeTempDir("tab-agy-proj-home-");
    const projectDir = makeTempDir("tab-agy-proj-repo-");
    const userSettingsPath = join(fakeHome, ".gemini", "antigravity-cli", "settings.json");

    const adapter = new AntigravityAdapter({
      env: { HOME: fakeHome },
      probeBinary: () => ({ found: true, binaryPath: "/usr/bin/agy", version: "1.5.30" }),
    });

    // Project-scoped install must NOT create/touch user-global settings.json and must emit manualSteps
    const installPlan = await adapter.install({
      scope: "project",
      projectCwd: projectDir,
      tabBinPath: "/usr/local/bin/tab",
    });
    assert.equal(installPlan.changes.length, 1);
    assert.equal(installPlan.changes[0]?.filePath, join(projectDir, ".agents", "hooks.json"));
    assert.equal(existsSync(userSettingsPath), false);
    assert.ok(
      installPlan.manualSteps?.some((s) => s.includes("project-scoped") && s.includes("statusLine")),
    );

    // Seed user-global settings.json with a tab-owned statusLine, then run project-scoped uninstall
    mkdirSync(join(fakeHome, ".gemini", "antigravity-cli"), { recursive: true });
    const seeded = JSON.stringify(
      {
        statusLine: {
          type: "command",
          command: "/usr/local/bin/tab statusline --agent antigravity",
          enabled: true,
          stack_with_default: true,
        },
      },
      null,
      2,
    );
    writeFileSync(userSettingsPath, seeded, "utf8");

    const uninstallPlan = await adapter.uninstall({
      scope: "project",
      projectCwd: projectDir,
    });
    assert.equal(uninstallPlan.changes.length, 1);
    assert.equal(uninstallPlan.changes[0]?.filePath, join(projectDir, ".agents", "hooks.json"));
    assert.equal(
      readFileSync(userSettingsPath, "utf8"),
      seeded,
      "Project-scoped uninstall must leave user-global Antigravity settings.json untouched",
    );
  });
});

describe("P0/P1 regression #2: strict anchored isTab*StatusLineCommand ownership detection", () => {
  it("accepts only direct tab / node cli statusline invocations and rejects compound wrappers and hyphenated scripts", () => {
    const valid = [
      "tab statusline",
      "tab statusline --agent antigravity",
      "/usr/local/bin/tab statusline",
      '"/path with spaces/tab.cmd" statusline --width 80',
      "C:\\bin\\tab.exe statusline",
      "node --disable-warning=ExperimentalWarning '/app/tab/dist/cli/index.js' statusline --agent antigravity",
      'node "/app/tab/src/cli/index.ts" statusline --color',
    ];
    for (const cmd of valid) {
      assert.equal(isTabClaudeStatusLineCommand(cmd), true, `expected Claude match for: ${cmd}`);
      assert.equal(isTabAntigravityStatusLineCommand(cmd), true, `expected Agy match for: ${cmd}`);
    }

    const rejected = [
      "my-bar.sh && tab statusline",
      "my-bar.sh || tab statusline",
      "my-bar | tab statusline",
      "sh -c 'my-bar; tab statusline'",
      "/usr/local/bin/my-tab-statusline.sh",
      "$(tab statusline)",
      "`tab statusline`",
      "tab statusline\necho extra",
      "tab statusline\recho extra",
      "tab statusline extra-positional",
      "/usr/local/bin/my-tab statusline",
      '"/usr/local/bin/tab statusline',
    ];
    for (const cmd of rejected) {
      assert.equal(isTabClaudeStatusLineCommand(cmd), false, `expected Claude reject for: ${cmd}`);
      assert.equal(isTabAntigravityStatusLineCommand(cmd), false, `expected Agy reject for: ${cmd}`);
    }
  });

  it("preserves compound user wrappers on install and uninstall for both Claude and Antigravity", async () => {
    const fakeHome = makeTempDir("tab-wrapper-home-");
    const claudeDir = join(fakeHome, ".claude");
    const agySettingsDir = join(fakeHome, ".gemini", "antigravity-cli");
    mkdirSync(claudeDir, { recursive: true });
    mkdirSync(agySettingsDir, { recursive: true });

    const claudeSettings = join(claudeDir, "settings.json");
    const agySettings = join(agySettingsDir, "settings.json");

    const claudeAdapter = new ClaudeAdapter({ claudeConfigDir: claudeDir, env: { HOME: fakeHome } });
    const agyAdapter = new AntigravityAdapter({ env: { HOME: fakeHome } });

    for (const customCmd of [
      "my-bar.sh && tab statusline",
      "my-bar | tab statusline",
      "/usr/local/bin/my-tab-statusline.sh",
    ]) {
      writeFileSync(
        claudeSettings,
        JSON.stringify({ statusLine: { type: "command", command: customCmd } }, null, 2),
        "utf8",
      );
      writeFileSync(
        agySettings,
        JSON.stringify({ statusLine: { type: "command", command: customCmd, enabled: true } }, null, 2),
        "utf8",
      );

      await claudeAdapter.install({ scope: "user", tabBinPath: "/usr/local/bin/tab" });
      await agyAdapter.install({ scope: "user", tabBinPath: "/usr/local/bin/tab" });

      assert.equal(
        (JSON.parse(readFileSync(claudeSettings, "utf8")) as { statusLine?: { command?: string } }).statusLine?.command,
        customCmd,
      );
      assert.equal(
        (JSON.parse(readFileSync(agySettings, "utf8")) as { statusLine?: { command?: string } }).statusLine?.command,
        customCmd,
      );

      await claudeAdapter.uninstall({ scope: "user" });
      await agyAdapter.uninstall({ scope: "user" });

      assert.equal(
        (JSON.parse(readFileSync(claudeSettings, "utf8")) as { statusLine?: { command?: string } }).statusLine?.command,
        customCmd,
      );
      assert.equal(
        (JSON.parse(readFileSync(agySettings, "utf8")) as { statusLine?: { command?: string } }).statusLine?.command,
        customCmd,
      );
    }
  });
});

describe("P0/P1 regression #3: tab v2 enable/disable preserves --no-statusline opt-out", () => {
  it("does not install or mutate statusLine when toggling V2 after --no-statusline install", async () => {
    const fakeHome = makeTempDir("tab-v2-nosl-home-");
    const tabHome = join(fakeHome, ".tab");
    const claudeDir = join(fakeHome, ".claude");
    const agySettingsPath = join(fakeHome, ".gemini", "antigravity-cli", "settings.json");
    const claudeSettingsPath = join(claudeDir, "settings.json");
    const env = { ...process.env, HOME: fakeHome, TAB_HOME: tabHome };

    const claudeAdapter = new ClaudeAdapter({
      claudeConfigDir: claudeDir,
      env,
      probeBinary: () => ({ found: true, binaryPath: "/usr/bin/claude", version: "2.1.358" }),
    });
    const agyAdapter = new AntigravityAdapter({
      env,
      probeBinary: () => ({ found: true, binaryPath: "/usr/bin/agy", version: "1.5.30" }),
    });
    const registry = new AdapterRegistry([claudeAdapter, agyAdapter]);

    await claudeAdapter.install({ scope: "user", tabBinPath: "/usr/local/bin/tab", installStatusline: false });
    await agyAdapter.install({ scope: "user", tabBinPath: "/usr/local/bin/tab", installStatusline: false });
    const assertStatuslineAbsent = (phase: string): void => {
      assert.equal("statusLine" in JSON.parse(readFileSync(claudeSettingsPath, "utf8")), false, `${phase}: Claude statusLine must remain absent`);
      assert.equal(existsSync(agySettingsPath), false, `${phase}: Antigravity settings.json must remain absent`);
    };
    assertStatuslineAbsent("after --no-statusline install");

    assert.equal(
      await runCli(["v2", "enable", "--confirm", "--force", "--reason", "regression test", "--json"], {
        env, registry, cwd: fakeHome, stdout: () => {}, stderr: () => {},
      }),
      0,
    );
    assertStatuslineAbsent("after tab v2 enable");

    assert.equal(
      await runCli(["v2", "disable", "--json"], {
        env, registry, cwd: fakeHome, stdout: () => {}, stderr: () => {},
      }),
      0,
    );
    assertStatuslineAbsent("after tab v2 disable");
  });
});

describe("P0/P1 regression #4: Pi extension abort race & shortcut editor/TTL guards", () => {
  it("does not re-populate cleared status or latestSuggestion when aborted while prediction resolves", async () => {
    const tabHome = makeTempDir("tab-pi-abort-home-");
    const repoDir = makeTempDir("tab-pi-abort-repo-");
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

      let resolveStream!: (msg: PiAssistantMessage) => void;
      const streamPromise = new Promise<PiAssistantMessage>((res) => {
        resolveStream = res;
      });

      const piModel: PiModel = { id: "claude-sonnet-4-5", provider: "anthropic", api: "anthropic-messages" };
      const piCtx: PiExtensionContext = {
        cwd: repoDir,
        model: piModel,
        isIdle: () => true,
        ui: {
          setStatus(_id, text) {
            statuses.push(text);
          },
          setEditorText(text) {
            editorText = text;
          },
          getEditorText() {
            return editorText;
          },
        },
        sessionManager: {
          getCwd: () => repoDir,
          getSessionId: () => "pi-abort-1",
          getSessionFile: () => undefined,
          getLeafId: () => "leaf-1",
          getBranch: () => [],
          buildSessionProjection: () => ({ entries: [], messages: [] }),
        },
        modelRegistry: {
          streamSimple: () => ({
            result: () => streamPromise,
          }),
        },
      };

      const registry = new AdapterRegistry([new PiAdapter({ env })]);
      const orchestrator = new TabOrchestrator({ registry, db, paths, env });
      const controller = tabPiExtension(mockPi, createPiRuntimeDeps(orchestrator));

      for (const h of handlers.get("agent_settled") ?? []) {
        await h({ type: "agent_settled", aborted: false }, piCtx);
      }

      // User starts typing -> aborts prediction and clears status bar
      for (const h of handlers.get("input") ?? []) {
        await h({ type: "input" }, piCtx);
      }
      const statusCountAfterInput = statuses.length;
      assert.equal(statuses[statuses.length - 1], undefined);

      // Now the in-flight stream resolves late
      resolveStream({
        role: "assistant",
        content: [
          {
            type: "text",
            text: JSON.stringify({
              decision: "SUGGEST",
              suggestion: "stale late suggestion",
              kind: "verify",
              confidence: 0.9,
              reasoning: "Late",
            }),
          },
        ],
        model: "claude-sonnet-4-5",
        provider: "anthropic",
        stopReason: "stop",
        usage: { input: 100, output: 20, cacheRead: 900, cacheWrite: 0, totalTokens: 1020 },
        timestamp: Date.now(),
      });

      await controller.waitForPendingPrediction();

      // Status bar MUST NOT be re-populated after abort
      assert.equal(
        statuses.length,
        statusCountAfterInput,
        `Aborted prediction must not re-populate status bar: ${JSON.stringify(statuses)}`,
      );
      // Shortcut MUST NOT insert the aborted suggestion
      await shortcuts.get(DEFAULT_PI_ACCEPT_SHORTCUT)?.(piCtx);
      assert.equal(editorText, "");
    } finally {
      db.close();
    }
  });

  it("skips setEditorText when user has non-empty editor text or suggestion exceeded TTL", async () => {
    const repoDir = makeTempDir("tab-pi-guards-repo-");
    let currentNow = 1_700_000_000_000;
    const handlers = new Map<string, PiEventHandler[]>();
    const shortcuts = new Map<string, (ctx: PiExtensionContext) => void | Promise<void>>();
    const statuses: Array<string | undefined> = [];
    let editorText = "user is typing something";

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
        getEditorText() {
          return editorText;
        },
      },
      sessionManager: {
        getCwd: () => repoDir,
        getSessionId: () => "pi-guard-1",
        getSessionFile: () => undefined,
        getLeafId: () => "leaf-1",
        getBranch: () => [],
        buildSessionProjection: () => ({ entries: [], messages: [] }),
      },
      modelRegistry: {
        streamSimple: () => {
          throw new Error("should not be called");
        },
      },
    };

    const controller = tabPiExtension(mockPi, {
      disableDefaultBootstrap: true,
      now: () => currentNow,
      onSettled: async (_stopEvent, handle) => {
        handle.setLatestSuggestion?.("Run npm test");
        handle.ctx.ui?.setStatus?.("tab-intent", 'tab │ KV 90% │ Next: "Run npm test"');
      },
    });

    // 1. Trigger settled prediction
    for (const h of handlers.get("agent_settled") ?? []) {
      await h({ type: "agent_settled", aborted: false }, piCtx);
    }
    await controller.waitForPendingPrediction();

    // 2. Non-empty editor text -> shortcut must NOT clobber user's draft
    await shortcuts.get(DEFAULT_PI_ACCEPT_SHORTCUT)?.(piCtx);
    assert.equal(editorText, "user is typing something");

    // 3. Advance clock past DEFAULT_STATUSLINE_TTL_MS and empty the editor -> expired suggestion must NOT be inserted
    editorText = "";
    currentNow += DEFAULT_STATUSLINE_TTL_MS + 1;
    await shortcuts.get(DEFAULT_PI_ACCEPT_SHORTCUT)?.(piCtx);
    assert.equal(editorText, "");
    assert.equal(statuses[statuses.length - 1], undefined);

    // 4. Fresh suggestion with empty editor -> shortcut inserts cleanly
    for (const h of handlers.get("agent_settled") ?? []) {
      await h({ type: "agent_settled", aborted: false }, piCtx);
    }
    await controller.waitForPendingPrediction();
    await shortcuts.get(DEFAULT_PI_ACCEPT_SHORTCUT)?.(piCtx);
    assert.equal(editorText, "Run npm test");
  });
});
