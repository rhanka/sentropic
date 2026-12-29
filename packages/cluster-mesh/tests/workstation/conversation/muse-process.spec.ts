// SPDX-License-Identifier: Apache-2.0

import { chmod, link, mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { children, foreground, held, shared } from '../../../src/workstation/conversation/adapters/muse/proc.js';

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
    const isShared = () => shared(proc, [102, 104], root.uid, conversation, isMuse, signal);
    expect(await isShared()).toBe(false);
    await symlink(path, join(proc, '103/fd/9'));
    expect(await isShared()).toBe(true);
    await rm(join(proc, '103/fd/9'));
    await writeFile(join(proc, '103/cmdline'), [muse, 'resume', nativeId, ''].join('\0'));
    expect(await isShared()).toBe(true);
  });
});
