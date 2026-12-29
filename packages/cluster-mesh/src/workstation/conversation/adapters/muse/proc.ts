// SPDX-License-Identifier: Apache-2.0

import { constants } from 'node:fs';
import { lstat, open, readdir, readlink, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { Root } from '../contract.js';
import { identifyFile, readRange, type FileIdentity } from '../../transcript-file.js';

const MAX_PROCESSES = 64;
const MAX_THREADS = 256;
const MAX_FDS = 1024;
const MAX_SCAN = 16384;
const MAX_TEXT = 128 * 1024;

export type Proc = { pid: number; parent: number; start: string; group: string; tty: string; foreground: string };
export type Held = { file: FileIdentity; nativeId: string };
/** What a process has open, and its command in small letters. */
export type Holder = { pid: number; paths: string[]; argv: string[] };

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

export async function argvOf(proc: string, pid: number, signal: AbortSignal) {
  return (await procText(join(proc, String(pid), 'cmdline'), signal)).split('\0').slice(0, -1);
}

/** The program that a process runs. Once its file is erased by an update, the kernel adds one suffix to the path. */
export async function programOf(proc: string, pid: number): Promise<string> {
  return (await readlink(join(proc, String(pid), 'exe'))).replace(/ \(deleted\)$/, '');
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
      const executable = await programOf(proc, current.pid);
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

async function links(proc: string, pid: number, signal: AbortSignal) {
  const dir = join(proc, String(pid), 'fd');
  const names = await readdir(dir);
  if (names.length > MAX_FDS) throw new Error('descriptor limit');
  const found: { name: string; path: string }[] = [];
  for (const name of names) {
    signal.throwIfAborted();
    const path = await unlessGone(readlink(join(dir, name)));
    if (path) found.push({ name, path });
  }
  return found;
}

/** The conversation files that this process holds open for writing. */
export async function held(proc: string, pid: number, uid: number, idOf: (path: string) => string | undefined,
  signal: AbortSignal): Promise<Held[]> {
  const files = new Map<string, Held>();
  const dir = join(proc, String(pid));
  for (const { name, path } of await links(proc, pid, signal)) {
    const nativeId = idOf(path);
    if (!nativeId || files.has(path)) continue;
    const info = await unlessGone(procText(join(dir, 'fdinfo', name), signal));
    if (info === undefined) continue;
    const mode = Number.parseInt(/^flags:\s+([0-7]+)$/m.exec(info)?.[1] ?? '', 8);
    if (!Number.isFinite(mode)) throw new Error('unknown descriptor mode');
    if (!(mode & 3)) continue;
    const file = await identifyFile(path);
    const descriptor = await stat(join(dir, 'fd', name));
    const named = await lstat(path);
    if (!file || descriptor.dev !== file.dev || descriptor.ino !== file.ino || named.ino !== file.ino ||
        named.uid !== uid || (named.mode & 0o002) !== 0) throw new Error('conversation descriptor changed');
    files.set(path, { file, nativeId });
  }
  return [...files.values()];
}

/** Every process of this tool and user. It reads the whole process table: ask for it once per probe. */
export async function holders(proc: string, uid: number, matches: (name: string) => boolean, signal: AbortSignal): Promise<Holder[]> {
  const pids = (await readdir(proc)).filter(name => /^\d+$/.test(name)).map(Number);
  if (pids.length > MAX_SCAN) throw new Error('process limit');
  const found: Holder[] = [];
  for (const pid of pids) {
    signal.throwIfAborted();
    const dir = join(proc, String(pid));
    if ((await unlessGone(stat(dir)))?.uid !== uid) continue;
    const executable = await programOf(proc, pid).catch(error => {
      if (gone(error) || (error as NodeJS.ErrnoException).code === 'EACCES') return '';
      throw error;
    });
    if (!matches(basename(executable))) continue;
    const open = await unlessGone(links(proc, pid, signal)) ?? [];
    const argv = await unlessGone(argvOf(proc, pid, signal)) ?? [];
    found.push({ pid, paths: open.map(({ path }) => path), argv: argv.map(arg => arg.toLowerCase()) });
  }
  return found;
}

/** Another process of the same tool holds this file, or was started for this conversation. */
export function shared(all: readonly Holder[], own: readonly number[], { file, nativeId }: Held): boolean {
  return all.some(({ pid, paths, argv }) => !own.includes(pid) &&
    (paths.includes(file.path) || argv.some(arg => arg.includes(nativeId))));
}
