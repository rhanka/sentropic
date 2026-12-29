/** Folders whose sessions stay on the workstation (design B, B6). */
import { spawn } from 'node:child_process';
import { chmodSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import * as localTty from '../../src/workstation/consent/tty-posix.js';
import { resolveExclusionsDir } from '../../src/workstation/local/h2a/runtime/remote-agent/exclusions.js';
import { acquireRunnerLock } from '../../src/workstation/local/h2a/runtime/remote-agent/runner-lock.js';
import { runRemoteControlVerbAsync } from '../../src/workstation/local/h2a/runtime/remote-agent/service.js';
import { KEPT_FOLDERS_FILENAME } from '../../src/workstation/local/h2a/runtime/remote-agent/share-all.js';
import { readShareAllowlist } from '../../src/workstation/local/h2a/runtime/remote-agent/share-allowlist.js';
import { nativeCatalogueSid as sid } from '../../src/workstation/local/h2a/runtime/remote-agent/wire-ids.js';
import { createRemoteAgentSandbox } from './fixtures/remote-agent-sandbox.js';

const cleanups: (() => void)[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const clean of cleanups.splice(0).reverse()) clean(); });

function setup() {
  const box = createRemoteAgentSandbox();
  cleanups.push(() => box.dispose());
  for (const folder of ['orchard/deep', 'orchard-2', 'work']) mkdirSync(join(box.base, folder), { recursive: true });
  symlinkSync(join(box.base, 'orchard'), join(box.base, 'link'));
  const dir = resolveExclusionsDir(box);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, KEPT_FOLDERS_FILENAME);
  expect(acquireRunnerLock(box).ok).toBe(true);
  const state = { shown: [] as string[], during: () => {} };
  vi.spyOn(localTty, 'openPosixControllingTty').mockImplementation(() => ({
    flushTypeAhead() {}, write(text) { state.shown.push(text); },
    readLine: async () => { state.during(); return /exactly: (\w+)\n> $/.exec(state.shown.at(-1)!)![1]!; } }));
  const rows: { id: string; pid?: number }[] = [];
  /** A terminal whose first process works in `folder`, and a tool below it in `below`. */
  const open = async (id: string, folder: string, below = '.') => {
    const child = spawn('sh', ['-c', '(cd "$1" && echo ready && exec sleep 60) & wait', 'sh', below],
      { cwd: join(box.base, folder), detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
    cleanups.push(() => { try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* Already gone. */ } });
    await new Promise(resolve => { child.stdout.once('data', resolve); });
    rows.push({ id, pid: child.pid });
  };
  const on = (more = {}) => runRemoteControlVerbAsync('on', { root: box.root, configDir: box.configDir, env: box.env, all: true,
    confirm: 'on', isInteractive: true, readNativeInventory: async () => ({ complete: true, sessions: rows.map(item => ({ ...item,
      generation: 'g', incarnation: 'i', status: 'running' as const, socketPath: '/nowhere', startedAt: 10, cliHost: 'codex' as const })) }), ...more });
  const keep = (text: string | Uint8Array) => writeFileSync(file, text, { mode: 0o600 });
  const shared = () => { const read = readShareAllowlist(box); return read.ok ? read.file.entries.map(entry => entry.sid).sort() : read.reason; };
  return { box, file, state, rows, open, on, keep, shared };
}

it('leaves out the sessions of a kept folder, below it, through a link and under a launcher', async () => {
  const { box, state, rows, open, on, keep, shared } = setup();
  await open('top', 'orchard');
  await open('deep', 'orchard/deep');
  await open('launcher', 'work', '../orchard/deep');
  await open('near', 'orchard-2');
  await open('work', 'work');
  rows.push({ id: 'lost' });
  keep(`\n${join(box.base, 'link')}/\n`);
  const left = 'Left out: top (kept on this workstation), deep (kept on this workstation), launcher (kept on this workstation), ' +
    'lost (its folder cannot be read)';
  expect(await on({ confirm: undefined })).toMatchObject({ ok: true, message: expect.stringContaining(left) });
  expect(await on()).toMatchObject({ ok: true, message: `Shared 2 sessions.\n${left}` });
  expect(state.shown[0]).toContain(left);
  expect(shared()).toEqual([sid('near'), sid('work')].sort());
  expect(await on({ all: undefined, session: sid('deep') })).toMatchObject({ ok: true });
  expect(shared()).toContain(sid('deep'));
  expect(await on()).toMatchObject({ message: expect.stringContaining('deep (kept on this workstation, but already shared)') });
});

it.each<[string, (s: ReturnType<typeof setup>) => void, RegExp]>([
  ['readable by others', s => { s.keep(join(s.box.base, 'work')); chmodSync(s.file, 0o644); }, /private file \(mode 0600\)/],
  ['a link', s => { symlinkSync('/dev/null', s.file); }, /cannot be read/],
  ['a folder', s => { mkdirSync(s.file, { mode: 0o700 }); }, /private file/],
  ['not text', s => { s.keep(Uint8Array.of(0x2f, 0xff)); }, /cannot be read/],
  ['a short path', s => { s.keep(`${s.box.base}\nwork\n`); }, /on line 2/],
  ['a missing folder', s => { s.keep(join(s.box.base, 'orchid')); }, /on line 1/],
  ['a path of a file', s => { s.keep(s.file); }, /on line 1/],
])('shares nothing when the list of kept folders is %s', async (_label, damage, why) => {
  const all = setup();
  await all.open('work', 'work');
  damage(all);
  const refusal = { ok: false, all: true, reason: 'kept-folders-unavailable',
    message: expect.stringMatching(new RegExp(`^Nothing was shared\\. The list of folders kept.*${why.source}`)) };
  for (const confirm of ['on', undefined]) expect(await all.on({ confirm })).toMatchObject(refusal);
  expect(all.state.shown).toEqual([]);
  rmSync(all.file, { recursive: true, force: true });
  all.state.during = () => damage(all);
  expect(await all.on()).toMatchObject(refusal);
  expect(all.shared()).toEqual([]);
});

it('leaves out a folder kept during the question', async () => {
  const { box, state, open, on, keep, shared } = setup();
  await open('top', 'orchard');
  await open('work', 'work');
  state.during = () => keep(join(box.base, 'orchard'));
  expect(await on()).toMatchObject({ message: 'Shared 1 session.\nSkipped, changed while you were reading: top' });
  expect(shared()).toEqual([sid('work')]);
});
