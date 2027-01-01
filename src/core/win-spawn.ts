/**
 * Cross-platform command resolution, spawning, synchronous execution, and
 * process-tree termination helpers.
 *
 * On POSIX (`linux`, `darwin`, etc.), `spawnCrossPlatform` and
 * `execFileSyncCrossPlatform` pass directly through to Node's `spawn` /
 * `execFileSync` with zero behavior change.
 *
 * On Windows (`win32`):
 * - Resolves extensionless commands via `where` (or direct `PATHEXT` probing
 *   when the command includes a path separator), skipping extensionless POSIX
 *   npm shims and `.ps1` scripts in favor of `.exe`/`.com`/`.cmd`/`.bat`.
 * - Wraps `.cmd`/`.bat` shims in `cmd.exe /d /s /c` with
 *   `windowsVerbatimArguments: true` and `quoteWindowsCmdArg` so Node 22+
 *   (CVE-2024-27980) never fails with `EINVAL`.
 * - Kills full process trees via `taskkill /pid <pid> /t /f` so wrapped
 *   `cmd.exe` grandchildren do not leak or hold stdio pipes open.
 */

import {
  execFileSync,
  spawn,
  spawnSync,
  type ChildProcess,
  type ExecFileSyncOptions,
  type ExecFileSyncOptionsWithBufferEncoding,
  type ExecFileSyncOptionsWithStringEncoding,
  type SpawnOptions,
  type SpawnSyncReturns,
} from "node:child_process";
import { existsSync } from "node:fs";
import { quoteWindowsCmdArg } from "./security.ts";

export const WINDOWS_EXECUTABLE_EXTS: ReadonlySet<string> = new Set([
  ".exe",
  ".com",
  ".cmd",
  ".bat",
]);

const DEFAULT_WINDOWS_PATHEXT: readonly string[] = [".exe", ".com", ".cmd", ".bat"];

function getEnvValueCaseInsensitive(
  env: NodeJS.ProcessEnv | undefined,
  name: string,
): string | undefined {
  if (!env) return undefined;
  const direct = env[name];
  if (typeof direct === "string" && direct.length > 0) return direct;
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === lower && typeof value === "string" && value.length > 0) {
      return value;
    }
  }
  return undefined;
}

/**
 * Resolve the Windows command interpreter path (`ComSpec`), respecting
 * `env.ComSpec` / `env.COMSPEC` before falling back to `process.env.ComSpec`
 * and `"cmd.exe"`.
 */
export function resolveWindowsComSpec(env?: NodeJS.ProcessEnv): string {
  return (
    getEnvValueCaseInsensitive(env, "ComSpec") ??
    getEnvValueCaseInsensitive(process.env, "ComSpec") ??
    "cmd.exe"
  );
}

/**
 * Parse `PATHEXT` into an ordered list of lowercase Windows-executable
 * extensions (`.exe`, `.com`, `.cmd`, `.bat`), excluding non-spawnable entries
 * such as `.ps1` or `.vbs`.
 */
export function parseWindowsPathext(env?: NodeJS.ProcessEnv): string[] {
  const raw =
    getEnvValueCaseInsensitive(env, "PATHEXT") ??
    getEnvValueCaseInsensitive(process.env, "PATHEXT");
  if (!raw) return [...DEFAULT_WINDOWS_PATHEXT];

  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const part of raw.split(";")) {
    const trimmed = part.trim().toLowerCase();
    if (!trimmed) continue;
    const ext = trimmed.startsWith(".") ? trimmed : `.${trimmed}`;
    if (WINDOWS_EXECUTABLE_EXTS.has(ext) && !seen.has(ext)) {
      seen.add(ext);
      ordered.push(ext);
    }
  }
  return ordered.length > 0 ? ordered : [...DEFAULT_WINDOWS_PATHEXT];
}

function getBasename(filePath: string): string {
  const parts = filePath.split(/[\\/]/);
  return parts[parts.length - 1] ?? filePath;
}

function getDirKey(filePath: string): string {
  const idx = Math.max(filePath.lastIndexOf("\\"), filePath.lastIndexOf("/"));
  return idx === -1 ? "" : filePath.slice(0, idx).toLowerCase();
}

function getExecutableExt(filePath: string): string | null {
  const base = getBasename(filePath);
  const dotIdx = base.lastIndexOf(".");
  if (dotIdx <= 0) return null;
  const ext = base.slice(dotIdx).toLowerCase();
  return WINDOWS_EXECUTABLE_EXTS.has(ext) ? ext : null;
}

export function isWindowsBatchFile(filePath: string): boolean {
  return /\.(cmd|bat)$/i.test(filePath);
}

/**
 * Select the best Windows-executable path from `where.exe` stdout.
 *
 * Skips extensionless POSIX shims (e.g. `%APPDATA%\npm\claude`) and `.ps1`
 * scripts. Preserves PATH directory precedence (earlier directory wins) and
 * respects `PATHEXT` priority order within the first directory that contains
 * at least one executable candidate.
 */
