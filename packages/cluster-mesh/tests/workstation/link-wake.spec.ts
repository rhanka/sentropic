import { expect, it, vi } from 'vitest';
import { readRemoteControlKillFlag } from '../../src/workstation/local/h2a/runtime/remote-agent/service.js';
import { readRunnerAuthority } from '../../src/workstation/local/h2a/runtime/remote-agent/runner-authority-store.js';
import { readPublishedQualifiedClock } from '../../src/workstation/local/h2a/runtime/remote-agent/qualified-clock-anchor.js';
import { readRevokedInstancesRegistry } from '../../src/workstation/local/h2a/runtime/remote-agent/trunk-instance.js';
import { readLinkStatusFile } from '../../src/workstation/local/h2a/runtime/remote-agent/trunk-client.js';
import { epoch, rollingLink } from './fixtures/rolling-link.js';
import { day, hour, pairingSite, settle } from './fixtures/pairing-site.js';

it.each(['clock', 'authority', 'agreement'])('releases control immediately when the %s becomes invalid', async cause => {
  const releaseAllLeases = vi.fn(async () => undefined);
  let error = 10;
  const { client, renew, advance, send } = await rollingLink({ terminalConsumer: { onOpen() {}, releaseAllLeases },
    qualifiedClockSources: { bootTimeMs: () => 100_000, utcMs: () => epoch, utcErrorBoundMs: () => error } });
  expect(client.readLinkStatus()?.clockQualified).toBe(true);
  if (cause === 'clock') {
    error = 60_000;
    advance(1000);
    renew(6800);
    await settle();
    expect(client.readLinkStatus()?.clockQualified).toBe(false);
  } else if (cause === 'agreement') send('enrol.lifecycle', { kind: 'hard-expired' });
  else advance(5800);
  expect(releaseAllLeases).toHaveBeenCalledOnce();
  client.stop();
});

it.each(['pong', 'sync'])('honours a close reply after simultaneous %s and authority deadlines', async timeout => {
  const { advance, send, peer, open, client } = await rollingLink();
  advance(3000);
  send('ping', { at: epoch + 3000 });
  if (timeout === 'sync') {
    send('state.begin', { syncGeneration: 2, stateRevision: 2, partCount: 0, grantCount: 0, revocationCount: 0 });
  }
  advance(timeout === 'sync' ? 15_000 : 42_000);
  advance(50);
  expect(client.readLinkStatus()?.reason).toBe(timeout + '-timeout');
  peer.onClose('ws-close-1000');
  advance(1000);
  expect(open).toHaveBeenCalledTimes(2);
});

it.each([0, 8000])('fences on hard expiry at %i ms but still reads the buffered kill', async delay => {
  const { box, advance, client, send, sent, store } = await rollingLink({}, 7500);
  const ended = vi.fn();
  client.watchWorkerLifetime(vi.fn(), ended);
  advance(delay);
  send('enrol.lifecycle', { kind: 'hard-expired' });
  expect(client.getAuthority()).toBeNull();
  expect(readRunnerAuthority(store).state).toBe('invalid');
  advance(40);
  send('ping', { at: epoch });
  advance(20);
  send('kill', { killId: 'queued' });
  expect(readRemoteControlKillFlag(box.root).kill).toBe(true);
  expect(ended).toHaveBeenCalledExactlyOnceWith('killed');
  expect(sent).toEqual(['bye']);
});

it.each([false, true])('drains a queued stop at the exact deadline, unreadable clock = %s', async unreadable => {
  const { advance, send, sent, store, box, client } = await rollingLink();
  advance(5799);
  expect(sent.splice(0)).toEqual(['x-liveness']);
  if (unreadable) store.readBootMs = () => NaN;
  advance(1);
  expect(client.getAuthority()).toBeNull();
  expect(readRunnerAuthority(store).state).toBe('invalid');
  send('kill', { killId: 'queued' });
  expect(readRemoteControlKillFlag(box.root).kill).toBe(true);
  expect(client.getState()).toBe('killed');
  expect(sent).toEqual(['bye']);
});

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
  expect(client.getState()).toBe('disconnected');
  expect(client.getAuthority()).toBeNull();
  await Promise.resolve();
  advance(50);
  expect(client.getState()).toBe('disconnected');
  expect(client.readLinkStatus()?.reason).toBe('pong-timeout');
  expect(sent).toEqual([]);
  advance(3949);
  expect(open).toHaveBeenCalledTimes(1);
});

