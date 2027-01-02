/**
 * Idempotent Pi extension installer/uninstaller (`settings.json`).
 *
 * Verified against `earendil-works/pi` (`packages/coding-agent/docs/extensions.md`,
 * `settings.md`):
 * - Global config: `~/.pi/agent/settings.json` (respecting `PI_AGENT_DIR`)
 * - Project config: `<projectCwd>/.pi/settings.json`
 * - Registers the extension entry in `settings.json`'s `"extensions": string[]`
 *   pointing to the resolved `dist/adapters/pi/extension.js` (or `tab-intent/pi-extension`)
 *   while preserving all sibling extensions and unrelated settings.
 */

import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { writeFileAtomic } from "../../core/index.ts";
import type { HookFileChange, HookInstallOptions, HookInstallPlan } from "../types.ts";

export const PI_EXTENSION_SPECIFIER = "tab-intent/pi-extension" as const;
const TAB_PACKAGE_NAME = "tab-intent";

export interface PiInstallerEnv {
  piAgentDir?: string;
  env?: NodeJS.ProcessEnv;
  /** Override the extension entry string written to `settings.json` (useful in tests/dev). */
  extensionEntry?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function resolveHomeDir(env: NodeJS.ProcessEnv): string {
  return env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
}

/** Resolve Pi's global agent directory (`PI_AGENT_DIR` or `~/.pi/agent`, respecting injected `env.HOME`/`env.USERPROFILE`). */
export function resolvePiAgentDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.PI_AGENT_DIR?.trim();
  if (override) {
    return resolve(override);
  }
  return join(resolveHomeDir(env), ".pi", "agent");
}

export function resolvePiSettingsPath(
  options: Pick<HookInstallOptions, "scope" | "projectCwd">,
  installerEnv: PiInstallerEnv = {},
): string {
  if (options.scope === "project") {
    const cwd = options.projectCwd ? resolve(options.projectCwd) : process.cwd();
    return join(cwd, ".pi", "settings.json");
  }
  const agentDir = installerEnv.piAgentDir
    ? resolve(installerEnv.piAgentDir)
    : resolvePiAgentDir(installerEnv.env);
  return join(agentDir, "settings.json");
}

/**
 * Resolve the extension path to register in Pi's `settings.json`.
 * Uses the built `dist/adapters/pi/extension.js` when present next to the
 * installed package, falling back to `tab-intent/pi-extension`.
 */
export function resolveDefaultPiExtensionEntry(installerEnv: PiInstallerEnv = {}): string {
  if (installerEnv.extensionEntry?.trim()) {
    return installerEnv.extensionEntry.trim();
  }
  try {
    const currentFile = fileURLToPath(import.meta.url);
    const currentDir = dirname(currentFile);
    // When running from built `dist/adapters/pi/installer.js`:
    const builtSibling = join(currentDir, "extension.js");
    if (existsSync(builtSibling)) {
      return builtSibling;
    }
    // When running from source `src/adapters/pi/installer.ts`, check built `dist/`:
    const repoDistExtension = resolve(currentDir, "../../../dist/adapters/pi/extension.js");
    if (existsSync(repoDistExtension)) {
      return repoDistExtension;
    }
  } catch {
    // Fallback to package export specifier
  }
  return PI_EXTENSION_SPECIFIER;
}

