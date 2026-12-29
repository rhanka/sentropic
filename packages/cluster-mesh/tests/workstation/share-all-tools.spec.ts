/** `h2a remote on --all` with every tool: proof, reasons and preview (design B, B2 and B3). */
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Adapter, Binding, Cli, Item, Probe } from '../../src/workstation/conversation/adapters/contract.js';
import * as localTty from '../../src/workstation/consent/tty-posix.js';
import { acquireRunnerLock, resolveRunnerLockPath } from '../../src/workstation/local/h2a/runtime/remote-agent/runner-lock.js';
import { runRemoteControlVerbAsync } from '../../src/workstation/local/h2a/runtime/remote-agent/service.js';
import { disableRemoteControlServing } from '../../src/workstation/local/h2a/runtime/remote-agent/serving-state.js';
import { clearShareOptIn, readShareAllowlist } from '../../src/workstation/local/h2a/runtime/remote-agent/share-allowlist.js';
import { createRemoteAgentSandbox } from './fixtures/remote-agent-sandbox.js';
import { captureProof, findCapture } from '../../src/workstation/local/h2a/runtime/remote-agent/conversation-consent.js';
import { nativeCatalogueSid as sid } from '../../src/workstation/local/h2a/runtime/remote-agent/wire-ids.js';

type Fake = { tools: Cli[]; conversation?: string; state?: Exclude<Probe['state'], 'bound'>; page?: () => Item[] };
/** What the live process of each session shows, by session. */
const live = vi.hoisted(() => new Map<string, unknown>()) as Map<string, Fake>;
vi.mock('../../src/workstation/conversation/adapters/registry.js', async importOriginal => ({
  ...await importOriginal<object>(),
  createRegistry: () => async (cli: Cli): Promise<Adapter> => ({ cli,
    async probe(root, _prior, signal) {
      const fake = live.get(root.sid);
      if (!fake?.tools.includes(cli)) return { state: 'absent' };
      if (fake.state === 'ended') await new Promise((_, reject) => { signal.addEventListener('abort', () => reject(signal.reason)); });
      if (fake.state) return { state: fake.state };
      const binding: Binding = { root, cli, pid: root.pid, start: root.start, cwd: '/fixture', version: '1', sourceKey: 'log',
        nativeId: fake.conversation ?? 'one' };
      return { state: 'bound', binding };
    },
    async open({ root }) {
      const items = live.get(root.sid)?.page?.() ?? [];
      return { snapshot: async () => ({ items, cursor: '', partial: false }), close: async () => {} } as never;
    } }),
}));
const cleanups: (() => void)[] = [];
afterEach(() => { live.clear(); vi.restoreAllMocks(); for (const clean of cleanups.splice(0)) clean(); });

const gap: Item = { kind: 'gap', key: 'gap', turn: 'gap' };
const text: Item = { kind: 'text', key: 'text', turn: 'turn', text: 'hello' };
const row = (id: string, cliHost?: Cli) => ({ id, generation: `g-${id}`, incarnation: `i-${id}`, status: 'running' as const,
  socketPath: '/nowhere', pid: process.pid, startedAt: 10, ...(cliHost && { cliHost }) });

function setup(rows: ReturnType<typeof row>[]) {
  const box = createRemoteAgentSandbox();
  cleanups.push(() => box.dispose());
  const start = () => { const lock = acquireRunnerLock(box); if (!lock.ok) throw new Error(lock.message); return lock.handle; };
  const state = { rows, shown: [] as string[], during: () => {}, lock: start(), start };
  vi.spyOn(localTty, 'openPosixControllingTty').mockImplementation(() => ({
    flushTypeAhead() {}, write(shown) { state.shown.push(shown); },
    readLine: async () => { state.during(); return /exactly: (\w+)\n> $/.exec(state.shown.at(-1)!)![1]!; } }));
  const on = (more = {}) => runRemoteControlVerbAsync('on', { root: box.root, configDir: box.configDir, env: box.env, liveChat: true,
    all: true, confirm: 'on', isInteractive: true, findConversation: async () => null,
    readNativeInventory: async () => ({ complete: true, sessions: [...state.rows] }), ...more });
  const entries = () => { const read = readShareAllowlist(box); if (!read.ok) throw new Error(read.message); return read.file.entries; };
  return { box, state, on, entries };
}
const four = ['codex', 'vibe', 'muse', 'agy'] as const;
const fourOpen = () => { for (const tool of four) live.set(sid(tool), { tools: [tool], page: () => [text] }); return setup(four.map(tool => row(tool, tool))); };

