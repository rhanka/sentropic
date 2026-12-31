// SPDX-License-Identifier: Apache-2.0

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmod, copyFile, link, mkdir, mkdtemp, readlink, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { children, foreground, held, holders, programOf, shared } from '../../../src/workstation/conversation/adapters/muse/proc.js';
import { createMuseNativeAdapter } from '../../../src/workstation/conversation/adapters/muse/native.js';
import { discover, type Others } from '../../../src/workstation/conversation/adapters/muse/process.js';
import { sharedReading } from '../../../src/workstation/conversation/adapters/shared-reading.js';
import { withFile } from '../../../src/workstation/conversation/transcript-file.js';

const nativeId = '11111111-2222-3333-4444-555555555555';
const otherId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const muse = 'muse-bin-1.5.5-R11585.1';
const isMuse = (name: string) => name.startsWith('muse-bin-');
const root = { pid: 100, start: '1010', uid: process.getuid!(), sid: 'share', identity: 'generation' };
const signal = new AbortController().signal;
let dir: string;
let proc: string;

async function add(pid: number, parent: number, exe: string, options: { group?: number; argv?: string[]; state?: string } = {}) {
  const at = join(proc, String(pid));
  const { group = pid, argv = [exe], state = 'S' } = options;
  await mkdir(join(at, 'task', String(pid)), { recursive: true });
  const fields = [state, parent, group, 100, 34820, 102, ...Array(13).fill(0), pid * 10 + 10];
  await writeFile(join(at, 'stat'), `${pid} (name with ) in it) ${fields.join(' ')}\n`);
  await writeFile(join(at, 'cmdline'), argv.map(arg => arg + '\0').join(''));
  await symlink(join(dir, exe), join(at, 'exe'));
  await symlink(dir, join(at, 'cwd'));
  await mkdir(join(at, 'fd'));
  await mkdir(join(at, 'fdinfo'));
}

async function runs(pid: number, exe: string) {
  await rm(join(proc, String(pid), 'exe'));
  await symlink(join(dir, exe), join(proc, String(pid), 'exe'));
}

const starts = (pid: number, thread: number, pids: string) => mkdir(join(proc, String(pid), 'task', String(thread)), { recursive: true })
  .then(() => writeFile(join(proc, String(pid), 'task', String(thread), 'children'), pids));

async function log(pid: number, fd: number, id: string, flags = '02102002', folder = 'sessions/2026/09/01') {
  const path = join(dir, folder, id, 'session.jsonl');
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, '', { mode: 0o600 });
  await symlink(path, join(proc, String(pid), 'fd', String(fd)));
  await writeFile(join(proc, String(pid), 'fdinfo', String(fd)), `pos:\t0\nflags:\t${flags}\n`);
  return path;
}

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), 'muse-process-test-')));
  proc = join(dir, 'proc');
  await mkdir(join(proc, 'sys/kernel/random'), { recursive: true });
  await writeFile(join(proc, 'sys/kernel/random/boot_id'), nativeId + '\n');
  await add(100, 1, 'bash');
  await starts(100, 100, '102 103');
  await add(102, 100, muse);
  await starts(102, 109, '104');
  await add(103, 100, muse);
  await add(104, 102, muse, { argv: [muse, 'serve', '--per-run-startup-input', '/run/one.input'] });
});
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

describe('Terminal process tree', () => {
  it('finds the foreground program only, and the children that any thread started', async () => {
    const owners = await foreground(root, isMuse, signal, proc);
    expect(owners).toMatchObject([{ pid: 102, start: '1030' }]);
    if (owners === 'changed') throw new Error(owners);
    expect(await children(proc, owners[0], root.uid, signal)).toMatchObject([{ pid: 104, parent: 102 }]);
  });

  it('refuses a reused terminal process and another user', async () => {
    expect(await foreground({ ...root, start: '1' }, isMuse, signal, proc)).toBe('changed');
    await expect(foreground({ ...root, uid: root.uid + 1 }, isMuse, signal, proc)).rejects.toThrow('owner mismatch');
  });
});

