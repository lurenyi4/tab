/**
 * Statusline view-model resolution, ANSI/control-char sanitization, CJK-aware
 * width truncation, platform paste hint formatting, and terminal rendering.
 */

import type { ClipboardWriteStatus } from "../core/index.ts";
import type { ParsedHostStatuslinePayload } from "./parser.ts";
import type { StatuslinePredictionSnapshot } from "./state.ts";

export const DEFAULT_STATUSLINE_TTL_MS = 15 * 60 * 1000;
export const DEFAULT_STATUSLINE_WIDTH = 120;

export type StatuslinePredictionState =
  | "clipboard_ready"
  | "queued"
  | "clipboard_failed"
  | "clipboard_disabled"
  | "stale"
  | "human_required"
  | "abstained"
  | "v2_injected"
  | "idle";

export type KvCacheSource = "host" | "tab" | "none";

export interface StatuslineViewModel {
  model: string | null;
  contextUsedPercentage: number | null;
  costUsd: number | null;
  kvCacheHitRate: number | null;
  kvCacheSource: KvCacheSource;
  /** Concise truthful freshness age label (e.g., "12s", "2m") when a real timestamp exists; null otherwise. */
  kvCacheAgeLabel: string | null;
  hostKvCacheHitRate: number | null;
  tabKvCacheHitRate: number | null;
  state: StatuslinePredictionState;
  predictionPreview: string | null;
  clipboardReady: boolean;
  clipboardStatus: ClipboardWriteStatus | null;
  pasteShortcut: string;
  pasteHint: string | null;
  statusBadge: string;
  stale: boolean;
  ageMs: number | null;
}

export interface ResolveStatuslineViewModelOptions {
  host: ParsedHostStatuslinePayload | null;
  snapshot: StatuslinePredictionSnapshot | null;
  platform?: NodeJS.Platform;
  nowMs?: number;
  staleTtlMs?: number;
}

export interface RenderStatuslineOptions {
  width?: number;
  color?: boolean;
}

// Strip CSI (`\x1b[...]`), OSC (`\x1b]...\x07` or `\x1b]...\x1b\\`), 2-byte ESC, and C0/C1 control chars.
const ANSI_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const ANSI_CSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const ANSI_ESC_RE = /\x1b[@-Z\\-_]/g;
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f-\x9f]/g;

/**
 * Sanitize untrusted prediction or host text for safe single-line terminal rendering:
 * strips ANSI/OSC escape sequences and C0/C1 control chars, collapses newlines & tabs.
 */
export function sanitizeStatuslineText(text: string): string {
  if (!text) return "";
  return text
    .replace(ANSI_OSC_RE, "")
    .replace(ANSI_CSI_RE, "")
    .replace(ANSI_ESC_RE, "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(CONTROL_CHARS_RE, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

function isWideCodePoint(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff)
  );
}

/** Approximate terminal column width of a plain string (CJK & emoji count as 2). */
export function displayWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (cp === undefined) continue;
    width += isWideCodePoint(cp) ? 2 : 1;
  }
  return width;
}

/** Truncate text cleanly to fit within `maxCols` display columns, appending `…` if cut. */
export function truncateToDisplayWidth(text: string, maxCols: number): string {
  if (maxCols <= 0) return "";
  if (displayWidth(text) <= maxCols) return text;
  if (maxCols === 1) return "…";

  const budget = maxCols - 1;
  let out = "";
  let used = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    const w = cp !== undefined && isWideCodePoint(cp) ? 2 : 1;
    if (used + w > budget) break;
    out += ch;
    used += w;
  }
  return `${out.trimEnd()}…`;
}

/** Return the platform-appropriate terminal paste shortcut. */
export function getPasteShortcut(platform: NodeJS.Platform = process.platform): string {
  if (platform === "darwin") return "Cmd+V";
  if (platform === "win32") return "Ctrl+V";
  return "Ctrl+Shift+V";
}

function formatPercent(ratio: number): string {
  const pct = Math.max(0, Math.min(100, Math.round(ratio * 100)));
  return `${pct}%`;
}

/** Format a truthful, concise elapsed age string (e.g. "0s", "42s", "3m", "2h"). */
export function formatFreshnessAge(ageMs: number): string {
  const secs = Math.max(0, Math.floor(ageMs / 1000));
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  return `${hours}h`;
}

