// SPDX-License-Identifier: Apache-2.0

import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { discover } from '../../../src/workstation/conversation/adapters/codex/process.js';

const nativeId = '11111111-2222-3333-4444-555555555555';
const otherId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const root = { pid: 100, start: '1010', uid: process.getuid!(), sid: 'share', identity: 'generation' };
const signal = new AbortController().signal;
let dir: string;
let proc: string;

async function processEntry(pid: number, parent: number, group: number, exe: string, children = '') {
  const processDir = join(proc, String(pid));
  const task = join(processDir, 'task', String(pid));
  await mkdir(task, { recursive: true });
  const fields = ['S', parent, group, 100, 34820, 102, ...Array(13).fill(0), pid * 10 + 10];
  await writeFile(join(processDir, 'stat'), `${pid} (name with ) in it) ${fields.join(' ')}\n`);
  await writeFile(join(task, 'children'), children);
  await symlink(join(dir, exe), join(processDir, 'exe'));
  await symlink(dir, join(processDir, 'cwd'));
  await mkdir(join(processDir, 'fd'));
  await mkdir(join(processDir, 'fdinfo'));
}

async function rollout(pid: number, fd: number, id: string, flags = '02102002') {
  const filename = join(dir, 'sessions/2026/09/01', `rollout-2026-09-01T10-00-00-${id}.jsonl`);
  const processDir = join(proc, String(pid));
  await mkdir(dirname(filename), { recursive: true });
  await writeFile(filename, '', { mode: 0o600 });
  await symlink(filename, join(processDir, 'fd', String(fd)));
  await writeFile(join(processDir, 'fdinfo', String(fd)), `pos:\t0\nflags:\t${flags}\n`);
  return filename;
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'codex-process-test-'));
  proc = join(dir, 'proc');
  await mkdir(join(proc, 'sys/kernel/random'), { recursive: true });
  await writeFile(join(proc, 'sys/kernel/random/boot_id'), nativeId + '\n');
  await processEntry(100, 1, 100, 'bash', '102 103');
  await processEntry(102, 100, 102, 'codex');
  await processEntry(103, 100, 103, 'codex');
});
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

describe('Codex foreground process evidence', () => {
  it('selects only the foreground append descriptor, ignoring a same-cwd background process', async () => {
    const path = await rollout(102, 6, nativeId);
    await rollout(102, 7, otherId, '0100000');
    await rollout(103, 6, otherId);
    expect(await discover(root, signal, proc)).toMatchObject({
      state: 'found', owner: { pid: 102, start: '1030', nativeId, file: { path } },
    });
  });

  it('refuses ambiguity before reading any rollout metadata', async () => {
    await rollout(102, 6, nativeId);
    await rollout(102, 7, otherId);
    expect(await discover(root, signal, proc)).toEqual({ state: 'ambiguous' });
  });

  it('rejects replaced roots and missing process-owned files', async () => {
    await rollout(103, 6, nativeId);
    expect(await discover({ ...root, start: '1' }, signal, proc)).toEqual({ state: 'changed' });
    expect(await discover(root, signal, proc)).toEqual({ state: 'absent' });
  });
});
