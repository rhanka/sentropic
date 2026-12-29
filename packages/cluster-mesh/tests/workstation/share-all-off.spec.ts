/** `h2a remote off --all` (share-all SPEC §4). */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import * as localTty from '../../src/workstation/consent/tty-posix.js';
import { makeLockRec } from '../../src/workstation/local/h2a/runtime/local-files/succession-lock.js';
import { acquireRunnerLock, resolveRunnerLockPath } from '../../src/workstation/local/h2a/runtime/remote-agent/runner-lock.js';
import { runRemoteControlVerb, runRemoteControlVerbAsync } from '../../src/workstation/local/h2a/runtime/remote-agent/service.js';
import { readRemoteControlServingState } from '../../src/workstation/local/h2a/runtime/remote-agent/serving-state.js';
import {
  clearShareOptIn, resolveShareAllowlistFilePath, setShareOptIn, shareStoreStamp,
} from '../../src/workstation/local/h2a/runtime/remote-agent/share-allowlist.js';
import { createShareRevocationController, resolveShareRevocationSignalPath } from '../../src/workstation/local/h2a/runtime/remote-agent/share-revocation.js';
import { nativeCatalogueSid as sid } from '../../src/workstation/local/h2a/runtime/remote-agent/wire-ids.js';
import { createRemoteAgentSandbox } from './fixtures/remote-agent-sandbox.js';

const cleanups: (() => void)[] = [];
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); for (const clean of cleanups.splice(0).reverse()) clean(); });

function setup(agent: 'none' | 'silent' | 'answering', shares = ['a', 'b', 'c']) {
  const box = createRemoteAgentSandbox();
  cleanups.push(() => box.dispose());
  const lock = agent === 'none' ? undefined : acquireRunnerLock(box);
  if (lock) expect(lock.ok).toBe(true);
  const closed: string[] = [];
  if (agent === 'answering') {
    const controller = createShareRevocationController({ root: box.root, getServedSids: () => [sid('a'), sid('b')], getTermChannels: () => [1],
      onLeaseRelease() {}, onTermChannelClose() {}, onCatalogueRemove() {}, onTermClosed: id => { closed.push(id); } });
    controller.start();
    cleanups.push(() => controller.stop());
  }
  expect(clearShareOptIn(sid('stopped'), box).ok).toBe(true);
  for (const id of shares) expect(setShareOptIn({ ...box, sid: sid(id), hostGeneration: 'g', incarnation: 'i' }).ok).toBe(true);
  const off = (more = {}) => runRemoteControlVerbAsync('off', { root: box.root, configDir: box.configDir, env: box.env,
    isInteractive: false, all: true, ...more });
  const list = () => JSON.parse(readFileSync(resolveShareAllowlistFilePath(box), 'utf8')) as unknown;
  return { box, closed, off, list, stopAgent: () => { if (lock?.ok) lock.handle.release(); } };
}

it('stops every session, asks nothing, and waits for the agent that closes them', async () => {
  const { box, closed, off, list } = setup('answering');
  const ask = vi.spyOn(localTty, 'openPosixControllingTty');
  expect(await off()).toMatchObject({ ok: true, verb: 'off', all: true, acked: true, enforcement: 'committed',
    stoppedAll: true, stoppedCount: 3, message: 'Stopped sharing 3 sessions.' });
  expect(ask).not.toHaveBeenCalled();
  expect(closed).toEqual([sid('a'), sid('b')]);
  expect(list()).toEqual({ version: 4, entries: [], withdrawnSids: [sid('stopped')] });
  expect(readRemoteControlServingState(box.root).serving).toBe(true);
});

it('blocks Remote when a running agent does not answer', async () => {
  const { box, off, list } = setup('silent', ['a']);
  expect(await off({ ackTimeoutMs: 30 })).toMatchObject({ ok: true, all: true, acked: false, enforcement: 'committed-cleanup-unconfirmed',
    message: 'Stopped sharing 1 session.\nThe agent did not confirm. Remote is blocked until you run h2a remote down, then h2a remote up --confirm up.' });
  expect(list()).toMatchObject({ entries: [] });
  expect(readRemoteControlServingState(box.root).serving).toBe(false);
});

it('waits for nobody and blocks nothing when no agent runs, and still ends an open question', async () => {
  const { box, off, list } = setup('none', []);
  const before = shareStoreStamp(box);
  expect(await off()).toMatchObject({ ok: true, all: true, enforcement: 'committed', message: 'No session was shared.' });
  expect(shareStoreStamp(box)).not.toBe(before);
  expect(list()).toMatchObject({ withdrawnSids: [sid('stopped')] });
  expect(readRemoteControlServingState(box.root).serving).toBe(true);
});

it('blocks nothing when the agent ends before it answers', async () => {
  const { box, off, stopAgent } = setup('silent', ['a']);
  const stopping = off({ ackTimeoutMs: 200 });
  stopAgent();
  expect(await stopping).toMatchObject({ ok: true, all: true, acked: false, enforcement: 'committed', message: 'Stopped sharing 1 session.' });
  expect(readRemoteControlServingState(box.root).serving).toBe(true);
});

it.each([{}, { all: undefined, session: sid('a') }])('waits ten seconds for an older agent, which stops every session (%j)', async target => {
  const { box, off, list } = setup('none');
  writeFileSync(resolveRunnerLockPath(box), JSON.stringify({ pid: process.pid, hostname: hostname(),
    startedAt: '2026-12-26T08:12:00.000Z', token: 'a'.repeat(32), provenance: makeLockRec('a'.repeat(32)) }), { mode: 0o600 });
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  const settled = vi.fn();
  const stopping = off(target).then(result => { settled(); return result; });
  await vi.advanceTimersByTimeAsync(9_900);
  expect(settled).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(200);
  expect(settled).toHaveBeenCalled();
  const result = await stopping;
  expect(result).toMatchObject({ ok: true, stoppedAll: true, stoppedCount: 3,
    enforcement: 'committed-cleanup-unconfirmed', message: expect.stringContaining('older version') });
  expect(result.ok && result.message?.includes('cannot stop one alone')).toBe(target.session !== undefined);
  expect(list()).toEqual({ version: 1, entries: [] });
});

it('refuses a session name, the synchronous verb and an unreadable list', async () => {
  const { box, off } = setup('none');
  expect(await off({ session: sid('a') })).toMatchObject({ ok: false, all: true, reason: 'invalid-session' });
  for (const verb of ['on', 'off']) for (const more of [{}, { env: {} }, { isInteractive: false }, { session: sid('a') }]) {
    expect(runRemoteControlVerb(verb, { ...box, all: true, ...more })).toMatchObject({ ok: false, all: true,
      reason: 'session' in more ? 'invalid-session' : 'async-required' });
  }
  expect(existsSync(resolveShareRevocationSignalPath(box))).toBe(false);
  writeFileSync(resolveShareAllowlistFilePath(box), '{');
  expect(await off()).toMatchObject({ ok: false, all: true, reason: 'share-allowlist-unavailable' });
  expect(readRemoteControlServingState(box.root).serving).toBe(false);
});
