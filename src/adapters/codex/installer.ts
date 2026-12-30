/**
 * Idempotent installer/uninstaller for Codex `hooks.json`.
 *
 * Verified against `openai/codex` (`codex-rs/config/src/hook_config.rs`,
 * `codex-rs/protocol/src/hooks.rs`, `codex-rs/hooks/src/engine/discovery.rs`):
 * - User config: `$CODEX_HOME/hooks.json` (default `~/.codex/hooks.json`)
 * - Project config: `<projectCwd>/.codex/hooks.json`
 * - Root `HooksFile` uses `#[serde(deny_unknown_fields)]`: ONLY `"description"`
 *   and `"hooks"` are permitted at top level; command handlers permit ONLY
 *   `type`, `command`, `commandWindows`, `timeout`, `async`, `statusMessage`,
 *   `onFailure`, `includeWorkspaceRoots`, `additionalContextLimit`.
 * - Critical timing rule: Codex runs synchronous `Stop` hooks BEFORE
 *   `TurnComplete`, while `thread/sample` requires the turn to be idle/finished.
 *   Therefore V1 installs `Stop` with `"async": true`!
 */

import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { quoteShellArg, writeFileAtomic, type QuoteShellArgOptions } from "../../core/index.ts";
import type { HookFileChange, HookInstallOptions, HookInstallPlan } from "../types.ts";
import { resolveCodexHome } from "./protocol.ts";

export const CODEX_TAB_STATUS_MESSAGE = "tab-intent" as const;
const CODEX_STOP_SUBCOMMAND = "hook codex-stop";

export interface CodexInstallerEnv {
  codexHome?: string;
  env?: NodeJS.ProcessEnv;
}

interface CodexCommandHandler {
  type: "command";
  command: string;
  timeout?: number;
  async?: boolean;
  statusMessage?: string;
  onFailure?: "continue" | "block";
  includeWorkspaceRoots?: boolean;
  additionalContextLimit?: number;
  commandWindows?: string;
}

interface CodexMatcherGroup {
  matcher?: string;
  hooks: Array<Record<string, unknown>>;
}

