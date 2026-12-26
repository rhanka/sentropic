import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { createFeedbacksWriteLimiter } from '../src/feedbacks/limiter.js';
import { createMemoryFeedbacksStorage } from '../src/feedbacks/memory.js';
import { createFeedbacksRouter } from '../src/feedbacks/router.js';
import { decodeFeedbackCursor, encodeFeedbackCursor } from '../src/feedbacks/paging.js';
import type { FeedbacksAuthority, FeedbacksStorage } from '../src/feedbacks/storage.js';
import type { FeedbackTarget } from '../src/feedbacks/contract.js';

const ALPHA = 'acct-ALPHA-9f27d1e4';
const BETA = 'acct-BETA-4c81be07';
const MOD = 'mod-GAMMA-77aa10c2';
const ACCOUNTS = [ALPHA, BETA, MOD];
const UNKNOWN = '00000000-0000-4000-8000-000000000001';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const chess: FeedbackTarget = { app: 'stp-games', kind: 'game', id: 'chess' };
const other: FeedbackTarget = { app: 'keynote', kind: 'game', id: 'chess' };
const one = '2026-12-22T22:00:00.000Z';
const two = '2026-12-22T22:01:00.000Z';
const three = '2026-12-22T22:02:00.000Z';
const four = '2026-12-22T22:03:00.000Z';
const chessQuery = 'app=stp-games&kind=game&id=chess';

const authority: FeedbacksAuthority = {
  async identify(request) {
    const headers = (request as { headers: Record<string, string | null> }).headers;
    const match = /account=([^;]+)/.exec(headers.cookie ?? '');
    return match ? match[1] as string : null;
  },
  async canRate() { return true; },
  async targetExists() { return true; },
  async isModerator(accountId, app) { return accountId === MOD && app === 'stp-games'; },
  async canWriteText() { return true; },
};

const asAccount = (accountId: string) => ({
  cookie: `account=${accountId}`,
  origin: 'https://games.example.test',
  host: 'games.example.test',
});

const makeApp = () => {
  const storage = createMemoryFeedbacksStorage();
  const inner = createFeedbacksRouter({
    storage, authority, app: chess.app, publicOrigin: asAccount(MOD).origin, publicTexts: true,
    limiter: createFeedbacksWriteLimiter({ limit: 30 }), moderationBatchLimit: 10,
  });
  const app = new Hono();
  app.route('/feedbacks', inner);
  return { app, storage };
};

type Read = { readonly status: number; readonly json: Record<string, unknown> };

const read = async (answers: string[], response: Response | Promise<Response>): Promise<Read> => {
  const res = await response;
  const text = await res.text();
  answers.push(text);
  return { status: res.status, json: JSON.parse(text) as Record<string, unknown> };
};

const put = (answers: string[], app: Hono, accountId: string, body: Record<string, unknown>) =>
  read(answers, app.request('/feedbacks/rating', {
    method: 'PUT',
    headers: { 'content-type': 'application/json', ...asAccount(accountId) },
    body: JSON.stringify(body),
  }));

/** Fails when an account id appears raw, base64/base64url-encoded, or inside any decoded token. */
const expectNoAccountId = (answers: readonly string[]): void => {
  for (const answer of answers) {
    expect(answer).not.toContain('accountId');
    for (const account of ACCOUNTS) {
      expect(answer).not.toContain(account);
      expect(answer).not.toContain(Buffer.from(account, 'utf8').toString('base64'));
      expect(answer).not.toContain(Buffer.from(account, 'utf8').toString('base64url'));
    }
    for (const token of answer.match(/[A-Za-z0-9_+\/-]{8,}/g) ?? []) {
      let decoded = '';
      try { decoded = Buffer.from(token, 'base64').toString('utf8'); } catch { decoded = ''; }
      for (const account of ACCOUNTS) expect(decoded).not.toContain(account);
    }
  }
};

const itemsOf = (json: Record<string, unknown>): Record<string, unknown>[] =>
  json.items as Record<string, unknown>[];

const collect = (answers: string[], value: unknown): void => {
  answers.push(JSON.stringify(value));
};

