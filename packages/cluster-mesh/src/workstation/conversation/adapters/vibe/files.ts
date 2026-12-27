// SPDX-License-Identifier: Apache-2.0

import { lstat, opendir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { identifyFile, readRange, withFile } from '../../transcript-file.js';

export type Read = (path: string, maximum: number, signal: AbortSignal) => Promise<{
  key: string; bytes: Buffer;
} | null>;
export type List = (path: string, signal: AbortSignal) => Promise<string[]>;

export const read: Read = async (path, maximum, signal) => {
  signal.throwIfAborted();
  const identity = await identifyFile(path);
  if (!identity) return null;
  return withFile(identity, async (handle, size) => {
    if ((await handle.stat()).mode & 0o077) throw new Error('Vibe publication is not private');
    if (size > maximum) throw new Error('Vibe capture limit');
    const bytes = await readRange(handle, 0, size);
    signal.throwIfAborted();
    if (bytes.length !== size) throw new Error('Vibe file changed');
    const here = await identifyFile(path);
    if (here?.dev !== identity.dev || here.ino !== identity.ino) throw new Error('Vibe file changed');
    return { key: `${identity.dev}:${identity.ino}`, bytes };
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
