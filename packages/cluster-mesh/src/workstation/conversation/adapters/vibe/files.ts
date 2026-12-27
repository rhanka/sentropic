// SPDX-License-Identifier: Apache-2.0

import { constants } from 'node:fs';
import { lstat, open, opendir, realpath } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { fileKey, identifyFile, readRange, withFile } from '../../transcript-file.js';

export type Store = { directory: string; storeKey: string };
export type Read = (path: string, maximum: number, signal: AbortSignal, store: Store) => Promise<{
  key: string; bytes: Buffer;
} | null>;
export type List = (path: string, signal: AbortSignal) => Promise<string[]>;

export const read: Read = async (path, maximum, signal, store) => {
  signal.throwIfAborted();
  const identity = await identifyFile(path);
  if (!identity) return null;
  return withFile(identity, async (handle, size) => {
    const file = await handle.stat({ bigint: true });
    if (file.mode & 0o077n) throw new Error('Vibe publication is not private');
    // Compare the opened publication to its entry under the pinned Linux
    // store descriptor. A pathname can point elsewhere for just this read.
    const child = relative(store.directory, path);
    if (!child || child.startsWith('..')) throw new Error('Invalid Vibe publication path');
    const dir = await open(store.directory, constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      const stat = await dir.stat({ bigint: true });
      if (fileKey(stat) !== store.storeKey) throw new Error('Vibe store changed');
      const entry = await lstat(join('/proc/self/fd', String(dir.fd), child), { bigint: true });
      if (entry.dev !== file.dev || entry.ino !== file.ino) throw new Error('Vibe file changed');
    } finally { await dir.close(); }
    signal.throwIfAborted();
    if (size > maximum) throw new Error('Vibe capture limit');
    const bytes = await readRange(handle, 0, size);
    signal.throwIfAborted();
    if (bytes.length !== size) throw new Error('Vibe file changed');
    const here = await identifyFile(path);
    if (!here || fileKey(here) !== fileKey(identity)) throw new Error('Vibe file changed');
    return { key: fileKey(identity), bytes };
  });
};

export const list: List = async (path, signal) => {
  signal.throwIfAborted();
  const info = await lstat(path);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || info.mode & 0o077 || await realpath(path) !== path) {
    throw new Error('Vibe log directory is not private');
  }
  const names: string[] = [];
  const dir = await opendir(path);
  for await (const entry of dir) {
    signal.throwIfAborted();
    if (names.length >= 128) throw new Error('Vibe capture limit');
    names.push(entry.name);
  }
  return names;
};

export const LOG = /^([0-9]{16})-([0-9a-f]{32})\.jsonl$/;

export async function latestLog(directory: string, listFiles: List, signal: AbortSignal) {
  const logs = join(directory, 'logs');
  const name = (await listFiles(logs, signal)).filter(name => LOG.test(name)).sort().at(-1);
  if (!name) throw new Error('Vibe log unavailable');
  return { name, path: join(logs, name) };
}
