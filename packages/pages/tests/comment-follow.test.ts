import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { seenOf, threadSeen, waitingComments, WAITING_WINDOW_MS } from '../server/comments/comment-follow.ts';
import type { ArtifactCommentRow } from '../server/comments/comments.ts';
import { AI_APPROVED_SAME_TEXT_ATTRIBUTION, AI_ATTRIBUTION, PAGE_ATTRIBUTION } from '../core/src/review/origin.ts';

const now = Date.UTC(2026, 11, 28, 12);
const thread = randomUUID();
const row = (n: number, extra: Partial<ArtifactCommentRow> = {}): ArtifactCommentRow => ({
  commentId: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`, threadId: thread, anchor: 'D1', threadReleaseId: 'r1',
  principal: 'owner', isOwner: true, attribution: PAGE_ATTRIBUTION, revision: `rev${n}`, archived: false,
  createdAt: now - 3_600_000 - n * 60_000, editedAt: null, body: `c${n}`, ...extra,
});
const ids = (rows: ArtifactCommentRow[]) => rows.map((r) => r.body);
const resolution = (rows: ArtifactCommentRow[]) => waitingComments(rows, now, 'owner').map((r) => r.body).sort();

test('another reader, an AI text and an approved AI text do not wait', () => {
  assert.deepEqual(waitingComments([row(1, { principal: 'guest', isOwner: false })], now, 'owner'), []);
  assert.deepEqual(waitingComments([row(1, { attribution: AI_ATTRIBUTION })], now, 'owner'), []);
  assert.deepEqual(waitingComments([row(1, { attribution: AI_APPROVED_SAME_TEXT_ATTRIBUTION })], now, 'owner'), []);
  assert.deepEqual(resolution([row(1)]), ['c1']);
});

test('an answered or closed comment does not wait; a removed answer does not count', () => {
  const answer = row(2, { attribution: AI_ATTRIBUTION, createdAt: now - 60_000 });
  assert.deepEqual(waitingComments([row(1), answer], now, 'owner'), []);
  const approved = row(2, { attribution: AI_APPROVED_SAME_TEXT_ATTRIBUTION, createdAt: now - 60_000 });
  assert.deepEqual(waitingComments([row(1), approved], now, 'owner'), []);
  assert.deepEqual(resolution([row(1), { ...answer, archived: true }]), ['c1']);
  assert.deepEqual(waitingComments([row(1, { archived: true })], now, 'owner'), []);
});

test('an edit after the answer waits again, an older answer does not hide it', () => {
  const answer = row(2, { attribution: AI_ATTRIBUTION, createdAt: now - 1_800_000 });
  const edited = row(1, { editedAt: now - 600_000 });
  assert.deepEqual(resolution([edited, answer]), ['c1']);
  const stale = row(1, { createdAt: now - 7_200_000 });
  assert.deepEqual(resolution([stale, answer]), [], 'the answer counts for everything written before it in the thread');
});

test('a comment of seven days or more does not wait, a younger edit of it does', () => {
  assert.deepEqual(waitingComments([row(1, { createdAt: now - WAITING_WINDOW_MS })], now, 'owner'), []);
  assert.deepEqual(resolution([row(1, { createdAt: now - WAITING_WINDOW_MS + 1 })]), ['c1']);
  assert.deepEqual(resolution([row(1, { createdAt: now - 8 * 24 * 3_600_000, editedAt: now - 60_000 })]), ['c1']);
});

test('an answer covers its own thread only', () => {
  const answer = row(3, { attribution: AI_ATTRIBUTION, createdAt: now - 120_000 });
  const other = row(2, { threadId: randomUUID() });
  assert.deepEqual(resolution([row(1), other, answer]), ['c2']);
});

test('seven days count from the newest waiting comment of the thread', () => {
  const old = row(1, { createdAt: now - 8 * 24 * 3_600_000 });
  const fresh = row(2, { createdAt: now - 3_600_000 });
  assert.deepEqual(resolution([old, fresh]), ['c1', 'c2'],
    'an eight-day request beside a new one still waits');
  assert.deepEqual(waitingComments([old], now, 'owner'), [], 'alone, the old thread is past its seven days');
  const otherThread = row(3, { threadId: randomUUID(), createdAt: now - 8 * 24 * 3_600_000 });
  assert.deepEqual(resolution([fresh, otherThread]), ['c2'], 'the seven days are per thread, not per page');
});

test('seen changes with an edit, an addition, a deletion and an answer, not with the reading order', () => {
  const first = row(1);
  const second = row(2, { createdAt: now - 1_800_000 });
  const base = threadSeen([first, second], thread, now, 'owner');
  assert.ok(base);
  assert.equal(threadSeen([second, first], thread, now, 'owner'), base, 'the order of reading does not change seen');
  const edited = { ...first, revision: 'rev1b', editedAt: now - 300_000 };
  assert.notEqual(threadSeen([edited, second], thread, now, 'owner'), base, 'an edit changes seen');
  const added = row(3, { createdAt: now - 600_000 });
  assert.notEqual(threadSeen([first, second, added], thread, now, 'owner'), base, 'an addition changes seen');
  assert.notEqual(threadSeen([first], thread, now, 'owner'), base, 'a deletion changes seen');
  const answer = row(4, { attribution: AI_ATTRIBUTION, createdAt: now - 60_000 });
  assert.equal(threadSeen([first, second, answer], thread, now, 'owner'), null, 'an answer ends the waiting');
  assert.equal(seenOf([]), null);
  assert.equal(threadSeen([first], randomUUID(), now, 'owner'), null, 'seen belongs to its thread');
});

test('two people wait separately in one thread, and an answer settles only its own person', () => {
  const mine = row(1);
  const theirs = row(2, { principal: 'guest', isOwner: false, createdAt: now - 1_800_000 });
  const guestWaiting = (rows: ArtifactCommentRow[]) => waitingComments(rows, now, 'guest').map((r) => r.body);
  assert.deepEqual(resolution([mine, theirs]), ['c1'], 'only the owner waits for the owner');
  assert.deepEqual(guestWaiting([mine, theirs]), ['c2'], 'only the guest waits for the guest');
  assert.notEqual(threadSeen([mine, theirs], thread, now, 'owner'),
    threadSeen([mine, theirs], thread, now, 'guest'), 'seen is counted per person');
  const guestAnswer = row(3, { attribution: AI_ATTRIBUTION, principal: 'guest', createdAt: now - 600_000 });
  assert.deepEqual(guestWaiting([mine, theirs, guestAnswer]), [], 'the guest answer settles the guest');
  assert.deepEqual(resolution([mine, theirs, guestAnswer]), ['c1'], 'the owner still waits');
  const ownerAnswer = row(4, { attribution: AI_ATTRIBUTION, createdAt: now - 900_000 });
  assert.deepEqual(resolution([mine, theirs, ownerAnswer]), [], 'the owner answer settles the owner');
  assert.deepEqual(guestWaiting([mine, theirs, ownerAnswer]), ['c2'], 'the guest still waits');
});
