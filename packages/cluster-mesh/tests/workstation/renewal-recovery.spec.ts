import { expect, it, vi } from 'vitest';
import { deleteDefaultKey } from '../../src/workstation/enrolment-client/keyring.js';
import { renewalTime, renewPairing } from '../../src/workstation/enrolment-client/renewal.js';
import { PairingRenewal } from '../../src/workstation/link/pairing-renewal.js';
import { day, hour, pairingSite, settle } from './fixtures/pairing-site.js';
import { epoch } from './fixtures/rolling-link.js';

it('keeps the original hold-off when the site does not offer a link query', async () => {
  const link = await pairingSite({ legacy: true });
  const old = link.admit(day);
  link.advance(12 * hour, false);
  old.receive('ping', { at: epoch + 12 * hour });
  old.receive('pong', { at: epoch + 12 * hour });
  await link.tick();
  expect(link.posts()).toHaveLength(2);
  expect(old.sent.at(-1)?.t).toBe('bye');
  expect(link.client.getAuthority()).toBeNull();
  await link.tick(46_999);
  expect(link.sockets).toHaveLength(1);
  await link.tick(1);
  expect(link.sockets).toHaveLength(2);
  link.admit(day + 12 * hour);
  link.client.stop();
});

it('reuses the schedule across a worker restart and dials first after 13 days off', async () => {
  const link = await pairingSite();
  link.admit(day);
  link.client.stop();
  const next = link.start();
  await link.tick();
  expect(link.sockets).toHaveLength(2);
  expect(link.posts()).toHaveLength(1);
  next.stop();
  link.advance(13 * day, false);
  const returning = link.start();
  expect(link.sockets).toHaveLength(3);
  link.sockets[2].receive('err', { code: 'identity-mismatch', retryable: false });
  await link.tick();
  expect(link.posts()).toHaveLength(2);
  expect(link.sockets).toHaveLength(4);
  link.sockets.at(-1)!.admit(true, 14 * day);
  expect(returning.getState()).toBe('ready');
  returning.stop();
});

it('jitters between 45 and 55 percent and does not refresh a final lease', async () => {
  const link = await pairingSite();
  const record = (await link.lease())!;
  const lease = { ...record, serverTime: record.lastRefreshedAt };
  expect([0, 0.5, 1].map(r => renewalTime(lease, r) - epoch)).toEqual([45, 50, 55].map(p => p * day / 100));
  expect(renewalTime({ ...lease, hardExpiresAt: lease.linkAuthExpiresAt }, 0)).toBe(epoch + day);
  link.client.stop();
});

it('stops if the key is removed while the link is running', async () => {
  const link = await pairingSite();
  const socket = link.admit(day);
  deleteDefaultKey(link.box);
  link.advance(12 * hour, false);
  socket.receive('pong', { at: epoch + 12 * hour });
  await link.tick();
  expect(link.posts()).toHaveLength(1);
  expect(link.client.readLinkStatus()?.reason).toBe('node-key-unavailable');
  expect(link.client.getAuthority()).toBeNull();
});

it('aborts in-flight HTTPS at shutdown without another signature, timer or dial', async () => {
  const link = await pairingSite();
  const socket = link.admit(day);
  const aborted = vi.fn();
  link.transport.mockImplementationOnce(request => new Promise((_, reject) => {
    request.signal.addEventListener('abort', () => { aborted(); reject(new Error('cancelled')); });
  }));
  link.advance(12 * hour, false);
  socket.receive('pong', { at: epoch + 12 * hour });
  await link.tick();
  link.client.stop();
  await settle();
  await link.tick(day);
  expect(aborted).toHaveBeenCalledOnce();
  expect(link.posts()).toHaveLength(1);
  expect(link.sockets).toHaveLength(1);
});

it.each(['ws://site/trunk/v1', 'wss://someone@site/trunk/v1', 'wss://site/trunk/v1?route=wrong'])(
  'never posts to a non-profile endpoint %s', async endpoint => {
    const link = await pairingSite();
    link.client.stop();
    const result = await renewPairing({
      directory: link.box.configDir, binding: { ...link.binding, endpoint },
      privateKeyPem: link.node.privateKeyPem, random: Math.random, signal: new AbortController().signal,
      now: Date.now, enabled: () => true, fetchImpl: link.fetchImpl,
    });
    expect(result.kind).toBe('stop');
    expect(link.requests).toHaveLength(2);
  });

it('stops retrying network errors at the end of the rolling window', async () => {
  const link = await pairingSite();
  link.admit(day).peer.onClose('ws-close-1000');
  link.transport.mockRejectedValue(new Error('offline'));
  await link.tick(2 * day);
  const attempts = link.requests.length;
  await link.tick(12 * day);
  expect(link.client.readLinkStatus()?.reason).toBe('enrolment-refresh-expired');
  await link.tick(12 * day);
  expect(link.requests).toHaveLength(attempts);
  expect(link.sockets).toHaveLength(1);
});

it('does not present a deployment timebox as a request for new pairing', async () => {
  const link = await pairingSite();
  const socket = link.admit(hour);
  socket.receive('enrol.lifecycle', { kind: 'hard-expired', hardExpiresAt: new Date(epoch + hour).toISOString() });
  await link.tick(50);
  expect(link.client.readLinkStatus()?.reason).toBe('v1-timebox-expired');
  link.client.stop('hard-expired');
  expect(link.client.readLinkStatus()?.reason).toBe('v1-timebox-expired');
});

