/**
 * High-level statusline builder combining Claude Code stdin JSON, local
 * `tab-intent` prediction & clipboard state, and terminal rendering.
 */

import {
  createDefaultClipboardDeps,
  isLinuxProcOwnerAlive,
  readClipboardChangeTokenSync,
  type ClipboardRuntimeDeps,
} from "../clipboard/backends.ts";
import {
  deriveProjectIdentity,
  resolveTabPaths,
  type AgentId,
  type TabPaths,
} from "../core/index.ts";
import { parseHostStatuslineStdin, type ParsedHostStatuslinePayload } from "./parser.ts";
import {
  DEFAULT_STATUSLINE_TTL_MS,
  DEFAULT_STATUSLINE_WIDTH,
  renderStatuslineText,
  resolveStatuslineViewModel,
  type StatuslineViewModel,
} from "./render.ts";
import {
  readStatuslineSnapshot,
  type ActiveClipboardOwnership,
  type StatuslinePredictionSnapshot,
} from "./state.ts";

export * from "./state.ts";
export * from "./parser.ts";
export * from "./render.ts";

export interface BuildStatuslineOptions {
  stdinText?: string;
  cwd?: string;
  sessionId?: string;
  agent?: AgentId;
  width?: number;
  stdoutColumns?: number;
  color?: boolean;
  staleTtlMs?: number;
  platform?: NodeJS.Platform;
  nowMs?: number;
  paths?: Pick<TabPaths, "statuslineStatePath" | "dbPath">;
  env?: NodeJS.ProcessEnv;
  /** Optional non-blocking live clipboard ownership verifier (primarily for tests/platforms). */
  isClipboardOwnerLive?: (ownership: ActiveClipboardOwnership) => boolean | null;
  /** Optional clipboard runtime deps for zero-read macOS/Windows token verification (primarily for tests). */
  clipboardDeps?: Pick<ClipboardRuntimeDeps, "env" | "hasCommand" | "runCommand">;
}

export function defaultCheckClipboardOwnerLive(
  ownership: ActiveClipboardOwnership,
  options: {
    env?: NodeJS.ProcessEnv;
    clipboardDeps?: Pick<ClipboardRuntimeDeps, "env" | "hasCommand" | "runCommand">;
  } = {},
): boolean | null {
  if (
    (ownership.backend === "pbcopy" || ownership.backend === "powershell") &&
    typeof ownership.token === "string" &&
    ownership.token.length > 0
  ) {
    const deps = options.clipboardDeps ?? createDefaultClipboardDeps(options.env ?? process.env);
    const currentToken = readClipboardChangeTokenSync(ownership.backend, deps);
    if (currentToken === null) {
      return null;
    }
    return currentToken === ownership.token;
  }

  if (typeof ownership.ownerPid === "number" && Number.isFinite(ownership.ownerPid) && ownership.ownerPid > 0) {
    if (process.platform === "linux" && (ownership.backend === "wl-copy" || ownership.backend === "xclip" || ownership.backend === "xsel")) {
      return isLinuxProcOwnerAlive(ownership.ownerPid, ownership.backend);
    }
    try {
      process.kill(ownership.ownerPid, 0);
      return true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EPERM") return true;
      return false;
    }
  }
  return null;
}

export interface StatuslineReport {
  text: string;
  viewModel: StatuslineViewModel;
  host: ParsedHostStatuslinePayload | null;
  snapshot: StatuslinePredictionSnapshot | null;
  snapshotSource: "state_file" | "sqlite_readonly" | "none";
  effectiveWidth: number;
  stdinParseError?: string;
}

/**
 * Build a complete statusline report (both rendered single-line text and
 * structured JSON view-model) without mutating SQLite or blocking.
 */
export function buildStatuslineReport(options: BuildStatuslineOptions = {}): StatuslineReport {
  const env = options.env ?? process.env;
  const paths = options.paths ?? resolveTabPaths(undefined, env);
  const { parsed: host, parseError: stdinParseError } = parseHostStatuslineStdin(options.stdinText);

  const effectiveSessionId = options.sessionId?.trim() || host?.sessionId;
  const effectiveCwd = options.cwd?.trim() || host?.cwd || host?.projectDir;
  const projectKey = effectiveCwd ? deriveProjectIdentity(effectiveCwd).projectKey : undefined;

  const preferredAgent = options.agent ?? host?.detectedAgent;
  let lookup = readStatuslineSnapshot(paths, {
    ...(effectiveSessionId ? { sessionId: effectiveSessionId, strictSession: true } : {}),
    ...(projectKey ? { projectKey } : {}),
    ...(preferredAgent ? { agent: preferredAgent } : {}),
  });

  // If agent was only auto-detected (not explicitly requested via --agent) and no
  // agent-scoped snapshot matched, fall back to unscoped lookup for the same session/project.
  if (!lookup.snapshot && !options.agent && host?.detectedAgent) {
    lookup = readStatuslineSnapshot(paths, {
      ...(effectiveSessionId ? { sessionId: effectiveSessionId, strictSession: true } : {}),
      ...(projectKey ? { projectKey } : {}),
    });
  }

  const hasMatchingOwnership = Boolean(
    lookup.activeClipboard &&
      lookup.snapshot &&
      lookup.activeClipboard.predictionId === lookup.snapshot.predictionId,
  );
  const clipboardOwnershipLive = hasMatchingOwnership
    ? options.isClipboardOwnerLive
      ? options.isClipboardOwnerLive(lookup.activeClipboard!)
      : defaultCheckClipboardOwnerLive(lookup.activeClipboard!, {
          env,
          clipboardDeps: options.clipboardDeps,
        })
    : undefined;

  const viewModel = resolveStatuslineViewModel({
    host,
    snapshot: lookup.snapshot,
    ...(lookup.activeClipboard !== undefined ? { activeClipboard: lookup.activeClipboard } : {}),
    ...(clipboardOwnershipLive !== undefined ? { clipboardOwnershipLive } : {}),
    platform: options.platform ?? process.platform,
    nowMs: options.nowMs ?? Date.now(),
    staleTtlMs: options.staleTtlMs ?? DEFAULT_STATUSLINE_TTL_MS,
  });

  const envCols = env.COLUMNS ? Number.parseInt(env.COLUMNS, 10) : NaN;
  const stdoutCols =
    options.stdoutColumns !== undefined && Number.isFinite(options.stdoutColumns) && options.stdoutColumns > 0
      ? Math.floor(options.stdoutColumns)
      : undefined;
  const effectiveWidth =
    options.width ??
    host?.terminalWidth ??
    stdoutCols ??
    (Number.isFinite(envCols) && envCols > 0 ? envCols : DEFAULT_STATUSLINE_WIDTH);

  const text = renderStatuslineText(viewModel, {
    width: effectiveWidth,
    color: options.color === true,
  });

  return {
    text,
    viewModel,
    host,
    snapshot: lookup.snapshot,
    snapshotSource: lookup.source,
    effectiveWidth,
    ...(stdinParseError ? { stdinParseError } : {}),
  };
}
