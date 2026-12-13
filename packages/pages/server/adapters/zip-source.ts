/**
 * M4 — version-pinned range source for ZIP random access (design r2 §4.5).
 *
 * The archive is spooled to private staging rather than local storage, so it
 * cannot be handed to a reader that wants a path or a whole buffer. This module
 * is the small adapter the design asks for and nothing more: it turns the
 * absolute-offset reads a ZIP reader performs into Range requests on the exact
 * archived version, and enforces the archive limits on the way.
 *
 * - The existing compressed-archive limit is applied before any read, so an
 *   oversized archive is refused without a single range request.
 * - Ranges are absolute and end-exclusive, matching a random-access reader's
 *   contract; an inverted or out-of-bounds range is refused, never clamped.
 * - A range must answer exactly its own length. A shorter or longer body is a
 *   storage integrity failure, not a reason to retry with a different offset.
 * - The upstream body is streamed through chunk by chunk: nothing accumulates
 *   the archive, and abandoning a range cancels the upstream read instead of
 *   draining it.
 */

/** One range of the archived bytes, answered by a version-pinned GET. */
export interface PinnedRangeReader {
  open(input: { versionId: string; start: number; endInclusive: number }): Promise<{
    /** Declared length of the answered range. */
    byteLength: number;
    stream: AsyncIterable<Uint8Array>;
    cancel?(): Promise<void>;
  }>;
}

/** Random access to one sealed archive version. */
export interface ArchiveSource {
  /** Compressed archive length in bytes. */
  readonly size: number;
  /** The pinned version every range is read from. */
  readonly versionId: string;
  /** Streams exactly `[start, end)` of the archive. */
  readStream(start: number, end: number): AsyncIterable<Uint8Array>;
}

export type ArchiveSourceOptions = {
  reader: PinnedRangeReader;
  versionId: string;
  size: number;
  /** Existing compressed-archive limit (design r2 §4.5). */
  maxArchiveBytes: number;
};

/**
 * Creates random access over one staged archive. Throws when the archive is
 * over the existing limit: an oversized archive never reaches a range request.
 */
export function createRangeArchiveSource(options: ArchiveSourceOptions): ArchiveSource {
  const { reader, versionId, size, maxArchiveBytes } = options;
  if (!Number.isSafeInteger(size) || size < 0) throw new Error('archive size must be a non-negative integer');
  if (size > maxArchiveBytes) {
    throw new Error(`archive exceeds its ${maxArchiveBytes}-byte limit`);
  }
  return {
    size,
    versionId,
    readStream(start: number, end: number): AsyncIterable<Uint8Array> {
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start || end > size) {
        throw new Error(`archive range ${start}-${end} is outside 0-${size}`);
      }
      return readRange(reader, { versionId, start, endInclusive: end - 1 }, end - start);
    },
  };
}

/** Streams one range, checking that it is answered whole and cancelling on exit. */
async function* readRange(
  reader: PinnedRangeReader,
  input: { versionId: string; start: number; endInclusive: number },
  expected: number,
): AsyncIterable<Uint8Array> {
  const opened = await reader.open(input);
  if (opened.byteLength !== expected) {
    await opened.cancel?.().catch(() => undefined);
    throw new Error(`archive range answered ${opened.byteLength} bytes instead of ${expected}`);
  }
  const iterator = opened.stream[Symbol.asyncIterator]();
  let received = 0;
  try {
    for (;;) {
      const next = await iterator.next();
      if (next.done === true) break;
      const chunk = next.value;
      if (!(chunk instanceof Uint8Array)) throw new Error('archive range yielded a non-byte chunk');
      received += chunk.byteLength;
      if (received > expected) {
        throw new Error(`archive range answered more than ${expected} bytes`);
      }
      yield chunk;
    }
    if (received !== expected) {
      throw new Error(`archive range answered ${received} of ${expected} bytes`);
    }
  } finally {
    // Abandoned or failed: cancel upstream rather than draining the archive.
    if (received !== expected) await iterator.return?.().catch(() => undefined);
    await opened.cancel?.().catch(() => undefined);
  }
}
