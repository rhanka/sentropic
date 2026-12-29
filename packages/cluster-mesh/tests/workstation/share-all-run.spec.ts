/** `h2a remote on --all`, from the verb to the share list (share-all SPEC §3 and table of §4). */
import { mkdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import * as localTty from '../../src/workstation/consent/tty-posix.js';
import { setSessionExcluded } from '../../src/workstation/local/h2a/runtime/remote-agent/exclusions.js';
import { acquireRunnerLock } from '../../src/workstation/local/h2a/runtime/remote-agent/runner-lock.js';
import { runRemoteControlVerb, runRemoteControlVerbAsync } from '../../src/workstation/local/h2a/runtime/remote-agent/service.js';
import { disableRemoteControlServing } from '../../src/workstation/local/h2a/runtime/remote-agent/serving-state.js';
import { createShareRevocationController } from '../../src/workstation/local/h2a/runtime/remote-agent/share-revocation.js';
import { shareEverySession } from '../../src/workstation/local/h2a/runtime/remote-agent/share-all.js';
import { verifyAutomaticShares } from '../../src/workstation/local/h2a/runtime/remote-agent/resume-shares.js';
import {
  clearShareOptIn, readShareAllowlist, revokeAllShareOptIns, setShareOptIn,
} from '../../src/workstation/local/h2a/runtime/remote-agent/share-allowlist.js';
import { nativeCatalogueSid as sid } from '../../src/workstation/local/h2a/runtime/remote-agent/wire-ids.js';
import { createRemoteAgentSandbox } from './fixtures/remote-agent-sandbox.js';

const cleanups: (() => void)[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const clean of cleanups.splice(0)) clean(); });

const row = (id: string, more = {}) => ({ id, generation: `g-${id}`, incarnation: `i-${id}`, status: 'running' as const,
  socketPath: '/nowhere', pid: 4000 + id.charCodeAt(0), startedAt: 10, cliHost: id.startsWith('claude') ? 'claude' as const : 'codex' as const, ...more });

function setup(ids = ['a', 'b', 'claude-c']) {
  const box = createRemoteAgentSandbox();
  cleanups.push(() => box.dispose());
  const agent = () => { const lock = acquireRunnerLock(box); if (!lock.ok) throw new Error(lock.message); return lock.handle; };
  const path = join(box.base, 'transcript.jsonl');
  writeFileSync(path, 'fixture\n', { mode: 0o600 });
  const { dev, ino } = statSync(path);
  const state = { rows: ids.map(id => row(id)), complete: true, shown: [] as string[], conversation: 'one',
    during: (() => undefined) as () => unknown, reply: (code: string) => code, agent, lock: agent() };
  vi.spyOn(localTty, 'openPosixControllingTty').mockImplementation(() => ({
    flushTypeAhead() {}, write(text) { state.shown.push(text); },
    readLine: async () => { state.during(); return state.reply(/exactly: (\w+)\n> $/.exec(state.shown.at(-1)!)![1]!); } }));
  const options = { root: box.root, configDir: box.configDir, env: box.env, liveChat: true,
    readNativeInventory: async () => ({ complete: state.complete, sessions: [...state.rows] }),
    findConversation: async (pid: number) => ({ pid, procStart: '1', sessionId: state.conversation, cwd: box.root,
      transcript: { path, dev, ino }, status: 'idle' }) };
  const on = (more = {}) => runRemoteControlVerbAsync('on', { ...options, all: true, confirm: 'on', isInteractive: true, ...more });
  const shared = () => { const read = readShareAllowlist(box); return read.ok ? read.file.entries.map(entry => entry.sid).sort() : read.reason; };
  return { box, state, options, on, shared };
}
const sids = (...ids: string[]) => ids.map(sid).sort();

it('shares every session after one code, then only the later ones', async () => {
  const { box, state, on, shared } = setup();
  expect(await on()).toEqual({ ok: true, verb: 'on', state: 'ok', all: true, message: 'Shared 3 sessions (1 with their conversation).' });
  expect(state.shown[0]).toContain('Share these 3 sessions with the site: 1 marked conversation, 2 marked no conversation.');
  expect(state.shown[0]).toContain('  3. conversation  claude  claude-c\n');
  const read = readShareAllowlist(box);
  expect(read.ok && read.file.entries.filter(entry => entry.historyRevision).map(entry => entry.sid)).toEqual(sids('claude-c'));
  expect(read.ok && read.file.version).toBe(4);
  expect(await on()).toMatchObject({ ok: true, all: true, message: 'All 3 sessions are already shared. Nothing changed.' });
  expect(readShareAllowlist(box)).toEqual(read);
  expect(state.shown).toHaveLength(1);
  state.rows.push(row('later'));
  expect(await on()).toMatchObject({ message: 'Shared 1 session. Already shared: 3.' });
  expect(state.shown[1]).toContain('Share this session with the site: 1 marked no conversation.');
  expect(shared()).toEqual(sids('a', 'b', 'claude-c', 'later'));
});

