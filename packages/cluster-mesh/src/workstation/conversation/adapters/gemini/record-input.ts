// SPDX-License-Identifier: Apache-2.0

import { createHash } from 'node:crypto';
import { isAbsolute, relative } from 'node:path';
import { identifyFile, readRange, withFile } from '../../transcript-file.js';

export const MAX_RECORD_BYTES = 2 * 1024 * 1024;
export type RecordFields = Record<string, unknown>;

export function fields(value: unknown): RecordFields | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as RecordFields;
}

export function digest(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('base64url');
}

export function recordSourceKey(sid: string, instance: string, fileKey: string, path: string): string {
  return digest(JSON.stringify([sid, instance, fileKey, path]));
}

export function within(directory: string, file: string): boolean {
  if (!isAbsolute(directory) || !isAbsolute(file)) return false;
  const path = relative(directory, file);
  return !!path && path !== '..' && !path.startsWith('../') && !isAbsolute(path);
}

export function completedRecords(bytes: Buffer): RecordFields[] {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const lines = text.split('\n', 8193);
  if (lines.length > 8192) throw new Error('Transcript exceeds record limit');
  return lines.filter(line => line.trim()).map(line => {
    const record = fields(JSON.parse(line));
    if (!record) throw new Error('Invalid transcript record');
    return record;
  });
}

export type RecordFile = { key: string; read(signal: AbortSignal): Promise<Buffer> };
export type RecordFiles = (path: string, signal: AbortSignal) => Promise<RecordFile | null>;

export const nativeFiles: RecordFiles = async (path, signal) => {
  signal.throwIfAborted();
  const identity = await identifyFile(path);
  signal.throwIfAborted();
  if (!identity) return null;
  return {
    key: `${identity.dev}:${identity.ino}`,
    async read(readSignal) {
      readSignal.throwIfAborted();
      const data = await withFile(identity, async (handle, size, mtime) => {
        if (size > MAX_RECORD_BYTES) throw new Error('Transcript exceeds read limit');
        const bytes = await readRange(handle, 0, size);
        readSignal.throwIfAborted();
        const after = await handle.stat();
        if (bytes.length !== size || !after.nlink || after.size < size ||
            (after.size === size && after.mtimeMs !== mtime)) throw new Error('Transcript changed');
        return bytes;
      });
      if (!data) throw new Error('Transcript changed');
      return data;
    },
  };
};