it('shares four tools with their conversation, and asks nothing the second time', async () => {
  const { state, on, entries } = fourOpen();
  expect(await on()).toMatchObject({ ok: true, message: 'Shared 4 sessions (4 with their conversation).' });
  expect(state.shown[0]).toContain('For tools other than Claude, permission requests are handled at the workstation.');
  expect(state.shown[0]).not.toMatch(/terminal/i);
  const saved = entries();
  for (const tool of four) {
    const entry = saved.find(item => item.sid === sid(tool))!;
    expect(entry.captureConsent).toEqual({ tool, proof: await captureProof(tool, sid(tool), row(tool, tool), entry.shareRevision) });
  }
  expect(await on()).toMatchObject({ ok: true, message: 'All 4 sessions are already shared. Nothing changed.' });
  expect(entries()).toEqual(saved);
  live.get(sid('muse'))!.conversation = 'two';
  expect(await on()).toMatchObject({ ok: true, message: 'Shared 1 session (1 with their conversation). Already shared: 3.' });
  state.lock.release();
  await new Promise(resolve => { setTimeout(resolve, 5); });
  state.start();
  expect(await on()).toMatchObject({ message: 'Shared 4 sessions (4 with their conversation).' });
  expect(await on()).toMatchObject({ message: 'All 4 sessions are already shared. Nothing changed.' });
  expect(state.shown).toHaveLength(3);
});

it.each(four)('leaves out a %s conversation that changed during the question', async tool => {
  const { state, on, entries } = fourOpen();
  state.during = () => { live.get(sid(tool))!.conversation = 'two'; };
  expect(await on()).toMatchObject({ message: `Shared 3 sessions (3 with their conversation).\nSkipped, changed while you were reading: ${tool}` });
  expect(entries().map(entry => entry.sid)).not.toContain(sid(tool));
});

it('takes an unknown tool from the one finder that answers, and says why another session has no conversation', async () => {
  live.set(sid('one'), { tools: ['vibe'], page: () => [text] });
  live.set(sid('two'), { tools: ['vibe', 'codex'], page: () => [text] });
  live.set(sid('large'), { tools: ['agy'], page: () => [gap] });
  live.set(sid('old'), { tools: ['codex'], state: 'unsupported' });
  const { state, on, entries } = setup([row('one'), row('two'), row('none'), row('large'), row('old', 'codex')]);
  expect(await on()).toMatchObject({ message: 'Shared 5 sessions (1 with their conversation).' });
  expect(state.shown[0]!.split('\n').filter(line => /^ {2}\d\. /.test(line))).toEqual(['  1. conversation  vibe  one',
    '  2. no conversation  unknown  two: several conversations', '  3. no conversation  unknown  none: cannot be verified',
    '  4. no conversation  agy  large: too large or in an unknown form', '  5. no conversation  codex  old: other version']);
  expect(entries().filter(entry => entry.captureConsent)).toHaveLength(1);
  expect(await on({ liveChat: false })).toMatchObject({ message: 'All 5 sessions are already shared. Nothing changed.' });
});

