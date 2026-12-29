import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { waitingComments, waitingSummary, WAITING_WINDOW_MS } from '../server/comments/comment-follow.ts';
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
const resolution = (rows: ArtifactCommentRow[]) => waitingComments(rows, now).map((r) => r.body).sort();

test('another reader, an AI text and an approved AI text do not wait', () => {
  assert.deepEqual(waitingComments([row(1, { principal: 'guest', isOwner: false })], now), []);
  assert.deepEqual(waitingComments([row(1, { attribution: AI_ATTRIBUTION })], now), []);
  assert.deepEqual(waitingComments([row(1, { attribution: AI_APPROVED_SAME_TEXT_ATTRIBUTION })], now), []);
  assert.deepEqual(resolution([row(1)]), ['c1']);
});

test('an answered or closed comment does not wait; a removed answer does not count', () => {
  const answer = row(2, { attribution: AI_ATTRIBUTION, createdAt: now - 60_000 });
  assert.deepEqual(waitingComments([row(1), answer], now), []);
  const approved = row(2, { attribution: AI_APPROVED_SAME_TEXT_ATTRIBUTION, createdAt: now - 60_000 });
  assert.deepEqual(waitingComments([row(1), approved], now), []);
  assert.deepEqual(resolution([row(1), { ...answer, archived: true }]), ['c1']);
  assert.deepEqual(waitingComments([row(1, { archived: true })], now), []);
});

test('an edit after the answer waits again, an older answer does not hide it', () => {
  const answer = row(2, { attribution: AI_ATTRIBUTION, createdAt: now - 1_800_000 });
  const edited = row(1, { editedAt: now - 600_000 });
  assert.deepEqual(resolution([edited, answer]), ['c1']);
  const stale = row(1, { createdAt: now - 7_200_000 });
  assert.deepEqual(resolution([stale, answer]), [], 'the answer counts for everything written before it in the thread');
});

test('a comment of seven days or more does not wait, a younger edit of it does', () => {
  assert.deepEqual(waitingComments([row(1, { createdAt: now - WAITING_WINDOW_MS })], now), []);
  assert.deepEqual(resolution([row(1, { createdAt: now - WAITING_WINDOW_MS + 1 })]), ['c1']);
  assert.deepEqual(resolution([row(1, { createdAt: now - 8 * 24 * 3_600_000, editedAt: now - 60_000 })]), ['c1']);
});

test('the summary counts the waiting comments and names the newest answer', () => {
  const answer = row(3, { attribution: AI_ATTRIBUTION, createdAt: now - 120_000, editedAt: now - 60_000 });
  const other = row(2, { threadId: randomUUID() });
  assert.deepEqual(waitingSummary([row(1), other, answer], now),
    { waiting: 1, latest: other.createdAt, answeredAt: now - 60_000 },
    'the answer covers its own thread only; the newest answer counts by its last change');
  assert.deepEqual(waitingSummary([], now), { waiting: 0, latest: 0, answeredAt: null });
});
