// SPDX-License-Identifier: Apache-2.0

import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { discover } from '../../../src/workstation/conversation/adapters/agy/native.js';

const nativeId = '11111111-2222-3333-4444-555555555555';
const otherId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const root = { pid: 100, start: '1010', uid: process.getuid!(), sid: 'share', identity: 'generation' };
const signal = new AbortController().signal;
const programs = { [createHash('sha256').update('agy program').digest('hex')]: '1.6.4' };
let dir: string;
let proc: string;
let folder: string;
const ports = () => ({ proc, folder: () => folder, programs });
const find = (request = root) => discover(request, signal, ports());

async function add(pid: number, parent: number, exe: string, children = '') {
  const at = join(proc, String(pid));
  await mkdir(join(at, 'task', String(pid)), { recursive: true });
  const fields = ['S', parent, pid, 100, 34820, 102, ...Array(13).fill(0), pid * 10 + 10];
  await writeFile(join(at, 'stat'), `${pid} (${exe}) ${fields.join(' ')}\n`);
  await writeFile(join(at, 'cmdline'), exe + '\0');
  await writeFile(join(at, 'task', String(pid), 'children'), children);
  await symlink(join(dir, exe), join(at, 'exe'));
  await symlink(dir, join(at, 'cwd'));
  await mkdir(join(at, 'fd'));
  await mkdir(join(at, 'fdinfo'));
}

async function hold(pid: number, fd: number, id: string, parent = folder) {
  const path = join(parent, 'conversations', `${id}.db`);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, '', { mode: 0o600 });
  await symlink(path, join(proc, String(pid), 'fd', String(fd)));
  await writeFile(join(proc, String(pid), 'fdinfo', String(fd)), 'pos:\t0\nflags:\t02100002\n');
  return path;
}

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), 'agy-process-test-')));
  proc = join(dir, 'proc');
  folder = join(dir, 'antigravity-cli');
  await mkdir(join(proc, 'sys/kernel/random'), { recursive: true });
  await writeFile(join(proc, 'sys/kernel/random/boot_id'), nativeId + '\n');
  await writeFile(join(dir, 'agy'), 'agy program');
  await add(100, 1, 'bash', '102 103');
  await add(102, 100, 'agy');
  await add(103, 100, 'agy');
});
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

describe('agy conversation of a terminal', () => {
  it('refuses two databases and a server shared with another agy', async () => {
    const path = await hold(102, 6, nativeId);
    await symlink(path, join(proc, '103/fd/6'));
    expect(await find()).toEqual({ state: 'refused' });
    await hold(102, 7, otherId);
    expect(await find()).toEqual({ state: 'ambiguous' });
  });
});