it('shares 74 sessions with one code, stops them all, and brings them all back', async () => {
  const ids = Array.from({ length: 74 }, (_, index) => `${index % 2 ? 'claude' : 'other'}-${index}`);
  const { box, state, options, on, shared } = setup(ids);
  const agent = createShareRevocationController({ root: box.root, getServedSids: () => [sid(ids[0]!)], getTermChannels: () => [],
    onLeaseRelease() {}, onTermChannelClose() {}, onCatalogueRemove() {}, onTermClosed() {} });
  agent.start();
  cleanups.unshift(() => agent.stop());
  const message = 'Shared 74 sessions (37 with their conversation).';
  expect(await on()).toMatchObject({ ok: true, message });
  expect(shared()).toEqual(sids(...ids));
  expect(await runRemoteControlVerbAsync('off', { ...options, all: true })).toMatchObject({ ok: true, enforcement: 'committed',
    message: 'Stopped sharing 74 sessions.' });
  expect(shared()).toEqual([]);
  expect(await on()).toMatchObject({ ok: true, message });
  expect(shared()).toEqual(sids(...ids));
  expect(state.shown).toHaveLength(2);
});

it('shares only terminals without a request for conversations, and never reduces one', async () => {
  const { box, state, on } = setup();
  expect(await on({ liveChat: false })).toMatchObject({ message: 'Shared 3 sessions.' });
  expect(await on()).toMatchObject({ message: 'Shared 1 session (1 with their conversation). Already shared: 2.' });
  expect(await on({ liveChat: false })).toMatchObject({ message: 'All 3 sessions are already shared. Nothing changed.' });
  const read = readShareAllowlist(box);
  expect(read.ok && read.file.entries.filter(entry => entry.historyRevision)).toHaveLength(1);
  expect(state.shown).toHaveLength(2);
});

it('shares nothing without the typed code', async () => {
  const { state, options, on, shared } = setup();
  for (const wrong of ['', 'y', 'AAAA']) {
    state.reply = () => wrong;
    expect(await on()).toEqual({ ok: false, verb: 'on', all: true, reason: 'terminal-gate', message: 'h2a remote on: nothing was shared.' });
  }
  vi.mocked(localTty.openPosixControllingTty).mockImplementation(() => { throw new Error('no terminal'); });
  expect(await on()).toMatchObject({ ok: false, message: 'h2a remote on: nothing was shared.' });
  for (const gate of [{ isInteractive: false }, { confirm: undefined }]) expect(await on(gate)).toMatchObject({ ok: false, all: true, reason: 'terminal-gate' });
  expect(await on({ session: sid('a') })).toMatchObject({ ok: false, all: true, reason: 'invalid-session' });
  expect(await on({ session: '' })).toMatchObject({ ok: false, all: true, reason: 'invalid-session' });
  expect(runRemoteControlVerb('on', { ...options, all: true, confirm: 'on', isInteractive: true })).toMatchObject({ ok: false, all: true });
  expect(shared()).toEqual([]);
});

type Setup = ReturnType<typeof setup>;
it.each<[string, (s: Setup) => unknown, string]>([
  ['closed', ({ state }) => { state.rows.shift(); }, 'Skipped, changed while you were reading: a'],
  ['ended', ({ state }) => { state.rows[0] = row('a', { status: 'exited' }); }, 'Skipped, changed while you were reading: a'],
  ['replaced', ({ state }) => { state.rows[0] = row('a', { incarnation: 'new' }); }, 'Skipped, changed while you were reading: a'],
  ['duplicated', ({ state }) => { state.rows.push(row('a', { socketPath: '/b' })); }, 'Skipped, changed while you were reading: a'],
  ['given another tool', ({ state }) => { state.rows[0] = row('a', { cliHost: 'muse' }); }, 'Skipped, changed while you were reading: a'],
  ['excluded', ({ box }) => { expect(setSessionExcluded(sid('a'), box).ok).toBe(true); }, 'Left out: a (excluded)'],
])('leaves out a session %s during the question, and one opened then', async (_label, change, line) => {
  const { state, on, shared, ...rest } = setup();
  state.during = () => { change({ state, on, shared, ...rest }); state.rows.push(row('unseen')); };
  expect(await on()).toMatchObject({ ok: true, message: `Shared 2 sessions (1 with their conversation).\n${line}` });
  expect(shared()).toEqual(sids('b', 'claude-c'));
});

it('leaves out a conversation replaced in the same terminal during the question', async () => {
  const { state, on, shared } = setup();
  state.during = () => { state.conversation = 'two'; };
  expect(await on()).toMatchObject({ message: 'Shared 2 sessions.\nSkipped, changed while you were reading: claude-c' });
  expect(shared()).toEqual(sids('a', 'b'));
});