it.each([1, 100])('finds a stop behind a first frame just %i ms late', async late => {
  const onOpen = vi.fn();
  const { advance, send, renew, box, sent, client, open } = await rollingLink({ terminalConsumer: { onOpen } });
  advance(5800 + late, false);
  renew(7800);
  advance(0);
  send('term.open', { ch: 2, mode: 'observe', sid: 'test', afterSeq: null, receivedSegBytes: 0 });
  send('ping', { at: epoch + 5000 });
  send('kill', { killId: 'stop' });
  advance(60_000);
  expect(readRemoteControlKillFlag(box.root).kill).toBe(true);
  expect(client.getState()).toBe('killed');
  expect(onOpen).not.toHaveBeenCalled();
  expect(sent).toEqual(['bye']);
  expect(open).toHaveBeenCalledTimes(1);
});

it('keeps scanning for stops after broker takeover and then retries admission', async () => {
  const { advance, renew, send, client, open, sent } = await rollingLink();
  advance(8000);
  renew(9800);
  send('err', { code: 'broker-superseded', retryable: false });
  advance(50);
  expect(client.getState()).toBe('disconnected');
  expect(client.readLinkStatus()?.reason).toBe('broker-superseded');
  expect(open).toHaveBeenCalledTimes(1);
  expect(sent).toEqual([]);
  advance(1000);
  expect(open).toHaveBeenCalledTimes(2);
  expect(client.getAuthority()).toBeNull();
  client.stop();
});

it('honours a queued kill behind a broker takeover during the scan', async () => {
  const { advance, send, client, open, box } = await rollingLink();
  advance(8000);
  send('err', { code: 'broker-superseded', retryable: false });
  send('kill', { killId: 'queued' });
  advance(60_000);
  expect(client.getState()).toBe('killed');
  expect(readRemoteControlKillFlag(box.root).kill).toBe(true);
  expect(open).toHaveBeenCalledTimes(1);
});

it('denies expired reads without letting a getter start the scan or remove records', async () => {
  const { advance, store, box, client } = await rollingLink();
  const status = readLinkStatusFile(box.root);
  advance(8000, false);
  expect(client.getAuthority()).toBeNull();
  expect(client.availableOutput(1)).toEqual({ records: 0, bytes: 0 });
  expect(readRunnerAuthority(store).state).toBe('valid'); // Raw record, already past its deadline.
  expect(readPublishedQualifiedClock(box).state).toBe('valid');
  expect(readLinkStatusFile(box.root)).toEqual(status);
  expect(client.getState()).toBe('disconnected');
  expect(client.readLinkStatus()?.state).toBe('disconnected');
  advance(0);
  expect(readRunnerAuthority(store).state).toBe('invalid');
  expect(readPublishedQualifiedClock(box).state).toBe('absent');
  expect(readLinkStatusFile(box.root)).toMatchObject({ state: 'disconnected', reason: 'authority-expired' });
});

it('limits the scan to two seconds even when the peer never goes quiet', async () => {
  const lost = vi.fn();
  const { advance, send, client, sent } = await rollingLink({ terminalConsumer: { onOpen: vi.fn(), onLinkLost: lost } });
  advance(8000);
  for (let i = 0; i < 50; ++i) {
    send('ping', { at: epoch + 7900 });
    advance(40);
    if (i < 49) expect(lost).not.toHaveBeenCalled();
  }
  expect(lost).toHaveBeenCalledTimes(1);
  expect(client.readLinkStatus()?.reason).toBe('authority-expired');
  expect(sent).toEqual([]);
});

it.each(['recovers', 'stays unreadable'])('keeps the scan open for a split stop if boot time %s', async mode => {
  const { store, advance, send, box, sent } = await rollingLink();
  const boot = store.readBootMs;
  store.readBootMs = () => NaN;
  advance(8000, false);
  send('ping', { at: epoch });
  if (mode === 'recovers') store.readBootMs = boot;
  for (let i = 0; i < 20; ++i) {
    advance(40);
    send('ping', { at: epoch });
  }
  send('kill', { killId: 'split' });
  expect(readRemoteControlKillFlag(box.root).kill).toBe(true);
  expect(sent).toEqual(['bye']);
});

it('retains the original scan cap across an unreadable boot clock', async () => {
  const lost = vi.fn();
  const { store, advance, send } = await rollingLink({ terminalConsumer: { onOpen: vi.fn(), onLinkLost: lost } });
  const boot = store.readBootMs;
  store.readBootMs = () => NaN;
  advance(8000, false);
  send('ping', { at: epoch });
  for (let i = 0; i < 50; ++i) {
    if (i === 10) store.readBootMs = boot;
    send('ping', { at: epoch });
    advance(40);
    if (i < 49) expect(lost).not.toHaveBeenCalled();
  }
  expect(lost).toHaveBeenCalledTimes(1);
});

