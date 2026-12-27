import { copyFileSync, mkdirSync, renameSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { findClaudeSession } from '../../../src/workstation/conversation/claude-session.js';
import * as transcriptFile from '../../../src/workstation/conversation/transcript-file.js';
import { fakeClaude, SESSION } from './fixtures.js';

// Inject procfs races at individual paths, including on hosts running tests as root.
const faults = vi.hoisted(() => new Map<string, string>());
const beforeOpen = vi.hoisted(() => new Map<string, () => void>());
vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return { ...fs,
    async readFile(path: string, encoding: BufferEncoding) {
      const code = faults.get(path);
      if (code === 'last-read') {
        faults.set(path, 'ESRCH');
        return fs.readFile(path, encoding);
      }
      if (code) throw Object.assign(new Error(code), { code });
      return fs.readFile(path, encoding);
    },
    async stat(path: string) {
      const info = await fs.stat(path);
      if (faults.get(path) === 'foreign') info.uid++;
      return info;
    },
    async open(...args: Parameters<typeof fs.open>) {
      if (typeof args[0] === 'string') beforeOpen.get(args[0])?.();
      return fs.open(...args);
    },
  };
});
afterEach(() => {
  faults.clear();
  beforeOpen.clear();
  vi.restoreAllMocks();
});

function metadataPath(fake: ReturnType<typeof fakeClaude>) {
  return join(fake.env.HOME, '.claude', 'sessions', `${fake.pid}.json`);
}

it('resamples a same-size in-place rewrite even when the first bytes are valid JSON', async () => {
  const fake = fakeClaude(null);
  const path = metadataPath(fake);
  utimesSync(path, 1, 1);
  const readRange = transcriptFile.readRange;
  const read = vi.spyOn(transcriptFile, 'readRange').mockImplementationOnce(async (...args) => {
    const bytes = await readRange(...args);
    fake.setSession({ name: 'next' }); // Same length as the old name, demo.
    utimesSync(path, 2, 2);
    return bytes;
  });
  expect(await findClaudeSession(fake.pid, fake)).toMatchObject({ name: 'next' });
  expect(read).toHaveBeenCalledTimes(2);
});

it('re-identifies a replacement renamed over the file between identify and open', async () => {
  const fake = fakeClaude(null);
  const path = metadataPath(fake);
  const replacement = path + '.next';
  fake.setSession({ name: 'replacement' });
  copyFileSync(path, replacement);
  fake.setSession({ name: 'original' });
  const open = vi.fn().mockImplementationOnce(() => renameSync(replacement, path));
  beforeOpen.set(path, open);

  expect(await findClaudeSession(fake.pid, fake)).toMatchObject({ name: 'replacement' });
  expect(open).toHaveBeenCalledTimes(2);
});

it.each(['truncated', 'empty'])('resamples a %s read', async kind => {
  const fake = fakeClaude(null);
  const readRange = transcriptFile.readRange;
  const read = vi.spyOn(transcriptFile, 'readRange').mockImplementationOnce(async (...args) => {
    const bytes = await readRange(...args);
    return bytes.subarray(0, kind === 'empty' ? 0 : bytes.length - 1);
  });

  expect(await findClaudeSession(fake.pid, fake)).toMatchObject({ sessionId: SESSION });
  expect(read).toHaveBeenCalledTimes(2);
});

it('returns the ordinary miss after three unstable samples', async () => {
  const fake = fakeClaude(null);
  const readRange = transcriptFile.readRange;
  let rewrites = 0;
  const read = vi.spyOn(transcriptFile, 'readRange').mockImplementation(async (...args) => {
    fake.setSession({ name: 'demo' + '.'.repeat(++rewrites) });
    return readRange(...args);
  });

  expect(await findClaudeSession(fake.pid, fake)).toBeNull();
  expect(read).toHaveBeenCalledTimes(3);
});

it('refuses stable malformed JSON after the first sample', async () => {
  const fake = fakeClaude(null);
  writeFileSync(metadataPath(fake), '{');
  const read = vi.spyOn(transcriptFile, 'readRange');

  expect(await findClaudeSession(fake.pid, fake)).toBeNull();
  expect(read).toHaveBeenCalledTimes(1);
});

function tree(nested = false) {
  const fake = fakeClaude(null);
  const dir = (pid: number) => join(fake.proc, String(pid));
  const processRow = (pid: number, children: number[]) => {
    const task = join(dir(pid), 'task', String(pid));
    mkdirSync(task, { recursive: true });
    copyFileSync(join(dir(fake.pid), 'stat'), join(dir(pid), 'stat'));
    writeFileSync(join(dir(pid), 'environ'), '');
    writeFileSync(join(task, 'children'), children.join(' '));
    symlinkSync('/work', join(dir(pid), 'cwd'));
  };
  processRow(10, [11, nested ? 12 : fake.pid]);
  processRow(11, []);
  if (nested) processRow(12, [fake.pid]);
  return { fake, dir };
}

