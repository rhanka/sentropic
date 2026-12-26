import { describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { createFeedbacksWriteLimiter } from '../src/feedbacks/limiter.js';
import { createMemoryFeedbacksStorage } from '../src/feedbacks/memory.js';
import { createFeedbacksRouter, type FeedbacksRouterOptions } from '../src/feedbacks/router.js';
import type { FeedbacksAuthority } from '../src/feedbacks/storage.js';

const authority: FeedbacksAuthority = {
  async identify(request) {
    const headers = (request as { headers: Record<string, string | null> }).headers;
    const cookie = headers.cookie ?? '';
    const match = /account=([^;]+)/.exec(cookie);
    return match ? match[1] as string : null;
  },
  async targetExists(target) { return target.id !== 'unknown'; },
  async canRate(accountId) {
    if (accountId === 'ineligible') return 'adult_required';
    return accountId !== 'banned';
  },
  async isModerator(accountId, app) {
    return accountId === 'mod' && app === 'catalog';
  },
  async canWriteText(accountId) {
    return accountId !== 'notext';
  },
};

const mountApp = 'catalog';
const publicOrigin = 'https://catalog.example.test';
const makeApp = (
  limiter = createFeedbacksWriteLimiter({ limit: 30 }),
  options: Partial<FeedbacksRouterOptions> = {},
) => {
  const storage = createMemoryFeedbacksStorage();
  const inner = createFeedbacksRouter({
    storage, authority, limiter, app: mountApp, publicOrigin, moderationBatchLimit: 10,
    publicTexts: true, minimumAggregateCount: 1, ...options,
  });
  const app = new Hono();
  app.route('/feedbacks', inner);
  return { app, storage };
};

const asAccount = (accountId: string) => ({
  cookie: `account=${accountId}`,
  origin: 'https://catalog.example.test',
  host: 'catalog.example.test',
});

const writeRating = (
  app: Hono,
  accountId: string,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
) =>
  app.request('/feedbacks/rating', {
    method: 'PUT',
    headers: { 'content-type': 'application/json', ...asAccount(accountId), ...headers },
    body: JSON.stringify(body),
  });

const chessQuery = 'app=catalog&kind=game&id=chess';

const chunkedRequest = (path: string, method: string, account: string, chunks: readonly Uint8Array[]) => {
  let read = 0;
  const cancel = vi.fn();
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = chunks[read++];
      if (chunk) controller.enqueue(chunk);
      else controller.close();
    },
    cancel,
  }, { highWaterMark: 0 });
  const init = {
    method, headers: { 'content-type': 'application/json', ...asAccount(account) }, body, duplex: 'half',
  };
  return { request: new Request(`${publicOrigin}/feedbacks/${path}`, init), reads: () => read, cancel };
};

