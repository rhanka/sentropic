// SPDX-License-Identifier: Apache-2.0

import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { children, foreground } from '../../../src/workstation/conversation/adapters/muse/proc.js';

const nativeId = '11111111-2222-3333-4444-555555555555';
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
