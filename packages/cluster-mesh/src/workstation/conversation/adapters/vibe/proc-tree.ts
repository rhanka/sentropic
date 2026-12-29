// SPDX-License-Identifier: Apache-2.0

import { readdir, readFile, readlink, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { Root } from '../contract.js';

export const MAX_PROCESSES = 64;

function procStat(raw: string) {
  const fields = raw.slice(raw.lastIndexOf(')') + 2).trim().split(/\s+/);
  return { parent: Number(fields[1]), group: fields[2], tty: fields[4],
    foreground: fields[5], start: fields[19] };
}

export const gone = (error: unknown) => ['ENOENT', 'ESRCH'].includes((error as NodeJS.ErrnoException).code ?? '');

/**
 * The /dev/pts/N behind the tty number of /proc/<pid>/stat, printed there as a signed 32-bit number.
 * The minor is in two parts: bits 0-7 and 20-31. Current kernels keep major 136 for every N; the seven
 * next majors, of 256 terminals each, are the older numbering.
 */
export function controllingPts(tty: string | undefined): string | undefined {
  const device = Number(tty) >>> 0;
  const major = (device >>> 8) & 0xfff;
  if (major < 136 || major > 143) return;
  const minor = (device & 0xff) | ((device >>> 12) & 0xfff00);
  return `/dev/pts/${(major - 136) * 256 + minor}`;
}

export async function processAt(pid: number, uid: number, signal: AbortSignal, proc = '/proc') {
  const path = join(proc, String(pid));
  if ((await stat(path)).uid !== uid) return null;
  return { path, pid, ...procStat(await readFile(join(path, 'stat'), { encoding: 'utf8', signal })) };
}

export async function children(path: string, signal: AbortSignal): Promise<number[]> {
  const task = join(path, 'task');
  const threads = await readdir(task);
  if (threads.length > MAX_PROCESSES) throw new Error('Vibe process limit');
  const all = new Set<number>();
  for (const tid of threads) {
    const raw = await readFile(join(task, tid, 'children'), { encoding: 'utf8', signal })
      .catch(error => { if (gone(error)) return ''; throw error; });
    for (const pid of raw.trim().split(/\s+/).map(Number)) if (Number.isSafeInteger(pid) && pid > 1) all.add(pid);
    if (all.size > MAX_PROCESSES) throw new Error('Vibe process limit');
  }
  return [...all];
}

export async function foregroundVibe(root: Root, signal: AbortSignal, proc = '/proc') {
  const initial = await processAt(root.pid, root.uid, signal, proc);
  if (!initial) return 'refused' as const;
  if (initial.start !== root.start) return 'changed' as const;
  const queue = [{ process: initial, parent: initial.parent }];
  const owners: { process: typeof initial; exe: string }[] = [];
  const seen = new Set<number>();
  while (queue.length) {
    signal.throwIfAborted();
    const { process: entry, parent } = queue.shift()!;
    if (seen.has(entry.pid) || entry.parent !== parent || seen.size >= MAX_PROCESSES) return 'ambiguous' as const;
    seen.add(entry.pid);
    if (entry.tty !== initial.tty || entry.tty === '0') continue;
    const exe = await readlink(join(entry.path, 'exe')).catch(error => {
      if (gone(error) || (error as NodeJS.ErrnoException).code === 'EACCES') return '';
      throw error;
    });
    if (exe.endsWith('/vibe/_bin/vibe-rs') && entry.group === entry.foreground) {
      owners.push({ process: entry, exe });
      continue;
    }
    const childPids = await children(entry.path, signal);
    if (childPids.length + queue.length + seen.size > MAX_PROCESSES) return 'ambiguous' as const;
    for (const pid of childPids) {
      const child = await processAt(pid, root.uid, signal, proc).catch(error => {
        if (gone(error)) return null;
        throw error;
      });
      if (child) queue.push({ process: child, parent: entry.pid });
    }
  }
  if (owners.length !== 1) return owners.length ? 'ambiguous' as const : 'absent' as const;
  return owners[0]!;
}
