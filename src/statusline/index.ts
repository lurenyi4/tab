/**
 * High-level statusline builder combining Claude Code stdin JSON, local
 * `tab-intent` prediction & clipboard state, and terminal rendering.
 */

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
}

function defaultCheckClipboardOwnerLive(ownership: ActiveClipboardOwnership): boolean | null {
  if (typeof ownership.ownerPid === "number" && Number.isFinite(ownership.ownerPid) && ownership.ownerPid > 0) {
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

  const clipboardOwnershipLive =
    lookup.activeClipboard && lookup.snapshot && lookup.activeClipboard.predictionId === lookup.snapshot.predictionId
      ? (options.isClipboardOwnerLive ?? defaultCheckClipboardOwnerLive)(lookup.activeClipboard)
      : null;

  const viewModel = resolveStatuslineViewModel({
    host,
    snapshot: lookup.snapshot,
    ...(lookup.activeClipboard !== undefined ? { activeClipboard: lookup.activeClipboard } : {}),
    clipboardOwnershipLive,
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
