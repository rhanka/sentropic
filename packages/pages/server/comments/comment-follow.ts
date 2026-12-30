import { createHash } from 'node:crypto';
import { originOf } from '../../core/src/review/origin.ts';
import type { ArtifactCommentRow } from './comments.ts';

// What waits, in one thread: a comment of the page owner, written on the page,
// in an open thread, with no AI answer after its last change. Seven days count
// from the newest such comment of the thread. AI answers never wait.
export const WAITING_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export const activityOf = (row: ArtifactCommentRow) => row.editedAt ?? row.createdAt;
const isAnswer = (row: ArtifactCommentRow) => {
  const origin = originOf(row.attribution);
  return origin === 'ai' || origin === 'ai_approved';
};

export function waitingComments(rows: readonly ArtifactCommentRow[], now: number): ArtifactCommentRow[] {
  const threads = new Map<string, ArtifactCommentRow[]>();
  for (const row of rows) {
    const group = threads.get(row.threadId);
    if (group) group.push(row); else threads.set(row.threadId, [row]);
  }
  const waiting: ArtifactCommentRow[] = [];
  for (const group of threads.values()) {
    const answers = group.filter((row) => !row.archived && isAnswer(row));
    const candidates = group.filter((row) => !row.archived && row.isOwner &&
      originOf(row.attribution) === 'page' &&
      !answers.some((answer) => answer.createdAt > activityOf(row)));
    if (!candidates.length) continue;
    const newest = candidates.reduce((max, row) => Math.max(max, activityOf(row)), 0);
    if (now - newest >= WAITING_WINDOW_MS) continue;
    waiting.push(...candidates);
  }
  return waiting;
}

/** The digest of the waiting comments of one thread: their identifiers and revisions, sorted. */
export function seenOf(waiting: readonly ArtifactCommentRow[]): string | null {
  if (!waiting.length) return null;
  const pairs = waiting.map((row) => [row.commentId, row.revision ?? '', activityOf(row)])
    .sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
  return createHash('sha256').update(JSON.stringify(pairs)).digest('hex');
}

export function threadSeen(rows: readonly ArtifactCommentRow[], threadId: string, now: number): string | null {
  return seenOf(waitingComments(rows.filter((row) => row.threadId === threadId), now));
}

/** Marks each waiting row with the seen of its thread (fresh readings, built by the caller). */
export function stampWaiting(rows: ArtifactCommentRow[], now: number): ArtifactCommentRow[] {
  const threads = new Map<string, ArtifactCommentRow[]>();
  for (const row of waitingComments(rows, now)) {
    const group = threads.get(row.threadId);
    if (group) group.push(row); else threads.set(row.threadId, [row]);
  }
  for (const group of threads.values()) {
    const seen = seenOf(group)!;
    for (const row of group) row.seen = seen;
  }
  return rows;
}

/** The numbers the follow question answers, from one reading of the comments. */
export function waitingSummary(rows: readonly ArtifactCommentRow[], now: number) {
  const waiting = waitingComments(rows, now);
  return {
    waiting: waiting.length,
    latest: waiting.reduce((max, row) => Math.max(max, activityOf(row)), 0),
    answeredAt: rows.filter((row) => !row.archived && isAnswer(row))
      .reduce((max: number | null, row) => max === null ? activityOf(row) : Math.max(max, activityOf(row)), null),
  };
}
