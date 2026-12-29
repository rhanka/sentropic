// SPDX-License-Identifier: Apache-2.0

import { mkdir, mkdtemp, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { list, read } from '../../../src/workstation/conversation/adapters/vibe/files.js';
import { createVibeAdapter } from '../../../src/workstation/conversation/adapters/vibe/index.js';
import { controllingPts } from '../../../src/workstation/conversation/adapters/vibe/proc-tree.js';
import { discover } from '../../../src/workstation/conversation/adapters/vibe/process.js';

const nativeId = '11111111-2222-3333-4444-555555555555';
const otherId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const root = { pid: 100, start: '1010', uid: process.getuid!(), sid: 'share', identity: 'generation' };
const signal = new AbortController().signal;
const program = 'install/lib/python3/site-packages/vibe/_bin/vibe-rs';
let dir: string;
let proc: string;
const find = (request = root, path = join(dir, 'install/bin')) => discover(request, signal, proc, path);

async function file(path: string, text = '', mode = 0o600) {
  const at = join(dir, path);
  await mkdir(dirname(at), { recursive: true });
  await writeFile(at, text, { mode });
  return at;
}

/** Every process has the tty number 34820 in its stat: /dev/pts/4. */
async function add(pid: number, parent: number, exe: string, argv: string[], children = '', group = pid) {
  const fields = ['S', parent, group, 100, 34820, 102, ...Array(13).fill(0), pid * 10 + 10];
  await file(`proc/${pid}/stat`, `${pid} (name with ) in it) ${fields.join(' ')}\n`);
  await file(`proc/${pid}/cmdline`, argv.map(arg => arg + '\0').join(''));
  await file(`proc/${pid}/task/${pid}/children`, children);
  await symlink(join(dir, exe), join(proc, `${pid}/exe`));
  await symlink(dir, join(proc, `${pid}/cwd`));
  await mkdir(join(proc, `${pid}/fd`));
}

const descriptor = (pid: number, fd: number, target: string) => symlink(target, join(proc, `${pid}/fd/${fd}`));

async function terminal(input: string, output: string) {
  for (const [fd, target] of [input, output].entries()) {
    await rm(join(proc, `102/fd/${fd}`));
    await descriptor(102, fd, target);
  }
}

/** One Vibe terminal: its program, and its server over two private pipes. */
async function vibe(pid: number, server: number) {
  await add(pid, 100, program, ['vibe'], String(server));
  await add(server, pid, 'install/bin/python', ['python', join(dir, 'install/bin/vibe-app-server')], '', pid);
  for (const fd of [0, 1]) {
    await descriptor(pid, fd, '/dev/pts/4');
    await descriptor(pid, 4 + fd, `pipe:[${server}${fd}]`);
    await descriptor(server, fd, `pipe:[${server}${fd}]`);
  }
}

async function lock(pid: number, fd: number, name: string, { folder = true, holder = pid } = {}) {
  const path = await file(`store/active/${name}.lock`);
  await descriptor(pid, fd, path);
  await file(`proc/${pid}/fdinfo/${fd}`,
    `pos:\t0\nflags:\t02100002\nlock:\t1: FLOCK  ADVISORY  WRITE ${holder} 08:01:${(await stat(path)).ino} 0 EOF\n`);
  if (folder) await mkdir(join(dir, 'store/unified', name), { recursive: true, mode: 0o700 });
}

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), 'vibe-process-test-')));
  proc = join(dir, 'proc');
  await file('proc/sys/kernel/random/boot_id', nativeId + '\n');
  for (const name of ['python', 'vibe', 'vibe-app-server']) await file(`install/bin/${name}`, '', 0o700);
  await file('install/lib/python3/site-packages/mistral_vibe-3.2.7.dist-info/METADATA',
    'Metadata-Version: 2.4\nName: mistral-vibe\nVersion: 3.2.7\n');
  await add(100, 1, 'bash', ['bash'], '102 104');
  await vibe(102, 103);
  await vibe(104, 105);
});
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

