import { expect, it, vi } from 'vitest';
import { readRemoteControlKillFlag } from '../../src/workstation/local/h2a/runtime/remote-agent/service.js';
import { readRunnerAuthority } from '../../src/workstation/local/h2a/runtime/remote-agent/runner-authority-store.js';
import { readPublishedQualifiedClock } from '../../src/workstation/local/h2a/runtime/remote-agent/qualified-clock-anchor.js';
import { readRevokedInstancesRegistry } from '../../src/workstation/local/h2a/runtime/remote-agent/trunk-instance.js';
import { epoch, rollingLink } from './fixtures/rolling-link.js';

for (const timersFirst of [true, false]) {
  it.each(['kill', 'revoked'])('applies %s before effects on wake (timers first = ' + timersFirst + ')', async (order) => {
    const revoked = vi.fn();
    const { client, box, store, advance, send, renew, sent, open } = await rollingLink({ onEnrolmentRevoked: revoked });
    expect(readRunnerAuthority(store).state).toBe('valid');
    advance(8000, timersFirst);
    renew(7800);
    renew(9800);
    await Promise.resolve();
    send('ping', { at: epoch + 6000 });
    send(order);
    renew(11800);
    advance(60);
    advance(60_000);
    expect(client.getState()).toBe(order === 'kill' ? 'killed' : 'revoked');
    expect(readRemoteControlKillFlag(box.root).kill).toBe(order === 'kill');
    expect(revoked).toHaveBeenCalledTimes(order === 'kill' ? 0 : 1);
    expect(sent).toEqual(order === 'kill' ? ['bye'] : []);
    expect(readRunnerAuthority(store).state).toBe('invalid');
    expect(readPublishedQualifiedClock(box).state).toBe('absent');
    expect(open).toHaveBeenCalledTimes(1);
  });
}

it('records an instance revocation durably even behind an overdue renewal', async () => {
  const { box, advance, send, renew } = await rollingLink();
  advance(8000);
  renew(9800);
  const instanceId = 'i-' + '1'.repeat(32);
  send('instance.revoked', { instanceId, stateRevision: 4, revokedBy: 'user', revokedAt: new Date(epoch).toISOString() });
  const entries = Object.values(readRevokedInstancesRegistry(box.root).entries);
  expect(entries).toEqual([{ stateRevision: 4, revoked: [instanceId] }]);
});

it.each([16_000, 46_000])('applies a queued stop before competing timeouts after %i ms', async freeze => {
  const { advance, send, renew, box, sent, client, open } = await rollingLink();
  if (freeze < 45_000) {
    send('state.begin', { syncGeneration: 2, stateRevision: 2, partCount: 0, grantCount: 0, revocationCount: 0 });
  }
  advance(freeze);
  renew(freeze + 2000);
  send('kill', { killId: 'stop' });
  advance(60_000);
  expect(readRemoteControlKillFlag(box.root).kill).toBe(true);
  expect(client.getState()).toBe('killed');
  expect(open).toHaveBeenCalledTimes(1);
  expect(sent).toEqual(['bye']);
});

it('a timed out pong still cuts after checking for stops and retains the hold-off', async () => {
  const { advance, send, renew, client, open, sent } = await rollingLink();
  advance(2000);
  send('ping', { at: epoch + 2000 });
  sent.length = 0;
  advance(43_000);
  renew(47000);
  expect(client.getState()).toBe('ready');
  expect(client.getAuthority()).toBeNull();
  await Promise.resolve();
  advance(50);
  expect(client.getState()).toBe('disconnected');
  expect(client.readLinkStatus()?.reason).toBe('pong-timeout');
  expect(sent).toEqual([]);
  advance(3949);
  expect(open).toHaveBeenCalledTimes(1);
});