describe('Program erased by an update', () => {
  it('keeps the path of a program that still runs', async () => {
    const path = join(dir, muse);
    await copyFile('/bin/sh', path);
    await chmod(path, 0o700);
    const child = spawn(path, ['-c', 'printf ready; read -r done'], { argv0: 'sh', stdio: ['pipe', 'pipe', 'ignore'] });
    try {
      await once(child, 'spawn');
      const [ready] = await once(child.stdout, 'data');
      expect(String(ready)).toBe('ready');
      expect(await programOf('/proc', child.pid!)).toBe(path);
      await rm(path);
      expect(await readlink(`/proc/${child.pid}/exe`)).toBe(path + ' (deleted)');
      expect(await programOf('/proc', child.pid!)).toBe(path);
    } finally {
      child.stdin.end();
      if (child.exitCode === null && child.signalCode === null) await once(child, 'exit');
    }
  });

  it.each([
    ['muse (deleted)/bin', 'muse (deleted)/bin'],
    ['muse(deleted)', 'muse(deleted)'],
    ['muse (deleted) (deleted)', 'muse (deleted)'],
  ])('removes one suffix at the end only: %s', async (name, expected) => {
    await runs(104, name);
    expect(await programOf(proc, 104)).toBe(join(dir, expected));
  });
});

describe('Held conversation files', () => {
  const idOf = (path: string) => path.endsWith('.jsonl') ? nativeId : undefined;

  it('keeps a file open for writing and leaves a file open for reading', async () => {
    const path = await log(104, 6, nativeId);
    await log(104, 7, otherId, '0100000');
    expect(await held(proc, 104, root.uid, idOf, signal)).toMatchObject([{ nativeId, file: { path } }]);
  });

  it.each(['link', 'second name', 'unknown mode', 'writable by anyone'])('refuses a file: %s', async cause => {
    const path = await log(104, 6, nativeId);
    if (cause === 'second name') await link(path, join(dir, 'second'));
    else if (cause === 'writable by anyone') await chmod(path, 0o666);
    else if (cause === 'unknown mode') await writeFile(join(proc, '104/fdinfo/6'), 'pos:\t0\n');
    else {
      await rename(path, join(dir, 'moved'));
      await symlink(join(dir, 'moved'), path);
    }
    await expect(held(proc, 104, root.uid, idOf, signal)).rejects.toThrow();
  });

  it('sees another process that holds the file or was started for the conversation', async () => {
    const path = await log(104, 6, nativeId);
    const [conversation] = await held(proc, 104, root.uid, idOf, signal);
    const isShared = async () => shared(await holders(proc, root.uid, isMuse, signal), [102, 104], conversation!);
    expect(await isShared()).toBe(false);
    await symlink(path, join(proc, '103/fd/9'));
    expect(await isShared()).toBe(true);
    await rm(join(proc, '103/fd/9'));
    await writeFile(join(proc, '103/cmdline'), [muse, 'resume', nativeId, ''].join('\0'));
    expect(await isShared()).toBe(true);
  });
});