function formatHonestNonClipboardBadge(status: ClipboardWriteStatus): string {
  switch (status) {
    case "failed":
      return "⚠ clipboard failed (tab clip copy)";
    case "skipped_disabled":
      return "queued (clipboard off · tab clip copy)";
    case "skipped_remote_ssh":
      return "queued (SSH · tab clip copy)";
    case "skipped_headless":
      return "queued (headless · tab clip copy)";
    case "skipped_user_owns_clipboard":
      return "queued (clipboard busy · tab clip copy)";
    default:
      return "queued (tab clip copy)";
  }
}

/**
 * Merge host stdin telemetry and local `tab-intent` prediction snapshot into
 * a truthful, strictly non-fabricated `StatuslineViewModel`.
 */
export function resolveStatuslineViewModel(
  options: ResolveStatuslineViewModelOptions,
): StatuslineViewModel {
  const { host, snapshot } = options;
  const platform = options.platform ?? process.platform;
  const nowMs = options.nowMs ?? Date.now();
  const staleTtlMs = options.staleTtlMs ?? DEFAULT_STATUSLINE_TTL_MS;
  const pasteShortcut = getPasteShortcut(platform);

  const model =
    sanitizeStatuslineText(host?.modelDisplayName ?? host?.modelId ?? snapshot?.model ?? "") ||
    null;

  const contextUsedPercentage =
    host?.contextUsedPercentage !== undefined && Number.isFinite(host.contextUsedPercentage)
      ? Math.max(0, Math.min(100, Math.round(host.contextUsedPercentage)))
      : null;

  const costUsd =
    host?.costUsd !== undefined && Number.isFinite(host.costUsd) ? host.costUsd : null;

  const hostKvCacheHitRate =
    host?.cache?.hitRate !== undefined &&
    host.cache.hitRate !== null &&
    Number.isFinite(host.cache.hitRate)
      ? host.cache.hitRate
      : null;

  const tabKvCacheHitRate =
    snapshot &&
    (snapshot.cacheMetrics.status === "verified_hit" ||
      snapshot.cacheMetrics.status === "verified_miss") &&
    snapshot.cacheMetrics.hitRate !== null &&
    Number.isFinite(snapshot.cacheMetrics.hitRate)
      ? snapshot.cacheMetrics.hitRate
      : null;

  const kvCacheHitRate = hostKvCacheHitRate ?? tabKvCacheHitRate;
  const kvCacheSource: KvCacheSource =
    hostKvCacheHitRate !== null ? "host" : tabKvCacheHitRate !== null ? "tab" : "none";

  if (!snapshot) {
    return {
      model,
      contextUsedPercentage,
      costUsd,
      kvCacheHitRate,
      kvCacheSource,
      kvCacheAgeLabel: null,
      hostKvCacheHitRate,
      tabKvCacheHitRate,
      state: "idle",
      predictionPreview: null,
      clipboardReady: false,
      clipboardStatus: null,
      pasteShortcut,
      pasteHint: null,
      statusBadge: "tab: idle",
      stale: false,
      ageMs: null,
    };
  }

  const createdMs = Date.parse(snapshot.createdAt);
  const ageMs = Number.isFinite(createdMs) ? Math.max(0, nowMs - createdMs) : null;
  const expiredByTtl = staleTtlMs > 0 && ageMs !== null && ageMs > staleTtlMs;
  const isStale = snapshot.stale || snapshot.deliveryStatus === "stale" || expiredByTtl;
  const kvCacheAgeLabel =
    kvCacheHitRate !== null && ageMs !== null && !isStale ? formatFreshnessAge(ageMs) : null;

  if (isStale) {
    return {
      model,
      contextUsedPercentage,
      costUsd,
      kvCacheHitRate,
      kvCacheSource,
      kvCacheAgeLabel: null,
      hostKvCacheHitRate,
      tabKvCacheHitRate,
      state: "stale",
      predictionPreview: null,
      clipboardReady: false,
      clipboardStatus: snapshot.clipboard.status,
      pasteShortcut,
      pasteHint: null,
      statusBadge: "tab: stale",
      stale: true,
      ageMs,
    };
  }

  if (snapshot.decision === "HUMAN_REQUIRED") {
    return {
      model,
      contextUsedPercentage,
      costUsd,
      kvCacheHitRate,
      kvCacheSource,
      kvCacheAgeLabel,
      hostKvCacheHitRate,
      tabKvCacheHitRate,
      state: "human_required",
      predictionPreview: null,
      clipboardReady: false,
      clipboardStatus: snapshot.clipboard.status,
      pasteShortcut,
      pasteHint: null,
      statusBadge: "tab: human input needed",
      stale: false,
      ageMs,
    };
  }

  if (snapshot.decision === "ABSTAIN" || !snapshot.suggestion) {
    return {
      model,
      contextUsedPercentage,
      costUsd,
      kvCacheHitRate,
      kvCacheSource,
      kvCacheAgeLabel,
      hostKvCacheHitRate,
      tabKvCacheHitRate,
      state: "abstained",
      predictionPreview: null,
      clipboardReady: false,
      clipboardStatus: snapshot.clipboard.status,
      pasteShortcut,
      pasteHint: null,
      statusBadge: "tab: idle",
      stale: false,
      ageMs,
    };
  }

  const sanitizedPreview = sanitizeStatuslineText(snapshot.suggestion);
  if (!sanitizedPreview) {
    return {
      model,
      contextUsedPercentage,
      costUsd,
      kvCacheHitRate,
      kvCacheSource,
      kvCacheAgeLabel,
      hostKvCacheHitRate,
      tabKvCacheHitRate,
      state: "abstained",
      predictionPreview: null,
      clipboardReady: false,
      clipboardStatus: snapshot.clipboard.status,
      pasteShortcut,
      pasteHint: null,
      statusBadge: "tab: idle",
      stale: false,
      ageMs,
    };
  }

  if (snapshot.deliveryStatus === "v2_injected") {
    return {
      model,
      contextUsedPercentage,
      costUsd,
      kvCacheHitRate,
      kvCacheSource,
      kvCacheAgeLabel,
      hostKvCacheHitRate,
      tabKvCacheHitRate,
      state: "v2_injected",
      predictionPreview: sanitizedPreview,
      clipboardReady: false,
      clipboardStatus: snapshot.clipboard.status,
      pasteShortcut,
      pasteHint: null,
      statusBadge: "v2 auto-sent",
      stale: false,
      ageMs,
    };
  }

  // Truthful clipboard readiness gate: ONLY true when actually written and fresh.
  const clipboardReady =
    snapshot.clipboard.written === true && snapshot.clipboard.status === "written";

  if (clipboardReady) {
    const pasteHint = `📋 copied — ${pasteShortcut} to paste`;
    return {
      model,
      contextUsedPercentage,
      costUsd,
      kvCacheHitRate,
      kvCacheSource,
      kvCacheAgeLabel,
      hostKvCacheHitRate,
      tabKvCacheHitRate,
      state: "clipboard_ready",
      predictionPreview: sanitizedPreview,
      clipboardReady: true,
      clipboardStatus: "written",
      pasteShortcut,
      pasteHint,
      statusBadge: pasteHint,
      stale: false,
      ageMs,
    };
  }

  const nonClipState: StatuslinePredictionState =
    snapshot.clipboard.status === "failed"
      ? "clipboard_failed"
      : snapshot.clipboard.status === "skipped_disabled"
        ? "clipboard_disabled"
        : "queued";

  return {
    model,
    contextUsedPercentage,
    costUsd,
    kvCacheHitRate,
    kvCacheSource,
    kvCacheAgeLabel,
    hostKvCacheHitRate,
    tabKvCacheHitRate,
    state: nonClipState,
    predictionPreview: sanitizedPreview,
    clipboardReady: false,
    clipboardStatus: snapshot.clipboard.status,
    pasteShortcut,
    pasteHint: null,
    statusBadge: formatHonestNonClipboardBadge(snapshot.clipboard.status),
    stale: false,
    ageMs,
  };
}

