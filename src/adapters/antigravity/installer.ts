/**
 * Idempotent hook installer/uninstaller for Antigravity CLI (`hooks.json`).
 *
 * CRITICAL path rules (verified from `https://antigravity.google/docs/hooks`):
 * - User scope hooks: `~/.gemini/config/hooks.json`
 * - Project scope hooks: `<projectCwd>/.agents/hooks.json`
 * - NEVER writes hooks into `~/.gemini/antigravity-cli/settings.json` (not loaded for hooks!).
 * - Native `statusLine` DOES live in `~/.gemini/antigravity-cli/settings.json`
 *   (`statusLine: { type: "command", command, enabled: true, stack_with_default: true }`).
 *
 * Strict camelCase protojson contract:
 * - Owns ONLY top-level key `"tab-intent-predictor"` and preserves all sibling
 *   named hook entries untouched.
 * - `Stop` is a flat handler array (runs synchronously in `agy`, `agy -p`, and `agy acp`,
 *   so the V1 Stop hook handler spawns a detached worker and immediately prints `{}` exit 0).
 * - `PreToolUse` is grouped (`matcher: "*"`, `hooks: [...]`); because user/workspace
 *   `PreToolUse` hooks FAIL OPEN on crash/non-zero exit/timeout, our guard handler wraps
 *   everything in `try/catch` and ALWAYS exits `0` with `{"decision":"deny",...}` when
 *   `TAB_PREDICT_BRANCH=1`, passing through `{}` exit `0` otherwise.
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { quoteShellArg, writeFileAtomic, type QuoteShellArgOptions } from "../../core/index.ts";
import {
  isPredictionBranchProcess,
  type HookInstallOptions,
  type HookInstallPlan,
  type StopHookFormattedOutput,
} from "../types.ts";

export const ANTIGRAVITY_HOOK_KEY = "tab-intent-predictor" as const;
export const ANTIGRAVITY_STOP_HOOK_ARGS = ["hook", "antigravity", "stop"] as const;
export const ANTIGRAVITY_PRETOOL_HOOK_ARGS = ["hook", "antigravity", "pretool-guard"] as const;
export const ANTIGRAVITY_STATUSLINE_ARGS = ["statusline", "--agent", "antigravity"] as const;

export interface AntigravityInstallerOptions {
  /** Override `~/.gemini/config` directory (primarily for tests). */
  geminiConfigDir?: string;
  /** Override `~/.gemini/antigravity-cli` settings directory (primarily for tests). */
  antigravitySettingsDir?: string;
  env?: NodeJS.ProcessEnv;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Build the command string for an Antigravity `hooks.json` command handler. */
export function buildAntigravityHookCommand(
  tabBinPath: string,
  args: readonly string[],
  quoteOptions?: NodeJS.Platform | QuoteShellArgOptions,
): string {
  const trimmed = tabBinPath.trim();
  const base = /\.(?:m?js|cjs|ts)$/i.test(trimmed)
    ? `node --disable-warning=ExperimentalWarning ${quoteShellArg(trimmed, quoteOptions)}`
    : quoteShellArg(trimmed, quoteOptions);
  return `${base} ${args.join(" ")}`;
}

/** Resolve `~/.gemini/config` directory (honoring `ANTIGRAVITY_CONFIG_DIR`, `GEMINI_CONFIG_DIR`, and `env.HOME`/`USERPROFILE`). */
export function getGeminiConfigDir(
  env: NodeJS.ProcessEnv = process.env,
  explicitDir?: string,
): string {
  if (explicitDir?.trim()) return resolve(explicitDir.trim());
  const fromEnv = env.ANTIGRAVITY_CONFIG_DIR?.trim() || env.GEMINI_CONFIG_DIR?.trim();
  if (fromEnv) return resolve(fromEnv);
  const home = env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
  return join(resolve(home), ".gemini", "config");
}

