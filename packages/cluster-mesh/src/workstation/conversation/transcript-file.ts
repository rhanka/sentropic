/**
 * Bounded reads of an append-only JSON-lines file that another program writes.
 *
 * `readBack` walks from a line boundary towards the start of the file.
 * `Follower` continues from the same boundary. A line larger than the read
 * window is assembled up to `MAX_LINE_BYTES`. A larger one is never loaded: the
 * caller receives its first bytes, so it can keep the place of the record.
 *
 * All reads are asynchronous: a slow disk must not hold the event loop of the
 * link. Nothing here writes.
 */
import { constants, type BigIntStats } from 'node:fs';
import { lstat, realpath, open, type FileHandle } from 'node:fs/promises';

export const READ_WINDOW_BYTES = 256 * 1024;
export const MAX_LINE_BYTES = 4 * 1024 * 1024;
export const MAX_SCAN_BYTES = 8 * 1024 * 1024;
export const HEAD_BYTES = 4 * 1024;

export interface TranscriptLine {
  readonly start: number;
  /** Offset just after the newline. */
  readonly end: number;
  readonly bytes: number;
  readonly text: string;
  /** Set when `text` holds only the first bytes of an oversized line. */
  readonly oversized: boolean;
}

export interface FileIdentity {
  readonly path: string;
  readonly dev: number;
  readonly ino: number;
  readonly birthtimeNs?: string;
}

/** A path or inode alone can be reused between selection and open. */
export function fileKey(file: { dev: number | bigint; ino: number | bigint; birthtimeNs?: string | bigint }) {
  return [file.dev, file.ino, file.birthtimeNs].join(':');
}

/** A definite stop is different from a missing or incomplete file. */
export class SourceStopped extends Error {
  constructor(readonly reason: 'access-refused' | 'identity-changed' | 'session-ended') {
    super(reason);
  }
}

export function sourceStop(error: unknown): SourceStopped | undefined {
  if (error instanceof SourceStopped) return error;
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (code === 'EACCES' || code === 'EPERM' || code === 'ELOOP') return new SourceStopped('access-refused');
}

/** A regular file of this user, reached without following a final link. */
export async function identifyFile(path: string): Promise<FileIdentity | null> {
  try {
    const stat = await lstat(path, { bigint: true });
    if (!stat.isFile() || Number(stat.uid) !== process.getuid?.() || stat.nlink !== 1n || await realpath(path) !== path) {
      throw new SourceStopped('access-refused');
    }
    return { path, dev: Number(stat.dev), ino: Number(stat.ino), birthtimeNs: String(stat.birthtimeNs) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** Run `use` on the file while it is still the identified one. Null: replaced or gone. */
export async function withFile<T>(
  file: FileIdentity,
  use: (handle: FileHandle, size: number, mtimeMs: number, info: BigIntStats) => Promise<T>,
): Promise<T | null> {
  let handle: FileHandle;
  try {
    handle = await open(file.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  try {
    const stat = await handle.stat({ bigint: true });
    if (stat.nlink === 0n) return null; // unlinked between open and stat
    if (!stat.isFile() || Number(stat.uid) !== process.getuid?.() || stat.nlink !== 1n || await realpath(file.path) !== file.path) {
      throw new SourceStopped('access-refused');
    }
    if (Number(stat.dev) !== file.dev || Number(stat.ino) !== file.ino ||
        (file.birthtimeNs !== undefined && String(stat.birthtimeNs) !== file.birthtimeNs)) return null;
    return await use(handle, Number(stat.size), Number(stat.mtimeMs) + Number(stat.mtimeNs % 1000000n) / 1e6, stat);
  } finally {
    await handle.close();
  }
}

export async function readRange(handle: FileHandle, start: number, end: number): Promise<Buffer> {
  const buffer = Buffer.allocUnsafe(end - start);
  let filled = 0;
  while (filled < buffer.length) {
    const { bytesRead } = await handle.read(buffer, filled, buffer.length - filled, start + filled);
    if (bytesRead === 0) break;
    filled += bytesRead;
  }
  return buffer.subarray(0, filled);
}

/** Null when even the unfinished tail exceeded the budget. */
export async function lastBoundary(handle: FileHandle, size: number, expired: () => boolean): Promise<number | null> {
  const floor = Math.max(0, size - MAX_SCAN_BYTES);
  for (let end = size; end > floor;) {
    if (expired()) return null;
    const start = Math.max(floor, end - READ_WINDOW_BYTES);
    const chunk = await readRange(handle, start, end);
    if (chunk.length !== end - start) throw new Error('transcript changed');
    const index = chunk.lastIndexOf(10);
    if (index >= 0) return start + index + 1;
    end = start;
  }
  return floor === 0 ? 0 : null;
}

/** Walk back by complete lines. Never parse a fragment at the scan floor. */
export async function readBack(
  handle: FileHandle,
  end: number,
  take: (line: TranscriptLine) => boolean,
  scanBytes = MAX_SCAN_BYTES,
  expired = () => false,
): Promise<{ before: number; fragment?: boolean }> {
  const floor = Math.max(0, end - scanBytes);
  let lineEnd = end;
  let parts: Buffer[] = [];
  let position = end;
  while (position > floor && !expired()) {
    const start = Math.max(floor, position - READ_WINDOW_BYTES);
    const chunk = await readRange(handle, start, position);
    if (chunk.length !== position - start) throw new Error('transcript changed');
    let right = chunk.length;
    while (right > 0) {
      if (expired()) return { before: lineEnd };
      const from = right - (start + right === lineEnd ? 2 : 1);
      const left = from < 0 ? 0 : chunk.lastIndexOf(10, from) + 1;
      const bytes = lineEnd - start - left;
      const oversized = bytes > MAX_LINE_BYTES;
      if (oversized) parts = [];
      else parts.push(chunk.subarray(left, right));
      if (left === 0 && start > 0) break;
      const body = oversized ? await readRange(handle, start + left, start + left + HEAD_BYTES)
        : Buffer.concat(parts.reverse());
      const line = { start: start + left, end: lineEnd, bytes, text: body.toString('utf8'), oversized };
      lineEnd = line.start;
      parts = [];
      if (!take(line)) return { before: lineEnd };
      right = left;
    }
    position = start;
  }
  return position === floor && floor > 0 && lineEnd === end
    ? { before: floor, fragment: true } : { before: lineEnd };
}
