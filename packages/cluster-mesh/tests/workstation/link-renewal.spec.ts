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