it('bounds a cold start even if the site never supplies a clock or deadline', async () => {
  let boot = 1000;
  let fire!: () => void;
  const refused = vi.fn();
  const renew = vi.fn(async () => ({ kind: 'retry' as const }));
  const scheduler = new PairingRenewal({
    clock: { setTimeout(fn) { fire = fn; return fn; }, clearTimeout() {} },
    boot: () => boot, random: () => 0.5, renew, renewed: vi.fn(), refused,
  });
  expect(scheduler.beforeDial(boot)).toBe(true);
  await settle();
  boot += 14 * day;
  fire();
  await settle();
  expect(renew).toHaveBeenCalledOnce();
  expect(refused).toHaveBeenCalledWith('refresh-unavailable');
});

it('admits the trunk immediately without an HTTPS route and redials while HTTPS is backing off', async () => {
  const link = await pairingSite({ noHttps: true });
  const old = link.admit(day);
  expect(link.posts()).toHaveLength(0);
  old.peer.onClose('ws-close-1000');
  await link.tick();
  expect(link.sockets).toHaveLength(2);
  link.admit(day);
  link.client.stop();
});

it('dials on a still valid lease even after hours of HTTPS errors', async () => {
  const link = await pairingSite();
  const old = link.admit(day);
  link.transport.mockImplementation(async () => new Response('offline', { status: 502 }));
  link.advance(12 * hour, false);
  old.receive('pong', { at: link.store.now() });
  await link.tick();
  link.advance(hour, false);
  old.peer.onClose('ws-close-1000');
  await link.tick();
  expect(link.sockets).toHaveLength(2);
  link.admit(day);
  link.client.stop();
});

it('recovers a site-only expiry once, then backs off if the new admission also fails', async () => {
  const link = await pairingSite();
  link.admit(day).peer.onClose('ws-close-1000');
  link.site.clock.advanceMs(30 * hour); // VM boot clock did not advance
  await link.tick();
  const err = { code: 'identity-mismatch', retryable: false };
  const socket = link.sockets[1];
  socket.hello({ serverTime: epoch + 30 * hour });
  socket.answer('clear');
  socket.receive('err', err);
  await link.tick();
  expect(link.posts()).toHaveLength(2);
  expect(link.sockets).toHaveLength(3);
  link.sockets[2].receive('err', err);
  await link.tick(999);
  expect(link.sockets).toHaveLength(3);
  expect(link.posts()).toHaveLength(2);
  await link.tick(1);
  expect(link.sockets).toHaveLength(4);
  link.client.stop();
});

it.each([14, 30])('keeps a never-admitted worker and renews during %i h of handshake_busy', async hours => {
  const link = await pairingSite();
  const ended = vi.fn();
  const deadline = vi.fn();
  link.client.watchWorkerLifetime(deadline, ended);
  const busy = () => link.sockets.at(-1)!.receive('err', { code: 'handshake_busy', retryable: true, retryAfterMs: 5000 });
  busy();
  await link.tick(4999);
  expect(link.sockets).toHaveLength(1);
  await link.tick(1);
  expect(link.sockets).toHaveLength(2);
  let elapsed = 5000;
  for (const until of [12, 24, hours].filter(h => h <= hours)) {
    busy();
    await link.tick(until * hour - elapsed);
    elapsed = until * hour;
    expect(link.client.getAuthority()).toBeNull();
    expect(ended).not.toHaveBeenCalled();
  }
  expect(deadline).toHaveBeenCalled();
  expect(link.client.getHardExpiryRemainingMs()).toBe(90 * day - elapsed);
  expect(link.posts()).toHaveLength(1 + Math.floor(hours / 12));
  busy();
  const count = link.sockets.length;
  await link.tick(5000);
  expect(link.sockets).toHaveLength(count + 1);
  link.admit(Math.floor(hours / 12) * 12 * hour + day);
  link.client.stop();
});

it('keeps the worker when opening the first transport throws synchronously', async () => {
  const link = await pairingSite({ failFirstDial: true });
  expect(link.client.getState()).toBe('disconnected');
  await link.tick(1000);
  expect(link.sockets).toHaveLength(1);
  link.admit(day);
  link.client.stop();
});

it('does not sign after sleep through the offline window while disconnected mid-challenge', async () => {
  const link = await pairingSite();
  link.admit(day).peer.onClose('ws-close-1000');
  link.transport.mockImplementationOnce(async request => {
    const reply = await link.handle(request);
    link.advance(14 * day, false);
    return reply;
  });
  await link.tick(2 * day);
  await link.tick(1000);
  expect(link.posts()).toHaveLength(1);
  expect(link.client.readLinkStatus()?.reason).toBe('enrolment-refresh-expired');
  link.client.stop();
});

it('counts a renewal completed during the refused auth as the one recovery proof', async () => {
  const link = await pairingSite();
  link.client.stop();
  link.advance(13 * day, false);
  const restarted = link.start();
  const socket = link.sockets[1];
  socket.hello();
  socket.answer('clear');
  await link.tick();
  expect(link.posts()).toHaveLength(2);
  socket.receive('err', { code: 'identity-mismatch', retryable: false });
  await link.tick();
  expect(link.sockets).toHaveLength(3);
  expect(link.posts()).toHaveLength(2);
  restarted.stop();
});
