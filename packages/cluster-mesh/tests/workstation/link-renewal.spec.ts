import { expect, it, vi } from 'vitest';
import { ENROLMENT_WIRE_ROUTES as routes, parseRefreshRequest } from '../../src/node-enrolment/wire.js';
import { day, hour, pairingSite, settle } from './fixtures/pairing-site.js';
import { epoch } from './fixtures/rolling-link.js';

it('keeps one pairing through 90 days of fresh v1 admissions and stops exactly at the hard end', async () => {
  const link = await pairingSite();
  const ended = vi.fn();
  link.client.watchWorkerLifetime(vi.fn(), ended);
  const hard = epoch + 90 * day;
  for (let elapsed = 0; elapsed < 90 * day; elapsed += 12 * hour) {
    const cutoff = Math.min(elapsed + day, 90 * day);
    const socket = link.admit(cutoff);
    expect(link.client.getHardExpiryRemainingMs()).toBe(hard - epoch - elapsed);
    expect(ended).not.toHaveBeenCalled();
    expect((await link.lease())?.linkAuthExpiresAt).toBe(new Date(epoch + cutoff).toISOString());
    if (cutoff === 90 * day) {
      // A last grant reaching the absolute end needs no more refreshes.
      await link.tick(day);
      await link.tick(50);
      break;
    }
    const count = link.posts().length;
    link.advance(12 * hour - 1, false);
    socket.receive('pong', { at: epoch + elapsed + 12 * hour - 1 });
    await link.tick();
    expect(link.posts()).toHaveLength(count);
    await link.tick(1);
    expect(link.posts()).toHaveLength(count + 1);
    expect(socket.close).toHaveBeenCalledOnce();
    expect(link.client.getAuthority()).toBeNull();
  }
  expect(ended).toHaveBeenCalledExactlyOnceWith('hard-expired');
  expect(link.posts()).toHaveLength(179);
  expect((await link.lease())?.hardExpiresAt).toBe(new Date(hard).toISOString());
  await link.tick(day);
  expect(link.posts()).toHaveLength(179);
}, 30_000);

it.each([-40, 40])('uses the site clock when local time differs by %i days', async skew => {
  const link = await pairingSite({ skew: skew * day, offline: 14 * day - 1 });
  expect(link.requests.map(req => new URL(req.url).pathname)).toEqual([routes.refreshChallenge, routes.refresh]);
  for (const req of link.requests) {
    expect(req.url.startsWith('https://remote.sent-tech.ca/')).toBe(true);
    expect(req.redirect).toBe('error');
    for (const name of ['cookie', 'origin', 'authorization']) expect(req.headers.has(name)).toBe(false);
  }
  const signed = parseRefreshRequest(await link.posts()[0].json());
  expect(signed).toMatchObject(link.binding);
  expect((await link.lease())?.lastRefreshedAt).toBe(new Date(epoch).toISOString());
  link.admit(day);
  link.client.stop();
});

it('wakes beyond the socket end, after a cut and a restart of the site, with a fresh proof before redial', async () => {
  const link = await pairingSite();
  const old = link.admit(day);
  await link.restartSite();
  link.transport.mockRejectedValueOnce(new Error('private network detail'));
  await link.tick(3 * day);
  await link.tick(50);
  await link.tick(); // the queued dial can now start the renewal
  expect(link.sockets).toHaveLength(1);
  expect(link.client.getAuthority()).toBeNull();
  expect(old.close).toHaveBeenCalledOnce();
  expect(JSON.stringify(link.client.readLinkStatus())).not.toContain('private network detail');
  await link.tick(60_000);
  expect(link.posts()).toHaveLength(2);
  expect(link.sockets).toHaveLength(2);
  link.admit(4 * day + 60_000);
  link.client.stop();
});

it('uses a configured two-hour lease and leaves a trunk already good until the hard end open', async () => {
  const link = await pairingSite({ interval: 2 });
  const socket = link.admit(90 * day);
  link.advance(hour, false);
  socket.receive('pong', { at: epoch + hour });
  await link.tick();
  expect(link.posts()).toHaveLength(2);
  expect(link.client.getState()).toBe('ready');
  expect(socket.close).not.toHaveBeenCalled();
  expect(link.client.getLinkGeneration()).toBe(1);
  link.client.stop();
  await settle();
});

