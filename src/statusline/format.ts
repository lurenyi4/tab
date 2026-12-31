/**
 * Pure text sanitization, CJK-aware display-width truncation, freshness-age,
 * ANSI styling, and platform paste-shortcut helpers for terminal statuslines.
 */

import type { ClipboardWriteStatus } from "../core/index.ts";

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

/** Format a [0, 1] ratio as a clamped integer percentage string. */
export function formatPercent(ratio: number): string {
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

/** Format an honest badge when a prediction is NOT in the system clipboard. */
export function formatHonestNonClipboardBadge(status: ClipboardWriteStatus): string {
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

/** Conditionally wrap text in ANSI SGR color escape codes. */
export function ansiWrap(text: string, code: string, enabled: boolean): string {
  return enabled ? `\x1b[${code}m${text}\x1b[0m` : text;
}