function ansiWrap(text: string, code: string, enabled: boolean): string {
  return enabled ? `\x1b[${code}m${text}\x1b[0m` : text;
}

/**
 * Render a `StatuslineViewModel` into a single crisp terminal line respecting
 * terminal column width (`options.width`) and optional ANSI color (`options.color`).
 */
export function renderStatuslineText(
  vm: StatuslineViewModel,
  options: RenderStatuslineOptions = {},
): string {
  const maxWidth =
    options.width !== undefined && Number.isFinite(options.width) && options.width > 0
      ? Math.floor(options.width)
      : DEFAULT_STATUSLINE_WIDTH;
  const color = options.color === true;
  const sep = " │ ";
  const sepWidth = displayWidth(sep);

  const secondarySegments: Array<{ plain: string; styled: string }> = [];
  if (vm.model) {
    secondarySegments.push({ plain: vm.model, styled: ansiWrap(vm.model, "1;36", color) });
  }
  if (vm.contextUsedPercentage !== null) {
    const label = `Ctx ${vm.contextUsedPercentage}%`;
    secondarySegments.push({ plain: label, styled: ansiWrap(label, "33", color) });
  }

  const kvBaseLabel =
    vm.kvCacheHitRate !== null
      ? `KV ${formatPercent(vm.kvCacheHitRate)}`
      : vm.model !== null || vm.predictionPreview !== null
        ? "KV n/a"
        : null;
  const kvFullLabel =
    kvBaseLabel && vm.kvCacheHitRate !== null && vm.kvCacheAgeLabel
      ? `${kvBaseLabel} (${vm.kvCacheAgeLabel})`
      : kvBaseLabel;
  const kvColor = vm.kvCacheHitRate !== null ? "32" : "90";
  const kvSegmentFull = kvFullLabel
    ? { plain: kvFullLabel, styled: ansiWrap(kvFullLabel, kvColor, color) }
    : null;
  const kvSegmentShort = kvBaseLabel
    ? { plain: kvBaseLabel, styled: ansiWrap(kvBaseLabel, kvColor, color) }
    : null;

  const metricSegments = kvSegmentFull
    ? [...secondarySegments, kvSegmentFull]
    : [...secondarySegments];

  const badgeColor =
    vm.clipboardReady
      ? "1;32"
      : vm.state === "clipboard_failed" || vm.state === "human_required"
        ? "33"
        : "90";
  const badgePlain = vm.statusBadge;
  const badgeStyled = ansiWrap(badgePlain, badgeColor, color);

  if (!vm.predictionPreview) {
    if (metricSegments.length === 0) {
      return ansiWrap(truncateToDisplayWidth("tab: idle (no predictions yet)", maxWidth), "90", color);
    }
    const plainLine = [...metricSegments.map((s) => s.plain), badgePlain].join(sep);
    if (displayWidth(plainLine) <= maxWidth) {
      return [...metricSegments.map((s) => s.styled), badgeStyled].join(sep);
    }
    // Drop secondary metrics first so KV cache hit % and status badge stay intact
    for (const kvSeg of [kvSegmentFull, kvSegmentShort]) {
      if (!kvSeg) continue;
      const kvOnlyPlain = `${kvSeg.plain}${sep}${badgePlain}`;
      if (displayWidth(kvOnlyPlain) <= maxWidth) {
        return `${kvSeg.styled}${sep}${badgeStyled}`;
      }
    }
    return truncateToDisplayWidth(plainLine, maxWidth);
  }

  const nextPrefix = 'Next: "';
  const nextSuffix = '"';
  const quoteOverhead = displayWidth(nextPrefix) + displayWidth(nextSuffix);

  // Tier 1: Full metrics (model, Ctx, KV + freshness) + Next preview + full badge
  const metricsWidth =
    metricSegments.reduce((sum, s) => sum + displayWidth(s.plain), 0) +
    (metricSegments.length > 0 ? metricSegments.length * sepWidth : 0);
  const fullBadgeWidth = displayWidth(badgePlain) + sepWidth;
  const fullPreviewBudget = maxWidth - (metricsWidth + fullBadgeWidth + quoteOverhead);
  if (fullPreviewBudget >= 8) {
    const truncatedPreview = truncateToDisplayWidth(vm.predictionPreview, fullPreviewBudget);
    const nextStyled = `${ansiWrap("Next:", "1", color)} "${truncatedPreview}"`;
    return [...metricSegments.map((s) => s.styled), nextStyled, badgeStyled].join(sep);
  }

  // Tier 2: Drop secondary metrics (model, Ctx), keeping KV(+age) + Next preview + full badge
  for (const kvSeg of [kvSegmentFull, kvSegmentShort]) {
    const kvParts = kvSeg ? [kvSeg] : [];
    const kvOverhead = kvSeg ? displayWidth(kvSeg.plain) + sepWidth : 0;
    const tier2Budget = maxWidth - (kvOverhead + fullBadgeWidth + quoteOverhead);
    if (tier2Budget >= 6) {
      const truncatedPreview = truncateToDisplayWidth(vm.predictionPreview, tier2Budget);
      const nextStyled = `${ansiWrap("Next:", "1", color)} "${truncatedPreview}"`;
      return [...kvParts.map((s) => s.styled), nextStyled, badgeStyled].join(sep);
    }
  }

  // Tier 3: Narrow terminal — keep KV cache hit % and truthful paste hint intact,
  // truncating or dropping preview so the paste hint is NEVER clipped off-screen.
  const compactBadgePlain = vm.clipboardReady
    ? `📋 ${vm.pasteShortcut}`
    : vm.state === "clipboard_failed"
      ? "⚠ clip failed"
      : vm.state === "clipboard_disabled"
        ? "clip off"
        : badgePlain;
  const compactBadgeStyled = ansiWrap(compactBadgePlain, badgeColor, color);
  const compactBadgeWidth = displayWidth(compactBadgePlain);

  for (const kvSeg of [kvSegmentFull, kvSegmentShort]) {
    const kvWidth = kvSeg ? displayWidth(kvSeg.plain) : 0;
    const kvPlusSep = kvSeg ? kvWidth + sepWidth : 0;
    // Try with `"<preview>"`
    const minimalQuoteOverhead = 2; // opening + closing `"`
    const previewBudget = maxWidth - (kvPlusSep + minimalQuoteOverhead + sepWidth + compactBadgeWidth);
    if (previewBudget >= 4) {
      const truncatedPreview = truncateToDisplayWidth(vm.predictionPreview, previewBudget);
      const parts = [
        ...(kvSeg ? [kvSeg.styled] : []),
        `"${truncatedPreview}"`,
        compactBadgeStyled,
      ];
      return parts.join(sep);
    }
    // Ultra-narrow: drop preview entirely, preserve KV + compact paste hint intact
    if (kvSeg && kvWidth + sepWidth + compactBadgeWidth <= maxWidth) {
      return `${kvSeg.styled}${sep}${compactBadgeStyled}`;
    }
  }

  // Extreme-narrow fallback: preserve compact paste hint intact if it fits
  if (compactBadgeWidth <= maxWidth) {
    return compactBadgeStyled;
  }
  return truncateToDisplayWidth(compactBadgePlain, maxWidth);
}

