/**
 * Cross-Platform Write-Only Clipboard Backends (Section 8.2 / Section 9).
 *
 * Hard privacy & safety invariants:
 * - NEVER reads user clipboard contents (`pbpaste`, `Get-Clipboard`, `xclip -o`, `wl-paste`).
 * - NEVER simulates keyboard input, paste, or Enter.
 * - Uses content-free change tokens where available:
 *   - macOS: `osascript -l JavaScript` `$.NSPasteboard.generalPasteboard.changeCount`
 *   - Windows: `user32.dll` `GetClipboardSequenceNumber()`
 *   - Linux: `wl-copy` detached owner PID liveness / `xclip` / `xsel` with
 *     `stdio: ['pipe', 'ignore', 'ignore']` so X11 clipboard utilities NEVER hang.
 * - Gracefully detects SSH/headless environments (even when virtual `DISPLAY=:99`
 *   is set alongside `SSH_CONNECTION`) and reports queue fallback.
 */

import { spawn, spawnSync } from "node:child_process";
import { accessSync, constants, readFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import type {
  ClipboardBackend,
  ClipboardConfig,
  ClipboardWriteResult,
} from "../core/index.ts";

export const TAB_CLIPBOARD_ALLOW_REMOTE_ENV = "TAB_CLIPBOARD_ALLOW_REMOTE" as const;

export const MACOS_CHANGE_COUNT_JXA =
  "ObjC.import('AppKit'); $.NSPasteboard.generalPasteboard.changeCount;";

export const WINDOWS_SET_CLIPBOARD_PS =
  "[Console]::InputEncoding = [Text.UTF8Encoding]::new($false); [Console]::In.ReadToEnd() | Set-Clipboard";

export const WINDOWS_SEQ_NUMBER_PS =
  "Add-Type -Namespace TabWin -Name Clip -MemberDefinition '[DllImport(\"user32.dll\")] public static extern uint GetClipboardSequenceNumber();'; [TabWin.Clip]::GetClipboardSequenceNumber()";

export interface CommandExecOptions {
  input?: string;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  /**
   * `"ignore_outputs"` MUST use `stdio: ['pipe', 'ignore', 'ignore']` so
   * clipboard selection daemons like `xclip` and `wl-copy` never hang waiting
   * for inherited stdout/stderr pipe EOF.
   */
  stdio?: "ignore_outputs" | "capture_stdout";
  detached?: boolean;
}

export interface CommandExecResult {
  ok: boolean;
  exitCode: number | null;
  stdout: string;
  pid?: number;
  errorCode?: string;
  errorMessage?: string;
}

export interface ClipboardRuntimeDeps {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  runCommand: (
    command: string,
    args: string[],
    options?: CommandExecOptions,
  ) => CommandExecResult | Promise<CommandExecResult>;
  hasCommand: (command: string) => boolean;
  isOwnerProcessAlive?: (pid: number, expectedCommand: string) => boolean;
  writeTty?: (sequence: string) => boolean;
  now?: () => number;
}

export type ClipboardOwnershipCapability =
  | "change_token"
  | "linux_owner_pid"
  | "write_only_no_ownership";

export interface DetectedClipboardBackend {
  backend: ClipboardBackend;
  isRemoteSsh: boolean;
  isHeadless: boolean;
  supportsChangeToken: boolean;
  ownershipCapability: ClipboardOwnershipCapability;
  reason?: string;
}

export interface BackendWriteOutcome {
  ok: boolean;
  backend: ClipboardBackend;
  ownerPid?: number;
  errorMessage?: string;
}

function defaultHasCommand(command: string, env: NodeJS.ProcessEnv): boolean {
  const pathValue = env.PATH ?? env.Path ?? "";
  if (!pathValue) return false;
  const dirs = pathValue.split(delimiter).filter((d) => d.length > 0);
  const exts =
    process.platform === "win32"
      ? (env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";").filter(Boolean)
      : [""];

  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = join(dir, `${command}${ext}`);
      try {
        accessSync(candidate, process.platform === "win32" ? constants.F_OK : constants.X_OK);
        return true;
      } catch {
        // Keep scanning PATH
      }
    }
  }
  return false;
}

