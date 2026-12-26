import { describe, expect, it } from 'vitest';
import { createMemoryFeedbacksStorage } from '../src/feedbacks/memory.js';
import type { FeedbackDecisionActor, FeedbackTarget } from '../src/feedbacks/contract.js';

const chess: FeedbackTarget = { app: 'stp-games', kind: 'game', id: 'chess' };
const one = '2026-12-22T22:00:00.000Z';
const two = '2026-12-22T22:01:00.000Z';
const three = '2026-12-22T22:02:00.000Z';
const four = '2026-12-22T22:03:00.000Z';
const mod: FeedbackDecisionActor = Object.freeze({ kind: 'human', ref: 'mod-user', isModerator: true });
const auto: FeedbackDecisionActor = Object.freeze({ kind: 'automatic', ref: 'reviewer-1' });
const opts = (expectedRevision: number, actor: FeedbackDecisionActor = mod) => ({ app: chess.app, expectedRevision, actor });

const setup = async () => {
  const storage = createMemoryFeedbacksStorage();
  await storage.put({ target: chess, accountId: 'acct-1', stars: 5, text: 'first' }, one);
  await storage.put({ target: chess, accountId: 'acct-2', stars: 4, text: 'second' }, two);
  return storage;
};

describe('feedbacks batch moderation (memory)', () => {
  it('carries a revision that grows at each text change and refuses a stale decision', async () => {
    const storage = await setup();
    expect((await storage.getOwn(chess, 'acct-1'))?.textRevision).toBe(1);
    await storage.put({ target: chess, accountId: 'acct-1', stars: 5, text: 'changed' }, three);
    const own = await storage.getOwn(chess, 'acct-1');
    expect(own).toMatchObject({ text: 'changed', textRevision: 2, textState: 'received' });
    await expect(storage.decideByReference(own!.reference, 'approved', four, opts(1))).rejects.toMatchObject({ code: 'stale_revision' });
    expect((await storage.getOwn(chess, 'acct-1'))?.textState).toBe('received');
    expect(await storage.listDecisions({ app: 'stp-games' }, { limit: 20, cursor: null })).toEqual({ items: [], nextCursor: null });
  });

  it('lets only one of two concurrent decisions on the same revision through', async () => {
    const storage = await setup();
    const reference = (await storage.getOwn(chess, 'acct-1'))!.reference;
    const settled = await Promise.allSettled([
      storage.decideByReference(reference, 'approved', three, opts(1, auto)),
      storage.decideByReference(reference, 'refused', three, opts(1, auto)),
    ]);
    expect(settled.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(settled.filter((r) => r.status === 'rejected')).toHaveLength(1);
    expect((await storage.getOwn(chess, 'acct-1'))?.textState).toBe('approved');
    expect((await storage.listDecisions({ app: 'stp-games' }, { limit: 20, cursor: null })).items).toHaveLength(1);
  });

  it('lists waiting texts oldest first with cursor, reference and revision, never an account id', async () => {
    const storage = await setup();
    await storage.put({ target: chess, accountId: 'acct-1', stars: 5, text: 'requeued' }, three);
    const first = await storage.listWaiting('stp-games', { limit: 1, cursor: null });
    expect(first.items).toHaveLength(1);
    expect(first.items[0]).toMatchObject({ target: chess, text: 'second', revision: 1, changedAt: two });
    expect(first.items[0]).not.toHaveProperty('accountId');
    expect(first.items[0]).not.toHaveProperty('accountRef');
    expect(JSON.stringify(first)).not.toContain('acct-2');
    expect(first.nextCursor).not.toBeNull();
    const second = await storage.listWaiting('stp-games', { limit: 1, cursor: first.nextCursor });
    expect(second.items[0]).toMatchObject({ text: 'requeued', revision: 2, changedAt: three });
    expect(second.nextCursor).toBeNull();
    expect((await storage.listWaiting('keynote', { limit: 20, cursor: null })).items).toEqual([]);
    const approved = await storage.listApproved(chess, { limit: 20, cursor: first.nextCursor });
    expect(approved.items).toEqual([]);
  });

  it('decides in bulk with one result per entry and changes nothing for unknown or repeated entries', async () => {
    const storage = await setup();
    await storage.put({ target: chess, accountId: 'acct-3', stars: 2, text: 'third' }, two);
    const waiting = await storage.listWaiting('stp-games', { limit: 20, cursor: null });
    const byText = new Map(waiting.items.map((item) => [item.text, item.reference]));
    const refFirst = byText.get('first') as string;
    const refSecond = byText.get('second') as string;
    const refThird = byText.get('third') as string;
    const unknown = '00000000-0000-4000-8000-000000000001';
    const results = await storage.decideBulk([
      { reference: refFirst, revision: 1, verdict: 'approved' },
      { reference: unknown, revision: 1, verdict: 'approved' },
      { reference: refFirst, revision: 1, verdict: 'refused' },
      { reference: refThird, revision: 9, verdict: 'approved' },
      { reference: refSecond, revision: 1, verdict: 'refused', reasonCode: 'spam' },
    ], { app: chess.app, actor: auto, now: three, maxEntries: 10 });
    expect(results.map((r) => r.status)).toEqual(['decided', 'not_found', 'duplicate', 'stale_revision', 'decided']);
    expect((await storage.getOwn(chess, 'acct-1'))?.textState).toBe('approved');
    expect((await storage.getOwn(chess, 'acct-2'))?.textState).toBe('refused');
    await expect(storage.decideBulk(
      [{ reference: refFirst as string, revision: 1, verdict: 'approved' }],
      { app: chess.app, actor: auto, now: four, maxEntries: 0 },
    )).rejects.toMatchObject({ code: 'invalid_decision' });
    await expect(storage.decideBulk(
      [{ reference: refFirst as string, revision: 1, verdict: 'approved' }],
      { app: chess.app, actor: auto, now: four, maxEntries: 1 },
    )).resolves.toMatchObject([{ status: 'stale_revision' }]);
  });

  it('records decisions by rating reference, reverses them, erases the author rows and keeps the erased actor rows', async () => {
    const storage = await setup();
    const refFirst = (await storage.getOwn(chess, 'acct-1'))?.reference as string;
    const refSecond = (await storage.getOwn(chess, 'acct-2'))?.reference as string;
    await storage.decideByReference(refFirst, 'approved', three, { ...opts(1, auto), reasonCode: 'ok' });
    const log = await storage.listDecisions({ app: 'stp-games' }, { limit: 20, cursor: null });
    expect(log.items[0]).toMatchObject({
      reference: refFirst, revision: 1, verdict: 'approved', actorKind: 'automatic', reasonCode: 'ok', decidedAt: three,
    });
    expect(log.items[0]).not.toHaveProperty('accountId');
    expect(log.items[0]).not.toHaveProperty('actorRef');
    expect(JSON.stringify(log)).not.toContain('acct-1');
    expect(JSON.stringify(log)).not.toContain('reviewer-1');
    await storage.decideByReference(refFirst, 'refused', four, { ...opts(1), expectedState: 'approved', reasonCode: 'spam' });
    expect((await storage.getOwn(chess, 'acct-1'))?.textState).toBe('refused');
    expect((await storage.listDecisions({ app: 'stp-games' }, { limit: 20, cursor: null })).items).toHaveLength(2);
    expect((await storage.listDecisions({ app: 'stp-games', reference: refFirst }, { limit: 20, cursor: null })).items).toHaveLength(2);
    expect(await storage.eraseAccount('acct-1', chess.app)).toBe(1);
    expect((await storage.listDecisions({ app: 'stp-games' }, { limit: 20, cursor: null })).items).toEqual([]);
    await storage.decideByReference(refSecond, 'approved', four, opts(1));
    expect(await storage.eraseAccount('mod-user', chess.app)).toBe(0);
    const kept = await storage.listDecisions({ app: 'stp-games' }, { limit: 20, cursor: null });
    expect(kept.items).toHaveLength(1);
    expect(kept.items[0]).toMatchObject({ reference: refSecond, verdict: 'approved', actorKind: 'human' });
    expect(JSON.stringify(kept)).not.toContain('mod-user');
    expect(JSON.stringify(kept)).not.toContain('acct-2');
  });

  it('never lets an account approve its own text unless it is a moderator', async () => {
    const storage = await setup();
    const reference = (await storage.getOwn(chess, 'acct-1'))!.reference;
    await expect(storage.decideByReference(reference, 'approved', three, {
      app: chess.app, expectedRevision: 1, actor: { kind: 'human', ref: 'acct-1' },
    })).rejects.toMatchObject({ code: 'forbidden' });
    expect((await storage.getOwn(chess, 'acct-1'))?.textState).toBe('received');
    const own = await storage.decideByReference(reference, 'approved', three, {
      app: chess.app, expectedRevision: 1, actor: { kind: 'human', ref: 'acct-1', isModerator: true },
    });
    expect(own?.textState).toBe('approved');
  });

  it('keeps a refused text visible to its author only, never through aggregate, list or cursor', async () => {
    const storage = await setup();
    const reference = (await storage.getOwn(chess, 'acct-1'))!.reference;
    await storage.decideByReference(reference, 'refused', three, { ...opts(1), reasonCode: 'abuse' });
    const own = await storage.getOwn(chess, 'acct-1');
    expect(own).toMatchObject({ text: 'first', textState: 'refused', textRevision: 1 });
    expect(await storage.aggregate(chess)).toEqual({ target: chess, count: 2, average: 4.5 });
    const approved = await storage.listApproved(chess, { limit: 20, cursor: null });
    expect(JSON.stringify(approved)).not.toContain('first');
  });
});