/** Resolve `~/.gemini/antigravity-cli` settings directory (honoring `ANTIGRAVITY_SETTINGS_DIR`, `ANTIGRAVITY_CLI_DATA_DIR`, and `HOME`/`USERPROFILE`). */
export function getAntigravitySettingsDir(
  env: NodeJS.ProcessEnv = process.env,
  explicitDir?: string,
): string {
  if (explicitDir?.trim()) return resolve(explicitDir.trim());
  const fromEnv = env.ANTIGRAVITY_SETTINGS_DIR?.trim() || env.ANTIGRAVITY_CLI_DATA_DIR?.trim();
  if (fromEnv) return resolve(fromEnv);
  const home = env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
  return join(resolve(home), ".gemini", "antigravity-cli");
}

/** Resolve Antigravity CLI `settings.json` path (`~/.gemini/antigravity-cli/settings.json`). */
export function resolveAntigravitySettingsPath(
  installerOptions: AntigravityInstallerOptions = {},
): string {
  const settingsDir = getAntigravitySettingsDir(
    installerOptions.env,
    installerOptions.antigravitySettingsDir,
  );
  return join(settingsDir, "settings.json");
}

/** Detect whether an Antigravity `statusLine.command` entry is owned by `tab`. */
export function isTabAntigravityStatusLineCommand(command: unknown): boolean {
  if (typeof command !== "string") return false;
  return /\btab\b[^\n]*\bstatusline\b|dist[/\\]cli[/\\]index\.js["']?\s+statusline\b|src[/\\]cli[/\\]index\.ts["']?\s+statusline\b/i.test(
    command,
  );
}

/** Inspect `~/.gemini/antigravity-cli/settings.json` for `tab`-owned or custom `statusLine` entries. */
export function inspectAntigravitySettingsStatusLine(filePath: string): {
  exists: boolean;
  hasStatusLine: boolean;
  hasCustomStatusLine: boolean;
  enabled: boolean;
  parseError?: string;
} {
  const loaded = readHooksObject(filePath);
  if (!loaded.exists) {
    return { exists: false, hasStatusLine: false, hasCustomStatusLine: false, enabled: false };
  }
  if (loaded.parseError) {
    return {
      exists: true,
      hasStatusLine: false,
      hasCustomStatusLine: false,
      enabled: false,
      parseError: loaded.parseError,
    };
  }
  const statusLine = isRecord(loaded.data.statusLine) ? loaded.data.statusLine : null;
  const hasStatusLine = Boolean(statusLine && isTabAntigravityStatusLineCommand(statusLine.command));
  const hasCustomStatusLine = Boolean(statusLine && !hasStatusLine);
  const enabled = hasStatusLine && statusLine?.enabled !== false;
  return { exists: true, hasStatusLine, hasCustomStatusLine, enabled };
}

/** Resolve target `hooks.json` path (`~/.gemini/config/hooks.json` or `<project>/.agents/hooks.json`). */
export function resolveAntigravityHooksPath(
  scope: "user" | "project",
  projectCwd?: string,
  installerOptions: AntigravityInstallerOptions = {},
): string {
  if (scope === "project") {
    const baseDir = projectCwd ? resolve(projectCwd) : process.cwd();
    return join(baseDir, ".agents", "hooks.json");
  }
  const configDir = getGeminiConfigDir(installerOptions.env, installerOptions.geminiConfigDir);
  return join(configDir, "hooks.json");
}