describe('feedbacks routes', () => {
  it.each([
    ['rating', 'PUT', 'a1'],
    ['moderation/decision', 'POST', 'mod'],
    ['moderation/decisions', 'POST', 'mod'],
  ])('stops reading an oversized chunked body on %s', async (path, method, account) => {
    const { app } = makeApp();
    const chunk = new TextEncoder().encode('€'.repeat(1024));
    const body = chunkedRequest(path, method, account, Array(20).fill(chunk));
    const response = await app.request(body.request);
    expect(response.status).toBe(413);
    expect(body.reads()).toBe(3);
    expect(body.cancel).toHaveBeenCalledOnce();
  });

  it.each(['moderation/decision', 'moderation/decisions'])('checks the team role before reading %s', async (path) => {
    const { app } = makeApp();
    const chunk = new TextEncoder().encode(' '.repeat(4096));
    const body = chunkedRequest(path, 'POST', 'a1', Array(20).fill(chunk));
    const response = await app.request(body.request);
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({ code: 'forbidden' });
    expect(body.reads()).toBe(0);
  });

  it('accepts exactly 8,192 bytes and decodes a character split between chunks', async () => {
    const { app } = makeApp();
    const payload = JSON.stringify({ app: mountApp, kind: 'game', id: 'chess', stars: 4, text: '€' });
    const encoder = new TextEncoder();
    const split = payload.indexOf('€') + 1;
    const bytes = encoder.encode(payload.padEnd(8190));
    const body = chunkedRequest('rating', 'PUT', 'a1', [bytes.subarray(0, split), bytes.subarray(split)]);
    const response = await app.request(body.request);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ text: '€' });
  });

  it('lets an anonymous caller read the aggregate and approved texts only', async () => {
    const { app, storage } = makeApp();
    const rating = await storage.put(
      { target: { app: 'catalog', kind: 'game', id: 'chess' }, accountId: 'a1', stars: 5, text: 'Great' },
      '2026-12-22T22:00:00.000Z',
    );
    await storage.decideByReference(rating.reference, 'approved', '2026-12-22T22:00:00.000Z', {
      app: mountApp, expectedRevision: 1, actor: { kind: 'human', ref: 'mod', isModerator: true },
    });

    const aggregate = await app.request(`/feedbacks/aggregate?${chessQuery}`);
    expect(aggregate.status).toBe(200);
    await expect(aggregate.json()).resolves.toEqual({
      target: { app: 'catalog', kind: 'game', id: 'chess' },
      count: 1,
      average: 5,
    });

    const texts = await app.request(`/feedbacks/texts?${chessQuery}`);
    expect(texts.status).toBe(200);
    const textsBody = await texts.text();
    expect(textsBody).toContain('Great');
    expect(textsBody).not.toContain('a1');
    expect(textsBody).not.toContain('@');

    const mine = await app.request(`/feedbacks/mine?${chessQuery}`);
    expect(mine.status).toBe(401);
    await expect(mine.json()).resolves.toMatchObject({ code: 'unauthenticated' });

    const put = await app.request('/feedbacks/rating', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', origin: 'https://catalog.example.test', host: 'catalog.example.test' },
      body: JSON.stringify({ app: 'catalog', kind: 'game', id: 'chess', stars: 4 }),
    });
    expect(put.status).toBe(401);
  });

  it('writes, reads own, changes back to received, and withdraws a rating', async () => {
    const { app } = makeApp();
    const put = await writeRating(app, 'a1', { app: 'catalog', kind: 'game', id: 'chess', stars: 5, text: 'Great' });
    expect(put.status).toBe(200);
    await expect(put.json()).resolves.toMatchObject({ stars: 5, text: 'Great', textState: 'received' });

    const mine = await app.request(`/feedbacks/mine?${chessQuery}`, { headers: asAccount('a1') });
    expect(mine.status).toBe(200);
    await expect(mine.json()).resolves.toMatchObject({ stars: 5, textState: 'received' });

    const otherMine = await app.request(`/feedbacks/mine?${chessQuery}`, { headers: asAccount('a2') });
    expect(otherMine.status).toBe(404);

    const changed = await writeRating(app, 'a1', { app: 'catalog', kind: 'game', id: 'chess', stars: 4, text: 'Changed' });
    await expect(changed.json()).resolves.toMatchObject({ stars: 4, textState: 'received' });

    const withdrawn = await app.request(`/feedbacks/rating?${chessQuery}`, {
      method: 'DELETE', headers: asAccount('a1'), body: '',
    });
    expect(withdrawn.status).toBe(200);
    await expect(withdrawn.json()).resolves.toEqual({ withdrawn: true, backupsUntil: null });
    const again = await app.request(`/feedbacks/rating?${chessQuery}`, { method: 'DELETE', headers: asAccount('a1') });
    expect(again.status).toBe(404);
  });

  it('enforces same-origin and JSON content type on writes', async () => {
    const { app } = makeApp();
    const badOrigin = await writeRating(
      app,
      'a1',
      { app: 'catalog', kind: 'game', id: 'chess', stars: 5 },
      { origin: publicOrigin.replace('https:', 'http:') },
    );
    expect(badOrigin.status).toBe(403);
    await expect(badOrigin.json()).resolves.toMatchObject({ code: 'origin_mismatch' });

    const badType = await app.request('/feedbacks/rating', {
      method: 'PUT',
      headers: { 'content-type': 'text/plain', ...asAccount('a1') },
      body: 'stars=5',
    });
    expect(badType.status).toBe(415);
    await expect(badType.json()).resolves.toMatchObject({ code: 'invalid_content_type' });
  });

  it('refuses a text the authority does not allow, explicitly, and writes nothing', async () => {
    const { app, storage } = makeApp();
    const response = await writeRating(app, 'notext', {
      app: 'catalog',
      kind: 'game',
      id: 'chess',
      stars: 5,
      text: 'Hello',
    });
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({ code: 'text_not_allowed' });
    expect(await storage.getOwn({ app: 'catalog', kind: 'game', id: 'chess' }, 'notext')).toBeNull();

    await storage.put({ target: { app: mountApp, kind: 'game', id: 'chess' }, accountId: 'notext', stars: 5, text: 'old' }, new Date().toISOString());
    const ratingOnly = await writeRating(app, 'notext', { app: mountApp, kind: 'game', id: 'chess', stars: 5, text: null });
    expect(ratingOnly.status).toBe(200);
    await expect(ratingOnly.json()).resolves.toMatchObject({ text: null, textState: null });
  });

  it('refuses a rating the authority denies', async () => {
    const { app } = makeApp();
    const response = await writeRating(app, 'banned', { app: 'catalog', kind: 'game', id: 'chess', stars: 5 });
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({ code: 'denied' });
  });

  it('limits writes to the injected budget per account', async () => {
    const { app } = makeApp(createFeedbacksWriteLimiter({ limit: 2, now: () => 0 }));
    const body = { app: 'catalog', kind: 'game', id: 'chess', stars: 5 };
    expect((await writeRating(app, 'a1', body, { origin: '' })).status).toBe(403);
    expect((await writeRating(app, 'a1', body)).status).toBe(200);
    const third = await writeRating(app, 'a1', body);
    expect(third.status).toBe(429);
    await expect(third.json()).resolves.toMatchObject({ code: 'rate_limited' });
    expect((await writeRating(app, 'a2', body)).status).toBe(200);
  });

  it('checks the fixed app on rating reads, writes and withdrawal', async () => {
    const { app } = makeApp();
    await writeRating(app, 'a1', { app: 'catalog', kind: 'game', id: 'chess', stars: 5 });
    const foreign = { app: 'keynote', kind: 'game', id: 'chess', stars: 1 };
    expect((await writeRating(app, 'a1', foreign)).status).toBe(403);
    const query = `app=${foreign.app}&kind=${foreign.kind}&id=${foreign.id}`;
    const read = await app.request(`/feedbacks/aggregate?${query}`);
    expect(read.status).toBe(403);
    await expect(read.json()).resolves.toMatchObject({ code: 'denied' });
    const remove = await app.request(`/feedbacks/rating?${query}`, { method: 'DELETE', headers: asAccount('a1') });
    expect(remove.status).toBe(403);
  });

  it('moderates: list for moderators only, decision publishes the text', async () => {
    const { app } = makeApp();
    await writeRating(app, 'a1', { app: 'catalog', kind: 'game', id: 'chess', stars: 5, text: 'Great' });

    const forbidden = await app.request(`/feedbacks/moderation?${chessQuery}&state=received`, { headers: asAccount('a1') });
    expect(forbidden.status).toBe(403);
    await expect(forbidden.json()).resolves.toMatchObject({ code: 'forbidden' });

    const list = await app.request(`/feedbacks/moderation?${chessQuery}&state=received`, { headers: asAccount('mod') });
    expect(list.status).toBe(200);
    const listBody = await list.json() as { items: Record<string, unknown>[] };
    expect(listBody.items[0]).toMatchObject({ text: 'Great', textState: 'received', revision: 1 });
    expect(listBody.items[0]).not.toHaveProperty('accountRef');
    expect(listBody.items[0]).not.toHaveProperty('accountId');
    const reference = listBody.items[0]?.reference as string;
    expect(reference).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

    const publicBefore = await app.request(`/feedbacks/texts?${chessQuery}`);
    await expect(publicBefore.json()).resolves.toEqual({ items: [], nextCursor: null });

    const decision = await app.request('/feedbacks/moderation/decision', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...asAccount('mod') },
      body: JSON.stringify({ reference, revision: 1, decision: 'approved' }),
    });
    expect(decision.status).toBe(200);

    const publicAfter = await app.request(`/feedbacks/texts?${chessQuery}`);
    const body = await publicAfter.json();
    expect(body.items).toHaveLength(1);
    expect(body.items[0]).toMatchObject({ stars: 5, text: 'Great' });
    expect(body.items[0]).not.toHaveProperty('accountRef');
    expect(body.items[0]).not.toHaveProperty('reference');
  });

  it('refuses a stale human decision, reads a refused text back to its author, and never leaks it', async () => {
    const { app, storage } = makeApp();
    await writeRating(app, 'a1', { app: 'catalog', kind: 'game', id: 'chess', stars: 5, text: 'Great' });
    await writeRating(app, 'a1', { app: 'catalog', kind: 'game', id: 'chess', stars: 5, text: 'Changed' });
    const list = await (await app.request('/feedbacks/moderation/waiting?app=catalog', { headers: asAccount('mod') })).json();
    const reference = list.items[0].reference as string;
    const stale = await app.request('/feedbacks/moderation/decision', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...asAccount('mod') },
      body: JSON.stringify({ reference, revision: 1, decision: 'approved' }),
    });
    expect(stale.status).toBe(409);
    await expect(stale.json()).resolves.toMatchObject({ code: 'stale_revision' });
    const decided = await app.request('/feedbacks/moderation/decision', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...asAccount('mod') },
      body: JSON.stringify({ reference, revision: 2, decision: 'refused', reasonCode: 'spam' }),
    });
    expect(decided.status).toBe(200);
    const mine = await app.request(`/feedbacks/mine?${chessQuery}`, { headers: asAccount('a1') });
    await expect(mine.json()).resolves.toMatchObject({
      text: 'Changed', textState: 'refused', revision: 2, changedAt: expect.any(String),
    });
    const pub = await (await app.request(`/feedbacks/texts?${chessQuery}`)).text();
    expect(pub).not.toContain('Changed');
    expect(await storage.getOwn({ app: 'catalog', kind: 'game', id: 'chess' }, 'a1')).toMatchObject({ textState: 'refused' });
  });

  it('lets a moderator approve their own text and decides in bulk for moderators only', async () => {
    const { app } = makeApp();
    await writeRating(app, 'mod', { app: 'catalog', kind: 'game', id: 'chess', stars: 5, text: 'Mine' });
    await writeRating(app, 'a1', { app: 'catalog', kind: 'game', id: 'chess', stars: 4, text: 'Theirs' });
    const waiting = await (await app.request('/feedbacks/moderation/waiting?app=catalog', { headers: asAccount('mod') })).json();
    const entries = waiting.items.map((item: { reference: string }) => ({ reference: item.reference, revision: 1, decision: 'approved' }));
    const forbidden = await app.request('/feedbacks/moderation/decisions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...asAccount('a1') },
      body: JSON.stringify({ entries }),
    });
    expect(forbidden.status).toBe(403);
    const bulk = await app.request('/feedbacks/moderation/decisions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...asAccount('mod') },
      body: JSON.stringify({ entries }),
    });
    expect(bulk.status).toBe(200);
    const bulkBody = await bulk.json();
    expect(bulkBody.results.map((r: { status: string }) => r.status)).toEqual(['decided', 'decided']);
  });

  it('returns stable codes without internal messages', async () => {
    const { app } = makeApp();
    const response = await writeRating(app, 'a1', { app: 'catalog', kind: 'game', id: 'chess', stars: 9 });
    expect(response.status).toBe(400);
    const body = await response.text();
    expect(body).toContain('invalid_rating');
    expect(body).not.toContain('FeedbackError');
    expect(body).not.toContain('at ');
  });

  it('returns empty reads and denies rating writes and withdrawal for unknown targets', async () => {
    const { app, storage } = makeApp();
    const target = { app: mountApp, kind: 'item', id: 'unknown' };
    const query = new URLSearchParams(target);
    const headers = asAccount('a1');
    for (const accountId of ['a1', 'a2']) {
      await storage.put({ target, accountId, stars: 4 }, '2026-12-25T00:00:00.000Z');
    }
    const aggregate = await app.request(`/feedbacks/aggregate?${query}`);
    expect(aggregate.status).toBe(200);
    await expect(aggregate.json()).resolves.toEqual({ target, count: 0, average: null });
    const texts = await app.request(`/feedbacks/texts?${query}`);
    expect(texts.status).toBe(200);
    await expect(texts.json()).resolves.toEqual({ items: [], nextCursor: null });
    const mine = await app.request(`/feedbacks/mine?${query}`, { headers });
    const noRating = await app.request(`/feedbacks/mine?${chessQuery}`, { headers });
    expect(mine.status).toBe(404);
    expect(mine.headers.get('cache-control')).toBe('no-store');
    await expect(mine.json()).resolves.toEqual(await noRating.json());
    const attempts = [
      writeRating(app, 'a1', { ...target, stars: 4 }),
      app.request(`/feedbacks/rating?${query}`, { method: 'DELETE', headers }),
    ];
    for (const response of await Promise.all(attempts)) {
      expect(response.status).toBe(403);
      expect(response.headers.get('cache-control')).toBe('no-store');
      await expect(response.json()).resolves.toMatchObject({ code: 'denied' });
    }
    const team = await app.request(`/feedbacks/moderation/ratings?app=${mountApp}&id=unknown&limit=1`, {
      headers: asAccount('mod'),
    });
    await expect(team.json()).resolves.toMatchObject({ items: [{ target }], nextCursor: expect.any(String) });
  });

  it('serves the app-wide routes with version filters and the configured public gates', async () => {
    const { app, storage } = makeApp(undefined, {
      publicTexts: false, minimumAggregateCount: 2, backupsUntil: () => '2027-01-15',
    });
    const target = { app: mountApp, kind: 'item', id: 'example' };
    const query = new URLSearchParams(target);
    const appQuery = `app=${mountApp}`;
    const author = asAccount('a1');
    const moderator = asAccount('mod');
    const write = { ...target, stars: 4, text: 'Example', version: '0.2.138' };
    await expect((await writeRating(app, 'ineligible', write)).json()).resolves.toMatchObject({ code: 'adult_required' });
    await expect((await writeRating(app, 'a1', { ...write, version: 'bad/version' })).json())
      .resolves.toMatchObject({ code: 'invalid_version' });
    const rating = await (await writeRating(app, 'a1', write, { host: 'internal.example.test' })).json();
    expect(rating).toMatchObject({ version: '0.2.138' });
    await storage.decideByReference(rating.reference, 'approved', rating.updatedAt, {
      app: mountApp, expectedRevision: 1, actor: { kind: 'human', ref: 'mod', isModerator: true },
    });
    await expect((await app.request(`/feedbacks/texts?${query}`)).json())
      .resolves.toEqual({ items: [], nextCursor: null });
    const badLimit = await app.request(`/feedbacks/texts?${query}&limit=0`);
    expect(badLimit.status).toBe(400);
    await expect(badLimit.json()).resolves.toMatchObject({ code: 'invalid_limit' });
    await expect((await app.request(`/feedbacks/aggregate?${query}`)).json())
      .resolves.toEqual({ target, count: 0, average: null });
    await expect((await app.request(`/feedbacks/aggregates?${appQuery}`)).json()).resolves.toEqual({ items: [] });
    await writeRating(app, 'a2', { ...target, stars: 5 });
    await expect((await app.request(`/feedbacks/aggregate?${query}`)).json())
      .resolves.toEqual({ target, count: 2, average: 4.5 });
    await expect((await app.request(`/feedbacks/aggregates?${appQuery}`)).json())
      .resolves.toEqual({ items: [{ target, count: 2, average: 4.5 }] });
    const mine = await app.request(`/feedbacks/mine/all?${appQuery}`, { headers: author });
    await expect(mine.json()).resolves.toMatchObject({ items: [{ reference: rating.reference, version: '0.2.138' }] });
    const teamPath = `/feedbacks/moderation/ratings?${appQuery}&version=0.2.138`;
    for (const date of ['0000-01-01T00:00:00.000Z', '+275760-09-13T00:00:00.000Z', '2026-12-25T00:00:00Z']) {
      const response = await app.request(`${teamPath}&since=${encodeURIComponent(date)}`, { headers: moderator });
      expect(response.status).toBe(400);
    }
    expect((await app.request(teamPath, { headers: author })).status).toBe(403);
    const team = await app.request(teamPath, { headers: moderator });
    expect(team.headers.get('cache-control')).toBe('no-store');
    const page = await team.json();
    expect(page).toMatchObject({ items: [{ reference: rating.reference, version: '0.2.138' }], nextCursor: null });
    expect(page.items[0]).toMatchObject({ revision: rating.revision, changedAt: rating.changedAt });
    expect(page.items[0]).not.toHaveProperty('accountId');
    const withdrawn = await app.request(`/feedbacks/rating?${query}`, { method: 'DELETE', headers: author });
    await expect(withdrawn.json()).resolves.toEqual({ withdrawn: true, backupsUntil: '2027-01-15' });
    const missing = await app.request('/feedbacks/unknown');
    expect(missing.status).toBe(404);
    expect(missing.headers.get('cache-control')).toBe('no-store');
  });
});

it('keeps counts when the expiry timer fires before the injected minute ends', async () => {
  vi.useFakeTimers();
  try {
    let at = 59_999;
    const now = vi.fn(() => at);
    const limiter = createFeedbacksWriteLimiter({ limit: 1, now });
    expect(await limiter.consume('a1')).toBe(true);
    vi.advanceTimersByTime(1);
    expect(await limiter.consume('a1')).toBe(false);
    now.mockClear();
    vi.advanceTimersByTime(999);
    expect(now.mock.calls).toHaveLength(0);
    limiter.forget('a1');
    expect(await limiter.consume('a1')).toBe(true);
    at++;
    vi.advanceTimersByTime(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(await limiter.consume('a1')).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});