export function isLinuxProcOwnerAlive(
  pid: number,
  expectedCommand: string,
  readProcFile: (path: string) => string = (path) => readFileSync(path, "utf8"),
): boolean {
  try {
    const stat = readProcFile(`/proc/${pid}/stat`);
    const closeParen = stat.lastIndexOf(")");
    if (closeParen !== -1) {
      const stateChar = stat.slice(closeParen + 1).trim().charAt(0);
      if (stateChar === "Z" || stateChar === "X" || stateChar === "x") {
        return false;
      }
    }
    const cmdline = readProcFile(`/proc/${pid}/cmdline`);
    if (!cmdline || !cmdline.includes(expectedCommand)) {
      return false;
    }
    return true;
  } catch {
    // Fail closed on EACCES, ENOENT, or unreadable procfs (e.g. zombie or reused PID).
    return false;
  }
}

function defaultIsOwnerProcessAlive(pid: number, expectedCommand: string): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }

  // On Linux, strictly verify `/proc/<pid>/stat` (not zombie) and `/proc/<pid>/cmdline`
  // to guard against zombies and PID reuse. Fail closed on EACCES or empty cmdline.
  if (process.platform === "linux") {
    return isLinuxProcOwnerAlive(pid, expectedCommand);
  }
  return true;
}

function runDetachedWriteCommand(
  command: string,
  args: string[],
  options: CommandExecOptions,
): Promise<CommandExecResult> {
  return new Promise((resolve) => {
    let settled = false;
    let exited = false;
    let stdinDone = false;
    let exitCode: number | null = null;
    let exitSignal: NodeJS.Signals | null = null;
    let settleTimer: NodeJS.Timeout | undefined;

    const finish = (result: CommandExecResult): void => {
      if (settled) return;
      settled = true;
      if (settleTimer) clearTimeout(settleTimer);
      resolve(result);
    };

    try {
      const child = spawn(command, args, {
        stdio: ["pipe", "ignore", "ignore"],
        detached: true,
        env: options.env ?? process.env,
      });

      const timer = setTimeout(() => {
        finish({
          ok: false,
          exitCode: null,
          stdout: "",
          pid: child.pid,
          errorCode: "ETIMEDOUT",
          errorMessage: `Timed out writing to ${command}`,
        });
      }, options.timeoutMs ?? 1500);
      timer.unref?.();

      child.once("exit", (code, signal) => {
        exited = true;
        exitCode = code;
        exitSignal = signal;
        if (code !== 0 || signal !== null) {
          clearTimeout(timer);
          finish({
            ok: false,
            exitCode: code,
            stdout: "",
            pid: child.pid,
            errorMessage:
              signal !== null
                ? `${command} terminated by signal ${signal}`
                : `${command} exited immediately with status ${code}`,
          });
          return;
        }
        if (stdinDone) {
          clearTimeout(timer);
          finish({ ok: true, exitCode: 0, stdout: "", pid: child.pid });
        }
      });

      child.once("error", (err: NodeJS.ErrnoException) => {
        clearTimeout(timer);
        finish({
          ok: false,
          exitCode: null,
          stdout: "",
          errorCode: err.code,
          errorMessage: err.message,
        });
      });

      const resolveAfterLivenessCheck = (): void => {
        stdinDone = true;
        if (exited) {
          clearTimeout(timer);
          if (exitCode !== 0 || exitSignal !== null) {
            finish({
              ok: false,
              exitCode,
              stdout: "",
              pid: child.pid,
              errorMessage:
                exitSignal !== null
                  ? `${command} terminated by signal ${exitSignal}`
                  : `${command} exited immediately with status ${exitCode}`,
            });
            return;
          }
          finish({ ok: true, exitCode: 0, stdout: "", pid: child.pid });
          return;
        }
        // Brief ref'd settle window to catch immediate non-zero exits (e.g. invalid DISPLAY / no compositor)
        // before detaching and reporting `{ ok: true }`.
        settleTimer = setTimeout(() => {
          clearTimeout(timer);
          if (exited && (exitCode !== 0 || exitSignal !== null)) {
            finish({
              ok: false,
              exitCode,
              stdout: "",
              pid: child.pid,
              errorMessage:
                exitSignal !== null
                  ? `${command} terminated by signal ${exitSignal}`
                  : `${command} exited immediately with status ${exitCode}`,
            });
            return;
          }
          child.unref();
          finish({ ok: true, exitCode: 0, stdout: "", pid: child.pid });
        }, 30);
      };

      child.once("spawn", () => {
        const stdin = child.stdin;
        if (!stdin) {
          resolveAfterLivenessCheck();
          return;
        }

        stdin.once("error", (err: NodeJS.ErrnoException) => {
          clearTimeout(timer);
          finish({
            ok: false,
            exitCode: null,
            stdout: "",
            pid: child.pid,
            errorCode: err.code,
            errorMessage: err.message,
          });
        });

        stdin.end(options.input ?? "", "utf8", () => {
          resolveAfterLivenessCheck();
        });
      });
    } catch (err) {
      const e = err as NodeJS.ErrnoException;
      finish({
        ok: false,
        exitCode: null,
        stdout: "",
        errorCode: e.code,
        errorMessage: e.message ?? String(err),
      });
    }
  });
}

