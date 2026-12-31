// SPDX-License-Identifier: Apache-2.0

import { appendFile, chmod, mkdir, mkdtemp, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCodexAdapter } from '../../../src/workstation/conversation/adapters/codex/index.js';
import { discover } from '../../../src/workstation/conversation/adapters/codex/process.js';
import { withFile } from '../../../src/workstation/conversation/transcript-file.js';

const race = vi.hoisted(() => ({ gone: 0 }));
vi.mock('../../../src/workstation/conversation/transcript-file.js', async importOriginal => {
  const original = await importOriginal<typeof import('../../../src/workstation/conversation/transcript-file.js')>();
  return { ...original, identifyFile: async (path: string) => race.gone-- > 0 ? null : original.identifyFile(path) };
});

const nativeId = '11111111-2222-3333-4444-555555555555';
const otherId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const thirdId = 'aaaaaaaa-bbbb-cccc-dddd-ffffffffffff';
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

const record = (payload: object) => JSON.stringify({ type: 'session_meta', payload }) + '\n';
const main = (id: string, fields: object = {}) => record({ id, session_id: id, source: 'cli', thread_source: 'user', ...fields });
// As the 0.177.1 source writes them: session_id is the one of the root thread.
const guardian = (id: string, parent: string, fields: object = {}) => record({ id, session_id: nativeId,
  source: { subagent: { other: 'guardian' } }, thread_source: 'guardian_review', parent_thread_id: parent, ...fields });
const spawned = (id: string, parent: string, named = parent) => guardian(id, parent, {
  source: { subagent: { thread_spawn: { parent_thread_id: named, depth: 1 } } }, thread_source: 'subagent' });

async function closeFile(fd: number) {
  await rm(join(proc, '102/fd', String(fd)));
  await rm(join(proc, '102/fdinfo', String(fd)));
}

async function rollout(pid: number, fd: number, id: string, text = main(id), flags = '02102002') {
  const filename = join(dir, 'sessions/2026/09/01', `rollout-2026-09-01T10-00-00-${id}.jsonl`);
  const processDir = join(proc, String(pid));
  await mkdir(dirname(filename), { recursive: true });
  await writeFile(filename, text, { mode: 0o600 });
  await symlink(filename, join(processDir, 'fd', String(fd)));
  await writeFile(join(processDir, 'fdinfo', String(fd)), `pos:\t0\nflags:\t${flags}\n`);
  return filename;
}

async function writerLock(fd: number, name: string, holder = 102) {
  const path = join(dir, 'thread-writer-locks', `${name}.lock`);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, '');
  await symlink(path, join(proc, '102/fd', String(fd)));
  await writeFile(join(proc, '102/fdinfo', String(fd)),
    `pos:\t0\nflags:\t02100002\nlock:\t1: FLOCK  ADVISORY  WRITE ${holder} 08:01:42 0 EOF\n`);
}

const install = (fields: object = {}) => writeFile(join(dir, 'codex-package.json'),
  JSON.stringify({ layoutVersion: 1, version: '0.177.1', variant: 'codex', entrypoint: 'bin/codex', ...fields }));

beforeEach(async () => {
  race.gone = 0;
  dir = await mkdtemp(join(tmpdir(), 'codex-process-test-'));
  proc = join(dir, 'proc');
  await mkdir(join(proc, 'sys/kernel/random'), { recursive: true });
  await writeFile(join(proc, 'sys/kernel/random/boot_id'), nativeId + '\n');
  await mkdir(join(dir, 'bin'));
  await writeFile(join(dir, 'bin/codex'), '');
  await install();
  await processEntry(100, 1, 100, 'bash', '102 103');
  await processEntry(102, 100, 102, 'bin/codex');
  await processEntry(103, 100, 103, 'bin/codex');
});
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

