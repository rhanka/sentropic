import { describe, expect, it } from 'vitest';
import { createMemoryFeedbacksStorage } from '../src/feedbacks/memory.js';
import type { FeedbacksStorage } from '../src/feedbacks/storage.js';
import type { FeedbackTarget } from '../src/feedbacks/contract.js';

const chess: FeedbackTarget = { app: 'stp-games', kind: 'game', id: 'chess' };
const otherApp: FeedbackTarget = { app: 'keynote', kind: 'game', id: 'chess' };
const one = '2026-12-22T22:00:00.000Z';
const two = '2026-12-22T22:01:00.000Z';
const three = '2026-12-22T22:02:00.000Z';
const MODERATOR = { expectedRevision: 1, actor: { kind: 'human', ref: 'mod-user', isModerator: true } } as const;

/**
 * One suite for every storage adapter. The PostgreSQL adapter joins when a host
 * executor is injected (see feedbacks-postgres.spec.ts); the in-memory adapter runs in full here.
 */
export const runFeedbacksStorageConformance = (label: string, make: () => FeedbacksStorage): void => {
  describe(`feedbacks storage conformance (${label})`, () => {
    it('keeps one rating per account and target and aggregates ratings only', async () => {
      const storage = make();
      await storage.put({ target: chess, accountId: 'a1', stars: 5 }, one);
      await storage.put({ target: chess, accountId: 'a2', stars: 3 }, one);
      await storage.put({ target: chess, accountId: 'a1', stars: 4 }, two);
      expect(await storage.aggregate(chess)).toEqual({ target: chess, count: 2, average: 3.5 });
      expect((await storage.getOwn(chess, 'a1'))?.stars).toBe(4);
    });

    it('isolates two apps and two accounts', async () => {
      const storage = make();
      await storage.put({ target: chess, accountId: 'a1', stars: 5 }, one);
      await storage.put({ target: otherApp, accountId: 'a1', stars: 1 }, one);
      await storage.put({ target: chess, accountId: 'a2', stars: 2 }, one);
      expect(await storage.aggregate(chess)).toEqual({ target: chess, count: 2, average: 3.5 });
      expect(await storage.aggregate(otherApp)).toEqual({ target: otherApp, count: 1, average: 1 });
      expect(await storage.getOwn(otherApp, 'a2')).toBeNull();
    });

    it('holds one row under concurrent double rating', async () => {
      const storage = make();
      await Promise.all([
        storage.put({ target: chess, accountId: 'a1', stars: 5, text: 'Great' }, one),
        storage.put({ target: chess, accountId: 'a1', stars: 2 }, one),
      ]);
      expect(await storage.aggregate(chess)).toMatchObject({ count: 1 });
      const own = await storage.getOwn(chess, 'a1');
      expect(own?.text).toBe('Great');
      expect(own?.textState).toBe('received');
    });

    it('sends a changed text back to received and keeps an unchanged one approved', async () => {
      const storage = make();
      await storage.put({ target: chess, accountId: 'a1', stars: 5, text: 'Great' }, one);
      await storage.decide(chess, 'a1', 'approved', one, MODERATOR);
      await storage.put({ target: chess, accountId: 'a1', stars: 5, text: 'Great' }, two);
      expect((await storage.getOwn(chess, 'a1'))?.textState).toBe('approved');
      await storage.put({ target: chess, accountId: 'a1', stars: 4, text: 'Changed' }, three);
      const own = await storage.getOwn(chess, 'a1');
      expect(own?.text).toBe('Changed');
      expect(own?.textState).toBe('received');
      expect((await storage.listApproved(chess, { limit: 20, cursor: null })).items).toEqual([]);
    });

    it('shows no author in approved texts and paginates with a cursor', async () => {
      const storage = make();
      for (const [accountId, stars, at] of [
        ['a1', 5, one],
        ['a2', 4, two],
        ['a3', 3, three],
      ] as const) {
        await storage.put({ target: chess, accountId, stars, text: `text-${accountId}` }, at);
        await storage.decide(chess, accountId, 'approved', at, MODERATOR);
      }
      const first = await storage.listApproved(chess, { limit: 2, cursor: null });
      expect(first.items.map((item) => item.text)).toEqual(['text-a3', 'text-a2']);
      expect(first.nextCursor).not.toBeNull();
      for (const item of first.items) {
        expect(item).not.toHaveProperty('accountId');
        expect(item).not.toHaveProperty('accountRef');
        expect(item).not.toHaveProperty('reference');
      }
      const second = await storage.listApproved(chess, { limit: 2, cursor: first.nextCursor });
      expect(second.items.map((item) => item.text)).toEqual(['text-a1']);
      expect(second.nextCursor).toBeNull();
    });

    it('lists received texts for moderation only, with the random rating reference', async () => {
      const storage = make();
      await storage.put({ target: chess, accountId: 'a1', stars: 5, text: 'Great' }, one);
      await storage.put({ target: chess, accountId: 'a2', stars: 4 }, one);
      const page = await storage.listForModeration(chess, 'received', { limit: 20, cursor: null });
      expect(page.items).toHaveLength(1);
      expect(page.items[0]).toMatchObject({ text: 'Great', textState: 'received', revision: 1 });
      expect(page.items[0]).not.toHaveProperty('accountId');
      expect(page.items[0]).not.toHaveProperty('accountRef');
      expect(page.items[0]?.reference).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
      expect(page.items[0]?.reference).toBe((await storage.getOwn(chess, 'a1'))?.reference);
      expect(await storage.targetOfReference(page.items[0]?.reference as string)).toEqual(chess);
    });

    it('keeps one random reference across changes and renews it after a withdrawal', async () => {
      const storage = make();
      const first = await storage.put({ target: chess, accountId: 'a1', stars: 5, text: 'Great' }, one);
      const other = await storage.put({ target: chess, accountId: 'a2', stars: 4, text: 'Good' }, one);
      expect(first.reference).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
      expect(other.reference).not.toBe(first.reference);
      expect(first).not.toHaveProperty('accountId');
      const changed = await storage.put({ target: chess, accountId: 'a1', stars: 3, text: 'Changed' }, two);
      expect(changed.reference).toBe(first.reference);
      expect(await storage.withdraw(chess, 'a1')).toBe(true);
      const renewed = await storage.put({ target: chess, accountId: 'a1', stars: 2 }, three);
      expect(renewed.reference).not.toBe(first.reference);
    });

    it('refuses a decision on a rating without a text', async () => {
      const storage = make();
      await storage.put({ target: chess, accountId: 'a1', stars: 5 }, one);
      expect(await storage.decide(chess, 'a1', 'approved', two, MODERATOR)).toBeNull();
      expect(await storage.decide(chess, 'nobody', 'approved', two, MODERATOR)).toBeNull();
    });

    it('withdraws only the own rating', async () => {
      const storage = make();
      await storage.put({ target: chess, accountId: 'a1', stars: 5 }, one);
      await storage.put({ target: chess, accountId: 'a2', stars: 3 }, one);
      expect(await storage.withdraw(chess, 'a1')).toBe(true);
      expect(await storage.withdraw(chess, 'a1')).toBe(false);
      expect(await storage.aggregate(chess)).toMatchObject({ count: 1, average: 3 });
    });

    it('erases everything written by one account in one call and nothing else', async () => {
      const storage = make();
      await storage.put({ target: chess, accountId: 'a1', stars: 5, text: 'mine' }, one);
      await storage.put({ target: otherApp, accountId: 'a1', stars: 4 }, one);
      await storage.put({ target: chess, accountId: 'a2', stars: 3, text: 'theirs' }, one);
      expect(await storage.eraseAccount('a1')).toBe(2);
      expect(await storage.getOwn(chess, 'a1')).toBeNull();
      expect(await storage.aggregate(otherApp)).toMatchObject({ count: 0, average: null });
      expect(await storage.aggregate(chess)).toMatchObject({ count: 1, average: 3 });
      expect((await storage.getOwn(chess, 'a2'))?.text).toBe('theirs');
    });

    it('clears a text with null and drops its state', async () => {
      const storage = make();
      await storage.put({ target: chess, accountId: 'a1', stars: 5, text: 'Great' }, one);
      const cleared = await storage.put({ target: chess, accountId: 'a1', stars: 5, text: null }, two);
      expect(cleared.text).toBeNull();
      expect(cleared.textState).toBeNull();
    });
  });
};

runFeedbacksStorageConformance('memory', createMemoryFeedbacksStorage);
