import { expect, it } from 'vitest';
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
  expect(posts).toHaveLength(status === 200 ? 3 : 2);
  if (status === 200) {
    expect((await posts[2].json()).refreshNonce).not.toBe((await posts[1].json()).refreshNonce);
  } else {
    expect(link.client.readLinkStatus()?.reason).toBe('refresh-refused');
  }
  expect(JSON.stringify(link.client.readLinkStatus())).not.toContain('sensitive');
  link.client.stop();
});

it('stops on the site refusal without leaking a site diagnostic or treating it as an outage', async () => {
  const link = await due();
  link.transport.mockImplementationOnce(link.handle)
    .mockResolvedValueOnce(Response.json({ code: 'refresh-refused', detail: 'private' }, { status: 403 }));
  await link.tick();
  await link.tick(3 * day);
  expect(link.client.readLinkStatus()).toMatchObject({ state: 'auth-refused', reason: 'refresh-refused' });
  expect(JSON.stringify(link.client.readLinkStatus())).not.toContain('private');
  expect(link.sockets).toHaveLength(1);
  expect(link.posts()).toHaveLength(2);
});

it('bounds repeated invalid challenges', async () => {
  const link = await due();
  link.transport.mockImplementation(async request => {
    const reply = await link.handle(request);
    if (!request.url.endsWith('/challenge')) return reply;
    return Response.json({ ...await reply.json(), refreshNonce: 'wrong' });
  });
  await link.tick();
  for (let i = 0; i < 8; ++i) await link.tick(60_000);
  expect(link.client.readLinkStatus()?.reason).toBe('refresh-nonce-invalid');
  expect(link.posts()).toHaveLength(4);
  expect(link.sockets).toHaveLength(1);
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