function canonicalizePath(filePath: string): string {
  const resolved = resolve(filePath);
  let target = resolved;
  try {
    if (existsSync(resolved)) {
      target = realpathSync(resolved);
    }
  } catch {
    // Keep resolved path when realpath fails
  }
  const normalized = target.replace(/\\/g, "/");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function getKnownTabExtensionCanonicalPaths(installerEnv: PiInstallerEnv = {}): Set<string> {
  const paths = new Set<string>();
  const explicit = installerEnv.extensionEntry?.trim();
  if (explicit && (isAbsolute(explicit) || explicit.startsWith("."))) {
    paths.add(canonicalizePath(explicit));
  }
  try {
    const currentFile = fileURLToPath(import.meta.url);
    const currentDir = dirname(currentFile);
    paths.add(canonicalizePath(join(currentDir, "extension.js")));
    paths.add(canonicalizePath(join(currentDir, "extension.ts")));
    paths.add(canonicalizePath(resolve(currentDir, "../../../dist/adapters/pi/extension.js")));
    paths.add(canonicalizePath(resolve(currentDir, "../../../src/adapters/pi/extension.ts")));
  } catch {
    // Best-effort discovery from module URL
  }
  return paths;
}

function isOwnedByTabPackageJson(entryPath: string): boolean {
  let dir = dirname(resolve(entryPath));
  for (let depth = 0; depth < 5; depth++) {
    const pkgPath = join(dir, "package.json");
    if (existsSync(pkgPath)) {
      try {
        const parsed: unknown = JSON.parse(readFileSync(pkgPath, "utf8"));
        if (isRecord(parsed) && parsed.name === TAB_PACKAGE_NAME) {
          return true;
        }
        return false;
      } catch {
        return false;
      }
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return false;
}

/** Identify whether a Pi `extensions` or `packages` entry belongs to `tab-intent`. */
export function isTabOwnedPiExtensionEntry(
  entry: unknown,
  installerEnv: PiInstallerEnv = {},
): boolean {
  if (typeof entry !== "string") return false;
  const trimmed = entry.trim();
  if (!trimmed) return false;
  const normalized = trimmed.replace(/\\/g, "/");

  if (
    normalized === PI_EXTENSION_SPECIFIER ||
    normalized === `npm:${TAB_PACKAGE_NAME}` ||
    normalized.startsWith(`npm:${TAB_PACKAGE_NAME}@`)
  ) {
    return true;
  }

  const explicit = installerEnv.extensionEntry?.trim();
  if (explicit && normalized === explicit.replace(/\\/g, "/")) {
    return true;
  }

  const looksLikePath =
    isAbsolute(trimmed) ||
    trimmed.startsWith("./") ||
    trimmed.startsWith("../") ||
    /^[a-zA-Z]:[\\/]/.test(trimmed);
  if (!looksLikePath) {
    return false;
  }

  const canonicalEntry = canonicalizePath(trimmed);
  const knownPaths = getKnownTabExtensionCanonicalPaths(installerEnv);
  if (knownPaths.has(canonicalEntry)) {
    return true;
  }

  // Only match other installed copies of tab-intent if their owning package.json
  // explicitly declares `"name": "tab-intent"` (never match third-party extensions
  // that merely happen to share a `/adapters/pi/extension.{js,ts}` suffix).
  if (
    normalized.endsWith("/adapters/pi/extension.js") ||
    normalized.endsWith("/adapters/pi/extension.ts")
  ) {
    return isOwnedByTabPackageJson(trimmed);
  }

  return false;
}

function readExistingSettings(filePath: string): {
  existed: boolean;
  data: Record<string, unknown>;
  rawText: string;
} {
  if (!existsSync(filePath)) {
    return { existed: false, data: {}, rawText: "" };
  }
  const rawText = readFileSync(filePath, "utf8");
  const parsed: unknown = JSON.parse(rawText);
  if (!isRecord(parsed)) {
    throw new Error(`Invalid Pi settings.json at ${filePath}: root must be a JSON object`);
  }
  return { existed: true, data: { ...parsed }, rawText };
}

export function hasPiTabExtension(
  filePath: string,
  installerEnv: PiInstallerEnv = {},
): boolean {
  if (!existsSync(filePath)) return false;
  try {
    const { data } = readExistingSettings(filePath);
    const extensions = Array.isArray(data.extensions) ? data.extensions : [];
    const packages = Array.isArray(data.packages) ? data.packages : [];
    return (
      extensions.some((entry) => isTabOwnedPiExtensionEntry(entry, installerEnv)) ||
      packages.some((entry) => isTabOwnedPiExtensionEntry(entry, installerEnv))
    );
  } catch {
    return false;
  }
}

export async function planPiInstall(
  options: HookInstallOptions,
  installerEnv: PiInstallerEnv = {},
): Promise<{ plan: HookInstallPlan; nextContent: string; filePath: string }> {
  const filePath = resolvePiSettingsPath(options, installerEnv);
  const { existed, data, rawText } = readExistingSettings(filePath);
  const targetEntry = resolveDefaultPiExtensionEntry(installerEnv);

  const existingExtensions = Array.isArray(data.extensions)
    ? data.extensions.filter((e): e is string => typeof e === "string")
    : [];
  const preservedExtensions = existingExtensions.filter(
    (entry) => !isTabOwnedPiExtensionEntry(entry, installerEnv),
  );
  preservedExtensions.push(targetEntry);

  const nextData: Record<string, unknown> = {
    ...data,
    extensions: preservedExtensions,
  };
  const nextContent = `${JSON.stringify(nextData, null, 2)}\n`;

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
        ? "Pi extension entry for tab-intent is already up to date"
        : `Register tab-intent Pi extension (${targetEntry}) in Pi settings.json`,
    preview: nextContent,
  };

  return {
    filePath,
    nextContent,
    plan: {
      agent: "pi",
      changes: [change],
      manualSteps:
        options.scope === "project"
          ? [
              "Ensure this project is trusted in Pi so `.pi/settings.json` project-local extensions load.",
            ]
          : undefined,
    },
  };
}

export async function installPiExtension(
  options: HookInstallOptions,
  installerEnv: PiInstallerEnv = {},
): Promise<HookInstallPlan> {
  const { plan, nextContent, filePath } = await planPiInstall(options, installerEnv);
  const change = plan.changes[0];
  if (change && (change.action === "create" || change.action === "update")) {
    writeFileAtomic(filePath, nextContent, 0o600);
  }
  return plan;
}

export async function planPiUninstall(
  options: Omit<HookInstallOptions, "tabBinPath">,
  installerEnv: PiInstallerEnv = {},
): Promise<{ plan: HookInstallPlan; nextContent: string | null; filePath: string; parseError?: string }> {
  const filePath = resolvePiSettingsPath(options, installerEnv);
  if (!existsSync(filePath)) {
    return {
      filePath,
      nextContent: null,
      plan: {
        agent: "pi",
        changes: [
          {
            filePath,
            action: "unchanged",
            description: "Pi settings.json does not exist; nothing to remove",
          },
        ],
      },
    };
  }

  let data: Record<string, unknown>;
  try {
    data = readExistingSettings(filePath).data;
  } catch (err) {
    const parseError = err instanceof Error ? err.message : String(err);
    return {
      filePath,
      nextContent: null,
      parseError,
      plan: {
        agent: "pi",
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

  const hasExtensions = Array.isArray(data.extensions);
  const existingExtensions = hasExtensions ? (data.extensions as unknown[]) : [];
  const keptExtensions = existingExtensions.filter(
    (entry) => !isTabOwnedPiExtensionEntry(entry, installerEnv),
  );
  const removedExtensions = existingExtensions.length - keptExtensions.length;

  const hasPackages = Array.isArray(data.packages);
  const existingPackages = hasPackages ? (data.packages as unknown[]) : [];
  const keptPackages = existingPackages.filter(
    (entry) => !isTabOwnedPiExtensionEntry(entry, installerEnv),
  );
  const removedPackages = existingPackages.length - keptPackages.length;

  const removedCount = removedExtensions + removedPackages;

  if (removedCount === 0) {
    return {
      filePath,
      nextContent: null,
      plan: {
        agent: "pi",
        changes: [
          {
            filePath,
            action: "unchanged",
            description: "No tab-intent extension or package entries found in Pi settings.json",
          },
        ],
      },
    };
  }

  const nextData: Record<string, unknown> = { ...data };
  if (removedExtensions > 0) {
    if (keptExtensions.length > 0) {
      nextData.extensions = keptExtensions;
    } else {
      delete nextData.extensions;
    }
  }
  if (removedPackages > 0) {
    if (keptPackages.length > 0) {
      nextData.packages = keptPackages;
    } else {
      delete nextData.packages;
    }
  }
  const nextContent = `${JSON.stringify(nextData, null, 2)}\n`;

  return {
    filePath,
    nextContent,
    plan: {
      agent: "pi",
      changes: [
        {
          filePath,
          action: "update",
          description: `Removed ${removedCount} tab-intent entry(s) from Pi settings.json while preserving sibling extensions and packages`,
          preview: nextContent,
        },
      ],
    },
  };
}

export async function uninstallPiExtension(
  options: Omit<HookInstallOptions, "tabBinPath">,
  installerEnv: PiInstallerEnv = {},
): Promise<HookInstallPlan> {
  const { plan, nextContent, filePath, parseError } = await planPiUninstall(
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
  if (existsSync(filePath) && hasPiTabExtension(filePath)) {
    throw new Error(
      `Post-uninstall readback verification failed: tab-intent entries remain in ${filePath}`,
    );
  }
  return plan;
}
