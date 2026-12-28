import { copyFileSync, mkdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { findClaudeSession } from '../../../src/workstation/conversation/claude-session.js';
import * as transcriptFile from '../../../src/workstation/conversation/transcript-file.js';
import { fakeClaude, SESSION } from './fixtures.js';
import { rewriteStatus, rewrites, statusPath } from './status-rewrite.js';

it.each([...rewrites, 'shorter row'] as const)('rereads a rewritten status row after %s', async kind => {
  const claude = fakeClaude([]);
  claude.setSession({ name: 'previous longer status row' });
  const prior = await findClaudeSession(claude.pid, claude);
  const reads = rewriteStatus(claude, kind);
  expect(await findClaudeSession(claude.pid, claude, prior)).toMatchObject({ status: 'busy', sessionId: SESSION });
  expect(reads.mock.calls.filter(([file]) => file.path === statusPath(claude))).toHaveLength(2);
});

it.each(['', '{'])('returns the previous lookup result after bounded retries of %j', async contents => {
  const claude = fakeClaude([]);
  const task = join(claude.proc, String(claude.pid), 'task', String(claude.pid));
  mkdirSync(task, { recursive: true });
  writeFileSync(join(task, 'children'), '');
  const prior = await findClaudeSession(claude.pid, claude);
  const path = statusPath(claude);
  writeFileSync(path, contents);
  const reads = vi.spyOn(transcriptFile, 'withFile');
  try {
    const start = performance.now();
    await expect(findClaudeSession(claude.pid, claude, prior)).resolves.toBeNull();
    expect(performance.now() - start).toBeLessThan(100);
    const attempts = reads.mock.calls.filter(([file]) => file.path === path).length;
    expect(attempts).toBeGreaterThan(1);
    expect(attempts).toBeLessThanOrEqual(3);
    reads.mockClear();
    unlinkSync(path);
    await expect(findClaudeSession(claude.pid, claude, prior)).resolves.toBeNull();
    expect(reads).not.toHaveBeenCalled();
  } finally {
    reads.mockRestore();
  }
});

// Inject procfs races at individual paths, including on hosts running tests as root.
const faults = vi.hoisted(() => new Map<string, string>());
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
  };
});
afterEach(() => faults.clear());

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