function defaultRunCommand(
  command: string,
  args: string[],
  options: CommandExecOptions = {},
): CommandExecResult | Promise<CommandExecResult> {
  if (options.detached === true && options.stdio !== "capture_stdout") {
    return runDetachedWriteCommand(command, args, options);
  }

  try {
    const captureStdout = options.stdio === "capture_stdout";
    const res = spawnSync(command, args, {
      input: options.input,
      encoding: "utf8",
      timeout: options.timeoutMs ?? 2000,
      env: options.env ?? process.env,
      // Critical for xclip/xsel/pbcopy: NEVER pipe stdout/stderr on clipboard writes!
      stdio: captureStdout ? ["ignore", "pipe", "ignore"] : ["pipe", "ignore", "ignore"],
    });

    if (res.error) {
      const err = res.error as NodeJS.ErrnoException;
      return {
        ok: false,
        exitCode: res.status,
        stdout: typeof res.stdout === "string" ? res.stdout : "",
        errorCode: err.code,
        errorMessage: err.message,
      };
    }

    return {
      ok: res.status === 0,
      exitCode: res.status,
      stdout: typeof res.stdout === "string" ? res.stdout : "",
      errorMessage: res.status === 0 ? undefined : `${command} exited with status ${res.status}`,
    };
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    return {
      ok: false,
      exitCode: null,
      stdout: "",
      errorCode: e.code,
      errorMessage: e.message ?? String(err),
    };
  }
}

/** Create production runtime dependencies bound to the host OS and environment. */
export function createDefaultClipboardDeps(
  env: NodeJS.ProcessEnv = process.env,
): ClipboardRuntimeDeps {
  return {
    platform: process.platform,
    env,
    runCommand: defaultRunCommand,
    hasCommand: (cmd: string) => defaultHasCommand(cmd, env),
    isOwnerProcessAlive: defaultIsOwnerProcessAlive,
    writeTty: (sequence: string) => {
      try {
        if (!process.stdout.isTTY) return false;
        process.stdout.write(sequence);
        return true;
      } catch {
        return false;
      }
    },
    now: () => Date.now(),
  };
}

/**
 * Returns true when running over a remote SSH session unless remote clipboard
 * writes are explicitly opted in.
 */
export function isRemoteSshEnv(
  env: NodeJS.ProcessEnv,
  allowRemoteSsh = false,
): boolean {
  if (allowRemoteSsh || env[TAB_CLIPBOARD_ALLOW_REMOTE_ENV] === "1") {
    return false;
  }
  return Boolean(
    env.SSH_CONNECTION?.trim() ||
      env.SSH_CLIENT?.trim() ||
      env.SSH_TTY?.trim(),
  );
}

/**
 * Detect the appropriate write-only clipboard backend for the current OS and
 * display session. Remote SSH and headless environments gracefully resolve to
 * `backend: "none"`.
 */
