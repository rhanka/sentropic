// SPDX-License-Identifier: Apache-2.0

import { createHash } from 'node:crypto';
import { link, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createAgyNativeAdapter, discover, programs as shipped } from '../../../src/workstation/conversation/adapters/agy/native.js';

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

function summary(id: string, parent = '', workspace = dir) {
  const db = new DatabaseSync(join(folder, 'conversation_summaries.db'));
  db.exec('CREATE TABLE IF NOT EXISTS conversation_summaries (conversation_id, workspace_uris, parent_conversation_id)');
  db.prepare('DELETE FROM conversation_summaries').run();
  db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?)').run(id, JSON.stringify([pathToFileURL(workspace).href]), parent);
  db.close();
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
  const transcript = join(folder, 'brain', nativeId, '.system_generated/logs/transcript.jsonl');
  await mkdir(dirname(transcript), { recursive: true });
  await writeFile(transcript, [
    { step_index: 1, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content: 'Question' },
    { step_index: 2, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', content: 'Answer' },
  ].map(step => JSON.stringify(step) + '\n').join(''), { mode: 0o600 });
  summary(nativeId);
});
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

describe('agy conversation of a terminal', () => {
  it('opens the transcript of the database that the foreground agy holds', async () => {
    await hold(102, 6, nativeId);
    await hold(103, 6, otherId);
    const adapter = createAgyNativeAdapter(ports());
    const probe = await adapter.probe(root, null, signal);
    expect(probe).toMatchObject({ state: 'bound', binding: { pid: 102, start: '1030', cwd: dir, nativeId, version: '1.6.4' } });
    if (probe.state !== 'bound') throw new Error(probe.state);
    const source = await adapter.open(probe.binding, signal);
    expect((await source.snapshot()).items.map(item => item.kind)).toEqual(['user', 'text', 'end']);
    await hold(102, 7, otherId);
    expect((await source.snapshot()).items).toMatchObject([{ kind: 'gap' }]);
    await source.close();
  });

  it('ships without a tested program, so a live agy is unsupported', async () => {
    await hold(102, 6, nativeId);
    expect(await find()).toMatchObject({ state: 'bound' });
    expect(shipped).toEqual({});
    expect(await discover(root, signal, { ...ports(), programs: shipped })).toEqual({ state: 'unsupported' });
  });

  it('refuses two databases and a server shared with another agy', async () => {
    const path = await hold(102, 6, nativeId);
    await symlink(path, join(proc, '103/fd/6'));
    expect(await find()).toEqual({ state: 'refused' });
    await hold(102, 7, otherId);
    expect(await find()).toEqual({ state: 'ambiguous' });
  });

  it('never selects a background agy, another folder, another user or another start', async () => {
    await hold(103, 6, nativeId);
    await hold(102, 6, nativeId, join(dir, 'elsewhere'));
    expect(await find()).toEqual({ state: 'absent' });
    expect(await find({ ...root, uid: root.uid + 1 })).toEqual({ state: 'refused' });
    expect(await find({ ...root, start: '1' })).toEqual({ state: 'changed' });
  });

  it('refuses a sub-agent, another workspace, a second name and an unknown program', async () => {
    const path = await hold(102, 6, nativeId);
    summary(nativeId, otherId);
    expect(await find()).toEqual({ state: 'refused' });
    summary(nativeId, '', proc);
    expect(await find()).toEqual({ state: 'refused' });
    summary(nativeId);
    expect(await find()).toMatchObject({ state: 'bound' });
    await writeFile(join(dir, 'agy'), 'another agy program');
    expect(await find()).toEqual({ state: 'unsupported' });
    await writeFile(join(dir, 'agy'), 'agy program');
    await link(path, join(dir, 'second'));
    expect(await find()).toEqual({ state: 'refused' });
  });
});