export function selectWindowsExecutableFromWhereOutput(
  whereStdout: string,
  env?: NodeJS.ProcessEnv,
  requestedBinary?: string,
): string | null {
  const pathext = parseWindowsPathext(env);
  const extRank = new Map<string, number>();
  for (let i = 0; i < pathext.length; i++) {
    extRank.set(pathext[i]!, i);
  }
  const requestedExt = requestedBinary ? getExecutableExt(requestedBinary) : null;
  if (requestedExt && !extRank.has(requestedExt)) {
    extRank.set(requestedExt, pathext.length);
  }

  const lines = whereStdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  let selectedDirKey: string | null = null;
  let bestCandidate: string | null = null;
  let bestRank = Number.POSITIVE_INFINITY;

  for (const line of lines) {
    const ext = getExecutableExt(line);
    if (!ext) continue;
    const rank = extRank.get(ext);
    if (rank === undefined) continue;

    const dirKey = getDirKey(line);
    if (selectedDirKey === null) {
      selectedDirKey = dirKey;
      bestCandidate = line;
      bestRank = rank;
    } else if (dirKey === selectedDirKey) {
      if (rank < bestRank) {
        bestCandidate = line;
        bestRank = rank;
      }
    } else {
      // Earlier PATH directory already yielded a valid executable; stop scanning.
      break;
    }
  }

  return bestCandidate;
}

/**
 * Resolve an explicit Windows path containing `\` or `/`.
 * If the basename already has a Windows-executable extension, checks it
 * directly; otherwise probes `PATHEXT` extensions via `existsFn` so
 * extensionless POSIX shims are skipped.
 */
export function resolveExplicitWindowsPath(
  binary: string,
  env?: NodeJS.ProcessEnv,
  existsFn: (path: string) => boolean = existsSync,
): string | null {
  const directExt = getExecutableExt(binary);
  if (directExt) {
    return existsFn(binary) ? binary : null;
  }

  const pathext = parseWindowsPathext(env);
  for (const ext of pathext) {
    const candidate = `${binary}${ext}`;
    if (existsFn(candidate)) {
      return candidate;
    }
  }
  return null;
}

export interface ResolveCommandPathOptions {
  platform?: NodeJS.Platform;
  timeoutMs?: number;
  existsFn?: (path: string) => boolean;
  runLocate?: (cmd: string, args: readonly string[], env?: NodeJS.ProcessEnv) => string;
}

/**
 * Resolve a command name or explicit path to an executable file path.
 *
 * - On POSIX: runs `which` (with `env`) and returns the first non-empty line.
 * - On Windows: probes `PATHEXT` directly when `binary` contains `\` or `/`,
 *   otherwise runs `where` (with `env`) and selects the first executable
 *   matching `.exe`/`.com`/`.cmd`/`.bat` in `PATHEXT` order.
 */
export function resolveCommandPath(
  binary: string,
  env?: NodeJS.ProcessEnv,
  options: ResolveCommandPathOptions = {},
): string | null {
  const platform = options.platform ?? process.platform;
  const timeoutMs = options.timeoutMs ?? 3000;
  const existsFn = options.existsFn ?? existsSync;
  const runLocate =
    options.runLocate ??
    ((cmd: string, args: readonly string[], locateEnv?: NodeJS.ProcessEnv): string =>
      execFileSync(cmd, [...args], {
        ...(locateEnv ? { env: locateEnv } : {}),
        encoding: "utf8",
        timeout: timeoutMs,
        stdio: ["ignore", "pipe", "ignore"],
      }));

  if (platform !== "win32") {
    try {
      const out = runLocate("which", [binary], env);
      const first = out
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => line.length > 0);
      return first ?? null;
    } catch {
      return null;
    }
  }

  if (binary.includes("\\") || binary.includes("/")) {
    return resolveExplicitWindowsPath(binary, env, existsFn);
  }

  try {
    const out = runLocate("where", [binary], env);
    return selectWindowsExecutableFromWhereOutput(out, env, binary);
  } catch {
    return null;
  }
}

/**
 * Build a `cmd.exe /d /s /c` invocation for a Windows `.cmd`/`.bat` target
 * suitable for `windowsVerbatimArguments: true`.
 */
export function buildWindowsCmdInvocation(
  target: string,
  args: readonly string[],
  env?: NodeJS.ProcessEnv,
): { command: string; args: string[] } {
  const safeTarget = target.replace(/[\0\r\n]/g, "");
  const isBareSafe = !/[\\/]/.test(safeTarget) && /^[A-Za-z0-9_.-]+$/.test(safeTarget);
  const shim = isBareSafe ? safeTarget : `"${safeTarget.replace(/"/g, '""')}"`;
  const commandLine = [shim, ...args.map((arg) => quoteWindowsCmdArg(String(arg)))].join(" ");
  return {
    command: resolveWindowsComSpec(env),
    args: ["/d", "/s", "/c", `"${commandLine}"`],
  };
}

