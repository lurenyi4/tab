/**
 * Antigravity CLI native `statusLine` installer/uninstaller helpers for
 * `~/.gemini/antigravity-cli/settings.json`.
 *
 * Strictly isolated from real `homedir()` whenever `geminiConfigDir` or
 * `ANTIGRAVITY_CONFIG_DIR` / `GEMINI_CONFIG_DIR` is provided without an
 * explicit settings-dir override, and gated strictly on `scope === "user"`.
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { quoteShellArg, type QuoteShellArgOptions } from "../../core/index.ts";
import {
  isTabOwnedStatusLineCommand,
  type HookInstallOptions,
  type HookInstallPlan,
} from "../types.ts";

export const ANTIGRAVITY_STATUSLINE_ARGS = ["statusline", "--agent", "antigravity"] as const;

export interface AntigravityStatuslineInstallerOptions {
  /** Override `~/.gemini/config` directory (primarily for tests). */
  geminiConfigDir?: string;
  /** Override `~/.gemini/antigravity-cli` settings directory (primarily for tests). */
  antigravitySettingsDir?: string;
  env?: NodeJS.ProcessEnv;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function buildStatuslineCommand(
  tabBinPath: string,
  quoteOptions?: NodeJS.Platform | QuoteShellArgOptions,
): string {
  const trimmed = tabBinPath.trim();
  const base = /\.(?:m?js|cjs|ts)$/i.test(trimmed)
    ? `node --disable-warning=ExperimentalWarning ${quoteShellArg(trimmed, quoteOptions)}`
    : quoteShellArg(trimmed, quoteOptions);
  return `${base} ${ANTIGRAVITY_STATUSLINE_ARGS.join(" ")}`;
}

