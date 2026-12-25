import { expect, it, vi } from 'vitest';
import { confirmedClient } from '../../src/node-enrolment/anomaly.js';
import { renewPairing } from '../../src/workstation/enrolment-client/renewal.js';
import { day, hour, pairingSite } from './fixtures/pairing-site.js';
import { epoch } from './fixtures/rolling-link.js';

async function due() {
  const link = await pairingSite();
  const socket = link.admit(day);
  link.advance(12 * hour, false);
  socket.receive('pong', { at: epoch + 12 * hour });
  return link;
}

it.each(['replay', 'wrong'])('obtains a fresh challenge on a %s nonce and never resends the old signature', async mode => {
  const link = await due();
  const first = link.posts()[0];
  expect(first).toBeDefined();
  // An old challenge cannot be used as the next proof.
  const response = await link.handle(first.clone());
  expect(await response.json()).toMatchObject({ code: 'refresh-nonce-invalid' });
  const original = await first.json();
  link.transport.mockImplementationOnce(async request => {
    const challenge = await (await link.handle(request)).json();
    return Response.json({ ...challenge, refreshNonce: mode === 'wrong' ? 'wrong' : original.refreshNonce });
  });
  await link.tick();
  expect((await link.lease())?.lastRefreshedAt).toBe(new Date(epoch).toISOString());
  expect(link.posts()).toHaveLength(2);
  await link.tick(30_000);
  expect(link.posts()).toHaveLength(3);
  const retry = await link.posts()[2].json();
  expect(retry.refreshNonce).not.toBe(original.refreshNonce);
  expect(retry.sig).not.toBe(original.sig);
  expect((await link.lease())?.lastRefreshedAt).toBe(link.site.clock.nowIso());
  link.client.stop();
});

it('honours a rate limit, retries a dropped reply and never prints response text', async () => {
  const link = await due();
  link.transport.mockResolvedValueOnce(Response.json({ code: 'private', retryAfterSec: 60 }, { status: 429 }));
  await link.tick();
  await link.tick(59_999);
  expect(link.requests).toHaveLength(3);
  expect(JSON.stringify(link.client.readLinkStatus())).not.toContain('private');
  link.transport.mockImplementationOnce(link.handle).mockImplementationOnce(async request => {
    await link.handle(request);
    throw new Error('sensitive');
  });
  await link.tick(1);
  expect(link.posts()).toHaveLength(2);
  await link.tick(60_000);
  expect(link.posts()).toHaveLength(3);
  expect(JSON.stringify(link.client.readLinkStatus())).not.toContain('sensitive');
  link.client.stop();
});

it.each([200, 403])('handles a cut while reading the body of HTTP %i', async status => {
  const link = await due();
  link.transport.mockImplementationOnce(link.handle).mockImplementationOnce(async request => {
    if (status === 200) await link.handle(request);
    return new Response(new ReadableStream({
      start(controller) { controller.error(new Error('sensitive')); },
    }), { status });
  });
  await link.tick();
  await link.tick(5_000);
  const posts = link.posts();
  expect(posts).toHaveLength(3);
  expect((await posts[2].json()).refreshNonce).not.toBe((await posts[1].json()).refreshNonce);
  expect(JSON.stringify(link.client.readLinkStatus())).not.toContain('sensitive');
  link.client.stop();
});

it('retries a masked site refusal slowly without leaking a site diagnostic', async () => {
  const link = await due();
  link.transport.mockImplementationOnce(link.handle)
    .mockResolvedValueOnce(Response.json({ code: 'refresh-refused', detail: 'private' }, { status: 403 }));
  await link.tick();
  expect(link.requests.at(-1)?.url).toMatch(/\/status$/);
  link.advance(59_999, false);
  link.sockets[0].receive('pong', { at: link.store.now() });
  await link.tick();
  expect(link.client.getState()).toBe('ready');
  expect(JSON.stringify(link.client.readLinkStatus())).not.toContain('private');
  expect(link.posts()).toHaveLength(2);
  await link.tick(1);
  expect(link.posts()).toHaveLength(3);
  link.client.stop();
});