export function detectClipboardBackend(
  deps: ClipboardRuntimeDeps,
  config: Pick<ClipboardConfig, "allowRemoteSsh">,
): DetectedClipboardBackend {
  if (isRemoteSshEnv(deps.env, config.allowRemoteSsh)) {
    return {
      backend: "none",
      isRemoteSsh: true,
      isHeadless: false,
      supportsChangeToken: false,
      ownershipCapability: "write_only_no_ownership",
      reason: "Remote SSH session detected; skipping host clipboard write",
    };
  }

  if (deps.platform === "darwin") {
    if (!deps.hasCommand("pbcopy")) {
      return {
        backend: "none",
        isRemoteSsh: false,
        isHeadless: true,
        supportsChangeToken: false,
        ownershipCapability: "write_only_no_ownership",
        reason: "pbcopy not found on macOS PATH",
      };
    }
    return {
      backend: "pbcopy",
      isRemoteSsh: false,
      isHeadless: false,
      supportsChangeToken: true,
      ownershipCapability: "change_token",
    };
  }

  if (deps.platform === "win32") {
    const hasPwsh = deps.hasCommand("powershell.exe") || deps.hasCommand("powershell");
    if (hasPwsh) {
      return {
        backend: "powershell",
        isRemoteSsh: false,
        isHeadless: false,
        supportsChangeToken: true,
        ownershipCapability: "change_token",
      };
    }
    const hasClip = deps.hasCommand("clip.exe") || deps.hasCommand("clip");
    if (hasClip) {
      return {
        backend: "clip",
        isRemoteSsh: false,
        isHeadless: false,
        supportsChangeToken: false,
        ownershipCapability: "write_only_no_ownership",
      };
    }
    return {
      backend: "none",
      isRemoteSsh: false,
      isHeadless: true,
      supportsChangeToken: false,
      ownershipCapability: "write_only_no_ownership",
      reason: "Neither powershell.exe nor clip.exe found on Windows PATH",
    };
  }

  if (deps.platform === "linux") {
    const hasWayland = Boolean(deps.env.WAYLAND_DISPLAY?.trim());
    const hasX11 = Boolean(deps.env.DISPLAY?.trim());

    if (!hasWayland && !hasX11) {
      return {
        backend: "none",
        isRemoteSsh: false,
        isHeadless: true,
        supportsChangeToken: false,
        ownershipCapability: "write_only_no_ownership",
        reason: "Headless Linux environment (neither WAYLAND_DISPLAY nor DISPLAY set)",
      };
    }

    if (hasWayland && deps.hasCommand("wl-copy")) {
      return {
        backend: "wl-copy",
        isRemoteSsh: false,
        isHeadless: false,
        supportsChangeToken: false,
        ownershipCapability: "linux_owner_pid",
      };
    }

    if (hasX11 && deps.hasCommand("xclip")) {
      return {
        backend: "xclip",
        isRemoteSsh: false,
        isHeadless: false,
        supportsChangeToken: false,
        ownershipCapability: "linux_owner_pid",
      };
    }

    if (hasX11 && deps.hasCommand("xsel")) {
      return {
        backend: "xsel",
        isRemoteSsh: false,
        isHeadless: false,
        supportsChangeToken: false,
        ownershipCapability: "linux_owner_pid",
      };
    }

    return {
      backend: "none",
      isRemoteSsh: false,
      isHeadless: true,
      supportsChangeToken: false,
      ownershipCapability: "write_only_no_ownership",
      reason: "No supported Linux clipboard utility (wl-copy, xclip, xsel) available",
    };
  }

  return {
    backend: "none",
    isRemoteSsh: false,
    isHeadless: true,
    supportsChangeToken: false,
    ownershipCapability: "write_only_no_ownership",
    reason: `Unsupported clipboard platform: ${deps.platform}`,
  };
}

/**
 * Read a content-free clipboard change counter WITHOUT ever reading clipboard
 * text or binary contents.
 *
 * - macOS (`pbcopy`): `osascript -l JavaScript` `$.NSPasteboard.generalPasteboard.changeCount`
 * - Windows (`powershell`): `user32.dll` `GetClipboardSequenceNumber()`
 * - Linux / none: returns `null` (ownership tracked via detached owner PID instead)
 */
