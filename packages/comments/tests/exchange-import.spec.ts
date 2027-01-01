import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { mergeExchange, openLocalComments, planImport, readExchange, writeExchange } from '../src/exchange/index.js';
import { applyImport } from '../src/exchange/import.js';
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

const decline = { changed: false, deleted: false, own: false, states: false };
const acceptAll = { changed: true, deleted: true, own: true, states: true };
const reader = '00000000-0000-4000-8000-000000000001';

function draft() {
  const local = openLocalComments({ storage: null, document });
  local.setName('Ada');
  local.create({ kind: 'text', label: 'Gate', quote: 'The old gate' }, 'Keep the comment');
  return local.output('full', null);
}

it.each([
  { name: 'Eve' }, { key: '00000000-0000-4000-8000-000000000002' }, { agent: true },
] as const)('keeps the known message for an author conflict (%j)', author => {
  for (const rev of [1, 2]) {
    const original = draft();
    const changed = structuredClone(original);
    const message = changed.threads![0].messages![0];
    Object.assign(message, author, { rev }, rev > 1 && !('deleted' in message) ? { edited: message.created } : {});
    for (const [local, incoming] of [[original, changed], [changed, original]]) {
      const plan = planImport(local, incoming, reader, null);
      expect(plan.different).toEqual([expect.objectContaining({ kind: 'author', id: local.threads![0].messages![0].id })]);
      expect(plan.changed).toEqual([]);
      expect(applyImport(local, plan, reader, decline)).toEqual(local);
      const kept = applyImport(local, plan, reader, acceptAll);
      expect(kept).toEqual(local);
      expect(applyImport(kept, plan, reader, acceptAll)).toEqual(local);
      expect(mergeExchange(mergeExchange(local, incoming), incoming)).toEqual(local);
    }
  }
});

it('keeps a message in its thread across imports and merges, including replay', () => {
  const first = draft();
  const second = draft();
  const message = first.threads![0].messages![0];
  second.threads![0].messages = [message];
  for (const [local, incoming] of [[first, second], [second, first]]) {
    const keptThread = local.threads![0].id;
    const otherThread = incoming.threads![0].id;
    const plan = planImport(local, incoming, reader, null);
    expect(plan.different).toEqual([{ id: message.id, kind: 'thread', kept: keptThread, other: otherThread }]);
    expect(plan.changed).toEqual([]);
    const kept = applyImport(local, plan, reader, acceptAll);
    expect(kept).toEqual(local);
    expect(applyImport(kept, planImport(kept, incoming, reader, null), reader, acceptAll)).toEqual(kept);

    const merged = mergeExchange(local, incoming);
    expect(merged.threads?.flatMap(thread => thread.messages?.map(item => [thread.id, item]) ?? []))
      .toEqual([[keptThread, message]]);
    expect(mergeExchange(merged, incoming)).toEqual(merged);

    const tombstone = { id: message.id, deleted: true } as const;
    const deletion = { ...incoming, threads: [{ ...incoming.threads![0], messages: [tombstone] }] };
    const remove = planImport(kept, deletion, reader, null);
    expect(remove.different).toEqual([]);
    expect(remove.deleted).toEqual([message.id]);
    const removed = applyImport(kept, remove, reader, acceptAll);
    expect(removed.threads?.flatMap(thread => thread.messages ?? [])).toEqual([tombstone]);
    expect(applyImport(removed, planImport(removed, deletion, reader, null), reader, acceptAll)).toEqual(removed);
    expect(mergeExchange(local, deletion)).toEqual(removed);
  }
});

it.each(['place', 'version'] as const)('shows and requires agreement for a change to thread %s', field => {
  const first = draft();
  const second = structuredClone(first);
  if (field === 'place') second.threads![0].place = { kind: 'document' };
  else second.threads![0].version = '2';
  for (const [local, incoming] of [[first, second], [second, first]]) {
    const target = { ...incoming.threads![0], rev: 2 };
    const file = { ...incoming, threads: [target] };
    const plan = planImport(local, file, reader, null);
    const before = local.threads![0];
    expect(plan.metadata).toEqual([{ id: target.id,
      from: { place: before.place, version: before.version },
      to: { place: target.place, version: target.version } }]);
    expect(applyImport(local, plan, reader, decline)).toEqual(local);
    const stale = structuredClone(local);
    stale.threads![0].version = '3';
    expect(applyImport(stale, plan, reader, acceptAll)).toEqual(stale);
    const applied = applyImport(local, plan, reader, acceptAll);
    expect(applied).toEqual(file);
    expect(planImport(applied, file, reader, null).metadata).toEqual([]);
    expect(applyImport(applied, plan, reader, acceptAll)).toEqual(applied);
  }
});
