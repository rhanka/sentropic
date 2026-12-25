import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { deleteNodeKey, generateNodeKey } from '../../src/workstation/enrolment-client/node-key.js';
import { REMOTE_CONTROL_ENV } from '../../src/workstation/consent/env.js';
import { readRemoteControlKillFlag, setRemoteControlKillFlag } from '../../src/workstation/local/h2a/runtime/remote-agent/service.js';
import { disableRemoteControlServing, readRemoteControlServingState } from '../../src/workstation/local/h2a/runtime/remote-agent/serving-state.js';
import { readRemoteControlStatus, remoteControlStatusLine } from '../../src/workstation/local/h2a/runtime/remote-agent/status.js';
import { day, hour, pairingSite, settle } from './fixtures/pairing-site.js';
import { epoch } from './fixtures/rolling-link.js';

it.each([
  [{ offline: 14 * day }, 'enrolment-refresh-expired', 'window'],
  [{ offline: 90 * day }, 'enrolment-hard-expired', 'expired'],
] as const)('closes the first dial on confirmed expiry, explains the stop after cleanup and never loops (%s)', async (opts, reason, advice) => {
  const link = await pairingSite(opts);
  expect(link.sockets).toHaveLength(1);
  expect(link.sockets[0].close).toHaveBeenCalledOnce();
  expect(link.client.readLinkStatus()?.reason).toBe(reason);
  expect(link.posts()).toHaveLength(1);
  await link.tick(91 * day);
  expect(link.requests).toHaveLength(2);
  link.client.beginStop();
  link.client.stop(link.client.getState());
  expect(remoteControlStatusLine(readRemoteControlStatus(link.box))).toContain(advice);
});

it('honours a revocation made while disconnected and never opens another socket', async () => {
  const link = await pairingSite();
  link.admit(day).peer.onClose('ws-close-1000');
  await link.sharedStore.store.revokeEnrolmentRecord(link.binding.enrolmentRef, {
    revokedAt: link.site.clock.nowIso(), revokedBy: 'user', reason: 'revoked',
  });
  await link.tick(2 * day);
  await link.tick(30 * day);
  expect(link.client.readLinkStatus()).toMatchObject({ state: 'revoked', reason: 'enrolment-revoked' });
  expect(link.posts()).toHaveLength(2);
  expect(link.sockets).toHaveLength(1);
});

it.each(['local kill', 'off', 'disable', 'kill', 'revoked', 'down'])(
  'keeps %s effective even if the site committed before the reply arrived', async stop => {
    const link = await pairingSite();
    const socket = link.admit(day);
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    link.transport.mockImplementationOnce(link.handle).mockImplementationOnce(async request => {
      const reply = await link.handle(request);
      await pending;
      return reply;
    });
    link.advance(12 * hour, false);
    socket.receive('pong', { at: epoch + 12 * hour });
    await link.tick();
    expect(link.posts()).toHaveLength(2);
    expect((await link.lease())?.lastRefreshedAt).toBe(link.site.clock.nowIso());
    if (stop === 'local kill') setRemoteControlKillFlag(link.box.root);
    else if (stop === 'off') disableRemoteControlServing(link.box.root);
    else if (stop === 'disable') link.box.env[REMOTE_CONTROL_ENV] = '0';
    else if (stop === 'down') link.client.stop();
    else socket.receive(stop, stop === 'kill' ? { killId: 'stop' } : { reason: 'revoked' });
    release();
    await settle();
    await link.tick(2 * day);
    expect(link.sockets).toHaveLength(1);
    expect(link.requests).toHaveLength(4);
    expect(link.client.getAuthority()).toBeNull();
    if (stop.includes('kill')) expect(readRemoteControlKillFlag(link.box.root).kill).toBe(true);
    if (stop === 'off') expect(readRemoteControlServingState(link.box.root).serving).toBe(false);
  });

it('does not sign a challenge after a local stop or restart the link', async () => {
  const link = await pairingSite();
  const socket = link.admit(day);
  link.transport.mockImplementationOnce(async request => {
    const response = await link.handle(request);
    link.client.beginStop();
    return response;
  });
  link.advance(12 * hour, false);
  socket.receive('pong', { at: epoch + 12 * hour });
  await link.tick();
  link.client.stop();
  await link.tick(day);
  expect(link.requests).toHaveLength(3);
  expect(link.posts()).toHaveLength(1);
  expect(link.sockets).toHaveLength(1);
});