function readHooksObject(filePath: string): {
  exists: boolean;
  data: Record<string, unknown>;
  parseError?: string;
} {
  if (!existsSync(filePath)) {
    return { exists: false, data: {} };
  }
  const raw = readFileSync(filePath, "utf8");
  if (!raw.trim()) {
    return { exists: true, data: {} };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) {
      return {
        exists: true,
        data: {},
        parseError: `Expected top-level JSON object in ${filePath}`,
      };
    }
    return { exists: true, data: structuredClone(parsed) };
  } catch (err) {
    return {
      exists: true,
      data: {},
      parseError: `Failed to parse ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

function buildTabHookEntry(options: HookInstallOptions): Record<string, unknown> {
  const stopTimeout = options.syncStop
    ? Math.max(10, Math.ceil(options.stopTimeoutSeconds ?? 40))
    : 10;
  return {
    enabled: true,
    Stop: [
      {
        type: "command",
        command: buildAntigravityHookCommand(options.tabBinPath, ANTIGRAVITY_STOP_HOOK_ARGS),
        timeout: stopTimeout,
      },
    ],
    PreToolUse: [
      {
        matcher: "*",
        hooks: [
          {
            type: "command",
            command: buildAntigravityHookCommand(options.tabBinPath, ANTIGRAVITY_PRETOOL_HOOK_ARGS),
            timeout: 5,
          },
        ],
      },
    ],
  };
}

/** Inspect an Antigravity `hooks.json` file for `tab-intent-predictor`'s Stop and PreToolUse hooks. */
export function inspectAntigravityHooksFile(filePath: string): {
  exists: boolean;
  enabled: boolean;
  hasStopHook: boolean;
  hasPreToolGuard: boolean;
  parseError?: string;
} {
  const loaded = readHooksObject(filePath);
  if (!loaded.exists) {
    return { exists: false, enabled: false, hasStopHook: false, hasPreToolGuard: false };
  }
  if (loaded.parseError) {
    return {
      exists: true,
      enabled: false,
      hasStopHook: false,
      hasPreToolGuard: false,
      parseError: loaded.parseError,
    };
  }

  const entry = loaded.data[ANTIGRAVITY_HOOK_KEY];
  if (!isRecord(entry)) {
    return { exists: true, enabled: false, hasStopHook: false, hasPreToolGuard: false };
  }

  const enabled = entry.enabled !== false;
  const stopList = Array.isArray(entry.Stop) ? entry.Stop : [];
  const hasStopHook = stopList.some(
    (h) => isRecord(h) && typeof h.command === "string" && h.command.includes("hook antigravity stop"),
  );

  const preToolGroups = Array.isArray(entry.PreToolUse) ? entry.PreToolUse : [];
  let hasPreToolGuard = false;
  for (const group of preToolGroups) {
    if (!isRecord(group) || !Array.isArray(group.hooks)) continue;
    if (
      group.hooks.some(
        (h) =>
          isRecord(h) &&
          typeof h.command === "string" &&
          h.command.includes("hook antigravity pretool-guard"),
      )
    ) {
      hasPreToolGuard = true;
      break;
    }
  }

  return { exists: true, enabled, hasStopHook, hasPreToolGuard };
}

function serializeJson(obj: Record<string, unknown>): string {
  return `${JSON.stringify(obj, null, 2)}\n`;
}

/** Compute an idempotent dry-run plan for installing Antigravity CLI hooks and native statusLine. */
export function planAntigravityHookInstall(
  options: HookInstallOptions,
  installerOptions: AntigravityInstallerOptions = {},
): HookInstallPlan {
  const filePath = resolveAntigravityHooksPath(options.scope, options.projectCwd, installerOptions);
  const loaded = readHooksObject(filePath);
  const changes: HookInstallPlan["changes"] = [];
  const warnings: string[] = [];
  const manualSteps: string[] = [];

  if (loaded.parseError) {
    warnings.push(loaded.parseError);
    changes.push({
      filePath,
      action: "unchanged",
      description: `Cannot plan update: ${loaded.parseError}`,
    });
  } else {
    const next: Record<string, unknown> = structuredClone(loaded.data);
    next[ANTIGRAVITY_HOOK_KEY] = buildTabHookEntry(options);

    const desiredJson = serializeJson(next);
    const currentCanonical = loaded.exists ? serializeJson(loaded.data) : null;
    const action = !loaded.exists
      ? "create"
      : currentCanonical === desiredJson
        ? "unchanged"
        : "update";

    changes.push({
      filePath,
      action,
      description:
        action === "unchanged"
          ? "Antigravity CLI Stop and fail-safe PreToolUse hooks are already up to date."
          : `Install "${ANTIGRAVITY_HOOK_KEY}" Stop and fail-safe PreToolUse hooks in hooks.json.`,
      preview: desiredJson,
    });
  }

  // Native Antigravity `statusLine` lives in `~/.gemini/antigravity-cli/settings.json`
  const statuslineMode = options.installStatusline ?? true;
  if (statuslineMode !== false) {
    const settingsPath = resolveAntigravitySettingsPath(installerOptions);
    const loadedSettings = readHooksObject(settingsPath);
    if (loadedSettings.parseError) {
      warnings.push(loadedSettings.parseError);
      changes.push({
        filePath: settingsPath,
        action: "unchanged",
        description: `Cannot plan statusLine update: ${loadedSettings.parseError}`,
      });
    } else {
      const nextSettings: Record<string, unknown> = structuredClone(loadedSettings.data);
      const existingStatusLine = isRecord(nextSettings.statusLine) ? nextSettings.statusLine : null;
      const isExistingCustom =
        existingStatusLine !== null && !isTabAntigravityStatusLineCommand(existingStatusLine.command);

      if (isExistingCustom && statuslineMode !== "force") {
        manualSteps.push(
          "Preserved existing custom Antigravity `statusLine` in settings.json. Re-run with `tab install antigravity --force-statusline` to replace it, or call `tab statusline --agent antigravity` from your existing statusLine command.",
        );
        changes.push({
          filePath: settingsPath,
          action: "unchanged",
          description: "Preserved existing custom Antigravity statusLine in settings.json.",
        });
      } else {
        nextSettings.statusLine = {
          type: "command",
          command: buildAntigravityHookCommand(options.tabBinPath, ANTIGRAVITY_STATUSLINE_ARGS),
          enabled: true,
          stack_with_default: true,
        };
        const desiredSettingsJson = serializeJson(nextSettings);
        const currentSettingsCanonical = loadedSettings.exists
          ? serializeJson(loadedSettings.data)
          : null;
        const settingsAction = !loadedSettings.exists
          ? "create"
          : currentSettingsCanonical === desiredSettingsJson
            ? "unchanged"
            : "update";
        changes.push({
          filePath: settingsPath,
          action: settingsAction,
          description:
            settingsAction === "unchanged"
              ? "Antigravity CLI native statusLine is already up to date."
              : "Install Antigravity CLI native statusLine in ~/.gemini/antigravity-cli/settings.json.",
          preview: desiredSettingsJson,
        });
      }
    }
  }

  return {
    agent: "antigravity",
    changes,
    ...(manualSteps.length > 0 ? { manualSteps } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

/** Install Antigravity CLI Stop, PreToolUse guard hooks, and native statusLine idempotently. */
export function installAntigravityHooks(
  options: HookInstallOptions,
  installerOptions: AntigravityInstallerOptions = {},
): HookInstallPlan {
  const plan = planAntigravityHookInstall(options, installerOptions);
  if (plan.warnings && plan.warnings.length > 0) {
    throw new Error(plan.warnings.join("; "));
  }
  for (const change of plan.changes) {
    if ((change.action === "create" || change.action === "update") && change.preview) {
      writeFileAtomic(change.filePath, change.preview, 0o600);
    }
  }
  return plan;
}

/** Compute an idempotent dry-run plan for removing `"tab-intent-predictor"` from Antigravity `hooks.json` and tab-owned `statusLine` from `settings.json`. */
export function planAntigravityHookUninstall(
  options: Omit<HookInstallOptions, "tabBinPath">,
  installerOptions: AntigravityInstallerOptions = {},
): HookInstallPlan {
  const filePath = resolveAntigravityHooksPath(options.scope, options.projectCwd, installerOptions);
  const loaded = readHooksObject(filePath);
  const changes: HookInstallPlan["changes"] = [];
  const warnings: string[] = [];

  if (!loaded.exists) {
    changes.push({
      filePath,
      action: "unchanged",
      description: "Antigravity hooks.json does not exist; nothing to remove.",
    });
  } else if (loaded.parseError) {
    warnings.push(loaded.parseError);
    changes.push({
      filePath,
      action: "unchanged",
      description: `Cannot plan uninstall: ${loaded.parseError}`,
    });
  } else if (!(ANTIGRAVITY_HOOK_KEY in loaded.data)) {
    changes.push({
      filePath,
      action: "unchanged",
      description: `No "${ANTIGRAVITY_HOOK_KEY}" hook entry found.`,
    });
  } else {
    const next: Record<string, unknown> = structuredClone(loaded.data);
    delete next[ANTIGRAVITY_HOOK_KEY];
    const cleanedJson = serializeJson(next);
    changes.push({
      filePath,
      action: "update",
      description: `Removed "${ANTIGRAVITY_HOOK_KEY}" from hooks.json while preserving sibling hooks.`,
      preview: cleanedJson,
    });
  }

  // Cleanly remove ONLY tab-owned `statusLine` from `~/.gemini/antigravity-cli/settings.json`
  const settingsPath = resolveAntigravitySettingsPath(installerOptions);
  const loadedSettings = readHooksObject(settingsPath);
  if (loadedSettings.exists) {
    if (loadedSettings.parseError) {
      warnings.push(loadedSettings.parseError);
      changes.push({
        filePath: settingsPath,
        action: "unchanged",
        description: `Cannot plan statusLine uninstall: ${loadedSettings.parseError}`,
      });
    } else if (
      isRecord(loadedSettings.data.statusLine) &&
      isTabAntigravityStatusLineCommand(loadedSettings.data.statusLine.command)
    ) {
      const nextSettings: Record<string, unknown> = structuredClone(loadedSettings.data);
      delete nextSettings.statusLine;
      changes.push({
        filePath: settingsPath,
        action: "update",
        description: "Removed tab-owned statusLine from Antigravity settings.json while preserving all other settings.",
        preview: serializeJson(nextSettings),
      });
    }
  }

  return {
    agent: "antigravity",
    changes,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

/** Uninstall ONLY `"tab-intent-predictor"` from Antigravity `hooks.json` and tab-owned `statusLine` from `settings.json`. */
export function uninstallAntigravityHooks(
  options: Omit<HookInstallOptions, "tabBinPath">,
  installerOptions: AntigravityInstallerOptions = {},
): HookInstallPlan {
  const plan = planAntigravityHookUninstall(options, installerOptions);
  if (plan.warnings && plan.warnings.length > 0) {
    throw new Error(plan.warnings.join("; "));
  }
  for (const change of plan.changes) {
    if (change.action === "update" && change.preview) {
      writeFileAtomic(change.filePath, change.preview, 0o600);
    }
  }
  return plan;
}

/**
 * Fail-safe runtime handler for Antigravity CLI's `PreToolUse` guard hook.
 *
 * CRITICAL: User and workspace `PreToolUse` hooks in Antigravity CLI FAIL OPEN on
 * non-zero exit, crashes, or malformed JSON. Therefore, this handler wraps ALL logic
 * in `try/catch` and ALWAYS exits `0`:
 * - When `TAB_PREDICT_BRANCH=1`: ALWAYS emits strict camelCase `{"decision":"deny","reason":"..."}`
 *   with exit code `0`, even if stdin parsing fails!
 * - Otherwise (normal main session): passes through with `{}` and exit code `0`.
 */
export function evaluateAntigravityPreToolGuard(
  rawInput: unknown,
  env: NodeJS.ProcessEnv = process.env,
): StopHookFormattedOutput {
  const inPredictionBranch = (() => {
    try {
      return isPredictionBranchProcess(env);
    } catch {
      return false;
    }
  })();

  if (!inPredictionBranch) {
    return { exitCode: 0, stdout: "{}" };
  }

  let toolName = "tool";
  try {
    const parsed = typeof rawInput === "string" ? JSON.parse(rawInput) : rawInput;
    if (isRecord(parsed) && typeof parsed.toolName === "string" && parsed.toolName.trim()) {
      toolName = parsed.toolName.trim();
    }
  } catch {
    // Intentionally swallow parse errors and still return exit 0 + deny so the hook NEVER fails open.
  }

  return {
    exitCode: 0,
    stdout: JSON.stringify({
      decision: "deny",
      reason: `tab prediction branch is read-only; blocked ${toolName} execution.`,
    }),
  };
}
