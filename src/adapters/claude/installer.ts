/**
 * Idempotent hook installer/uninstaller for Claude Code (`settings.json`).
 *
 * Manages ONLY `tab`-owned entries inside:
 * - User scope: `~/.claude/settings.json` (or `$CLAUDE_CONFIG_DIR/settings.json`)
 * - Project scope: `<projectCwd>/.claude/settings.json`
 *
 * Installs two hooks:
 * 1. `Stop` hook (V1 non-blocking `"async": true` by default) to trigger background
 *    prediction when the main turn completes.
 * 2. Mandatory `PreToolUse` (`matcher: "*"`) guard hook with `"onFailure": "block"`
 *    that enforces zero tool execution when `TAB_PREDICT_BRANCH=1` while passing
 *    through silently (`exit 0`) on normal main-session turns.
 *
 * All sibling hooks and unrelated settings keys are preserved verbatim.
 */

import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { quoteShellArg, writeFileAtomic, type QuoteShellArgOptions } from "../../core/index.ts";
import {
  isTabOwnedStatusLineCommand,
  type HookInstallOptions,
  type HookInstallPlan,
} from "../types.ts";
import { getClaudeConfigDir } from "./transcript.ts";

export const CLAUDE_STOP_HOOK_ARGS = ["hook", "claude", "stop"] as const;
export const CLAUDE_PRETOOL_HOOK_ARGS = ["hook", "claude", "pretool-guard"] as const;
export const CLAUDE_STATUSLINE_ARGS = ["statusline"] as const;

export interface ClaudeInstallerOptions {
  claudeConfigDir?: string;
  env?: NodeJS.ProcessEnv;
  /** Install synchronous Stop hook (for V2 opt-in continuation); defaults to false (`async: true`). */
  syncStop?: boolean;
}

interface ClaudeHookHandler {
  type: string;
  command?: string;
  timeout?: number;
  async?: boolean;
  onFailure?: string;
  [key: string]: unknown;
}

