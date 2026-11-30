import type { ActiveTab } from './types.js';
import type { PaneControllerState } from './state.js';
export type PaneRead = { generation: number; scopeKey: string; tab: ActiveTab; revision: string };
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
  if (book.pending[decisionRef] !== undefined) return { state, book, duplicate: true };
  return { state, book: { ...book, pending: { ...book.pending, [decisionRef]: { opId, decisionRef, expectedRevision, status: 'pending' } } }, duplicate: false };
}
export function applyReceipt(state: PaneControllerState, book: AnswerBook, receipt: AnswerReceipt, pendingIds: string[]): { state: PaneControllerState; book: AnswerBook; notice: string; focusKey: string } {
  const op = book.pending[receipt.decisionRef];
  if (op === undefined || op.opId !== receipt.opId) return { state, book, notice: 'No pending answer', focusKey: 'list-heading' };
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
