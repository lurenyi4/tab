/**
 * Zero-dependency CJK-aware token estimation and explicit deterministic
 * truncation helpers.
 *
 * Invariant: whenever text is truncated, an explicit marker
 * (`[... truncated N chars ...]`) is ALWAYS inserted so neither the model nor
 * human inspectors ever mistake a clipped passage for complete content.
 */

export interface TruncationResult {
  text: string;
  truncated: boolean;
  omittedChars: number;
  originalChars: number;
}

function isWideTokenChar(code: number): boolean {
  return (
    (code >= 0x3000 && code <= 0x9fff) || // CJK punctuation, Hiragana, Katakana, CJK Unified Ideographs + Ext A
    (code >= 0xf900 && code <= 0xfaff) || // CJK Compatibility Ideographs
    (code >= 0xff00 && code <= 0xffef) || // Halfwidth and Fullwidth Forms
    code === 0x2192 // → arrow used in SOUL.md action lines
  );
}

/**
 * Estimate LLM token count without external tokenizer dependencies.
 *
 * Matches Distill-Yourself's calibrated heuristic:
 * - CJK / fullwidth codepoints ≈ 1.0 token/char
 * - Latin / ASCII / other codepoints ≈ 0.28 token/char
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let wide = 0;
  for (let i = 0; i < text.length; i++) {
    if (isWideTokenChar(text.charCodeAt(i))) {
      wide++;
    }
  }
  const other = text.length - wide;
  return Math.ceil(wide + other * 0.28);
}

function formatTruncationMarker(omittedChars: number): string {
  return `[... truncated ${omittedChars} chars ...]`;
}

/**
 * Keep the beginning of `text` within `maxChars`, appending an explicit
 * `[... truncated N chars ...]` marker whenever content is omitted.
 */
export function truncateHead(text: string, maxChars: number): TruncationResult {
  const originalChars = text.length;
  if (maxChars <= 0) {
    if (originalChars === 0) {
      return { text: "", truncated: false, omittedChars: 0, originalChars: 0 };
    }
    return {
      text: formatTruncationMarker(originalChars),
      truncated: true,
      omittedChars: originalChars,
      originalChars,
    };
  }
  if (originalChars <= maxChars) {
    return { text, truncated: false, omittedChars: 0, originalChars };
  }

  // Reserve room for `\n` + marker; solve stably in 2 passes because omittedChars digit length can vary.
  let keep = Math.max(0, maxChars - 30);
  for (let pass = 0; pass < 3; pass++) {
    const omitted = originalChars - keep;
    const marker = `\n${formatTruncationMarker(omitted)}`;
    const nextKeep = Math.max(0, maxChars - marker.length);
    if (nextKeep === keep) break;
    keep = nextKeep;
  }

  const omittedChars = originalChars - keep;
  const marker = formatTruncationMarker(omittedChars);
  const resultText = keep > 0 ? `${text.slice(0, keep)}\n${marker}` : marker;
  return {
    text: resultText,
    truncated: true,
    omittedChars,
    originalChars,
  };
}

/**
 * Keep the end of `text` within `maxChars`, prepending an explicit
 * `[... truncated N chars ...]` marker whenever content is omitted.
 *
 * Ideal for the last assistant reply, which typically ends with the open
 * question, test result, or next-step fork.
 */
export function truncateTail(text: string, maxChars: number): TruncationResult {
  const originalChars = text.length;
  if (maxChars <= 0) {
    if (originalChars === 0) {
      return { text: "", truncated: false, omittedChars: 0, originalChars: 0 };
    }
    return {
      text: formatTruncationMarker(originalChars),
      truncated: true,
      omittedChars: originalChars,
      originalChars,
    };
  }
  if (originalChars <= maxChars) {
    return { text, truncated: false, omittedChars: 0, originalChars };
  }

  let keep = Math.max(0, maxChars - 30);
  for (let pass = 0; pass < 3; pass++) {
    const omitted = originalChars - keep;
    const marker = `${formatTruncationMarker(omitted)}\n`;
    const nextKeep = Math.max(0, maxChars - marker.length);
    if (nextKeep === keep) break;
    keep = nextKeep;
  }

  const omittedChars = originalChars - keep;
  const marker = formatTruncationMarker(omittedChars);
  const resultText = keep > 0 ? `${marker}\n${text.slice(originalChars - keep)}` : marker;
  return {
    text: resultText,
    truncated: true,
    omittedChars,
    originalChars,
  };
}

/**
 * Keep both head and tail of `text` within `maxChars`, inserting an explicit
 * `[... truncated N chars ...]` marker in the middle whenever content is omitted.
 */
export function truncateMiddle(
  text: string,
  maxChars: number,
  headRatio = 0.5,
): TruncationResult {
  const originalChars = text.length;
  if (maxChars <= 0) {
    if (originalChars === 0) {
      return { text: "", truncated: false, omittedChars: 0, originalChars: 0 };
    }
    return {
      text: formatTruncationMarker(originalChars),
      truncated: true,
      omittedChars: originalChars,
      originalChars,
    };
  }
  if (originalChars <= maxChars) {
    return { text, truncated: false, omittedChars: 0, originalChars };
  }

  const clampedRatio = Math.min(0.9, Math.max(0.1, headRatio));
  let keep = Math.max(0, maxChars - 32);
  for (let pass = 0; pass < 3; pass++) {
    const omitted = originalChars - keep;
    const marker = `\n${formatTruncationMarker(omitted)}\n`;
    const nextKeep = Math.max(0, maxChars - marker.length);
    if (nextKeep === keep) break;
    keep = nextKeep;
  }

  const omittedChars = originalChars - keep;
  const marker = formatTruncationMarker(omittedChars);
  if (keep === 0) {
    return {
      text: marker,
      truncated: true,
      omittedChars: originalChars,
      originalChars,
    };
  }

  const headChars = Math.floor(keep * clampedRatio);
  const tailChars = keep - headChars;
  const head = headChars > 0 ? text.slice(0, headChars) : "";
  const tail = tailChars > 0 ? text.slice(originalChars - tailChars) : "";
  const resultText = `${head}\n${marker}\n${tail}`;
  return {
    text: resultText,
    truncated: true,
    omittedChars,
    originalChars,
  };
}
