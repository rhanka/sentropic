import { rmSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import { readRunnerAuthority } from '../../src/workstation/local/h2a/runtime/remote-agent/runner-authority-store.js';
import { readTrunkPongAnchorBootMs, resolveTrunkPongAnchorPath } from '../../src/workstation/local/h2a/runtime/remote-agent/trunk-pong-anchor.js';
import { createRemoteAgentSandbox, FAKE_ENROLMENT } from './fixtures/remote-agent-sandbox.js';
import { epoch, rollingLink } from './fixtures/rolling-link.js';
import { querySite } from './fixtures/query-site.js';

const fail = vi.hoisted(() => ({ destination: '' }));
vi.mock('node:fs', async original => {
  const fs = await original<typeof import('node:fs')>();
  return { ...fs, renameSync(from: string, to: string) {
    if (to === fail.destination) throw new Error('slot write failed');
    fs.renameSync(from, to);
  } };
});
afterEach(() => { fail.destination = ''; vi.unstubAllEnvs(); });

it('refuses auth if the crash guard vanishes before clear and cannot be replaced', () => {
  const { sockets: [socket], box } = querySite();
  socket.hello();
  fail.destination = resolveTrunkPongAnchorPath(box.root);
  rmSync(fail.destination);
  socket.answer('clear');
  expect(socket.sent.map(r => r.t)).toEqual(['link.query']);
  expect(socket.close).toHaveBeenCalledOnce();
});

it.each(['quiet', 'transport loss'])('keeps the worker fenced through an unreadable boot clock (%s)', async mode => {
  const { client, store, advance, open, peer } = await rollingLink();
  const ended = vi.fn();
  client.watchWorkerLifetime(vi.fn(), ended);
  const boot = store.readBootMs;
  store.readBootMs = () => NaN;
  advance(5800);
  if (mode === 'transport loss') peer.onError(new Error('disconnected'));
  advance(50);
  expect(ended).not.toHaveBeenCalled();
  expect(client.getHardExpiryRemainingMs()).toBeNull();
  expect(client.getAuthority()).toBeNull();
  expect(readRunnerAuthority(store).state).toBe('invalid');
  peer.onClose('ws-close-1000');
  advance(1000);
  expect(open).toHaveBeenCalledOnce();
  store.readBootMs = boot;
  advance(1000);
  expect(open).toHaveBeenCalledTimes(2);
  expect(client.getHardExpiryRemainingMs()).toBe(120_000 - 7850);
});

it('checks the original hard ceiling when the clock comes back before redial', async () => {
  const { client, store, advance, open, peer } = await rollingLink({}, 7500);
  const boot = store.readBootMs;
  peer.onClose('ws-close-1000');
  store.readBootMs = () => NaN;
  advance(6500);
  expect(client.getState()).toBe('disconnected');
  store.readBootMs = boot;
  advance(1000);
  expect(client.getState()).toBe('hard-expired');
  expect(open).toHaveBeenCalledOnce();
});

it.each([1, 2])('ends the worker on hard expiry before authority at sequence %i', async s => {
  const { client, advance, open, peer, send } = await rollingLink();
  const ended = vi.fn();
  client.watchWorkerLifetime(vi.fn(), ended);
  peer.onClose('ws-close-1000');
  advance(1000);
  if (s === 2) send('hello', { ...FAKE_ENROLMENT, s: 1, nonce: 'a'.repeat(43), serverTime: epoch, protocolVersions: [1, 2] });
  send('enrol.lifecycle', { s, kind: 'hard-expired' });
  expect(ended).toHaveBeenCalledExactlyOnceWith('hard-expired');
  advance(60_000);
  expect(open).toHaveBeenCalledTimes(2);
  expect(client.getState()).toBe('hard-expired');
});

it('does not count the restart fallback as confirmation of a failed write to a missing slot', async () => {
  const box = createRemoteAgentSandbox();
  vi.stubEnv('XDG_RUNTIME_DIR', box.env.XDG_RUNTIME_DIR);
  const { client, peer, open, advance } = await rollingLink({}, 120_000, box);
  peer.onClose('ws-close-1000');
  fail.destination = resolveTrunkPongAnchorPath(box.root);
  expect(fail.destination.startsWith(box.env.XDG_RUNTIME_DIR + '/')).toBe(true);
  rmSync(fail.destination);
  advance(1000);
  expect(readTrunkPongAnchorBootMs(box.root, 123)).toBe(123);
  expect(open).toHaveBeenCalledOnce();
  expect(client.readLinkStatus()?.reason).toBe('pong-anchor-unavailable');
  fail.destination = '';
  advance(2000);
  expect(open).toHaveBeenCalledTimes(2);
});