function parseClipboardChangeTokenOutput(
  backend: ClipboardBackend,
  res: CommandExecResult,
): string | null {
  if (!res.ok) return null;
  if (backend === "pbcopy") {
    const trimmed = res.stdout.trim();
    if (!/^-?\d+$/.test(trimmed)) return null;
    return `macos:${trimmed}`;
  }
  if (backend === "powershell") {
    const lines = res.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const last = lines[lines.length - 1] ?? "";
    if (!/^\d+$/.test(last)) return null;
    return `win32:${last}`;
  }
  return null;
}

/**
 * Synchronous zero-content-read clipboard change token reader for non-blocking
 * statusline ownership checks on macOS (`pbcopy`) and Windows (`powershell`).
 */
export function readClipboardChangeTokenSync(
  backend: ClipboardBackend,
  deps: Pick<ClipboardRuntimeDeps, "env" | "hasCommand" | "runCommand">,
): string | null {
  try {
    if (backend === "pbcopy") {
      const res = deps.runCommand(
        "osascript",
        ["-l", "JavaScript", "-e", MACOS_CHANGE_COUNT_JXA],
        {
          stdio: "capture_stdout",
          timeoutMs: 1500,
          env: deps.env,
        },
      );
      if (res instanceof Promise) return null;
      return parseClipboardChangeTokenOutput(backend, res);
    }

    if (backend === "powershell") {
      const psCmd = deps.hasCommand("powershell.exe") ? "powershell.exe" : "powershell";
      const res = deps.runCommand(
        psCmd,
        ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_SEQ_NUMBER_PS],
        {
          stdio: "capture_stdout",
          timeoutMs: 1500,
          env: deps.env,
        },
      );
      if (res instanceof Promise) return null;
      return parseClipboardChangeTokenOutput(backend, res);
    }

    return null;
  } catch {
    return null;
  }
}

export async function readClipboardChangeToken(
  backend: ClipboardBackend,
  deps: ClipboardRuntimeDeps,
): Promise<string | null> {
  try {
    if (backend === "pbcopy") {
      const res = await deps.runCommand(
        "osascript",
        ["-l", "JavaScript", "-e", MACOS_CHANGE_COUNT_JXA],
        {
          stdio: "capture_stdout",
          timeoutMs: 3000,
          env: deps.env,
        },
      );
      return parseClipboardChangeTokenOutput(backend, res);
    }

    if (backend === "powershell") {
      const psCmd = deps.hasCommand("powershell.exe") ? "powershell.exe" : "powershell";
      const res = await deps.runCommand(
        psCmd,
        ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_SEQ_NUMBER_PS],
        {
          stdio: "capture_stdout",
          timeoutMs: 3000,
          env: deps.env,
        },
      );
      return parseClipboardChangeTokenOutput(backend, res);
    }

    return null;
  } catch {
    return null;
  }
}

/**
 * Perform a write-only clipboard write for the detected platform backend.
 * Never throws; always returns a structured `BackendWriteOutcome`.
 */
