import { originOf } from '../../core/src/review/origin.ts';
import type { ArtifactCommentRow } from './comments.ts';

// What "waits" means, for the comments list filter and the follow question:
// a comment of the page owner, written on the page, in an open thread, with
// no AI answer after its last change, younger than seven days. The session's
// own answers never wait, so following cannot loop; an AI text the owner
// edited or approved reads ai_approved and does not wait either.
export const WAITING_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

const activity = (row: ArtifactCommentRow) => row.editedAt ?? row.createdAt;
const isAnswer = (row: ArtifactCommentRow) => {
  const origin = originOf(row.attribution);
  return origin === 'ai' || origin === 'ai_approved';
};

export function waitingComments(rows: readonly ArtifactCommentRow[], now: number): ArtifactCommentRow[] {
  const answers = rows.filter((row) => !row.archived && isAnswer(row));
  return rows.filter((row) => {
    if (row.archived || !row.isOwner || originOf(row.attribution) !== 'page') return false;
    const changed = activity(row);
    if (now - changed >= WAITING_WINDOW_MS) return false;
    return !answers.some((answer) => answer.threadId === row.threadId && answer.createdAt > changed);
  });
}

/** The numbers the follow question answers, from one reading of the comments. */
export function waitingSummary(rows: readonly ArtifactCommentRow[], now: number) {
  const waiting = waitingComments(rows, now);
  return {
    waiting: waiting.length,
    latest: waiting.reduce((max, row) => Math.max(max, activity(row)), 0),
    answeredAt: rows.filter((row) => !row.archived && isAnswer(row))
      .reduce((max: number | null, row) => max === null ? activity(row) : Math.max(max, activity(row)), null),
  };
}
