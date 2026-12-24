import { copyFileSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { findClaudeSession } from '../../../src/workstation/conversation/claude-session.js';
import { fakeClaude, SESSION } from './fixtures.js';

// Inject procfs races at individual paths, including on hosts running tests as root.
const faults = vi.hoisted(() => new Map<string, string>());
vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return { ...fs,
    async readFile(path: string, encoding: BufferEncoding) {
      const code = faults.get(path);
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
