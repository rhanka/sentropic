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

it('leaves out a folder kept during the question', async () => {
  const { box, state, open, on, keep, shared } = setup();
  await open('top', 'orchard');
  await open('work', 'work');
  state.during = () => keep(join(box.base, 'orchard'));
  expect(await on()).toMatchObject({ message: 'Shared 1 session.\nSkipped, changed while you were reading: top' });
  expect(shared()).toEqual([sid('work')]);
});