describe('Codex foreground process evidence', () => {
  it('selects only the foreground append descriptor, ignoring a same-cwd background process', async () => {
    const path = await rollout(102, 6, nativeId);
    await rollout(102, 7, otherId, main(otherId), '0100000');
    await rollout(103, 6, otherId);
    expect(await discover(root, signal, proc)).toMatchObject({
      state: 'found', owner: { pid: 102, start: '1030', nativeId, file: { path } },
    });
  });

  it('accepts a file that only the own group of the user can write, and never one open to all', async () => {
    const path = await rollout(102, 6, nativeId);
    await chmod(path, 0o664);
    const { uid, gid } = await stat(path);
    const reads = async () => (await discover(root, signal, proc)).state;
    expect(await reads()).toBe(gid === uid ? 'found' : 'refused');
    await chmod(path, 0o666);
    expect(await reads()).toBe('refused');
  });

  it('selects the main conversation among its sub-agents, whatever the order of opening', async () => {
    await rollout(102, 6, thirdId, spawned(thirdId, otherId));
    await rollout(102, 7, otherId, guardian(otherId, nativeId));
    const path = await rollout(102, 8, nativeId, main(nativeId, { source: 'exec' }));
    expect(await discover(root, signal, proc)).toMatchObject({ state: 'found', owner: { nativeId, file: { path } } });
  });

  it.each<[string, string]>([
    ['a second main conversation', main(otherId)],
    ['a malformed record', '{\n'],
    ['a record beyond the limit', main(otherId, { base_instructions: 'x'.repeat(65 * 1024) })],
    ['the record of another thread', guardian(thirdId, nativeId)],
    ['a sub-agent without a parent', guardian(otherId, nativeId, { parent_thread_id: undefined })],
    ['two different parents', spawned(otherId, nativeId, thirdId)],
    ['its own parent', guardian(otherId, otherId)],
    ['a sub-agent that names itself a user thread', guardian(otherId, nativeId, { thread_source: 'user' })],
    ['a parent without the sub-agent source', main(otherId, { thread_source: 'subagent', parent_thread_id: nativeId })],
  ])('is ambiguous with %s', async (_, text) => {
    await rollout(102, 6, nativeId);
    await rollout(102, 7, otherId, text);
    expect(await discover(root, signal, proc)).toEqual({ state: 'ambiguous' });
  });

  it('is ambiguous without a main conversation, or beyond 16 files', async () => {
    await rollout(102, 6, otherId, guardian(otherId, nativeId));
    expect(await discover(root, signal, proc)).toEqual({ state: 'ambiguous' });
    await rollout(102, 7, nativeId);
    const more = (count: number) => `aaaaaaaa-bbbb-cccc-dddd-${String(count).padStart(12, '0')}`;
    for (let count = 2; count < 16; count++) await rollout(102, 6 + count, more(count), guardian(more(count), nativeId));
    expect(await discover(root, signal, proc)).toMatchObject({ state: 'found', owner: { nativeId } });
    await rollout(102, 30, more(30), guardian(more(30), nativeId));
    expect(await discover(root, signal, proc)).toEqual({ state: 'ambiguous' });
  });

  it('looks again when a file closes during the scan, a limited number of times', async () => {
    await rollout(102, 6, nativeId);
    race.gone = 2;
    expect(await discover(root, signal, proc)).toMatchObject({ state: 'found' });
    race.gone = 3;
    expect(await discover(root, signal, proc)).toEqual({ state: 'refused' });
  });

  it('keeps an open conversation while sub-agent files come and go, and closes it on a second main one', async () => {
    const adapter = createCodexAdapter({ discover: (from, stop) => discover(from, stop, proc), withFile, now: () => performance.now() });
    await rollout(102, 6, nativeId, main(nativeId, { cwd: dir, cli_version: '0.177.1' }));
    const first = await adapter.probe(root, null, signal);
    if (first.state !== 'bound') throw new Error(first.state);
    const source = await adapter.open(first.binding, signal);
    const { cursor } = await source.snapshot();
    const holds = async (fresh: string) => {
      expect(await adapter.probe(root, first.binding, signal)).toEqual(first);
      expect(await source.poll(cursor)).toMatchObject({ items: [], cursor });
      expect(await adapter.probe(root, null, signal)).toMatchObject({ state: fresh });
    };
    const child = await rollout(102, 7, otherId, '');
    await holds('ambiguous');
    await appendFile(child, guardian(otherId, nativeId));
    await holds('bound');
    await rollout(102, 8, thirdId, spawned(thirdId, otherId));
    await holds('bound');
    await closeFile(7);
    await holds('ambiguous');
    await closeFile(8);
    await holds('bound');
    await writerLock(10, thirdId);
    await holds('ambiguous');
    await closeFile(10);
    await holds('bound');
    await rollout(102, 9, otherId, main(otherId));
    expect(await adapter.probe(root, first.binding, signal)).toEqual({ state: 'ambiguous' });
    expect(await source.poll(cursor)).toMatchObject({ items: [{ kind: 'gap' }] });
    await source.close();
  });

  it('is unsettled while Codex locks a conversation that has no open file yet', async () => {
    await writerLock(10, nativeId);
    expect(await discover(root, signal, proc)).toEqual({ state: 'absent' });
    await rollout(102, 6, nativeId);
    expect(await discover(root, signal, proc)).not.toHaveProperty('unsettled');
    await writerLock(11, otherId);
    expect(await discover(root, signal, proc)).toMatchObject({ state: 'found', owner: { nativeId }, unsettled: true });
    await rollout(102, 7, otherId, guardian(otherId, nativeId));
    expect(await discover(root, signal, proc)).not.toHaveProperty('unsettled');
  });

  it('ignores the lock of another process and the coordination lock', async () => {
    await rollout(102, 6, nativeId);
    await writerLock(10, otherId, 103);
    await writerLock(11, '.coordination');
    const found = await discover(root, signal, proc);
    expect(found).toMatchObject({ state: 'found', owner: { nativeId } });
    expect(found).not.toHaveProperty('unsettled');
  });

  it('says alone only for one file and its own lock', async () => {
    const adapter = createCodexAdapter({ discover: (from, stop) => discover(from, stop, proc), withFile, now: () => performance.now() });
    await rollout(102, 6, nativeId, main(nativeId, { cwd: dir }));
    const first = await adapter.probe(root, null, signal);
    if (first.state !== 'bound') throw new Error(first.state);
    const says = async (alone: boolean) =>
      expect(await adapter.probe(root, first.binding, signal)).toEqual({ state: 'bound', binding: first.binding, alone });
    await says(false);
    await writerLock(10, nativeId);
    await says(true);
    await writerLock(11, otherId);
    await says(false);
    await rollout(102, 7, otherId, guardian(otherId, nativeId));
    await says(false);
    await closeFile(11);
    await says(false);
    await closeFile(7);
    await says(true);
  });

  it('takes the version from the package of the running program, not from the file', async () => {
    await rollout(102, 6, nativeId, main(nativeId, { cli_version: '0.150.0' }));
    expect(await discover(root, signal, proc)).toMatchObject({ state: 'found' });
    await rm(join(dir, 'codex-package.json'));
    expect(await discover(root, signal, proc)).toEqual({ state: 'unsupported' });
    for (const fields of [{ version: '0.177.2' }, { version: undefined }, { entrypoint: 'bin/other' }, { layoutVersion: 2 }]) {
      await install(fields);
      expect(await discover(root, signal, proc)).toEqual({ state: 'unsupported' });
    }
  });

  it('refuses an executable that is not the regular file of the package, or was deleted since', async () => {
    await rollout(102, 6, nativeId);
    await rename(join(dir, 'bin/codex'), join(dir, 'bin/other'));
    await symlink(join(dir, 'bin/other'), join(dir, 'bin/codex'));
    expect(await discover(root, signal, proc)).toEqual({ state: 'unsupported' });
    await rm(join(proc, '102/exe'));
    // The form procfs gives to a program whose file was replaced.
    await symlink(join(dir, 'bin/codex (deleted)'), join(proc, '102/exe'));
    expect(await discover(root, signal, proc)).toEqual({ state: 'absent' });
  });

  it('rejects replaced roots and missing process-owned files', async () => {
    await rollout(103, 6, nativeId);
    expect(await discover({ ...root, start: '1' }, signal, proc)).toEqual({ state: 'changed' });
    expect(await discover(root, signal, proc)).toEqual({ state: 'absent' });
  });
});
