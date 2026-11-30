import type { ActiveTab } from './types.js';
import type { PaneControllerState } from './state.js';
export type PaneRead = { generation: number; scopeKey: string; tab: ActiveTab; revision: string };
// revision folds principal, node and visibility: a new principal, node binding or grant produces a new
// revision, so any in-flight completion for an older revision is stale. The caller owns generation and
// bumps it on every scope or tab change, which gives A-B-A protection on top of the revision match.
export function acceptRead(current: PaneRead, completion: PaneRead): boolean {
  return completion.generation === current.generation && completion.scopeKey === current.scopeKey && completion.tab === current.tab && completion.revision === current.revision;
}
export type AnswerOp = { opId: string; decisionRef: string; expectedRevision: string; status: 'pending' | 'committed' | 'conflict' };
export type AnswerBook = { pending: Record<string, AnswerOp>; settled: string[] };
export type AnswerReceipt = { decisionRef: string; opId: string; outcome: 'committed' | 'conflict' };
export function createAnswerBook(): AnswerBook {
  return { pending: {}, settled: [] };
}
export function setAnswerDraft(state: PaneControllerState, decisionRef: string, text: string): PaneControllerState {
  return { ...state, answerDrafts: { ...state.answerDrafts, [decisionRef]: text } };
}
export function submitAnswer(state: PaneControllerState, book: AnswerBook, decisionRef: string, expectedRevision: string, opId: string): { state: PaneControllerState; book: AnswerBook; duplicate: boolean } {
  const existing = book.pending[decisionRef];
  if (existing !== undefined && existing.status === 'pending') return { state, book, duplicate: true };
  // A conflicted entry never retries itself: a fresh operation (new opId and revision) supersedes it.
  // The permitted draft is kept either way.
  return { state, book: { ...book, pending: { ...book.pending, [decisionRef]: { opId, decisionRef, expectedRevision, status: 'pending' } } }, duplicate: false };
}
export function applyReceipt(state: PaneControllerState, book: AnswerBook, receipt: AnswerReceipt, pendingIds: string[]): { state: PaneControllerState; book: AnswerBook; notice: string; focusKey: string | null } {
  const op = book.pending[receipt.decisionRef];
  if (op === undefined || op.opId !== receipt.opId) return { state, book, notice: 'No pending answer', focusKey: state.focusedKey };
  if (receipt.outcome === 'conflict') {
    const pending = { ...book.pending, [receipt.decisionRef]: { ...op, status: 'conflict' as const } };
    return { state, book: { ...book, pending }, notice: 'Answer conflict, refresh required', focusKey: receipt.decisionRef };
  }
  const settled = book.settled.includes(receipt.decisionRef) ? book.settled : [...book.settled, receipt.decisionRef];
  const { [receipt.decisionRef]: _dropped, ...rest } = book.pending;
  const { [receipt.decisionRef]: _draft, ...drafts } = state.answerDrafts;
  const next = pendingIds.find((id) => !settled.includes(id)) ?? null;
  return { state: { ...state, answerDrafts: drafts }, book: { pending: rest, settled }, notice: next === null ? 'No pending decisions' : 'Answer recorded', focusKey: next ?? 'list-heading' };
}