it('backs off after three or more refused nonces and recovers without a restart', async () => {
  const link = await due();
  link.transport.mockImplementation(async request => {
    const reply = await link.handle(request);
    if (!request.url.endsWith('/challenge')) return reply;
    return Response.json({ ...await reply.json(), refreshNonce: 'wrong' });
  });
  await link.tick();
  for (const ms of [2000, 4000, 8000]) await link.tick(ms);
  expect(link.posts()).toHaveLength(5);
  link.transport.mockImplementation(link.handle);
  await link.tick(16_000);
  expect((await link.lease())?.lastRefreshedAt).toBe(link.site.clock.nowIso());
  link.client.stop();
});

it('rejects a second presentation within the original nonce lifetime', async () => {
  const link = await pairingSite();
  const replay = await link.handle(link.posts()[0]);
  expect(replay.status).toBe(401);
  expect(await replay.json()).toMatchObject({ code: 'refresh-nonce-invalid' });
  link.client.stop();
});

it('keeps the same caller family across a minor version change', async () => {
  const link = await pairingSite({ clientVersion: 'example/2.1', runningVersion: 'example/2.2' });
  link.admit(day);
  expect((await link.posts()[0].json()).clientMeta.clientVersion).toBe('example/2.2');
  link.client.stop();
});

it.each(['h2a/0.98.12', '1.0', '0.98.13-rc.19', '0.98.12'])(
  'uses the paired family of %s on a worker with no version override', async clientVersion => {
    const link = await pairingSite({ clientVersion });
    const meta = (await link.posts()[0].json()).clientMeta;
    expect(meta.clientVersion).toBe(clientVersion);
    expect((await link.lease())?.stepUpRequired).toBe(false);
    link.client.stop();
  });

it.each([
  ['h2a/0.98.12', '1.0.0'],
  ['0.98.12', 'h2a/1.0.0'],
  ['h2a/0.98.12', '0.98.13'],
  ['0.98.12', 'h2a/0.98.13'],
])('retains the paired h2a identity from %s when running %s', async (clientVersion, runningVersion) => {
  const link = await pairingSite({ clientVersion, runningVersion });
  expect((await link.posts()[0].json()).clientMeta.clientVersion).toBe(clientVersion);
  expect((await link.lease())?.stepUpRequired).toBe(false);
  link.client.stop();
});

it.each([
  ['0.98.12', 'other/1.0.0'],
  ['other/0.98.12', '1.0.0'],
  ['h2a/0.98.12', 'other/1.0.0'],
])('reports a change of client from %s to %s', async (clientVersion, runningVersion) => {
  const link = await pairingSite({ clientVersion, runningVersion });
  expect((await link.posts()[0].json()).clientMeta.clientVersion).toBe(runningVersion);
  expect(await link.lease()).toMatchObject({
    stepUpRequired: true, stepUpSnapshot: { source: 'refresh', signalCodes: ['client.meta_change'] },
  });
  link.client.stop();
});

it.each([undefined, '0.99.0', 'h2a/0.99.0'])(
  'renews a 0.48.4 pairing without a recorded version on the first try with %s', async runningVersion => {
    const link = await pairingSite({ clientVersion: '0.48.4', oldRecord: true, runningVersion });
    const meta = (await link.posts()[0].json()).clientMeta;
    const profile = await link.sharedStore.store.readHabitProfile(link.binding);
    expect(confirmedClient(profile, meta)?.clientFamily).toBe('0');
    expect(meta.clientVersion).toMatch(/^\d+\./);
    expect((await link.lease())?.stepUpRequired).toBe(false);
    link.client.stop();
  });

it('reports a different client on the first renewal of a 0.48.4 pairing', async () => {
  const link = await pairingSite({ clientVersion: '0.48.4', oldRecord: true, runningVersion: 'other/0.99.0' });
  const meta = (await link.posts()[0].json()).clientMeta;
  expect(meta.clientVersion).toBe('other/0.99.0');
  expect(confirmedClient(await link.sharedStore.store.readHabitProfile(link.binding), meta)).toBeUndefined();
  expect((await link.lease())?.stepUpRequired).toBe(true);
  link.client.stop();
});