it.each(['current', 'older', 'blocked', 'no'])('previews the list and changes nothing under %s agent', async agent => {
  live.set(sid('one'), { tools: ['codex'], page: () => [text] });
  live.set(sid('big'), { tools: ['vibe'], page: () => [gap] });
  const { box, state, on } = setup([row('one', 'codex'), row('two', 'codex'), row('big', 'vibe'), row('new'), row('off', 'codex')]);
  expect(clearShareOptIn(sid('off'), box).ok).toBe(true);
  expect((await on({ liveChat: false })).ok).toBe(true);
  if (agent === 'no') state.lock.release();
  if (agent === 'blocked') disableRemoteControlServing(box.root);
  if (agent === 'older') {
    const path = resolveRunnerLockPath(box);
    const { reads: _, ...owner } = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    writeFileSync(path, JSON.stringify(owner));
  }
  const files = () => readdirSync(box.base, { recursive: true, withFileTypes: true }).map(file => join(file.parentPath, file.name)).sort()
    .map(path => { const { ino, mtimeMs, ctimeMs, size } = statSync(path); return [path, ino, mtimeMs, ctimeMs, size]; });
  const before = files();
  const open = agent === 'current' || agent === 'blocked';
  for (const more of [{ liveChat: true }, { liveChat: false }]) {
    expect(await on({ confirm: undefined, isInteractive: false, ...more })).toEqual({ ok: true, verb: 'on', state: 'ok', all: true, message: [
      'Preview. Nothing was changed.', 'codex: 1 conversation readable, 1 not readable', '  two: no open file',
      'unknown: 0 conversations readable, 1 not readable', '  new: cannot be verified',
      'vibe: 0 conversations readable, 1 not readable', '  big: too large or in an unknown form',
      ...open ? ['Already shared, unchanged: 3'] : [], 'Left out: off (stopped one by one)',
      'To share them, at this workstation: h2a remote on --all --confirm on --live-chat'].join('\n') });
  }
  expect(files()).toEqual(before);
  expect(state.shown).toHaveLength(1);
});

it('refuses a preview of one session, or with Remote turned off', async () => {
  const { on } = setup([row('one', 'codex')]);
  expect(await on({ confirm: undefined, session: sid('one') })).toMatchObject({ ok: false, all: true, reason: 'invalid-session' });
  expect(await on({ confirm: undefined, env: { H2A_REMOTE_CONTROL: '0' } })).toMatchObject({ ok: false, all: true, reason: 'remote-control-disabled' });
});

describe('why a conversation is not readable', () => {
  const find = (fake: Fake, tool: Exclude<Cli, 'claude'> = 'codex') => { live.set(sid('s'), fake); return findCapture(tool, sid('s'), row('s'), 'revision'); };

  it.each([
    ['codex', 'unsupported', 'other version'], ['codex', 'absent', 'no open file'], ['vibe', 'ambiguous', 'several conversations'],
    ['codex', 'refused', 'cannot be verified'], ['codex', 'changed', 'busy'], ['muse', 'unsupported', 'other version'],
    ['muse', 'absent', 'no open file'], ['agy', 'unsupported', 'other version'], ['agy', 'absent', 'no open file'], ['opencode', 'unsupported', 'no proof from its launcher'],
  ] as const)('says it for %s when the finder answers %s', async (tool, state, missing) => {
    expect(await find({ tools: [tool], state }, tool)).toEqual({ missing });
  });

  it('calls a finder that does not answer in time busy', async () => {
    expect(await find({ tools: ['codex'], state: 'ended' })).toEqual({ missing: 'busy' });
  });

  it('reads the first page once more before it calls it too large', async () => {
    const unreadable = async (page: () => Item[]) => {
      const found = await find({ tools: ['codex'], page });
      return 'proof' in found ? found.unreadable() : found.missing;
    };
    const page = vi.fn(() => [gap]);
    expect(await unreadable(page)).toBe('too large or in an unknown form');
    expect(page).toHaveBeenCalledTimes(2);
    page.mockReturnValueOnce([gap]).mockReturnValueOnce([gap, text]);
    expect(await unreadable(page)).toBeUndefined();
    expect(await unreadable(() => [])).toBeUndefined();
  });
});