describe('Muse conversation of a terminal', () => {
  const find = (request = root, others?: Others | null) => discover(request, signal, others, proc, join(dir, 'sessions'));

  it('selects the log of the private server, not the one of a background Muse', async () => {
    const path = await log(104, 6, nativeId);
    await log(103, 6, otherId);
    expect(await find()).toMatchObject({ state: 'found', owner: { pid: 102, start: '1030', writer: '104:1050',
      version: '1.5.5-R11585.1', cwd: dir, nativeId, file: { path } } });
  });

  it('refuses two conversations, two servers and a conversation that is shared', async () => {
    await log(104, 6, nativeId);
    await log(104, 7, otherId);
    expect(await find()).toEqual({ state: 'ambiguous' });
    await rm(join(proc, '104/fd/7'));
    await symlink(join(dir, 'sessions/2026/09/01', nativeId, 'session.jsonl'), join(proc, '103/fd/6'));
    expect(await find()).toEqual({ state: 'refused' });
    await add(105, 102, muse, { argv: [muse, 'serve'] });
    await starts(102, 102, '105');
    expect(await find()).toEqual({ state: 'ambiguous' });
  });

  it('reads its own process each time, and the others only as it was asked', async () => {
    const path = await log(104, 6, nativeId);
    let readings = 0;
    let time = 0;
    const table = sharedReading(end => { readings++; return holders(proc, root.uid, isMuse, end); }, () => time);
    expect(await find(root, table)).toMatchObject({ state: 'found' });
    await symlink(path, join(proc, '103/fd/6'));
    expect(await find(root, table)).toMatchObject({ state: 'found' });
    expect(readings).toBe(1);
    expect(await find(root, null)).toMatchObject({ state: 'found' });
    expect(await find()).toEqual({ state: 'refused' });
    time = 2000;
    expect(await find(root, table)).toEqual({ state: 'refused' });
    expect(readings).toBe(2);
    await rm(join(proc, '104/fd/6'));
    expect(await find(root, table)).toEqual({ state: 'absent' });
    expect(await find({ ...root, start: '1' }, table)).toEqual({ state: 'changed' });
    expect(readings).toBe(2);
  });

  it('never selects a background Muse or a file outside the folder', async () => {
    await log(103, 6, otherId);
    expect(await find()).toEqual({ state: 'absent' });
    await log(104, 6, nativeId, '02102002', 'elsewhere/2026/09/01');
    await log(104, 7, nativeId, '02102002', `sessions/2026/09/01/${otherId}/children`);
    expect(await find()).toEqual({ state: 'absent' });
  });

  it('refuses another user, another start and a server in another folder', async () => {
    await log(104, 6, nativeId);
    expect(await find({ ...root, uid: root.uid + 1 })).toEqual({ state: 'refused' });
    expect(await find({ ...root, start: '1' })).toEqual({ state: 'changed' });
    await rm(join(proc, '104/cwd'));
    await symlink(proc, join(proc, '104/cwd'));
    expect(await find()).toEqual({ state: 'refused' });
  });

  it('keeps the owner and the binding of a share when an update erases the program', async () => {
    const path = await log(104, 6, nativeId);
    await writeFile(path, JSON.stringify({ schema_version: 1, stream: { kind: 'session', id: nativeId },
      payload_type: 'runtime.session.metadata', payload: { record: { workspace_root: dir } } }) + '\n');
    const adapter = createMuseNativeAdapter({ withFile, now: () => performance.now(),
      discover: (from, stop, others) => discover(from, stop, others, proc, join(dir, 'sessions')) });
    const owner = await find();
    const given = await adapter.probe(root, null, signal);
    if (owner.state !== 'found' || given.state !== 'bound') throw new Error(`${owner.state} ${given.state}`);
    // The server may be read before the erasing, and Muse after it.
    for (const pid of [102, 104]) {
      await runs(pid, muse + ' (deleted)');
      expect(await find()).toEqual(owner);
      expect(await adapter.probe(root, given.binding, signal)).toEqual(given);
    }
    const source = await adapter.open(given.binding, signal);
    expect(await source.snapshot()).toMatchObject({ items: [] });
    await source.close();
    await runs(103, muse + ' (deleted)');
    await symlink(path, join(proc, '103/fd/6'));
    expect(await find()).toEqual({ state: 'refused' });
  });

  it('refuses an erased program of another version, for Muse or only for its server', async () => {
    await log(104, 6, nativeId);
    await runs(102, muse + ' (deleted)');
    await runs(104, 'muse-bin-1.5.6 (deleted)');
    expect(await find()).toEqual({ state: 'absent' });
    await runs(102, 'muse-bin-1.5.6 (deleted)');
    const adapter = createMuseNativeAdapter({ withFile, now: () => performance.now(),
      discover: (from, stop, others) => discover(from, stop, others, proc, join(dir, 'sessions')) });
    expect(await find()).toMatchObject({ state: 'found', owner: { version: '1.5.6' } });
    expect(await adapter.probe(root, null, signal)).toEqual({ state: 'unsupported' });
  });

  it('accepts a Muse without a server only for the identifier of its command', async () => {
    await starts(102, 109, '');
    await log(102, 6, nativeId);
    expect(await find()).toEqual({ state: 'refused' });
    const run = (...args: string[]) => writeFile(join(proc, '102/cmdline'), [muse, '--model', 'fixture', ...args, ''].join('\0'));
    await run('resume', otherId);
    expect(await find()).toEqual({ state: 'refused' });
    await run('resume', nativeId);
    expect(await find()).toMatchObject({ state: 'found', owner: { pid: 102, writer: '102:1030', nativeId } });
  });
});