it('keeps the earlier site cutoff and treats explicit hard expiry as final', async () => {
  const link = await pairingSite();
  const socket = link.admit(hour);
  expect(link.client.getHardExpiryRemainingMs()).toBe(hour);
  socket.receive('enrol.lifecycle', { kind: 'hard-expired' });
  await link.tick(50);
  await link.tick(day);
  expect(link.client.getState()).toBe('hard-expired');
  expect(link.posts()).toHaveLength(1);
  expect(link.sockets).toHaveLength(1);
});

it.each([
  ['err', { code: 'enrolment-revoked', retryable: false }, 'revoked'],
  ['err', { code: 'enrolment-refresh-expired', retryable: false }, 'auth-refused'],
  ['enrol.lifecycle', { kind: 'step-up-required' }, 'auth-refused'],
] as const)('heeds a live site refusal %s %j before timers can refresh it', async (type, fields, state) => {
  const link = await pairingSite();
  const socket = link.admit(day);
  socket.receive(type, fields);
  await link.tick(2 * day);
  expect(link.client.getState()).toBe(state);
  expect(link.client.getAuthority()).toBeNull();
  expect(link.sockets).toHaveLength(1);
  expect(link.posts()).toHaveLength(1);
});

it('scans a wake batch for a queued kill before any renewal proof', async () => {
  const link = await pairingSite();
  const socket = link.admit(day);
  link.advance(3 * day);
  await settle();
  socket.receive('kill', { killId: 'queued' });
  await link.tick(day);
  expect(link.requests).toHaveLength(2);
  expect(readRemoteControlKillFlag(link.box.root).kill).toBe(true);
  expect(link.sockets).toHaveLength(1);
});

it.each(['killed', 'public-key-revoked'])('loses only the open connection on err %s', async code => {
  for (const active of [false, true]) {
    const link = await pairingSite();
    const ended = vi.fn();
    link.client.watchWorkerLifetime(vi.fn(), ended);
    const socket = link.sockets[0];
    socket.admit(active, day);
    socket.receive('err', { code, retryable: false });
    expect(socket.close).toHaveBeenCalledOnce();
    expect(link.client.getState()).toBe('disconnected');
    expect(link.client.getAuthority()).toBeNull();
    expect(readRemoteControlKillFlag(link.box.root).kill).toBe(false);
    await link.tick();
    expect(link.sockets).toHaveLength(2);
    link.admit(day);
    expect(ended).not.toHaveBeenCalled();
    link.client.stop();
  }
});

it('obtains a new direct challenge after sleep during legacy authentication', async () => {
  const link = await pairingSite({ legacy: true });
  link.sockets[0].hello({ linkQuery: undefined });
  link.sockets[0].receive('err', { code: 'challenge-expired', retryable: false });
  await link.tick(1000);
  expect(link.sockets).toHaveLength(2);
  const next = link.admit(day);
  expect(next.sent[0].signature).not.toBe(link.sockets[0].sent[0].signature);
  link.client.stop();
});

it.each(['replaced', 'unreadable'])('never signs after the key becomes %s between challenge and proof', async change => {
  const link = await pairingSite();
  const socket = link.admit(day);
  const file = join(link.box.configDir, 'remote', 'keyring', link.node.keyId + '.json');
  const original = readFileSync(file);
  link.transport.mockImplementationOnce(async req => {
    const response = await link.handle(req);
    if (change === 'replaced') {
      deleteNodeKey(link.box);
      expect(generateNodeKey(link.box).state).toBe('present');
    } else writeFileSync(file, 'unreadable');
    return response;
  });
  link.advance(12 * hour, false);
  socket.receive('pong', { at: link.store.now() });
  await link.tick();
  expect(link.posts()).toHaveLength(1);
  if (change === 'replaced') {
    expect(link.client.getAuthority()).toBeNull();
    expect(link.client.readLinkStatus()?.reason).toBe('node-key-unavailable');
  } else {
    writeFileSync(file, original);
    await link.tick(2000);
    expect(link.posts()).toHaveLength(2);
    expect(link.sockets).toHaveLength(2);
  }
  link.client.stop();
});