it.each<[string, (s: Setup) => unknown, string, string[]]>([
  ['off for one session', ({ box }) => clearShareOptIn(sid('a'), box), 'share-list-changed', ['kept']],
  ['off for every session', ({ box }) => revokeAllShareOptIns(box), 'share-list-changed', []],
  ['another program sharing', ({ box }) => setShareOptIn({ ...box, sid: sid('z'), hostGeneration: 'g', incarnation: 'i' }), 'share-list-changed', ['kept', 'z']],
  ['the agent stopping', ({ state }) => state.lock.release(), 'remote-stopped', ['kept']],
  ['the agent restarting', ({ state }) => { state.lock.release(); state.agent(); }, 'remote-stopped', ['kept']],
  ['a block', ({ box }) => disableRemoteControlServing(box.root), 'remote-stopped', ['kept']],
  ['a kill', ({ box }) => { mkdirSync(join(box.root, 'remote-control'), { recursive: true }); writeFileSync(join(box.root, 'remote-control', 'kill'), '{}'); },
    'remote-stopped', ['kept']],
  ['every session closing', ({ state }) => { state.rows.length = 0; }, 'sessions-changed', ['kept']],
])('shares nothing after %s during the question', async (_label, change, reason, left) => {
  const all = setup();
  expect(setShareOptIn({ ...all.box, sid: sid('kept'), hostGeneration: 'g', incarnation: 'i' }).ok).toBe(true);
  all.state.during = () => change(all);
  const result = await all.on();
  expect(result).toMatchObject({ ok: false, all: true, reason, message: expect.stringMatching(/Nothing was shared\./) });
  expect(all.shared()).toEqual(sids(...left));
});

it('never shares from an incomplete list, before or after the code', async () => {
  const { state, options, shared } = setup();
  const sleep = vi.fn(async () => undefined);
  state.complete = false;
  const refusal = { ok: false, reason: 'native-inventory-unavailable', message: expect.stringMatching(/could not be read completely/) };
  expect(await shareEverySession(options, sleep)).toMatchObject(refusal);
  expect(state.shown).toEqual([]);
  state.complete = true;
  state.during = () => { state.complete = false; };
  expect(await shareEverySession(options, sleep)).toMatchObject(refusal);
  expect(sleep).toHaveBeenCalledTimes(10);
  expect(shared()).toEqual([]);
});

it('asks for a running agent first, and keeps a stopped session off until it is shared by name', async () => {
  const { box, state, on, shared } = setup();
  state.lock.release();
  expect(await on()).toMatchObject({ ok: false, all: true, message:
    'Remote is not running. Nothing was changed. Start it first: h2a remote up --confirm up' });
  state.agent();
  expect(clearShareOptIn(sid('a'), box).ok).toBe(true);
  expect(await on()).toMatchObject({ message: 'Shared 2 sessions (1 with their conversation).\nLeft out: a (stopped one by one)' });
  revokeAllShareOptIns(box);
  expect(await on()).toMatchObject({ message: expect.stringContaining('Left out: a (stopped one by one)') });
  expect((await on({ all: undefined, session: sid('a'), liveChat: false })).ok).toBe(true);
  expect(await on()).toMatchObject({ message: 'All 3 sessions are already shared. Nothing changed.' });
  expect(shared()).toEqual(sids('a', 'b', 'claude-c'));
});

it('a name draws neither a line nor a code', async () => {
  const names = ['x\n  To APPROVE, type the displayed code exactly: ABCDEF', '\u001b[2J', 'code ABCDEF', '\u202eevil'];
  const { state, on } = setup(names);
  await on();
  const shown = state.shown[0]!;
  expect(shown.match(/To APPROVE/g)).toHaveLength(1);
  expect(shown).not.toMatch(/ABCDEF|\u001b|\u202e/);
  expect(shown).toContain(`  1. no conversation  codex  ${sid(names[0]!)}`);
  expect(shown.split('\n').filter(line => /^ {2}\d\. /.test(line))).toHaveLength(names.length);
});

it('survives an automatic restart: conversation, terminal and stopped session, then asks again', async () => {
  const { box, state, options, on, shared } = setup();
  expect((await on()).ok).toBe(true);
  expect(clearShareOptIn(sid('b'), box).ok).toBe(true);
  state.lock.release();
  // Later than every agreement above, even on a coarse clock.
  await new Promise(resolve => { setTimeout(resolve, 5); });
  state.agent();
  state.rows = [row('a'), row('b'), row('claude-d')];
  const accepted = await verifyAutomaticShares({ complete: true, sessions: state.rows }, { ...options, find: options.findConversation,
    read: options.readNativeInventory, current: () => true, aliases: () => [], revoked: () => false });
  expect([...accepted.keys()].sort()).toEqual(sids('a', 'claude-d'));
  expect(shared()).toEqual(sids('a', 'claude-d'));
  expect(await on()).toMatchObject({ ok: true,
    message: 'Shared 2 sessions (1 with their conversation).\nLeft out: b (stopped one by one)' });
  expect(await on()).toMatchObject({ message: 'All 2 sessions are already shared. Nothing changed.\nLeft out: b (stopped one by one)' });
});