it.each([false, true])('renews after 0.98.12 → 1.0.0 (old record=%s)', async oldRecord => {
  const link = await pairingSite({ clientVersion: '0.98.12', runningVersion: '1.0.0', oldRecord });
  expect((await link.posts()[0].json()).clientMeta.clientVersion).toBe(oldRecord ? '1.0.0' : '0.98.12');
  expect((await link.lease())?.stepUpRequired).toBe(false);
  link.client.stop();
});

it.each([400, 403, 404, 405, 502, 503, 200])('keeps serving through an HTML %i and retries at two seconds', async status => {
  const link = await due();
  link.transport.mockResolvedValueOnce(new Response('<html>unavailable</html>', { status }));
  await link.tick();
  await link.tick(1999);
  expect(link.client.getState()).toBe('ready');
  expect(link.requests).toHaveLength(3);
  await link.tick(1);
  expect(link.posts()).toHaveLength(2);
  link.client.stop();
});

it.each([200, 403, 404, 503, 'earlier server time', 'older lease'])('rejects %s on the signed POST and tries a new challenge', async fault => {
  const link = await due();
  link.transport.mockImplementationOnce(link.handle).mockImplementationOnce(async request => {
    if (typeof fault === 'number') return new Response('<html>oops</html>', { status: fault });
    const data = await (await link.handle(request)).json();
    const past = new Date(epoch + 12 * hour - 5).toISOString();
    return Response.json({ ...data, lastRefreshedAt: past, ...(fault === 'earlier server time' && { serverTime: past }) });
  });
  await link.tick();
  expect(link.client.getState()).toBe('ready');
  await link.tick(2000);
  expect(link.posts()).toHaveLength(3);
  link.client.stop();
});

it('aborts a stalled renewal after ten seconds and retries with a new request', async () => {
  const link = await due();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    link.transport.mockImplementationOnce(request => new Promise((_, reject) => {
      request.signal.addEventListener('abort', () => reject(new Error('timed out')));
    }));
    await link.tick();
    await vi.advanceTimersByTimeAsync(9999);
    expect(link.requests[2].signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(link.requests[2].signal.aborted).toBe(true);
    await link.tick(2000);
    expect(link.posts()).toHaveLength(2);
  } finally {
    link.client.stop();
    vi.useRealTimers();
  }
});

it('learns the accepted family of an old record before upgrading the program to 1.0', async () => {
  const link = await pairingSite({ oldRecord: true, clientVersion: '0.98.12', runningVersion: '0.98.13-rc.19' });
  link.client.stop();
  link.advance(day, false);
  const renew = (clientVersion: string) => renewPairing({
    directory: link.box.configDir, binding: link.binding, clientVersion,
    privateKeyPem: link.node.privateKeyPem, random: () => 0.5, signal: new AbortController().signal,
    now: link.store.now, enabled: () => true, fetchImpl: link.fetchImpl,
  });
  expect((await renew('1.0.0')).kind).toBe('renewed');
  expect((await link.posts()[1].json()).clientMeta.clientVersion).toBe('0.98.13-rc.19');
  expect((await link.lease())?.stepUpRequired).toBe(false);
  expect((await renew('other')).kind).toBe('renewed');
  expect((await link.posts()[2].json()).clientMeta.clientVersion).toBe('other');
  expect((await link.lease())?.stepUpRequired).toBe(true);
});

it.each([
  [401, 'refresh-bad-signature', false, 'refresh-bad-signature'],
  [404, 'unknown-enrolment', false, 'refresh-refused'],
  [404, 'route-missing', false, undefined],
  [503, 'enrolment-revoked', false, undefined],
  [403, 'enrolment-revoked', true, undefined],
] as const)('checks the signed response status %i, code %s and retry flag %s', async (status, code, retryable, final) => {
  const link = await due();
  link.transport.mockImplementationOnce(link.handle).mockResolvedValueOnce(Response.json({ code, retryable }, { status }));
  await link.tick();
  if (final) expect(link.client.readLinkStatus()?.reason).toBe(final);
  else expect(link.client.getState()).toBe('ready');
  await link.tick(2000);
  expect(link.posts()).toHaveLength(final ? 2 : 3);
  link.client.stop();
});