/**
 * Format a concise statusline string for Pi's native `ctx.ui.setStatus("tab-intent", ...)`.
 * Always preserves truthful clipboard readiness, honest KV cache hit rate, and freshness age.
 */
export function formatPiStatusline(
  snapshot: StatuslinePredictionSnapshot,
  options: { platform?: NodeJS.Platform; width?: number; nowMs?: number } = {},
): string {
  const vm = resolveStatuslineViewModel({
    host: null,
    snapshot,
    platform: options.platform,
    nowMs: options.nowMs ?? Date.now(),
    staleTtlMs: DEFAULT_STATUSLINE_TTL_MS,
  });

  const maxWidth = options.width ?? 100;
  const kvBase = vm.kvCacheHitRate !== null ? `KV ${formatPercent(vm.kvCacheHitRate)}` : "KV n/a";
  const kvTag = vm.kvCacheHitRate !== null && vm.kvCacheAgeLabel ? `${kvBase} (${vm.kvCacheAgeLabel})` : kvBase;
  if (!vm.predictionPreview) {
    return truncateToDisplayWidth(`tab │ ${kvTag} │ ${vm.statusBadge}`, maxWidth);
  }

  const prefix = `tab │ ${kvTag} │ Next: "`;
  const suffix = `" │ ${vm.statusBadge}`;
  const budget = maxWidth - displayWidth(prefix) - displayWidth(suffix);
  if (budget >= 8) {
    const preview = truncateToDisplayWidth(vm.predictionPreview, budget);
    return `${prefix}${preview}${suffix}`;
  }
  const compactBadge = vm.clipboardReady ? `📋 ${vm.pasteShortcut}` : vm.statusBadge;
  const compactPrefix = `tab │ ${kvBase} │ "`;
  const compactSuffix = `" │ ${compactBadge}`;
  const compactBudget = maxWidth - displayWidth(compactPrefix) - displayWidth(compactSuffix);
  if (compactBudget >= 4) {
    return `${compactPrefix}${truncateToDisplayWidth(vm.predictionPreview, compactBudget)}${compactSuffix}`;
  }
  return truncateToDisplayWidth(`${kvBase} │ ${compactBadge}`, maxWidth);
}