it('does not let a simultaneous clock discontinuity cut off a queued stop', async () => {
  const { advance, client, renew, send, sent, open, box } = await rollingLink();
  advance(8000);
  renew(9800);
  expect(client.resumeRecovery('clock-jump').holdOffMs).toBe(39_000);
  send('kill', { killId: 'stop' });
  advance(60_000);
  expect(readRemoteControlKillFlag(box.root).kill).toBe(true);
  expect(sent).toEqual(['bye']);
  expect(open).toHaveBeenCalledTimes(1);
});

it('keeps scanning if the deadline passes between frame dispatch and renewal validation', async () => {
  const { advance, store, renew, send, sent, box } = await rollingLink();
  advance(5799, false);
  const boot = store.readBootMs;
  store.readBootMs = () => {
    const now = boot();
    store.readBootMs = boot;
    advance(2, false);
    return now;
  };
  renew(7800);
  advance(0);
  send('kill', { killId: 'stop' });
  expect(readRemoteControlKillFlag(box.root).kill).toBe(true);
  expect(sent).toEqual(['bye']);
});

it('checks boot time within one minute when Node timers paused throughout sleep', async () => {
  const link = await pairingSite();
  const socket = link.admit(day);
  const boot = link.store.readBootMs;
  link.store.readBootMs = () => boot() + 12 * hour;
  link.site.clock.advanceMs(12 * hour);
  link.advance(59_999, false);
  socket.receive('pong', { at: link.store.now() });
  await link.tick();
  expect(link.posts()).toHaveLength(1);
  await link.tick(1);
  expect(link.posts()).toHaveLength(2);
  link.client.stop();
});

it('charges the entire reply delay to the next lease and keeps the original absolute expiry', async () => {
  const link = await pairingSite();
  const socket = link.admit(day);
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  link.transport.mockImplementationOnce(link.handle).mockImplementationOnce(async req => {
    const lease = await (await link.handle(req)).json();
    await held;
    return Response.json({ ...lease, hardExpiresAt: new Date(epoch + 91 * day).toISOString() });
  });
  link.advance(12 * hour, false);
  socket.receive('pong', { at: link.store.now() });
  await link.tick();
  link.advance(7500, false);
  release();
  await settle();
  await link.tick();
  const second = link.admit(36 * hour);
  expect(link.client.getHardExpiryRemainingMs()).toBe(90 * day - 12 * hour - 7500);
  link.advance(12 * hour - 7501, false);
  second.receive('pong', { at: link.store.now() });
  await link.tick();
  expect(link.posts()).toHaveLength(2);
  await link.tick(1);
  expect(link.posts()).toHaveLength(3);
  link.client.stop();
});

it('replaces the startup limit during a 30 h site hold even if the HTTPS edge returns only 404', async () => {
  const link = await pairingSite({ noHttps: true });
  const ended = vi.fn();
  const lifetime = vi.fn();
  link.client.watchWorkerLifetime(lifetime, ended);
  expect(lifetime).toHaveBeenCalled();
  expect(link.client.getHardExpiryRemainingMs()).toBe(14 * day);
  for (let i = 0; i < 30; i++) {
    link.sockets[i].receive('err', { code: 'handshake_busy', retryable: true, retryAfterMs: 5000 });
    await link.tick(hour);
  }
  expect(ended).not.toHaveBeenCalled();
  expect(link.sockets).toHaveLength(31);
  link.admit(40 * hour);
  link.client.stop();
});

it('keeps the first hard end across a slow site clock and a later receipt on restart', async () => {
  const link = await pairingSite();
  const socket = link.admit(day);
  link.transport.mockImplementationOnce(link.handle).mockImplementationOnce(async req => {
    const lease = await (await link.handle(req)).json();
    return Response.json({ ...lease, hardExpiresAt: new Date(epoch + 91 * day).toISOString() });
  });
  link.site.clock.advanceMs(-5000);
  link.advance(12 * hour + 5000, false);
  socket.receive('pong', { at: link.store.now() });
  await link.tick();
  expect(link.posts()).toHaveLength(2);
  expect(link.client.getHardExpiryRemainingMs()).toBe(90 * day - 12 * hour - 5000);
  link.client.stop();
  const restarted = link.start();
  await link.tick();
  expect(restarted.getHardExpiryRemainingMs()).toBe(90 * day - 12 * hour);
  restarted.stop();
});
