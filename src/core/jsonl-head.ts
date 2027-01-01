/**
 * Shared asynchronous bounded head-chunk reader for JSONL files.
 *
 * Reads files in fixed-size chunks (default 64 KiB) from offset 0, scanning raw
 * bytes for `0x0a` (`\n`) before UTF-8 decoding so multi-byte characters split
 * across chunk boundaries are never corrupted. Expands by reading subsequent
 * chunks only when the caller has not yet matched a record/line, up to a
 * bounded byte cap.
 */

import { open } from "node:fs/promises";

export const DEFAULT_JSONL_HEAD_CHUNK_BYTES = 64 * 1024;
export const DEFAULT_JSONL_HEAD_MAX_BYTES = 8 * 1024 * 1024;

export interface JsonlHeadScanOptions {
  /** Size of each incremental read chunk in bytes (default 64 KiB). */
  chunkBytes?: number;
  /** Maximum total bytes to read before stopping (default 8 MiB). */
  maxBytes?: number;
}

/**
 * Scan non-empty trimmed lines from the beginning of a JSONL file using bounded
 * chunk reads. Invokes `onLine(trimmedLine)` for each complete non-empty line;
 * return `true` to stop reading immediately.
 *
 * Never throws on missing or unreadable files.
 */
export async function scanJsonlHeadLines(
  filePath: string,
  onLine: (trimmedLine: string) => boolean,
  options: JsonlHeadScanOptions = {},
): Promise<boolean> {
  const chunkBytes = Math.max(1024, Math.floor(options.chunkBytes ?? DEFAULT_JSONL_HEAD_CHUNK_BYTES));
  const maxBytes = Math.max(chunkBytes, Math.floor(options.maxBytes ?? DEFAULT_JSONL_HEAD_MAX_BYTES));

  let fh: Awaited<ReturnType<typeof open>> | null = null;
  try {
    fh = await open(filePath, "r");
    const chunkBuf = Buffer.allocUnsafe(chunkBytes);
    let remainder: Buffer = Buffer.alloc(0);
    let position = 0;
    let totalRead = 0;

    while (totalRead < maxBytes) {
      const toRead = Math.min(chunkBytes, maxBytes - totalRead);
      const { bytesRead } = await fh.read(chunkBuf, 0, toRead, position);

      if (bytesRead <= 0) {
        if (remainder.length > 0) {
          const trimmed = remainder.toString("utf8").trim();
          if (trimmed.length > 0) {
            return onLine(trimmed);
          }
        }
        return false;
      }

      position += bytesRead;
      totalRead += bytesRead;

      const slice = chunkBuf.subarray(0, bytesRead);
      const combined = remainder.length > 0 ? Buffer.concat([remainder, slice]) : slice;

      // Scan raw bytes for LF (0x0a) BEFORE UTF-8 decoding. In UTF-8, 0x0a never
      // appears as a continuation byte, so slicing at lastNl guarantees we never
      // split a multi-byte UTF-8 sequence across chunks.
      const lastNl = combined.lastIndexOf(0x0a);
      if (lastNl === -1) {
        remainder = Buffer.from(combined);
        continue;
      }

      const completeText = combined.subarray(0, lastNl).toString("utf8");
      remainder =
        lastNl + 1 < combined.length
          ? Buffer.from(combined.subarray(lastNl + 1))
          : Buffer.alloc(0);

      const lines = completeText.split(/\r?\n/);
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        if (onLine(trimmed)) {
          return true;
        }
      }
    }

    return false;
  } catch {
    return false;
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
