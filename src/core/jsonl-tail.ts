/**
 * Shared asynchronous O(1) bounded tail-slice reader for JSONL session
 * fingerprinting.
 *
 * Opens the transcript file once, reads `fstat` metadata (`size`, `mtimeMs`),
 * and loads only trailing bytes starting at 64 KiB with bounded progressive
 * window expansion (64 KiB -> 256 KiB -> 1 MiB -> 4 MiB) when the trailing
 * record exceeds the initial chunk.
 *
 * When reading from a non-zero byte offset, scans raw bytes for the first
 * `0x0a` (`\n`) BEFORE decoding UTF-8 so both incomplete leading lines and
 * split multi-byte UTF-8 sequences at the slice boundary are discarded cleanly.
 */

import { open } from "node:fs/promises";

export const DEFAULT_JSONL_TAIL_WINDOWS: readonly number[] = [
  64 * 1024,
  256 * 1024,
  1024 * 1024,
  4 * 1024 * 1024,
];

export interface JsonlTailScanOptions {
  /**
   * Called for each parsed JSON object record from bottom to top within the
   * current tail slice. Return `true` to stop scanning immediately.
   */
  onRecord: (record: Record<string, unknown>) => boolean;
  /**
   * Optional predicate evaluated after scanning a tail slice to decide whether
   * enough data was found (avoiding unnecessary expansion to larger windows).
   * Defaults to stopping only when `onRecord` returned `true`.
   */
  isSatisfied?: () => boolean;
  /**
   * Optional hook invoked before starting a larger expanded window so callers
   * can reset per-slice accumulator state cleanly.
   */
  onWindowStart?: () => void;
  /** Progressive tail window sizes in bytes (default: 64 KiB -> 256 KiB -> 1 MiB -> 4 MiB). */
  windowSizes?: readonly number[];
}

export interface JsonlTailScanResult {
  size: number;
  mtimeMs: number;
  satisfied: boolean;
  bytesRead: number;
  windowsAttempted: number;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Scan trailing JSONL object records from the end of a file in O(1) bounded
 * tail slices. Returns `null` if the file is missing or unreadable.
 *
 * Never throws unhandled exceptions.
 */
export async function scanJsonlTailRecords(
  filePath: string,
  options: JsonlTailScanOptions,
): Promise<JsonlTailScanResult | null> {
  const windows =
    options.windowSizes && options.windowSizes.length > 0
      ? options.windowSizes
      : DEFAULT_JSONL_TAIL_WINDOWS;

  let fh: Awaited<ReturnType<typeof open>> | null = null;
  try {
    fh = await open(filePath, "r");
    const st = await fh.stat();
    const size = st.size;
    const mtimeMs = st.mtimeMs;

    if (size <= 0) {
      return {
        size,
        mtimeMs,
        satisfied: false,
        bytesRead: 0,
        windowsAttempted: 0,
      };
    }

    let lastBytesRead = 0;
    let windowsAttempted = 0;

    for (const rawWindow of windows) {
      const windowBytes = Math.max(1024, Math.floor(rawWindow));
      const offset = Math.max(0, size - windowBytes);
      const length = size - offset;

      windowsAttempted++;
      options.onWindowStart?.();

      const buf = Buffer.allocUnsafe(length);
      let totalRead = 0;
      while (totalRead < length) {
        const { bytesRead } = await fh.read(buf, totalRead, length - totalRead, offset + totalRead);
        if (bytesRead <= 0) break;
        totalRead += bytesRead;
      }
      lastBytesRead = totalRead;

      if (totalRead === 0) {
        // File was concurrently truncated below `offset`.
        if (offset === 0) {
          return {
            size,
            mtimeMs,
            satisfied: false,
            bytesRead: 0,
            windowsAttempted,
          };
        }
        continue;
      }

      let rawSlice = buf.subarray(0, totalRead);
      if (offset > 0) {
        // Discard any incomplete leading line AND any split multi-byte UTF-8
        // sequence at `offset` by scanning raw bytes for 0x0a before decoding.
        const firstNl = rawSlice.indexOf(0x0a);
        if (firstNl === -1) {
          // Entire window is part of a single oversized trailing record; expand.
          continue;
        }
        rawSlice = rawSlice.subarray(firstNl + 1);
      }

      const text = rawSlice.toString("utf8");
      const lines = text.split(/\r?\n/);
      let earlyStop = false;

      for (let i = lines.length - 1; i >= 0; i--) {
        const trimmed = lines[i]?.trim();
        if (!trimmed) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          continue;
        }
        if (!isPlainRecord(parsed)) continue;
        if (options.onRecord(parsed)) {
          earlyStop = true;
          break;
        }
      }

      const satisfied = earlyStop || (options.isSatisfied ? options.isSatisfied() : false);
      if (satisfied || offset === 0) {
        return {
          size,
          mtimeMs,
          satisfied,
          bytesRead: lastBytesRead,
          windowsAttempted,
        };
      }
    }

    return {
      size,
      mtimeMs,
      satisfied: options.isSatisfied ? options.isSatisfied() : false,
      bytesRead: lastBytesRead,
      windowsAttempted,
    };
  } catch {
    return null;
  } finally {
    if (fh) {
      try {
        await fh.close();
      } catch {
        // Ignore close errors
      }
    }
  }
}