interface CodexHooksFile {
  description?: string;
  hooks: Record<string, CodexMatcherGroup[]>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function resolveCodexHooksFilePath(
  options: Pick<HookInstallOptions, "scope" | "projectCwd">,
  installerEnv: CodexInstallerEnv = {},
): string {
  if (options.scope === "project") {
    const cwd = options.projectCwd ? resolve(options.projectCwd) : process.cwd();
    return join(cwd, ".codex", "hooks.json");
  }
  const codexHome = installerEnv.codexHome
    ? resolve(installerEnv.codexHome)
    : resolveCodexHome(installerEnv.env);
  return join(codexHome, "hooks.json");
}

/** Identify a `tab-intent`-owned Codex command hook without violating `deny_unknown_fields`. */
export function isTabOwnedCodexHandler(handler: unknown): boolean {
  if (!isRecord(handler) || handler.type !== "command") return false;
  if (handler.statusMessage === CODEX_TAB_STATUS_MESSAGE) return true;
  if (
    typeof handler.command === "string" &&
    handler.command.includes(CODEX_STOP_SUBCOMMAND)
  ) {
    return true;
  }
  return false;
}

/**
 * Build the Codex Stop hook shell command line.
 * When `tabBinPath` points to a JS/TS script (`.js`/`.mjs`/`.cjs`/`.ts`),
 * prefix with `node --disable-warning=ExperimentalWarning` so `/bin/sh -c`
 * executes reliably regardless of file mode bits and emits zero stderr warnings.
 */
export function buildCodexHookCommand(
  tabBinPath: string,
  quoteOptions?: NodeJS.Platform | QuoteShellArgOptions,
): string {
  const trimmed = tabBinPath.trim();
  const base = /\.(?:m?js|cjs|ts)$/i.test(trimmed)
    ? `node --disable-warning=ExperimentalWarning ${quoteShellArg(trimmed, quoteOptions)}`
    : quoteShellArg(trimmed, quoteOptions);
  return `${base} ${CODEX_STOP_SUBCOMMAND}`;
}

function buildTabStopHandler(tabBinPath: string): CodexCommandHandler {
  return {
    type: "command",
    command: buildCodexHookCommand(tabBinPath),
    timeout: 35,
    async: true,
    statusMessage: CODEX_TAB_STATUS_MESSAGE,
  };
}

function readExistingHooksFile(filePath: string): {
  existed: boolean;
  data: CodexHooksFile;
  rawText: string;
} {
  if (!existsSync(filePath)) {
    return { existed: false, data: { hooks: {} }, rawText: "" };
  }
  const rawText = readFileSync(filePath, "utf8");
  const parsed: unknown = JSON.parse(rawText);
  if (!isRecord(parsed)) {
    throw new Error(`Invalid Codex hooks.json at ${filePath}: root must be a JSON object`);
  }
  const rawHooks = isRecord(parsed.hooks) ? parsed.hooks : {};
  const hooks: Record<string, CodexMatcherGroup[]> = {};
  for (const [eventName, groups] of Object.entries(rawHooks)) {
    if (!Array.isArray(groups)) continue;
    const validGroups: CodexMatcherGroup[] = [];
    for (const group of groups) {
      if (!isRecord(group)) continue;
      const groupHooks = Array.isArray(group.hooks)
        ? group.hooks.filter((h): h is Record<string, unknown> => isRecord(h))
        : [];
      const normalizedGroup: CodexMatcherGroup = { hooks: groupHooks };
      if (typeof group.matcher === "string") {
        normalizedGroup.matcher = group.matcher;
      }
      validGroups.push(normalizedGroup);
    }
    hooks[eventName] = validGroups;
  }

  const data: CodexHooksFile = { hooks };
  if (typeof parsed.description === "string") {
    data.description = parsed.description;
  }
  return { existed: true, data, rawText };
}

function serializeHooksFile(data: CodexHooksFile): string {
  // Strictly emit only schema-allowed keys (`description`, `hooks`) for `deny_unknown_fields`.
  const out: Record<string, unknown> = {};
  if (data.description !== undefined) {
    out.description = data.description;
  }
  out.hooks = data.hooks;
  return `${JSON.stringify(out, null, 2)}\n`;
}

function computeMergedInstall(
  existing: CodexHooksFile,
  tabBinPath: string,
): CodexHooksFile {
  const nextHooks: Record<string, CodexMatcherGroup[]> = {};
  for (const [eventName, groups] of Object.entries(existing.hooks)) {
    if (eventName !== "Stop") {
      nextHooks[eventName] = groups.map((g) => ({
        ...(g.matcher !== undefined ? { matcher: g.matcher } : {}),
        hooks: g.hooks.map((h) => ({ ...h })),
      }));
    }
  }

  const existingStop = existing.hooks.Stop ?? [];
  const preservedGroups: CodexMatcherGroup[] = [];
  for (const group of existingStop) {
    const nonTabHandlers = group.hooks
      .filter((h) => !isTabOwnedCodexHandler(h))
      .map((h) => ({ ...h }));
    if (nonTabHandlers.length > 0) {
      preservedGroups.push({
        ...(group.matcher !== undefined ? { matcher: group.matcher } : {}),
        hooks: nonTabHandlers,
      });
    }
  }

  preservedGroups.push({
    hooks: [buildTabStopHandler(tabBinPath) as unknown as Record<string, unknown>],
  });
  nextHooks.Stop = preservedGroups;

  const result: CodexHooksFile = { hooks: nextHooks };
  if (existing.description !== undefined) {
    result.description = existing.description;
  }
  return result;
}

function computeUninstalled(existing: CodexHooksFile): {
  removedCount: number;
  data: CodexHooksFile;
} {
  let removedCount = 0;
  const nextHooks: Record<string, CodexMatcherGroup[]> = {};

  for (const [eventName, groups] of Object.entries(existing.hooks)) {
    const nextGroups: CodexMatcherGroup[] = [];
    for (const group of groups) {
      const kept = group.hooks
        .filter((h) => {
          if (isTabOwnedCodexHandler(h)) {
            removedCount++;
            return false;
          }
          return true;
        })
        .map((h) => ({ ...h }));
      if (kept.length > 0) {
        nextGroups.push({
          ...(group.matcher !== undefined ? { matcher: group.matcher } : {}),
          hooks: kept,
        });
      }
    }
    if (nextGroups.length > 0) {
      nextHooks[eventName] = nextGroups;
    }
  }

  const data: CodexHooksFile = { hooks: nextHooks };
  if (existing.description !== undefined) {
    data.description = existing.description;
  }
  return { removedCount, data };
}

/** Check whether a Codex hooks.json file currently contains a `tab-intent` Stop hook. */
export function hasCodexTabHook(filePath: string): boolean {
  if (!existsSync(filePath)) return false;
  try {
    const { data } = readExistingHooksFile(filePath);
    const stopGroups = data.hooks.Stop ?? [];
    return stopGroups.some((group) => group.hooks.some((h) => isTabOwnedCodexHandler(h)));
  } catch {
    return false;
  }
}

export async function planCodexInstall(
  options: HookInstallOptions,
  installerEnv: CodexInstallerEnv = {},
): Promise<{ plan: HookInstallPlan; nextContent: string; filePath: string }> {
  const filePath = resolveCodexHooksFilePath(options, installerEnv);
  const { existed, data, rawText } = readExistingHooksFile(filePath);
  const merged = computeMergedInstall(data, options.tabBinPath);
  const nextContent = serializeHooksFile(merged);

  const action: HookFileChange["action"] = !existed
    ? "create"
    : rawText === nextContent
      ? "unchanged"
      : "update";

  const change: HookFileChange = {
    filePath,
    action,
    description:
      action === "unchanged"
        ? "Codex async Stop hook for tab-intent is already up to date"
        : "Install async Stop command hook in Codex hooks.json (strict schema, preserves sibling hooks)",
    preview: nextContent,
  };

  return {
    filePath,
    nextContent,
    plan: {
      agent: "codex",
      changes: [change],
      warnings: [
        "Codex thread/sample requires the shared local app-server daemon (`app-server-control.sock`). Sessions launched with `--no-daemon` cannot be sampled externally.",
      ],
    },
  };
}

export async function installCodexHooks(
  options: HookInstallOptions,
  installerEnv: CodexInstallerEnv = {},
): Promise<HookInstallPlan> {
  const { plan, nextContent, filePath } = await planCodexInstall(options, installerEnv);
  const change = plan.changes[0];
  if (change && (change.action === "create" || change.action === "update")) {
    writeFileAtomic(filePath, nextContent, 0o600);
  }
  return plan;
}

export async function planCodexUninstall(
  options: Omit<HookInstallOptions, "tabBinPath">,
  installerEnv: CodexInstallerEnv = {},
): Promise<{ plan: HookInstallPlan; nextContent: string | null; filePath: string; parseError?: string }> {
  const filePath = resolveCodexHooksFilePath(options, installerEnv);
  if (!existsSync(filePath)) {
    return {
      filePath,
      nextContent: null,
      plan: {
        agent: "codex",
        changes: [
          {
            filePath,
            action: "unchanged",
            description: "Codex hooks.json does not exist; nothing to remove",
          },
        ],
      },
    };
  }

  let data: CodexHooksFile;
  try {
    data = readExistingHooksFile(filePath).data;
  } catch (err) {
    const parseError = err instanceof Error ? err.message : String(err);
    return {
      filePath,
      nextContent: null,
      parseError,
      plan: {
        agent: "codex",
        changes: [
          {
            filePath,
            action: "unchanged",
            description: `Cannot plan uninstall: ${parseError}`,
          },
        ],
        warnings: [parseError],
      },
    };
  }

  const { removedCount, data: cleaned } = computeUninstalled(data);

  if (removedCount === 0) {
    return {
      filePath,
      nextContent: null,
      plan: {
        agent: "codex",
        changes: [
          {
            filePath,
            action: "unchanged",
            description: "No tab-intent hooks found in Codex hooks.json",
          },
        ],
      },
    };
  }

  const nextContent = serializeHooksFile(cleaned);
  return {
    filePath,
    nextContent,
    plan: {
      agent: "codex",
      changes: [
        {
          filePath,
          action: "update",
          description: `Removed ${removedCount} tab-intent hook handler(s) from Codex hooks.json while preserving sibling hooks`,
          preview: nextContent,
        },
      ],
    },
  };
}

export async function uninstallCodexHooks(
  options: Omit<HookInstallOptions, "tabBinPath">,
  installerEnv: CodexInstallerEnv = {},
): Promise<HookInstallPlan> {
  const { plan, nextContent, filePath, parseError } = await planCodexUninstall(
    options,
    installerEnv,
  );
  if (parseError) {
    throw new Error(parseError);
  }
  const change = plan.changes[0];
  if (change && change.action === "update" && nextContent !== null) {
    writeFileAtomic(filePath, nextContent, 0o600);
  }
  return plan;
}
