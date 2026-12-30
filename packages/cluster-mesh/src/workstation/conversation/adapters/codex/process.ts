// SPDX-License-Identifier: Apache-2.0

import { constants } from 'node:fs';
import { lstat, open, opendir, readlink, realpath, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { Probe, Root } from '../contract.js';
import { identifyFile, readRange, withFile, type FileIdentity } from '../../transcript-file.js';
import { header, HEADER_LIMIT, thread, VERSION } from './rollout.js';

const ROLLOUT = /^\/.+\/sessions\/\d{4}\/\d{2}\/\d{2}\/rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\.jsonl$/;
// Only the locks named by a conversation: the folder also has a coordination lock, held for a moment.
const WRITER_LOCK = /^\/.+\/thread-writer-locks\/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\.lock$/;
const MAX_PROCESSES = 64;
const MAX_FDS = 512;
const MAX_ROLLOUTS = 16;
const SCANS = 3;

export type Owner = {
  pid: number; start: string; boot: string; cwd: string; executable: string; nativeId: string; file: FileIdentity;
};
type Rollout = Pick<Owner, 'file' | 'nativeId'>;
/**
 * unsettled: beside the proven main conversation, a file has no complete first record yet, or belongs
 * to a sub-agent whose own parent is already closed, or Codex holds the writer lock of a conversation
 * without its open file: it has no message yet. Enough to go on reading, never to start.
 * alone: the main conversation has the only open file and the only writer lock.
 */
export type Discovery = { state: 'found'; owner: Owner; unsettled?: true; alone?: true } | Exclude<Probe, { state: 'bound' }>;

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

/**
 * The version of the running program, without running it. Codex 0.177.1 reads its own version in the same
 * place: codex-package.json, in the package whose bin/codex is the executable of the process.
 */
async function runsTestedVersion({ pid, executable }: Pick<Owner, 'pid' | 'executable'>, uid: number,
  signal: AbortSignal, proc: string): Promise<boolean> {
  const bin = dirname(executable);
  if (basename(bin) !== 'bin') return false;
  const path = join(dirname(bin), 'codex-package.json');
  try {
    const running = await stat(join(proc, String(pid), 'exe'));
    const installed = await lstat(executable);
    const manifest = await lstat(path);
    // A replaced executable has another inode: the manifest is then the one of another program.
    if (!installed.isFile() || running.dev !== installed.dev || running.ino !== installed.ino ||
        !manifest.isFile() || manifest.uid !== installed.uid || (manifest.uid !== 0 && manifest.uid !== uid)) return false;
    const value: unknown = JSON.parse(await procText(path, signal));
    if (value === null || typeof value !== 'object') return false;
    const { layoutVersion, entrypoint, version } = value as Record<string, unknown>;
    return layoutVersion === 1 && entrypoint === 'bin/codex' && version === VERSION;
  } catch {
    signal.throwIfAborted();
    return false;
  }
}

/** With umask 0002 Codex creates 664 files: the user's own group (same number as the user) is not another account. */
const writableByOthers = ({ mode, gid }: { mode: number; gid: number }, uid: number) =>
  (mode & (gid === uid ? 0o002 : 0o022)) !== 0;

/** Codex takes the writer lock of a conversation before it creates the file. */
async function findRollouts(pid: number, uid: number, signal: AbortSignal, proc: string) {
  const dir = join(proc, String(pid));
  const files = new Map<string, Rollout>();
  const locks = new Set<string>();
  const held = new RegExp(`^lock:.*\\sFLOCK\\s+ADVISORY\\s+WRITE\\s+${pid}\\s`, 'm');
  let seen = 0;
  for await (const entry of await opendir(join(dir, 'fd'))) {
    signal.throwIfAborted();
    if (++seen > MAX_FDS) throw new Error('descriptor limit');
    const fd = join(dir, 'fd', entry.name);
    try {
      const path = await readlink(fd);
      const nativeId = ROLLOUT.exec(path)?.[1];
      const lock = WRITER_LOCK.exec(path)?.[1];
      if (!nativeId && !lock) continue;
      const info = await procText(join(dir, 'fdinfo', entry.name), signal);
      if (lock && held.test(info)) locks.add(lock);
      if (!nativeId) continue;
      const mode = Number.parseInt(/^flags:\s+([0-7]+)$/m.exec(info)?.[1] ?? '', 8);
      if (!Number.isFinite(mode) || !(mode & constants.O_APPEND) || !(mode & 3)) continue;
      const file = await identifyFile(path);
      const descriptor = await stat(fd);
      const named = await lstat(path);
      if (!file || descriptor.dev !== file.dev || descriptor.ino !== file.ino ||
          named.dev !== file.dev || named.ino !== file.ino || named.uid !== uid ||
          writableByOthers(named, uid) || await readlink(fd) !== path) {
        throw new Error('rollout descriptor changed');
      }
      files.set(path, { file, nativeId });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return { files: [...files.values()], locks };
}

/** The one main conversation, when no other file can be a second one. */
async function mainRollout(files: Rollout[], signal: AbortSignal) {
  if (files.length > MAX_ROLLOUTS) return;
  const parents = new Map<string, string>();
  let main: Rollout | undefined;
  let unsettled = false;
  for (const rollout of files) {
    const first = await withFile(rollout.file, async (fd, size) => ({ size, head: await header(fd, size, signal) }));
    if (!first) throw new Error('rollout file changed');
    if (first.head === undefined && first.size < HEADER_LIMIT) {
      // Codex opens the file, then reads the Git state, then writes the first record.
      unsettled = true;
      continue;
    }
    const found = first.head === undefined ? undefined : thread(first.head, rollout.nativeId);
    if (!found || parents.has(rollout.nativeId) || rollout.nativeId === main?.nativeId) return;
    if (found !== 'main') parents.set(rollout.nativeId, found.parent);
    else if (main) return;
    else main = rollout;
  }
  if (!main) return;
  for (const first of parents.values()) {
    let parent: string | undefined = first;
    for (let steps = 0; parent !== undefined && parent !== main.nativeId; steps++) {
      if (steps > parents.size) return;
      parent = parents.get(parent);
    }
    if (parent === undefined) unsettled = true;
  }
  return { ...main, unsettled };
}

/** A sub-agent file may close between two steps of a scan: look again before refusing. */
async function scan(pid: number, uid: number, signal: AbortSignal, proc: string) {
  for (let left = SCANS - 1; ; left--) {
    try {
      const { files, locks } = await findRollouts(pid, uid, signal, proc);
      const main = await mainRollout(files, signal);
      if (!main) return { count: files.length, main };
      // Without its own lock, the locks were not readable: they cannot prove that no other one is held.
      const alone = files.length === 1 && locks.size === 1 && locks.has(main.nativeId);
      for (const { nativeId } of files) locks.delete(nativeId);
      return { count: files.length, main: { ...main, alone, unsettled: main.unsettled || locks.size > 0 } };
    } catch (error) {
      signal.throwIfAborted();
      if (left === 0) throw error;
    }
  }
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
    if (!await runsTestedVersion(owner, root.uid, signal, proc)) return { state: 'unsupported' };
    const { count, main } = await scan(owner.pid, root.uid, signal, proc);
    const current = await findOwners(root, signal, proc);
    if (current === 'changed' || current.length !== 1 || current[0].pid !== owner.pid ||
        current[0].start !== owner.start || current[0].cwd !== owner.cwd ||
        current[0].executable !== owner.executable) return { state: 'changed' };
    if (!main) return { state: count ? 'ambiguous' : 'absent' };
    const { file, nativeId, unsettled, alone } = main;
    return { state: 'found', owner: { ...owner, boot, file, nativeId },
      ...(unsettled ? { unsettled: true as const } : {}), ...(alone ? { alone: true as const } : {}) };
  } catch (error) {
    signal.throwIfAborted();
    return { state: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'ended' : 'refused' };
  }
}
