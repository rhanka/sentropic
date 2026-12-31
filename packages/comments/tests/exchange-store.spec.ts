import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import {
  openLocalComments, readExchange, writeExchange, type DocumentView, type StorageLike,
} from '../src/exchange/index.js';

const document = { id: 'garden', title: 'Garden notebook', version: '1' };
const storageKey = 'sentropic.comments.v1:garden';
const memory = () => {
  const values = new Map<string, string>();
  let listener: ((key: string | null) => void) | undefined;
  let quota = false;
  const storage: StorageLike = {
    getItem: key => values.get(key) ?? null,
    setItem(key, value) { if (quota) throw new Error('quota'); values.set(key, value); },
    removeItem: key => { values.delete(key); },
    onChange: handler => { listener = handler; return () => { listener = undefined; }; },
  };
  return { values, storage, change: (key: string) => listener?.(key), full: (value: boolean) => { quota = value; } };
};

it('keeps comment edits and deletion marks across openings and refuses changes on a closed thread', () => {
  const { storage } = memory();
  const first = openLocalComments({ storage, document });
  first.setName('Reader');
  const thread = first.create({ kind: 'document' }, 'First comment');
  const id = thread.messages![0].id;
  first.setState(thread.id, 'closed');
  expect(() => first.edit(id, 'A change')).toThrow(expect.objectContaining({ code: 'no-right' }));
  const second = openLocalComments({ storage, document });
  expect(second.person()).toEqual(first.person());
  second.setState(thread.id, 'open');
  expect(second.edit(id, 'A change')).toMatchObject({ rev: 2, text: 'A change' });
  second.remove(id);
  expect(second.list()).toEqual([]);
  expect(readExchange(writeExchange(second.output('full', null))).threads![0].messages).toEqual([{ id, deleted: true }]);
  expect(second.status().uncopied).toBe(2);
  second.copied();
  expect(second.status().uncopied).toBe(0);
});

it('retains a damaged value and continues from memory while storage is unavailable', () => {
  const mem = memory();
  mem.values.set(storageKey, 'invalid entry');
  mem.full(true);
  const local = openLocalComments({ storage: mem.storage, document });
  local.setName('Reader');
  local.create({ kind: 'document' }, 'Pending comment');
  expect(local.status()).toMatchObject({ persisted: false, damaged: 1 });
  expect(mem.values.get(storageKey)).toBe('invalid entry');
  mem.full(false);
  local.create({ kind: 'document' }, 'Second comment');
  expect(local.damagedFiles()).toEqual(['invalid entry']);
  expect(mem.values.get(storageKey + ':damaged-1')).toBe('invalid entry');
  expect(local.status().persisted).toBe(true);
  expect(local.list()).toHaveLength(2);
});

it('handles erasure from another open copy without restoring its entry', () => {
  const mem = memory();
  const local = openLocalComments({ storage: mem.storage, document });
  local.setName('Reader');
  const key = local.person().key;
  local.create({ kind: 'document' }, 'Comment');
  mem.storage.removeItem(storageKey);
  mem.change(storageKey);
  expect(local.list()).toEqual([]);
  expect(local.person().key).not.toBe(key);
  expect(mem.values.has(storageKey)).toBe(false);
});

it('edits a choice in place and opens a separate thread on a later version', () => {
  const view: DocumentView = { ...document, mark: 'open',
    passage: id => id === 'water' ? { words: 'Which water?', label: 'Water', part: 'question',
      mark: 'open', options: [{ id: 'rain', label: 'Rain' }, { id: 'tap', label: 'Tap' }] } : null };
  const local = openLocalComments({ storage: null, document });
  local.setName('Reader');
  const first = local.answer('water', ['rain'], '', view);
  expect(local.answer('water', ['tap'], '', view)).toMatchObject({ id: first.id, rev: 2,
    choice: [{ id: 'tap', words: 'Tap' }] });
  expect(local.answer('water', ['rain'], '', { ...view, version: '2' }).id).not.toBe(first.id);
  expect(local.list().map(thread => thread.version).sort()).toEqual(['1', '2']);
});

it('keeps a different document separate and refuses unchecked changes under the local key', () => {
  const fixture = readFileSync(new URL('./fixtures/exchange/full.yaml', import.meta.url), 'utf8');
  const local = openLocalComments({ storage: null, document });
  local.setName('Reader');
  const thread = local.create({ kind: 'document' }, 'Original');
  const file = local.output('full', null);
  Object.assign(file.threads![0].messages![0], { text: 'Changed', rev: 2, edited: '2027-03-08T07:30:00.000Z' });
  const plan = local.plan(writeExchange(file), null);
  expect(plan.own).toEqual([thread.messages![0].id]);
  local.apply(plan, { changed: true, deleted: true, own: false });
  expect(local.list()[0].messages![0]).toMatchObject({ text: 'Original' });
  local.apply(local.plan(fixture, null), { changed: false, deleted: false, own: false });
  expect(local.list()).toHaveLength(1);
  expect(local.others().map(other => other.document.id)).toEqual(['gdn-7vhstl']);
});