export async function writeToClipboardBackend(
  backend: ClipboardBackend,
  text: string,
  deps: ClipboardRuntimeDeps,
): Promise<BackendWriteOutcome> {
  try {
    if (backend === "pbcopy") {
      const res = await deps.runCommand("pbcopy", [], {
        input: text,
        stdio: "ignore_outputs",
        timeoutMs: 2000,
        env: { ...deps.env, LANG: "en_US.UTF-8" },
      });
      return res.ok
        ? { ok: true, backend }
        : { ok: false, backend, errorMessage: res.errorMessage ?? "pbcopy failed" };
    }

    if (backend === "powershell") {
      const psCmd = deps.hasCommand("powershell.exe") ? "powershell.exe" : "powershell";
      const res = await deps.runCommand(
        psCmd,
        ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_SET_CLIPBOARD_PS],
        {
          input: text,
          stdio: "ignore_outputs",
          timeoutMs: 5000,
          env: deps.env,
        },
      );
      return res.ok
        ? { ok: true, backend }
        : { ok: false, backend, errorMessage: res.errorMessage ?? "PowerShell Set-Clipboard failed" };
    }

    if (backend === "clip") {
      const clipCmd = deps.hasCommand("clip.exe") ? "clip.exe" : "clip";
      const res = await deps.runCommand(clipCmd, [], {
        input: text,
        stdio: "ignore_outputs",
        timeoutMs: 3000,
        env: deps.env,
      });
      return res.ok
        ? { ok: true, backend }
        : { ok: false, backend, errorMessage: res.errorMessage ?? "clip.exe failed" };
    }

    if (backend === "wl-copy") {
      const res = await deps.runCommand(
        "wl-copy",
        ["--foreground", "--type", "text/plain;charset=utf-8"],
        {
          input: text,
          stdio: "ignore_outputs",
          detached: true,
          timeoutMs: 1500,
          env: deps.env,
        },
      );
      return res.ok
        ? { ok: true, backend, ownerPid: res.pid }
        : { ok: false, backend, errorMessage: res.errorMessage ?? "wl-copy failed" };
    }

    if (backend === "xclip") {
      const res = await deps.runCommand(
        "xclip",
        ["-selection", "clipboard", "-i", "-quiet"],
        {
          input: text,
          // Run detached in foreground (`-quiet`) with stdio ignored so Node never hangs
          // AND we record `ownerPid` to detect when another X11 app claims the selection.
          stdio: "ignore_outputs",
          detached: true,
          timeoutMs: 1500,
          env: deps.env,
        },
      );
      return res.ok
        ? { ok: true, backend, ownerPid: res.pid }
        : { ok: false, backend, errorMessage: res.errorMessage ?? "xclip failed" };
    }

    if (backend === "xsel") {
      const res = await deps.runCommand(
        "xsel",
        ["--clipboard", "--input", "--nodetach"],
        {
          input: text,
          // Run detached in foreground (`--nodetach`) with stdio ignored so `ownerPid`
          // tracks X11 selection ownership cleanly.
          stdio: "ignore_outputs",
          detached: true,
          timeoutMs: 1500,
          env: deps.env,
        },
      );
      return res.ok
        ? { ok: true, backend, ownerPid: res.pid }
        : { ok: false, backend, errorMessage: res.errorMessage ?? "xsel failed" };
    }

    return { ok: false, backend, errorMessage: `Unsupported write backend: ${backend}` };
  } catch (err) {
    return {
      ok: false,
      backend,
      errorMessage: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Encode an opt-in OSC 52 terminal clipboard escape sequence (with tmux DCS
 * passthrough wrapping when `env.TMUX` is set).
 */
export function encodeOsc52(text: string, env: NodeJS.ProcessEnv = {}): string {
  const b64 = Buffer.from(text, "utf8").toString("base64");
  const rawSeq = `\x1b]52;c;${b64}\x07`;
  if (env.TMUX) {
    return `\x1bPtmux;\x1b${rawSeq}\x1b\\`;
  }
  return rawSeq;
}

/**
 * Emit an explicit opt-in OSC 52 clipboard sequence (e.g. `tab clip --osc52`).
 * Never invoked automatically unless `config.osc52 === true`.
 */
export function writeOsc52Clipboard(
  text: string,
  deps: ClipboardRuntimeDeps,
  config: Pick<ClipboardConfig, "osc52">,
): ClipboardWriteResult {
  if (!config.osc52) {
    return {
      status: "skipped_disabled",
      backend: "osc52",
      reason: "OSC 52 clipboard output is disabled in config",
    };
  }
  if (!deps.writeTty) {
    return {
      status: "failed",
      backend: "osc52",
      reason: "No TTY writer available for OSC 52",
    };
  }
  try {
    const seq = encodeOsc52(text, deps.env);
    const written = deps.writeTty(seq);
    if (!written) {
      return {
        status: "failed",
        backend: "osc52",
        reason: "TTY refused OSC 52 write (not an interactive TTY)",
      };
    }
    return {
      status: "written",
      backend: "osc52",
    };
  } catch (err) {
    return {
      status: "failed",
      backend: "osc52",
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}