interface ClaudeMatcherGroup {
  matcher?: string;
  hooks?: unknown[];
  [key: string]: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Build the command line invoking `tab` for a Claude Code hook event. */
export function buildClaudeHookCommand(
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

/** Detect whether a Claude Code command hook entry is owned by `tab`. */
export function isTabClaudeHookCommand(command: unknown, kind: "stop" | "pretool"): boolean {
  if (typeof command !== "string") return false;
  const suffix = kind === "stop" ? "hook claude stop" : "hook claude pretool-guard";
  return command.includes(suffix);
}

/** Detect whether a Claude Code `statusLine.command` entry is owned by `tab`. */
export function isTabClaudeStatusLineCommand(command: unknown): boolean {
  return isTabOwnedStatusLineCommand(command);
}

/** Resolve the target Claude Code `settings.json` path for a given scope. */
export function resolveClaudeSettingsPath(
  scope: "user" | "project",
  projectCwd?: string,
  installerOptions: ClaudeInstallerOptions = {},
): string {
  if (scope === "project") {
    const baseDir = projectCwd ? resolve(projectCwd) : process.cwd();
    return join(baseDir, ".claude", "settings.json");
  }
  const configDir = getClaudeConfigDir(installerOptions.env, installerOptions.claudeConfigDir);
  return join(configDir, "settings.json");
}

/** Resolve the higher-precedence project-local Claude Code `settings.local.json` path. */
export function resolveClaudeLocalSettingsPath(projectCwd?: string): string {
  const baseDir = projectCwd ? resolve(projectCwd) : process.cwd();
  return join(baseDir, ".claude", "settings.local.json");
}

function readSettingsObject(filePath: string): {
  exists: boolean;
  data: Record<string, unknown>;
  raw: string | null;
  parseError?: string;
} {
  if (!existsSync(filePath)) {
    return { exists: false, data: {}, raw: null };
  }
  const raw = readFileSync(filePath, "utf8");
  if (!raw.trim()) {
    return { exists: true, data: {}, raw };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) {
      return {
        exists: true,
        data: {},
        raw,
        parseError: `Expected JSON object in ${filePath}`,
      };
    }
    return { exists: true, data: structuredClone(parsed), raw };
  } catch (err) {
    return {
      exists: true,
      data: {},
      raw,
      parseError: `Failed to parse ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

function stripTabHandlersFromEventList(
  eventGroups: unknown,
  kind: "stop" | "pretool",
): ClaudeMatcherGroup[] {
  if (!Array.isArray(eventGroups)) return [];
  const cleaned: ClaudeMatcherGroup[] = [];

  for (const item of eventGroups) {
    if (!isRecord(item)) continue;
    const group: ClaudeMatcherGroup = { ...item };
    if (!Array.isArray(group.hooks)) {
      cleaned.push(group);
      continue;
    }
    const remainingHooks = group.hooks.filter((handler) => {
      if (!isRecord(handler)) return true;
      return !isTabClaudeHookCommand(handler.command, kind);
    });
    if (remainingHooks.length > 0) {
      group.hooks = remainingHooks;
      cleaned.push(group);
    }
  }

  return cleaned;
}

function isCatchAllPreToolMatcher(matcher: unknown): boolean {
  return matcher === undefined || matcher === "" || matcher === "*";
}

function hasTabHandlerInEventList(
  eventGroups: unknown,
  kind: "stop" | "pretool",
  options: {
    requireOnFailureBlock?: boolean;
    requireCatchAllMatcher?: boolean;
    requireCommandType?: boolean;
  } = {},
): boolean {
  if (!Array.isArray(eventGroups)) return false;
  for (const item of eventGroups) {
    if (!isRecord(item) || !Array.isArray(item.hooks)) continue;
    if (options.requireCatchAllMatcher && !isCatchAllPreToolMatcher(item.matcher)) {
      continue;
    }
    for (const handler of item.hooks) {
      if (isRecord(handler) && isTabClaudeHookCommand(handler.command, kind)) {
        if (options.requireCommandType && handler.type !== "command") {
          continue;
        }
        if (options.requireOnFailureBlock && handler.onFailure !== "block") {
          continue;
        }
        return true;
      }
    }
  }
  return false;
}

/** Check whether `tab`'s Stop, PreToolUse, and statusLine entries are installed in a `settings.json` file. */
export function inspectClaudeSettingsHooks(filePath: string): {
  exists: boolean;
  disableAllHooks: boolean;
  hasStopHook: boolean;
  hasPreToolGuard: boolean;
  hasPreToolGuardOnFailureBlock: boolean;
  hasStatusLine: boolean;
  hasCustomStatusLine: boolean;
  parseError?: string;
} {
  const loaded = readSettingsObject(filePath);
  if (!loaded.exists) {
    return {
      exists: false,
      disableAllHooks: false,
      hasStopHook: false,
      hasPreToolGuard: false,
      hasPreToolGuardOnFailureBlock: false,
      hasStatusLine: false,
      hasCustomStatusLine: false,
    };
  }
  if (loaded.parseError) {
    return {
      exists: true,
      disableAllHooks: false,
      hasStopHook: false,
      hasPreToolGuard: false,
      hasPreToolGuardOnFailureBlock: false,
      hasStatusLine: false,
      hasCustomStatusLine: false,
      parseError: loaded.parseError,
    };
  }
  const disableAllHooks = loaded.data.disableAllHooks === true;
  const hooks = isRecord(loaded.data.hooks) ? loaded.data.hooks : {};
  const statusLine = isRecord(loaded.data.statusLine) ? loaded.data.statusLine : null;
  const hasStatusLine = Boolean(statusLine && isTabClaudeStatusLineCommand(statusLine.command));
  const hasCustomStatusLine = Boolean(statusLine && !hasStatusLine);
  return {
    exists: true,
    disableAllHooks,
    hasStopHook: hasTabHandlerInEventList(hooks.Stop, "stop"),
    hasPreToolGuard: hasTabHandlerInEventList(hooks.PreToolUse, "pretool"),
    hasPreToolGuardOnFailureBlock: hasTabHandlerInEventList(hooks.PreToolUse, "pretool", {
      requireOnFailureBlock: true,
      requireCatchAllMatcher: true,
      requireCommandType: true,
    }),
    hasStatusLine,
    hasCustomStatusLine,
  };
}

function buildDesiredSettings(
  existing: Record<string, unknown>,
  options: HookInstallOptions,
  installerOptions: ClaudeInstallerOptions,
): { desired: Record<string, unknown>; manualSteps: string[] } {
  const next: Record<string, unknown> = structuredClone(existing);
  const existingHooks = isRecord(next.hooks) ? { ...next.hooks } : {};
  const manualSteps: string[] = [];

  // 1. Stop hook (V1 non-blocking `async: true` by default; synchronous when V2 enabled)
  const syncStop = options.syncStop ?? installerOptions.syncStop ?? false;
  const stopTimeout = syncStop
    ? Math.max(10, Math.ceil(options.stopTimeoutSeconds ?? 40))
    : 10;
  const stopCommand = buildClaudeHookCommand(options.tabBinPath, CLAUDE_STOP_HOOK_ARGS);
  const stopHandler: ClaudeHookHandler = {
    type: "command",
    command: stopCommand,
    timeout: stopTimeout,
    ...(syncStop ? {} : { async: true }),
  };
  const siblingStopGroups = stripTabHandlersFromEventList(existingHooks.Stop, "stop");
  existingHooks.Stop = [...siblingStopGroups, { hooks: [stopHandler] }];

  // 2. Mandatory PreToolUse guard hook (`matcher: "*"`, `onFailure: "block"`)
  const preToolCommand = buildClaudeHookCommand(options.tabBinPath, CLAUDE_PRETOOL_HOOK_ARGS);
  const preToolHandler: ClaudeHookHandler = {
    type: "command",
    command: preToolCommand,
    timeout: 5,
    onFailure: "block",
  };
  const siblingPreToolGroups = stripTabHandlersFromEventList(existingHooks.PreToolUse, "pretool");
  existingHooks.PreToolUse = [
    ...siblingPreToolGroups,
    {
      matcher: "*",
      hooks: [preToolHandler],
    },
  ];

  next.hooks = existingHooks;

  // 3. Claude Code `statusLine` integration (safe by default: never clobbers custom user statusLine)
  const statuslineMode = options.installStatusline ?? true;
  if (statuslineMode !== false) {
    const existingStatusLine = isRecord(next.statusLine) ? next.statusLine : null;
    const isExistingCustom =
      existingStatusLine !== null && !isTabClaudeStatusLineCommand(existingStatusLine.command);

    if (isExistingCustom && statuslineMode !== "force") {
      manualSteps.push(
        "Preserved existing custom Claude Code `statusLine` in settings.json. Re-run with `tab install claude --force-statusline` to replace it, or pipe stdin into `tab statusline` from your existing statusLine command.",
      );
    } else {
      next.statusLine = {
        type: "command",
        command: buildClaudeHookCommand(options.tabBinPath, CLAUDE_STATUSLINE_ARGS),
      };
    }
  }

  return { desired: next, manualSteps };
}

function buildUninstalledSettings(existing: Record<string, unknown>): Record<string, unknown> {
  const next: Record<string, unknown> = structuredClone(existing);

  if (isRecord(next.statusLine) && isTabClaudeStatusLineCommand(next.statusLine.command)) {
    delete next.statusLine;
  }

  if (!isRecord(next.hooks)) return next;

  const hooks: Record<string, unknown> = { ...next.hooks };

  if ("Stop" in hooks) {
    const remainingStop = stripTabHandlersFromEventList(hooks.Stop, "stop");
    if (remainingStop.length > 0) {
      hooks.Stop = remainingStop;
    } else {
      delete hooks.Stop;
    }
  }

  if ("PreToolUse" in hooks) {
    const remainingPreTool = stripTabHandlersFromEventList(hooks.PreToolUse, "pretool");
    if (remainingPreTool.length > 0) {
      hooks.PreToolUse = remainingPreTool;
    } else {
      delete hooks.PreToolUse;
    }
  }

  if (Object.keys(hooks).length === 0) {
    delete next.hooks;
  } else {
    next.hooks = hooks;
  }

  return next;
}

function serializeSettings(obj: Record<string, unknown>): string {
  return `${JSON.stringify(obj, null, 2)}\n`;
}

/** Compute an idempotent dry-run plan for installing Claude Code hooks. */
export function planClaudeHookInstall(
  options: HookInstallOptions,
  installerOptions: ClaudeInstallerOptions = {},
): HookInstallPlan {
  const filePath = resolveClaudeSettingsPath(options.scope, options.projectCwd, installerOptions);
  const loaded = readSettingsObject(filePath);
  const warnings: string[] = [];

  if (loaded.parseError) {
    warnings.push(loaded.parseError);
    return {
      agent: "claude",
      changes: [
        {
          filePath,
          action: "unchanged",
          description: `Cannot plan update: ${loaded.parseError}`,
        },
      ],
      warnings,
    };
  }

  const { desired, manualSteps } = buildDesiredSettings(loaded.data, options, installerOptions);
  const desiredJson = serializeSettings(desired);
  const currentCanonical = loaded.exists ? serializeSettings(loaded.data) : null;

  const action = !loaded.exists
    ? "create"
    : currentCanonical === desiredJson
      ? "unchanged"
      : "update";

  return {
    agent: "claude",
    changes: [
      {
        filePath,
        action,
        description:
          action === "unchanged"
            ? "Claude Code Stop hook, PreToolUse guard, and statusLine are already up to date."
            : "Install Claude Code Stop hook, fail-closed PreToolUse (onFailure: block) guard, and statusLine.",
        preview: desiredJson,
      },
    ],
    ...(manualSteps.length > 0 ? { manualSteps } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

/** Install Claude Code Stop and PreToolUse guard hooks idempotently. */
export function installClaudeHooks(
  options: HookInstallOptions,
  installerOptions: ClaudeInstallerOptions = {},
): HookInstallPlan {
  const plan = planClaudeHookInstall(options, installerOptions);
  if (plan.warnings && plan.warnings.length > 0) {
    throw new Error(plan.warnings.join("; "));
  }
  const change = plan.changes[0];
  if (change && (change.action === "create" || change.action === "update") && change.preview) {
    writeFileAtomic(change.filePath, change.preview, 0o600);
  }
  return plan;
}

/** Compute an idempotent dry-run plan for removing `tab`-owned Claude Code hooks without mutating disk. */
export function planClaudeHookUninstall(
  options: Omit<HookInstallOptions, "tabBinPath">,
  installerOptions: ClaudeInstallerOptions = {},
): HookInstallPlan {
  const filePath = resolveClaudeSettingsPath(options.scope, options.projectCwd, installerOptions);
  const loaded = readSettingsObject(filePath);

  if (!loaded.exists) {
    return {
      agent: "claude",
      changes: [
        {
          filePath,
          action: "unchanged",
          description: "Claude Code settings file does not exist; nothing to remove.",
        },
      ],
    };
  }

  if (loaded.parseError) {
    return {
      agent: "claude",
      changes: [
        {
          filePath,
          action: "unchanged",
          description: `Cannot plan uninstall: ${loaded.parseError}`,
        },
      ],
      warnings: [loaded.parseError],
    };
  }

  const cleaned = buildUninstalledSettings(loaded.data);
  const currentCanonical = serializeSettings(loaded.data);
  const cleanedJson = serializeSettings(cleaned);

  if (currentCanonical === cleanedJson) {
    return {
      agent: "claude",
      changes: [
        {
          filePath,
          action: "unchanged",
          description: "No tab-owned Claude Code hooks found.",
        },
      ],
    };
  }

  return {
    agent: "claude",
    changes: [
      {
        filePath,
        action: "update",
        description: "Removed tab-owned Stop and PreToolUse hooks while preserving sibling hooks.",
        preview: cleanedJson,
      },
    ],
  };
}

/** Uninstall ONLY `tab`-owned hooks from Claude Code `settings.json`, preserving all sibling hooks. */
export function uninstallClaudeHooks(
  options: Omit<HookInstallOptions, "tabBinPath">,
  installerOptions: ClaudeInstallerOptions = {},
): HookInstallPlan {
  const plan = planClaudeHookUninstall(options, installerOptions);
  if (plan.warnings && plan.warnings.length > 0) {
    throw new Error(plan.warnings.join("; "));
  }
  const change = plan.changes[0];
  if (change && change.action === "update" && change.preview) {
    writeFileAtomic(change.filePath, change.preview, 0o600);
  }
  return plan;
}