describe('Vibe conversation of a terminal', () => {
  it('finds the conversation that the foreground server locks, not the one of a background Vibe', async () => {
    await lock(105, 6, otherId);
    expect(await find()).toBe('absent');
    await lock(103, 6, nativeId);
    expect(await find()).toMatchObject({ pid: 102, start: '1030', cwd: dir, nativeId, version: '3.2.7',
      directory: join(dir, 'store/unified', nativeId) });
  });

  it('reads a Vibe started by h2a: input from /dev/tty, output on its controlling terminal', async () => {
    await lock(103, 6, nativeId);
    await terminal('/dev/tty', '/dev/pts/4');
    expect(await find()).toMatchObject({ pid: 102, nativeId });
  });

  it.each([
    ['/dev/tty', '/dev/pts/5'],
    ['/dev/tty', '/dev/tty'],
    ['/dev/tty', '/dev/null'],
    ['/dev/tty', 'pipe:[9]'],
    ['/dev/tty', '/tmp/output'],
    ['/dev/pts/5', '/dev/pts/4'],
    ['/dev/null', '/dev/pts/4'],
    ['pipe:[9]', '/dev/pts/4'],
    ['/tmp/input', '/dev/pts/4'],
  ])('refuses the input %s with the output %s', async (input, output) => {
    await lock(103, 6, nativeId);
    expect(await find()).toMatchObject({ nativeId });
    await terminal(input, output);
    expect(await find()).toBe('unsupported');
  });

  it.each([
    ['34820', '/dev/pts/4'],
    ['35071', '/dev/pts/255'],
    ['1083436', '/dev/pts/300'],
    ['-1013505', '/dev/pts/1048575'],
    ['35116', '/dev/pts/300'], // Major 137: the older numbering.
    ['1025', undefined], // The console tty1.
    ['0', undefined],
    [undefined, undefined],
  ])('decodes the tty number %s as %s', (tty, path) => {
    expect(controllingPts(tty)).toBe(path);
  });

  it('refuses another install, another user, another start and a server without private pipes', async () => {
    await lock(103, 6, nativeId);
    expect(await find(root, '')).toBe('unsupported');
    expect(await find(root, join(dir, 'elsewhere'))).toBe('unsupported');
    expect(await find({ ...root, uid: root.uid + 1 })).toBe('refused');
    expect(await find({ ...root, start: '1' })).toBe('changed');
    await rm(join(proc, '102/fd/5'));
    expect(await find()).toBe('absent');
  });

  it('shows nothing for a new conversation, which has a lock and no folder yet', async () => {
    await lock(103, 6, nativeId, { folder: false });
    expect(await find()).toBe('absent');
    await mkdir(join(dir, 'store/unified', nativeId), { recursive: true, mode: 0o700 });
    expect(await find()).toMatchObject({ nativeId });
  });

  it.each<[string, string, boolean]>([
    ['another stored conversation', otherId, true],
    ['a new conversation without a folder', otherId, false],
    ['the lock of a cleanup', 'process-output-cleanup', false],
  ])('is ambiguous while the server also locks %s', async (_, name, folder) => {
    await lock(103, 6, nativeId);
    await lock(103, 7, name, { folder });
    expect(await find()).toBe('ambiguous');
    await rm(join(proc, '103/fd/7'));
    expect(await find()).toMatchObject({ nativeId });
  });

  it('says alone with its answer, and closes it as soon as a second conversation is locked', async () => {
    const adapter = createVibeAdapter({ discover: from => find(from), list, read });
    await lock(103, 6, nativeId);
    await file(`store/unified/${nativeId}/CURRENT`,
      JSON.stringify({ store_format: 'mistral.vibe.unified-session-store/v1', session_id: nativeId }) + '\n');
    const first = await adapter.probe(root, null, signal);
    expect(first).toMatchObject({ state: 'bound', binding: { nativeId }, alone: true });
    if (first.state !== 'bound') throw new Error(first.state);
    await lock(103, 7, otherId, { folder: false });
    expect(await adapter.probe(root, first.binding, signal)).toEqual({ state: 'ambiguous' });
  });

  it('ignores a lock that the kernel gives to another process, and a cleanup alone names nothing', async () => {
    await lock(103, 6, otherId, { holder: 105 });
    expect(await find()).toBe('absent');
    await lock(103, 7, nativeId);
    expect(await find()).toMatchObject({ nativeId });
    await rm(join(proc, '103/fd/7'));
    await lock(103, 8, 'process-output-cleanup');
    expect(await find()).toBe('absent');
  });
});
