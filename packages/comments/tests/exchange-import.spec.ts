import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { openLocalComments, readExchange, writeExchange } from '../src/exchange/index.js';
import type { ImportPlan } from '../src/exchange/index.js';

const document = { id: 'garden', title: 'Garden notebook', version: '1' };

it.each(['open', 'closed'] as const)('requires acceptance to import an existing thread as %s', state => {
  const local = openLocalComments({ storage: null, document });
  local.setName('Reader');
  const { id } = local.create({ kind: 'document' }, 'Keep the comment');
  const from = state === 'open' ? 'closed' : 'open';
  local.setState(id, from);
  const file = local.output('full', null);
  const thread = file.threads![0];
  Object.assign(thread, { state, rev: state === 'open' ? thread.rev : thread.rev + 1 });
  const plan = local.plan(writeExchange(file), null);
  const accept = { changed: false, deleted: false, own: false, states: false };
  local.apply(plan, accept);
  expect(local.list()[0]).toMatchObject({ state: from, messages: [{ text: 'Keep the comment' }] });
  expect(plan.states).toEqual([{ id, from, to: state }]);
  local.apply(plan, { ...accept, states: true });
  expect(local.list()[0]).toEqual(thread);
});

it('does not apply a closing or reopening that appeared after the plan', () => {
  const local = openLocalComments({ storage: null, document });
  local.setName('Reader');
  const { id } = local.create({ kind: 'document' }, 'Keep the comment');
  const file = local.output('full', null);
  file.threads![0].rev += 3;
  const plan = local.plan(writeExchange(file), null);
  expect(plan.states).toEqual([]);
  local.setState(id, 'closed');
  local.apply(plan, { changed: false, deleted: false, own: false, states: true });
  expect(local.list()[0].state).toBe('closed');
});

it('leaves the thread open when an older import plan has no states list', () => {
  const local = openLocalComments({ storage: null, document });
  local.setName('Reader');
  local.create({ kind: 'document' }, 'Keep the comment');
  const file = local.output('full', null);
  const thread = file.threads![0];
  thread.state = 'closed';
  thread.rev++;
  const plan: Partial<ImportPlan> = local.plan(writeExchange(file), null);
  expect(plan.states).toHaveLength(1);
  delete plan.states;
  local.apply(plan as ImportPlan, { changed: false, deleted: false, own: false, states: true });
  expect(local.list()[0].state).toBe('open');
});

it('uses the target document identity when checking a first foreign import', () => {
  const local = openLocalComments({ storage: null, document });
  local.setName('Reader');
  local.create({ kind: 'document' }, 'A note for the garden');
  const incoming = local.output('full', null);
  incoming.document = { ...document, id: 'orchard' };
  const plan = local.plan(writeExchange(incoming), null);
  expect(plan.own).toEqual([]);
  expect(plan.otherDocument).toBe(true);
  local.apply(plan, { changed: false, deleted: false, own: false, states: false });
  expect(local.others()).toEqual([incoming]);
});

it('puts a third answer in the oldest open thread for its version', () => {
  const question = 'gdn-xaz5p5';
  const text = 'Should the gate open on Fridays too?';
  const initial = readFileSync(new URL('./fixtures/exchange/merge-7-two-answers-result.yaml', import.meta.url), 'utf8');
  const file = readExchange(initial);
  const view = { ...file.document, version: '1.1', mark: 'internal' as const, passage: () => ({
    part: 'question' as const, words: text, label: 'Gate', mark: 'open' as const,
    options: [{ id: 'gdn-b4v6qx', label: 'No' }],
  }) };
  const local = openLocalComments({ storage: null, document: file.document, initial });
  local.setName('Reader');
  const result = local.answer(question, ['gdn-b4v6qx'], '', view);
  expect(local.list()).toHaveLength(2);
  expect(local.list().find(thread => thread.id === file.threads![0].id)?.messages).toContainEqual(result);
});