it.each(['peer', 'local', 'cutoff'])('keeps an open channel across renewal until %s close', async mode => {
  const onClose = vi.fn();
  const onConversationWatch = vi.fn();
  const link = await pairingSite({ terminalConsumer: { onOpen() {}, onClose, onConversationWatch } });
  const old = link.admit(day);
  for (const ch of [2, 3]) {
    old.receive('term.open', { ch, mode: 'observe', sid: 'demo', afterSeq: null, receivedSegBytes: 0 });
  }
  link.advance(12 * hour, false);
  old.receive('pong', { at: link.store.now() });
  await link.tick();
  expect(link.posts()).toHaveLength(2);
  expect(onClose).not.toHaveBeenCalled();
  old.receive('x-sx-watch', { ch: 3, sid: 'demo' });
  expect(onConversationWatch).toHaveBeenCalledOnce();
  old.receive('term.close', { ch: 2, sid: 'demo' });
  await link.tick();
  expect(old.close).not.toHaveBeenCalled();
  if (mode === 'peer') old.receive('term.close', { ch: 3, sid: 'demo' });
  if (mode === 'local') link.client.closeChannel(3);
  if (mode === 'cutoff') {
    link.advance(12 * hour - 50_001, false);
    old.receive('pong', { at: link.store.now() });
    await link.tick();
    expect(old.close).not.toHaveBeenCalled();
    await link.tick(1);
  }
  await link.tick();
  expect(old.sent.at(-1)?.t).toBe('bye');
  expect(old.close).toHaveBeenCalledOnce();
  expect(link.sockets).toHaveLength(2);
  link.admit(day + 12 * hour);
  link.client.stop();
});

it('replaces the deployment end at the next ready and crosses the old cutoff unattended', async () => {
  const link = await pairingSite();
  const old = link.admit(20 * hour);
  expect(link.client.getHardExpiryRemainingMs()).toBe(20 * hour);
  link.advance(12 * hour, false);
  old.receive('pong', { at: link.store.now() });
  await link.tick();
  expect(old.close).not.toHaveBeenCalled();
  await link.restartSite();
  old.peer.onClose('ws-close-1000');
  await link.tick();
  const updated = link.admit(36 * hour);
  expect(link.client.getHardExpiryRemainingMs()).toBe(90 * day - 12 * hour);
  link.advance(9 * hour, false);
  updated.receive('pong', { at: link.store.now() });
  await link.tick();
  expect(link.client.getAuthority()).not.toBeNull();
  link.advance(3 * hour, false);
  updated.receive('pong', { at: link.store.now() });
  await link.tick();
  expect(updated.close).toHaveBeenCalledOnce();
  link.client.stop();
});

it.each(['old', 'new'])('does not pin the worker to the %s lease when auth crosses the proof', async order => {
  const link = await pairingSite();
  const first = link.admit(day);
  link.advance(12 * hour - 1, false);
  first.peer.onClose('ws-close-1000');
  await link.tick();
  const crossed = link.sockets[1];
  crossed.hello();
  crossed.answer('clear');
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  link.transport.mockImplementationOnce(link.handle).mockImplementationOnce(async req => {
    const reply = await link.handle(req);
    await held;
    return reply;
  });
  await link.tick(1);
  expect((await link.lease())?.linkAuthExpiresAt).toBe(new Date(epoch + 36 * hour).toISOString());
  if (order === 'new') crossed.ready(true, 36 * hour, day);
  release();
  await settle();
  if (order === 'old') crossed.ready(true, day, 12 * hour);
  expect(link.client.getState()).toBe('ready');
  expect(link.client.getHardExpiryRemainingMs()).toBe(90 * day - 12 * hour);
  if (order === 'new') expect(crossed.close).not.toHaveBeenCalled();
  link.client.stop();
});

it('does not mistake a pre-refresh admission for deployment expiry on the first auth after restart', async () => {
  const link = await pairingSite();
  link.client.stop();
  link.advance(12 * hour, false);
  const restarted = link.start();
  const pending = link.sockets[1];
  pending.hello();
  pending.answer('clear');
  await link.tick();
  expect(link.posts()).toHaveLength(2);
  pending.ready(true, day, 12 * hour);
  expect(restarted.getHardExpiryRemainingMs()).toBe(90 * day - 12 * hour);
  await link.tick();
  expect(pending.close).toHaveBeenCalledOnce();
  restarted.stop();
});