/**
 * Cross-platform `spawn` wrapper:
 * - POSIX: calls `spawn(binary, [...args], options)` unchanged.
 * - Windows: resolves extensionless/explicit targets and wraps `.cmd`/`.bat`
 *   in `cmd.exe /d /s /c` with `windowsVerbatimArguments: true`.
 */
export function spawnCrossPlatform(
  binary: string,
  args: readonly string[],
  options: SpawnOptions = {},
): ChildProcess {
  if (process.platform !== "win32") {
    return spawn(binary, [...args], options);
  }

  const target = resolveCommandPath(binary, options.env) ?? binary;
  if (isWindowsBatchFile(target)) {
    const invocation = buildWindowsCmdInvocation(target, args, options.env);
    return spawn(invocation.command, invocation.args, {
      ...options,
      windowsVerbatimArguments: true,
    });
  }
  return spawn(target, [...args], options);
}

/**
 * Cross-platform `execFileSync` wrapper:
 * - POSIX: calls `execFileSync(binary, [...args], options)` unchanged.
 * - Windows: resolves extensionless/explicit targets and wraps `.cmd`/`.bat`
 *   in `cmd.exe /d /s /c` with `windowsVerbatimArguments: true`.
 */
export function execFileSyncCrossPlatform(
  binary: string,
  args: readonly string[],
  options: ExecFileSyncOptionsWithStringEncoding,
): string;
export function execFileSyncCrossPlatform(
  binary: string,
  args: readonly string[],
  options?: ExecFileSyncOptionsWithBufferEncoding,
): Buffer;
export function execFileSyncCrossPlatform(
  binary: string,
  args: readonly string[],
  options?: ExecFileSyncOptions,
): string | Buffer;
export function execFileSyncCrossPlatform(
  binary: string,
  args: readonly string[],
  options?: ExecFileSyncOptions,
): string | Buffer {
  if (process.platform !== "win32") {
    return execFileSync(binary, [...args], options);
  }

  const target = resolveCommandPath(binary, options?.env) ?? binary;
  if (isWindowsBatchFile(target)) {
    const invocation = buildWindowsCmdInvocation(target, args, options?.env);
    const res = spawnSync(invocation.command, invocation.args, {
      ...options,
      windowsVerbatimArguments: true,
    });
    if (res.error) {
      throw res.error;
    }
    if (res.status !== 0) {
      const err = new Error(
        `Command failed: ${target} (status=${String(res.status)}, signal=${String(res.signal)})`,
      ) as Error & {
        status: number | null;
        signal: NodeJS.Signals | null;
        stdout: string | Buffer | null;
        stderr: string | Buffer | null;
      };
      err.status = res.status;
      err.signal = res.signal;
      err.stdout = res.stdout;
      err.stderr = res.stderr;
      throw err;
    }
    return res.stdout ?? (options?.encoding ? "" : Buffer.alloc(0));
  }
  return execFileSync(target, [...args], options);
}

export interface TerminateProcessTreeOptions {
  platform?: NodeJS.Platform;
  runTaskkill?: (
    cmd: string,
    args: readonly string[],
  ) => Pick<SpawnSyncReturns<Buffer>, "status" | "error">;
}

/**
 * Terminate a child process tree reliably across POSIX and Windows:
 * - On Windows (`win32`): invokes best-effort `taskkill /pid <pid> /t /f` so
 *   grandchild processes spawned by `cmd.exe /d /s /c` do not leak or hold
 *   stdio pipes open, falling back to `fallbackKill(signal)`.
 * - On POSIX: signals the detached process group (`-pid`), falling back to
 *   `fallbackKill(signal)`.
 */
export function terminateProcessTreeCrossPlatform(
  pid: number | undefined,
  signal: NodeJS.Signals,
  fallbackKill: (sig: NodeJS.Signals) => void,
  options: TerminateProcessTreeOptions = {},
): void {
  const platform = options.platform ?? process.platform;

  if (platform === "win32") {
    if (typeof pid === "number" && pid > 0) {
      const runTaskkill =
        options.runTaskkill ??
        ((cmd: string, args: readonly string[]) =>
          spawnSync(cmd, [...args], {
            stdio: "ignore",
            timeout: 3000,
          }));
      try {
        const res = runTaskkill("taskkill", ["/pid", String(pid), "/t", "/f"]);
        if (!res.error && res.status === 0) {
          return;
        }
      } catch {
        // Fall back to direct child.kill() below.
      }
    }
    try {
      fallbackKill(signal);
    } catch {
      // Already exited.
    }
    return;
  }

  if (typeof pid === "number" && pid > 1) {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      // Process group may already have exited; fall back to direct child signal.
    }
  }
  try {
    fallbackKill(signal);
  } catch {
    // Already exited.
  }
}
