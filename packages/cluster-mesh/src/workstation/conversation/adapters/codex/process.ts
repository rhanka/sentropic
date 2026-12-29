// SPDX-License-Identifier: Apache-2.0

import { constants } from 'node:fs';
import { lstat, open, opendir, readlink, realpath, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { Probe, Root } from '../contract.js';
import { identifyFile, readRange, withFile, type FileIdentity } from '../../transcript-file.js';
import { header, thread } from './rollout.js';

const ROLLOUT = /^\/.+\/sessions\/\d{4}\/\d{2}\/\d{2}\/rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\.jsonl$/;
const MAX_PROCESSES = 64;
const MAX_FDS = 512;
const MAX_ROLLOUTS = 16;

export type Owner = {
  pid: number; start: string; boot: string; cwd: string; executable: string; nativeId: string; file: FileIdentity;
};
type Rollout = Pick<Owner, 'file' | 'nativeId'>;
export type Discovery = { state: 'found'; owner: Owner } | Exclude<Probe, { state: 'bound' }>;

async function procText(path: string, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  const fd = await open(path, constants.O_RDONLY);
  try {
    const bytes = await readRange(fd, 0, 16385);
    signal.throwIfAborted();
    if (bytes.length > 16384) throw new Error('procfs limit');
    return bytes.toString('utf8');
  } finally {
    await fd.close();
  }
}

async function identity(dir: string, uid: number, signal: AbortSignal) {
  if ((await stat(dir)).uid !== uid) throw new Error('process owner mismatch');
  const raw = await procText(join(dir, 'stat'), signal);
  const fields = raw.slice(raw.lastIndexOf(')') + 2).trim().split(' ');
  const [state, parent, group, , tty, foreground] = fields;
  const start = fields[19];
  if (!start || !/^\d+$/.test(start) || state === 'Z' || state === 'X') {
    throw new Error('missing process identity');
  }
  return { start, parent: Number(parent), group, tty, foreground };
}

async function findOwners(root: Root, signal: AbortSignal, proc: string) {
  const rootDir = join(proc, String(root.pid));
  const terminal = await identity(rootDir, root.uid, signal);
  if (root.start !== terminal.start) return 'changed' as const;
  if (!terminal.tty || terminal.tty === '0') return [];
  const queue = [{ pid: root.pid, parent: terminal.parent }];
  const owners: Pick<Owner, 'pid' | 'start' | 'cwd' | 'executable'>[] = [];
  for (const { pid, parent } of queue) {
    signal.throwIfAborted();
    const dir = join(proc, String(pid));
    let current;
    try {
      current = await identity(dir, root.uid, signal);
    } catch (error) {
      if (pid !== root.pid && (error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    if (current.parent !== parent || current.tty !== terminal.tty ||
        current.foreground !== terminal.foreground) continue;
    if (current.group === terminal.foreground) {
      const executable = await readlink(join(dir, 'exe'));
      if (basename(executable) === 'codex') {
        const cwd = await readlink(join(dir, 'cwd'));
        if (await realpath(cwd) !== cwd) throw new Error('noncanonical process cwd');
        owners.push({ pid, start: current.start, cwd, executable });
        // The foreground Codex process owns the UI. Its descendants include tools.
        continue;
      }
    }
    const children = await procText(join(dir, 'task', String(pid), 'children'), signal);
    for (const child of children.matchAll(/\d+/g)) {
      if (queue.length >= MAX_PROCESSES) throw new Error('process ancestry limit');
      queue.push({ pid: Number(child[0]), parent: pid });
    }
  }
  return owners;
}

async function findRollouts(pid: number, uid: number, signal: AbortSignal, proc: string) {
  const dir = join(proc, String(pid));
  const files = new Map<string, Rollout>();
  let seen = 0;
  for await (const entry of await opendir(join(dir, 'fd'))) {
    signal.throwIfAborted();
    if (++seen > MAX_FDS) throw new Error('descriptor limit');
    const fd = join(dir, 'fd', entry.name);
    try {
      const path = await readlink(fd);
      const nativeId = ROLLOUT.exec(path)?.[1];
      if (!nativeId) continue;
      const info = await procText(join(dir, 'fdinfo', entry.name), signal);
      const mode = Number.parseInt(/^flags:\s+([0-7]+)$/m.exec(info)?.[1] ?? '', 8);
      if (!Number.isFinite(mode) || !(mode & constants.O_APPEND) || !(mode & 3)) continue;
      const file = await identifyFile(path);
      const descriptor = await stat(fd);
      const named = await lstat(path);
      if (!file || descriptor.dev !== file.dev || descriptor.ino !== file.ino ||
          named.dev !== file.dev || named.ino !== file.ino || named.uid !== uid ||
          (named.mode & 0o022) !== 0 || await readlink(fd) !== path) {
        throw new Error('rollout descriptor changed');
      }
      files.set(path, { file, nativeId });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return [...files.values()];
}

/** The one main conversation, when every other file is proven to be a sub-agent below it. */
async function mainRollout(files: Rollout[], signal: AbortSignal): Promise<Rollout | undefined> {
  if (files.length > MAX_ROLLOUTS) return;
  const parents = new Map<string, string>();
  let main: Rollout | undefined;
  for (const rollout of files) {
    const head = await withFile(rollout.file, (fd, size) => header(fd, size, signal));
    if (head === null) throw new Error('rollout file changed');
    const found = head === undefined ? undefined : thread(head, rollout.nativeId);
    if (!found || parents.has(rollout.nativeId) || rollout.nativeId === main?.nativeId) return;
    if (found !== 'main') parents.set(rollout.nativeId, found.parent);
    else if (main) return;
    else main = rollout;
  }
  for (const first of parents.values()) {
    let parent: string | undefined = first;
    for (let steps = 0; parent !== main?.nativeId; steps++) {
      if (parent === undefined || steps > parents.size) return;
      parent = parents.get(parent);
    }
  }
  return main;
}

export async function discover(root: Root, signal: AbortSignal, proc = '/proc'): Promise<Discovery> {
  if (process.platform !== 'linux') return { state: 'unsupported' };
  if (!Number.isSafeInteger(root.pid) || root.pid <= 1 || root.uid !== process.getuid?.()) {
    return { state: 'refused' };
  }
  try {
    const boot = (await procText(join(proc, 'sys/kernel/random/boot_id'), signal)).trim();
    if (!/^[a-f0-9-]{36}$/.test(boot)) return { state: 'refused' };
    const owners = await findOwners(root, signal, proc);
    if (owners === 'changed') return { state: 'changed' };
    if (owners.length !== 1) return { state: owners.length ? 'ambiguous' : 'absent' };
    const [owner] = owners;
    const files = await findRollouts(owner.pid, root.uid, signal, proc);
    const main = await mainRollout(files, signal);
    const current = await findOwners(root, signal, proc);
    if (current === 'changed' || current.length !== 1 || current[0].pid !== owner.pid ||
        current[0].start !== owner.start || current[0].cwd !== owner.cwd ||
        current[0].executable !== owner.executable) return { state: 'changed' };
    if (!main) return { state: files.length ? 'ambiguous' : 'absent' };
    return { state: 'found', owner: { ...owner, boot, ...main } };
  } catch (error) {
    signal.throwIfAborted();
    return { state: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'ended' : 'refused' };
  }
}
