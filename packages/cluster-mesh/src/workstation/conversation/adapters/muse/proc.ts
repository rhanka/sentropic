// SPDX-License-Identifier: Apache-2.0

import { constants } from 'node:fs';
import { open, readdir, readlink, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { Root } from '../contract.js';
import { readRange } from '../../transcript-file.js';

const MAX_PROCESSES = 64;
const MAX_THREADS = 256;
const MAX_TEXT = 128 * 1024;

export type Proc = { pid: number; parent: number; start: string; group: string; tty: string; foreground: string };

export const gone = (error: unknown) => ['ENOENT', 'ESRCH'].includes((error as NodeJS.ErrnoException).code ?? '');

async function unlessGone<T>(work: Promise<T>): Promise<T | undefined> {
  return work.catch(error => { if (gone(error)) return undefined; throw error; });
}

export async function procText(path: string, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  const fd = await open(path, constants.O_RDONLY);
  try {
    const bytes = await readRange(fd, 0, MAX_TEXT + 1);
    signal.throwIfAborted();
    if (bytes.length > MAX_TEXT) throw new Error('procfs limit');
    return bytes.toString('utf8');
  } finally {
    await fd.close();
  }
}

/** Undefined: an ended process. Another user's process refuses the whole read. */
async function processAt(proc: string, pid: number, uid: number, signal: AbortSignal): Promise<Proc | undefined> {
  const dir = join(proc, String(pid));
  if ((await stat(dir)).uid !== uid) throw new Error('process owner mismatch');
  const raw = await procText(join(dir, 'stat'), signal);
  const fields = raw.slice(raw.lastIndexOf(')') + 2).trim().split(' ');
  const [state, parent, group, , tty, foreground] = fields;
  const start = fields[19];
  if (state === 'Z' || state === 'X') return;
  if (!start || !/^\d+$/.test(start) || !group || !tty || !foreground) throw new Error('missing process identity');
  return { pid, parent: Number(parent), start, group, tty, foreground };
}

/** Every thread is read: a child is listed under the thread that started it. */
export async function children(proc: string, parent: Proc, uid: number, signal: AbortSignal): Promise<Proc[]> {
  const tasks = join(proc, String(parent.pid), 'task');
  const threads = await readdir(tasks);
  if (threads.length > MAX_THREADS) throw new Error('thread limit');
  const pids = new Set<number>();
  for (const thread of threads) {
    const text = await unlessGone(procText(join(tasks, thread, 'children'), signal)) ?? '';
    for (const [pid] of text.matchAll(/\d+/g)) pids.add(Number(pid));
  }
  if (pids.size > MAX_PROCESSES) throw new Error('process limit');
  const found: Proc[] = [];
  for (const pid of pids) {
    const child = await unlessGone(processAt(proc, pid, uid, signal));
    if (child?.parent === parent.pid) found.push(child);
  }
  return found;
}

/** The matching programs in the foreground of this terminal. Their own children include tools. */
export async function foreground(root: Root, matches: (name: string) => boolean, signal: AbortSignal, proc: string) {
  const terminal = await processAt(proc, root.pid, root.uid, signal);
  if (terminal?.start !== root.start) return 'changed' as const;
  const owners: (Proc & { executable: string })[] = [];
  if (terminal.tty === '0') return owners;
  const queue = [terminal];
  for (const current of queue) {
    signal.throwIfAborted();
    if (current.tty !== terminal.tty || current.foreground !== terminal.foreground) continue;
    if (current.group === terminal.foreground) {
      const executable = await readlink(join(proc, String(current.pid), 'exe'));
      if (matches(basename(executable))) {
        owners.push({ ...current, executable });
        continue;
      }
    }
    queue.push(...await children(proc, current, root.uid, signal));
    if (queue.length > MAX_PROCESSES) throw new Error('process limit');
  }
  return owners;
}