function readSettingsJsonObject(filePath: string): {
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

function serializeJson(obj: Record<string, unknown>): string {
  return `${JSON.stringify(obj, null, 2)}\n`;
}

/**
 * Resolve `~/.gemini/antigravity-cli` settings directory:
 * 1. Explicit `explicitDir` (`antigravitySettingsDir`)
 * 2. `env.ANTIGRAVITY_SETTINGS_DIR` or `env.ANTIGRAVITY_CLI_DATA_DIR`
 * 3. Sibling `antigravity-cli` of `explicitGeminiConfigDir` or `env.ANTIGRAVITY_CONFIG_DIR` / `env.GEMINI_CONFIG_DIR`
 * 4. `HOME` / `USERPROFILE` / `homedir()` + `/.gemini/antigravity-cli`
 */
export function getAntigravitySettingsDir(
  env: NodeJS.ProcessEnv = process.env,
  explicitDir?: string,
  explicitGeminiConfigDir?: string,
): string {
  if (explicitDir?.trim()) return resolve(explicitDir.trim());
  const fromEnv = env.ANTIGRAVITY_SETTINGS_DIR?.trim() || env.ANTIGRAVITY_CLI_DATA_DIR?.trim();
  if (fromEnv) return resolve(fromEnv);
  const configDir =
    explicitGeminiConfigDir?.trim() ||
    env.ANTIGRAVITY_CONFIG_DIR?.trim() ||
    env.GEMINI_CONFIG_DIR?.trim();
  if (configDir) {
    return join(dirname(resolve(configDir)), "antigravity-cli");
  }
  const home = env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
  return join(resolve(home), ".gemini", "antigravity-cli");
}

/** Resolve Antigravity CLI `settings.json` path (`~/.gemini/antigravity-cli/settings.json`). */
export function resolveAntigravitySettingsPath(
  installerOptions: AntigravityStatuslineInstallerOptions = {},
): string {
  const settingsDir = getAntigravitySettingsDir(
    installerOptions.env,
    installerOptions.antigravitySettingsDir,
    installerOptions.geminiConfigDir,
  );
  return join(settingsDir, "settings.json");
}

/** Detect whether an Antigravity `statusLine.command` entry is owned solely by `tab`. */
export function isTabAntigravityStatusLineCommand(command: unknown): boolean {
  return isTabOwnedStatusLineCommand(command);
}

/** Inspect `~/.gemini/antigravity-cli/settings.json` for `tab`-owned or custom `statusLine` entries. */
export function inspectAntigravitySettingsStatusLine(filePath: string): {
  exists: boolean;
  hasStatusLine: boolean;
  hasCustomStatusLine: boolean;
  enabled: boolean;
  parseError?: string;
} {
  const loaded = readSettingsJsonObject(filePath);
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

/**
 * Plan native Antigravity `statusLine` installation in user-global `settings.json`.
 * Strictly gated on `options.scope === "user"`: on project scope, leaves user-global
 * `settings.json` untouched and emits a concise `manualSteps` note.
 */
export function planAntigravityStatusLineInstall(
  options: HookInstallOptions,
  installerOptions: AntigravityStatuslineInstallerOptions = {},
): {
  changes: HookInstallPlan["changes"];
  manualSteps: string[];
  warnings: string[];
} {
  const changes: HookInstallPlan["changes"] = [];
  const manualSteps: string[] = [];
  const warnings: string[] = [];

  const statuslineMode = options.installStatusline ?? true;
  if (statuslineMode === false) {
    return { changes, manualSteps, warnings };
  }

  if (options.scope !== "user") {
    manualSteps.push(
      "Skipped user-global Antigravity `statusLine` in ~/.gemini/antigravity-cli/settings.json for project-scoped install. Run `tab install antigravity` (user scope) to enable the native statusLine.",
    );
    return { changes, manualSteps, warnings };
  }

  const settingsPath = resolveAntigravitySettingsPath(installerOptions);
  const loadedSettings = readSettingsJsonObject(settingsPath);
  if (loadedSettings.parseError) {
    warnings.push(loadedSettings.parseError);
    changes.push({
      filePath: settingsPath,
      action: "unchanged",
      description: `Cannot plan statusLine update: ${loadedSettings.parseError}`,
    });
    return { changes, manualSteps, warnings };
  }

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
    return { changes, manualSteps, warnings };
  }

  nextSettings.statusLine = {
    type: "command",
    command: buildStatuslineCommand(options.tabBinPath),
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

  return { changes, manualSteps, warnings };
}

/**
 * Plan removal of ONLY tab-owned `statusLine` from user-global `settings.json`.
 * Strictly gated on `options.scope === "user"`.
 */
export function planAntigravityStatusLineUninstall(
  options: Omit<HookInstallOptions, "tabBinPath">,
  installerOptions: AntigravityStatuslineInstallerOptions = {},
): {
  changes: HookInstallPlan["changes"];
  warnings: string[];
} {
  const changes: HookInstallPlan["changes"] = [];
  const warnings: string[] = [];

  if (options.scope !== "user") {
    return { changes, warnings };
  }

  const settingsPath = resolveAntigravitySettingsPath(installerOptions);
  const loadedSettings = readSettingsJsonObject(settingsPath);
  if (!loadedSettings.exists) {
    return { changes, warnings };
  }

  if (loadedSettings.parseError) {
    warnings.push(loadedSettings.parseError);
    changes.push({
      filePath: settingsPath,
      action: "unchanged",
      description: `Cannot plan statusLine uninstall: ${loadedSettings.parseError}`,
    });
    return { changes, warnings };
  }

  if (
    isRecord(loadedSettings.data.statusLine) &&
    isTabAntigravityStatusLineCommand(loadedSettings.data.statusLine.command)
  ) {
    const nextSettings: Record<string, unknown> = structuredClone(loadedSettings.data);
    delete nextSettings.statusLine;
    changes.push({
      filePath: settingsPath,
      action: "update",
      description:
        "Removed tab-owned statusLine from Antigravity settings.json while preserving all other settings.",
      preview: serializeJson(nextSettings),
    });
  }

  return { changes, warnings };
}