it.each([
  ['environ', 'ENOENT'], ['environ', 'EACCES'], ['stat', 'ESRCH'], ['', 'foreign'],
  ['task/11/children', 'ENOENT'], ['task/11/children', 'ESRCH'], ['task/11/children', 'EACCES'],
])('skips only the neighbour with %s fault %s, even on a later poll', async (file, code) => {
  const { fake, dir } = tree(file.endsWith('children'));
  faults.set(join(dir(11), file), code);
  const prior = await findClaudeSession(10, fake);
  expect(prior).toMatchObject({ pid: fake.pid, sessionId: SESSION });
  expect(await findClaudeSession(10, fake, prior)).toEqual(prior);
  faults.set(join(dir(fake.pid), 'environ'), 'EACCES');
  await expect(findClaudeSession(10, fake, prior)).rejects.toMatchObject({ reason: 'access-refused' });
});

it('skips a vanished neighbour but reports a confirmed process vanishing during the scan', async () => {
  const { fake, dir } = tree();
  faults.set(join(dir(11), 'environ'), 'ENOENT');
  const prior = await findClaudeSession(10, fake);
  expect(prior?.pid).toBe(fake.pid);
  faults.set(join(dir(fake.pid), 'environ'), 'ESRCH');
  await expect(findClaudeSession(10, fake, prior)).rejects.toMatchObject({ reason: 'session-ended' });
});

it.each(['agent', 'sidechain', 'id', 'cwd', 'readlink', 'ticks', 'json', 'io'])(
  'isolates a matching neighbour with a %s fault even before the bound generation', async fault => {
    const { fake, dir } = tree(fault === 'agent' || fault === 'io');
    const path = join(fake.env.HOME, '.claude', 'sessions', '11.json');
    writeFileSync(path, fault === 'json' ? '{' : JSON.stringify({
      pid: 11, procStart: '777', sessionId: fault === 'id' ? '../bad' : 'other-session',
      cwd: fault === 'cwd' ? '/wrong' : '/work', agentId: fault === 'agent' ? 'child' : undefined,
      isSidechain: fault === 'sidechain',
    }));
    if (fault === 'readlink') unlinkSync(join(dir(11), 'cwd'));
    if (fault === 'io') faults.set(join(dir(11), 'environ'), 'EIO');
    const lookup = (prior?: Awaited<ReturnType<typeof findClaudeSession>>) => {
      if (fault === 'ticks') faults.set(join(dir(11), 'stat'), 'last-read');
      return findClaudeSession(10, fake, prior);
    };
    const prior = await lookup();
    expect(prior?.pid).toBe(fake.pid);
    expect(await lookup(prior)).toEqual(prior);
    fake.setSession({ agentId: 'child' });
    await expect(lookup(prior)).rejects.toMatchObject({ reason: 'identity-changed' });
  });

it('treats an unsafe transcript on a second candidate as doubt and still detects loss of the root', async () => {
  const { fake, dir } = tree();
  const prior = await findClaudeSession(10, fake);
  writeFileSync(join(fake.env.HOME, '.claude', 'sessions', '11.json'),
    JSON.stringify({ pid: 11, procStart: '777', sessionId: 'other-session', cwd: '/work' }));
  symlinkSync('unsafe', fake.path.replace(SESSION, 'other-session'));
  expect(await findClaudeSession(10, fake, prior)).toBeNull();
  symlinkSync('unsafe', fake.path);
  await expect(findClaudeSession(10, fake, prior)).rejects.toMatchObject({ reason: 'access-refused' });
  unlinkSync(join(dir(10), 'stat'));
  await expect(findClaudeSession(10, fake, prior)).rejects.toMatchObject({ reason: 'session-ended' });
});

it('does not let an unsafe new neighbour above the bound process close the watch', async () => {
  const { fake } = tree(true);
  const prior = await findClaudeSession(10, fake);
  writeFileSync(join(fake.env.HOME, '.claude', 'sessions', '11.json'),
    JSON.stringify({ pid: 11, procStart: '777', sessionId: 'other-session', cwd: '/work' }));
  symlinkSync('unsafe', fake.path.replace(SESSION, 'other-session'));
  expect(await findClaudeSession(10, fake, prior)).toBeNull();
});

it('distinguishes a stale neighbour record from two matching records and a refused transcript', async () => {
  const { fake } = tree();
  const record = (procStart: string) => writeFileSync(join(fake.env.HOME, '.claude', 'sessions', '11.json'),
    JSON.stringify({ pid: 11, procStart, sessionId: 'other-session', cwd: '/work' }));
  record('776');
  expect((await findClaudeSession(10, fake))?.pid).toBe(fake.pid);
  record('777');
  expect(await findClaudeSession(10, fake)).toBeNull();
  record('776');
  symlinkSync('unsafe', fake.path);
  await expect(findClaudeSession(10, fake)).rejects.toMatchObject({ reason: 'access-refused' });
});