describe('feedbacks privacy: no account id in any route or port answer', () => {
  it('walks every route with recognizable accounts and leaks none, raw or encoded', async () => {
    const { app, storage } = makeApp();
    const answers: string[] = [];
    const putAlpha = await put(answers, app, ALPHA, { app: 'stp-games', kind: 'game', id: 'chess', stars: 5, text: 'alpha words' });
    const putBeta = await put(answers, app, BETA, { app: 'stp-games', kind: 'game', id: 'chess', stars: 4, text: 'beta words' });
    expect(putAlpha.json.reference).toMatch(UUID_RE);
    expect(putBeta.json.reference).toMatch(UUID_RE);
    expect(putAlpha.json.reference).not.toBe(putBeta.json.reference);
    const refAlpha = putAlpha.json.reference as string;
    const refBeta = putBeta.json.reference as string;

    expect((await read(answers, app.request(`/feedbacks/aggregate?${chessQuery}`))).status).toBe(200);
    expect((await read(answers, app.request(`/feedbacks/texts?${chessQuery}`))).json).toEqual({ items: [], nextCursor: null });
    const mine = await read(answers, app.request(`/feedbacks/mine?${chessQuery}`, { headers: asAccount(ALPHA) }));
    expect(mine.status).toBe(200);
    expect(mine.json).toMatchObject({ text: 'alpha words', textState: 'received' });
    expect((await read(answers, app.request(`/feedbacks/mine?${chessQuery}`))).status).toBe(401);

    const moderation = await read(answers, app.request(`/feedbacks/moderation?${chessQuery}&state=received`, { headers: asAccount(MOD) }));
    expect(itemsOf(moderation.json)).toHaveLength(2);
    for (const item of itemsOf(moderation.json)) expect(item.reference).toMatch(UUID_RE);
    expect((await read(answers, app.request(`/feedbacks/moderation?${chessQuery}`, { headers: asAccount(ALPHA) }))).status).toBe(403);
    const waiting = await read(answers, app.request('/feedbacks/moderation/waiting?app=stp-games', { headers: asAccount(MOD) }));
    expect(waiting.status).toBe(200);
    expect((await read(answers, app.request('/feedbacks/moderation/waiting?app=stp-games', { headers: asAccount(BETA) }))).status).toBe(403);

    const decide = (accountId: string, body: Record<string, unknown>) => read(answers, app.request('/feedbacks/moderation/decision', {
      method: 'POST', headers: { 'content-type': 'application/json', ...asAccount(accountId) }, body: JSON.stringify(body),
    }));
    expect((await decide(MOD, { reference: refAlpha, revision: 1, decision: 'approved' })).status).toBe(200);
    const stale = await decide(MOD, { reference: refAlpha, revision: 9, decision: 'approved' });
    expect([stale.status, stale.json.code]).toEqual([409, 'stale_revision']);
    expect((await decide(ALPHA, { reference: refBeta, revision: 1, decision: 'approved' })).status).toBe(403);
    expect((await decide(MOD, { reference: 'not-a-reference', revision: 1, decision: 'approved' })).json.code).toBe('invalid_decision');
    expect((await decide(MOD, { reference: UNKNOWN, revision: 1, decision: 'approved' })).status).toBe(404);

    const bulkBody = { entries: [
      { reference: refBeta, revision: 1, decision: 'approved' },
      { reference: UNKNOWN, revision: 1, decision: 'refused' },
    ] };
    const bulk = (accountId: string) => read(answers, app.request('/feedbacks/moderation/decisions', {
      method: 'POST', headers: { 'content-type': 'application/json', ...asAccount(accountId) }, body: JSON.stringify(bulkBody),
    }));
    expect((await bulk(ALPHA)).status).toBe(403);
    const bulkOk = await bulk(MOD);
    expect((bulkOk.json.results as { status: string }[]).map((r) => r.status)).toEqual(['decided', 'not_found']);
    const crossApp = await read(answers, app.request('/feedbacks/moderation/decisions', {
      method: 'POST', headers: { 'content-type': 'application/json', ...asAccount(MOD) },
      body: JSON.stringify({ entries: [
        { reference: refAlpha, revision: 1, decision: 'approved' },
        { reference: (await storage.put({ target: other, accountId: BETA, stars: 3, text: 'keynote words' }, four)).reference, revision: 1, decision: 'approved' },
      ] }),
    }));
    expect([crossApp.status, crossApp.json.code]).toEqual([403, 'denied']);
    expect((await decide(MOD, { reference: (await storage.getOwn(other, BETA))?.reference, revision: 1, decision: 'approved' })).status).toBe(403);

    const firstPage = await read(answers, app.request(`/feedbacks/texts?${chessQuery}&limit=1`));
    expect(itemsOf(firstPage.json)[0]).not.toHaveProperty('reference');
    const cursor = firstPage.json.nextCursor as string;
    const secondPage = await read(answers, app.request(`/feedbacks/texts?${chessQuery}&limit=1&cursor=${encodeURIComponent(cursor)}`));
    expect(itemsOf(secondPage.json)).toHaveLength(1);
    expect(secondPage.json.nextCursor).toBeNull();

    // Foreign cursor: minted for another target through the port; refused here, never answered with that target's data.
    await storage.put({ target: other, accountId: ALPHA, stars: 2, text: 'more keynote' }, four);
    const foreignCursor = (await storage.listWaiting('keynote', { limit: 1, cursor: null })).nextCursor as string;
    const foreign = await read(answers, app.request(`/feedbacks/texts?${chessQuery}&cursor=${encodeURIComponent(foreignCursor)}`));
    expect([foreign.status, foreign.json.code]).toEqual([400, 'invalid_cursor']);
    // Tampered cursor: same date, one hex digit of the identifier changed.
    const decoded = decodeFeedbackCursor(cursor);
    const tamperedId = `${(decoded?.id ?? '').slice(0, -1)}${decoded?.id.endsWith('0') ? '1' : '0'}`;
    const tampered = encodeFeedbackCursor(decoded?.updatedAt as string, tamperedId);
    const tamperedRes = await read(answers, app.request(`/feedbacks/texts?${chessQuery}&cursor=${encodeURIComponent(tampered)}`));
    expect([tamperedRes.status, tamperedRes.json.code]).toEqual([400, 'invalid_cursor']);
    const garbage = await read(answers, app.request(`/feedbacks/texts?${chessQuery}&cursor=%%%`));
    expect([garbage.status, garbage.json.code]).toEqual([400, 'invalid_cursor']);

    expect((await read(answers, app.request(`/feedbacks/rating?${chessQuery}`, { method: 'DELETE', headers: asAccount(BETA) }))).status).toBe(200);
    expect((await read(answers, app.request(`/feedbacks/rating?${chessQuery}`, { method: 'DELETE', headers: asAccount(BETA) }))).status).toBe(404);

    expectNoAccountId(answers);
  });

  it('walks every port answer and decision log, and keeps the erased actor decisions without the actor', async () => {
    const storage: FeedbacksStorage = createMemoryFeedbacksStorage();
    const answers: string[] = [];
    const track = <T>(value: T): T => { collect(answers, value); return value; };
    const auto = { kind: 'automatic', ref: 'reviewer-1' } as const;
    const modHuman = { kind: 'human', ref: MOD, isModerator: true } as const;

    const alpha = track(await storage.put({ target: chess, accountId: ALPHA, stars: 5, text: 'alpha words' }, one));
    const beta = track(await storage.put({ target: chess, accountId: BETA, stars: 4, text: 'beta words' }, two));
    const betaOther = track(await storage.put({ target: other, accountId: BETA, stars: 3, text: 'beta keynote' }, two));
    expect(alpha.reference).toMatch(UUID_RE);
    expect(beta.reference).not.toBe(alpha.reference);
    expect(alpha).not.toHaveProperty('accountId');
    track(await storage.getOwn(chess, ALPHA));
    track(await storage.getOwn(chess, MOD));
    track(await storage.aggregate(chess));
    track(await storage.targetOfReference(beta.reference));
    track(await storage.targetOfReference(UNKNOWN));

    const waiting = track(await storage.listWaiting('stp-games', { limit: 20, cursor: null }));
    expect(waiting.items.map((item) => item.reference)).toEqual([alpha.reference, beta.reference]);
    const waitingKeynote = track(await storage.listWaiting('keynote', { limit: 1, cursor: null }));
    await storage.put({ target: other, accountId: ALPHA, stars: 2, text: 'alpha keynote' }, three);
    const keynoteCursor = (await storage.listWaiting('keynote', { limit: 1, cursor: null })).nextCursor as string;
    await expect(storage.listWaiting('stp-games', { limit: 20, cursor: keynoteCursor })).rejects.toMatchObject({ code: 'invalid_cursor' });
    await expect(storage.listApproved(chess, { limit: 20, cursor: '%%%' })).rejects.toMatchObject({ code: 'invalid_cursor' });
    expect(waitingKeynote.items).toHaveLength(1);

    track(await storage.decideByReference(beta.reference, 'approved', three, { app: chess.app, expectedRevision: 1, actor: auto }));
    track(await storage.decide(other, BETA, 'approved', three, { expectedRevision: 1, expectedReference: (await storage.getOwn(other, BETA))!.reference, actor: modHuman }));
    track(await storage.listApproved(chess, { limit: 20, cursor: null }));
    track(await storage.listForModeration(chess, 'received', { limit: 20, cursor: null }));
    const bulk = track(await storage.decideBulk([
      { reference: alpha.reference, revision: 1, verdict: 'refused' },
      { reference: UNKNOWN, revision: 1, verdict: 'approved' },
      { reference: 'not-a-reference', revision: 1, verdict: 'approved' },
    ], { app: chess.app, actor: auto, now: four, maxEntries: 10 }));
    expect(bulk.map((r) => r.status)).toEqual(['decided', 'not_found', 'not_found']);

    const logAfterBulk = track(await storage.listDecisions({ app: 'stp-games' }, { limit: 20, cursor: null }));
    for (const item of logAfterBulk.items) {
      expect(item.reference).toMatch(UUID_RE);
      expect(item).not.toHaveProperty('accountId');
      expect(item).not.toHaveProperty('actorRef');
    }

    // Erasing the moderator keeps the decision about BETA's keynote text, with no trace of the actor in the answer.
    expect(await storage.eraseAccount(MOD, other.app)).toBe(0);
    const keynoteLog = track(await storage.listDecisions({ app: 'keynote' }, { limit: 20, cursor: null }));
    expect(keynoteLog.items).toHaveLength(1);
    expect(keynoteLog.items[0]).toMatchObject({ reference: betaOther.reference, verdict: 'approved', actorKind: 'human' });
    // Erasing an author removes the decisions about their own texts, and keeps decisions about other people's texts.
    expect(await storage.eraseAccount(ALPHA, chess.app)).toBe(1);
    const gamesLog = track(await storage.listDecisions({ app: 'stp-games' }, { limit: 20, cursor: null }));
    expect(gamesLog.items.map((item) => item.reference)).toEqual([beta.reference]);
    track(await storage.getOwn(chess, ALPHA));

    expectNoAccountId(answers);
  });
});
