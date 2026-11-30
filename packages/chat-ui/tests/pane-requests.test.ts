import { describe, expect, it } from 'vitest';
import { acceptRead, applyReceipt, createAnswerBook, setAnswerDraft, submitAnswer, type PaneRead } from '../src/pane/requests.js';
import { createPaneState, type PaneControllerState } from '../src/pane/state.js';
import type { PaneScope } from '../src/pane/types.js';

const SCOPE: PaneScope = { kind: 'workspace', tenantId: 't1', workspaceId: 'w-opendb' };
const read = (generation: number, scope = 'workspace:t1/w-opendb', tab: PaneRead['tab'] = 'decisions'): PaneRead => ({ generation, scopeKey: scope, tab, revision: 'rev-7' });
const phone = (): PaneControllerState => ({ ...createPaneState({ scope: SCOPE, conversationId: 'conv-1' }), activeTab: 'decisions', drawerOpen: true, conversationDraft: 'hello', answerDrafts: { dA: 'choice-a', dB: 'choice-b' } });

describe('pane requests — stale reads and answer receipts', () => {
  it('ignores late reads across A-B-A reselection, accepts only the current generation', () => {
    const first = read(1);
    expect(acceptRead(read(3), first)).toBe(false);
    expect(acceptRead(read(3), read(2, 'agent:t1/w-opendb/agent-b'))).toBe(false);
    expect(acceptRead(read(3), read(3))).toBe(true);
    expect(acceptRead(read(3), { ...read(3), revision: 'rev-8' })).toBe(false);
  });
  it('suspends a second submit for the same decision without replacing the operation', () => {
    const book = createAnswerBook();
    const once = submitAnswer(phone(), book, 'dA', 'rev-7', 'op-1');
    expect(once.duplicate).toBe(false);
    const twice = submitAnswer(once.state, once.book, 'dA', 'rev-7', 'op-2');
    expect(twice.duplicate).toBe(true);
    expect(twice.book.pending['dA'].opId).toBe('op-1');
  });
  it('commits the phone answer while preserving list, draft and selection', () => {
    const s = phone();
    const submitted = submitAnswer(s, createAnswerBook(), 'dA', 'rev-7', 'op-1');
    const done = applyReceipt(submitted.state, submitted.book, { decisionRef: 'dA', opId: 'op-1', outcome: 'committed' }, ['dA', 'dB']);
    expect(done.book.settled).toEqual(['dA']);
    expect(done.state.scope).toEqual(SCOPE);
    expect(done.state.activeTab).toBe('decisions');
    expect(done.state.drawerOpen).toBe(true);
    expect(done.state.conversationId).toBe('conv-1');
    expect(done.state.conversationDraft).toBe('hello');
    expect(done.state.answerDrafts).toEqual({ dB: 'choice-b' });
    expect(done.notice).toBe('Answer recorded');
    expect(done.focusKey).toBe('dB');
    const submittedB = submitAnswer(done.state, done.book, 'dB', 'rev-7', 'op-9');
    const last = applyReceipt(submittedB.state, submittedB.book, { decisionRef: 'dB', opId: 'op-9', outcome: 'committed' }, ['dA', 'dB']);
    expect(last.book.pending['dB']).toBeUndefined();
    expect(last.book.settled).toEqual(['dA', 'dB']);
    expect(last.notice).toBe('No pending decisions');
    expect(last.focusKey).toBe('list-heading');
  });
  it('keeps drawer, scope, tab and draft on conflict, and ignores unknown receipts', () => {
    const s = phone();
    const submitted = submitAnswer(s, createAnswerBook(), 'dA', 'rev-7', 'op-1');
    const conflicted = applyReceipt(submitted.state, submitted.book, { decisionRef: 'dA', opId: 'op-1', outcome: 'conflict' }, ['dA', 'dB']);
    expect(conflicted.book.pending['dA'].status).toBe('conflict');
    expect(conflicted.book.settled).toEqual([]);
    expect(conflicted.state.answerDrafts).toEqual({ dA: 'choice-a', dB: 'choice-b' });
    expect(conflicted.state.scope).toEqual(SCOPE);
    expect(conflicted.focusKey).toBe('dA');
    const stray = applyReceipt(s, conflicted.book, { decisionRef: 'dA', opId: 'op-stale', outcome: 'committed' }, ['dA']);
    expect(stray.book.settled).toEqual([]);
    expect(stray.notice).toBe('No pending answer');
  });
  it('retries a conflicted answer with a fresh operation and revision', () => {
    const submitted = submitAnswer(phone(), createAnswerBook(), 'dA', 'rev-7', 'op-1');
    const conflicted = applyReceipt(submitted.state, submitted.book, { decisionRef: 'dA', opId: 'op-1', outcome: 'conflict' }, ['dA', 'dB']);
    const retry = submitAnswer(conflicted.state, conflicted.book, 'dA', 'rev-8', 'op-2');
    expect(retry.duplicate).toBe(false);
    expect(retry.book.pending['dA'].opId).toBe('op-2');
    expect(retry.book.pending['dA'].expectedRevision).toBe('rev-8');
    expect(retry.state.answerDrafts).toEqual({ dA: 'choice-a', dB: 'choice-b' });
    const done = applyReceipt(retry.state, retry.book, { decisionRef: 'dA', opId: 'op-2', outcome: 'committed' }, ['dA', 'dB']);
    expect(done.book.settled).toEqual(['dA']);
    expect(done.state.answerDrafts).toEqual({ dB: 'choice-b' });
    expect(done.notice).toBe('Answer recorded');
    expect(done.focusKey).toBe('dB');
  });
  it('leaves focus untouched on unmatched receipts after reselection', () => {
    const s = { ...phone(), focusedKey: 'dB' as string | null };
    const stray = applyReceipt(s, createAnswerBook(), { decisionRef: 'dA', opId: 'op-stale', outcome: 'committed' }, ['dA']);
    expect(stray.book.settled).toEqual([]);
    expect(stray.notice).toBe('No pending answer');
    expect(stray.focusKey).toBe('dB');
    expect(stray.state.scope).toEqual(SCOPE);
  });
  it('keys answer drafts by decision, separate from the conversation draft', () => {
    const s = setAnswerDraft(phone(), 'dC', 'choice-c');
    expect(s.answerDrafts['dC']).toBe('choice-c');
    expect(s.conversationDraft).toBe('hello');
    expect(s.scope).toEqual(SCOPE);
  });
});
