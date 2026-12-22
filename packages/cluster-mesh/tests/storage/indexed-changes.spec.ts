// The comparison behind the SQLite flush: exact on any edit, and never
// opening a subtree that two roots share.

import { describe, expect, it } from 'vitest';
import { changedIndexed, putIndexed, removeIndexed, type IndexedNode } from '../../src/storage/indexed-tree.js';
import { IndexedHistory } from '../../src/storage/indexed-history.js';
import { IndexedMap } from '../../src/storage/indexed-map.js';
import { randomFrom } from './session-journal-fixture.js';

type Row = readonly [string, object | undefined, object | undefined];
const byKey = (a: Row, b: Row): number => (a[0] < b[0] ? -1 : 1);
const changesOf = (before: IndexedMap<object>, after: IndexedMap<object>): Row[] =>
  [...after.changesSince(before)].map(([key, was, now]) => [key, was?.value, now?.value]);
const fullComparison = (before: IndexedMap<object>, after: IndexedMap<object>): Row[] =>
  [...new Set([...before.keys(), ...after.keys()])]
    .filter((key) => before.get(key) !== after.get(key))
    .map((key): Row => [key, before.get(key), after.get(key)]).sort(byKey);

/** The same tree, where opening a watched node is reported. */
const watched = <V>(node: IndexedNode<V>, onOpen: () => void): IndexedNode<V> => {
  const open = <T>(value: T): T => { onOpen(); return value; };
  return {
    height: node.height, size: node.size,
    get key() { return open(node.key); }, get value() { return open(node.value); },
    get left() { return open(node.left); }, get right() { return open(node.right); },
  };
};

describe('changes between two indexed roots', () => {
  it('should equal a full comparison after random edits', () => {
    for (let seed = 1; seed <= 200; seed += 1) {
      const random = randomFrom(seed);
      const before = new IndexedMap<object>();
      const keys = 1 + random(120);
      for (let n = 0; n < random(150); n += 1) before.set(`k${random(keys)}`, { n });
      const after = before.fork();
      for (let n = 0; n < random(60); n += 1) {
        const key = `k${random(keys)}`;
        if (random(3) === 0) after.delete(key); else after.set(key, { seed, n });
      }
      const changes = changesOf(before, after);
      expect(changes, `seed ${seed}`).toEqual(fullComparison(before, after));
      expect(changes.map(([key]) => key)).toEqual(changes.map(([key]) => key).sort((a, b) => (a < b ? -1 : 1)));
    }
  });

  it('should compare unrelated, empty and equal roots', () => {
    const left = new IndexedMap<object>();
    const right = new IndexedMap<object>();
    for (let n = 0; n < 50; n += 1) { left.set(`l${n}`, {}); right.set(`r${n}`, {}); right.set(`l${n}`, {}); }
    expect(changesOf(left, right)).toEqual(fullComparison(left, right));
    expect([...right.changesSince(null)].map(([key]) => key)).toEqual([...right.keys()]);
    expect(changesOf(right, right.fork())).toEqual([]);
    expect(changesOf(right, new IndexedMap())).toHaveLength(100);
  });

  it('should never open a subtree that both roots hold', () => {
    // A root with two children that throw when opened: only the root changes.
    const refuse = (): never => { throw new Error('a shared subtree was opened'); };
    const child = (key: string) => watched(putIndexed(null, key, {}), refuse);
    const [left, right] = [child('a'), child('c')];
    const root = (value: object, right_: IndexedNode<object>): IndexedNode<object> =>
      ({ key: 'b', value, left, right: right_, height: 2, size: 3 });
    const same = {};
    expect([...changedIndexed(root(same, right), root({}, right))].map(([key]) => key)).toEqual(['b']);
    // The two versions of the right child are compared; the left one is not opened.
    const [oldRight, newRight] = [putIndexed(null, 'c', {}), putIndexed(null, 'c', {})];
    expect([...changedIndexed(root(same, oldRight), root(same, newRight))].map(([key]) => key)).toEqual(['c']);
  });

  it('should open a number of nodes that follows the edits, not the size', () => {
    const openedFor = (size: number): number => {
      let opened = 0;
      let before: IndexedNode<object> | null = null;
      for (let n = 0; n < size; n += 1) before = putIndexed(before, String(n).padStart(6, '0'), {});
      // Count the distinct nodes of the previous root whose links are read.
      const seen = new Set<unknown>();
      const views = new Map<IndexedNode<object>, IndexedNode<object>>();
      const view = (node: IndexedNode<object> | null): IndexedNode<object> | null => {
        if (!node) return null;
        const known = views.get(node);
        if (known) return known;
        const made: IndexedNode<object> = {
          key: node.key, value: node.value, height: node.height, size: node.size,
          get left() { if (!seen.has(node)) { seen.add(node); opened += 1; } return view(node.left); },
          get right() { return view(node.right); },
        };
        views.set(node, made);
        return made;
      };
      let after = putIndexed(before, `${String(size >> 1).padStart(6, '0')}-new`, {});
      after = removeIndexed(after, String(size >> 2).padStart(6, '0'))!;
      after = putIndexed(after, String(size).padStart(6, '0'), {});
      expect([...changedIndexed(view(before), view(after))]).toHaveLength(3);
      return opened;
    };
    const [small, large] = [openedFor(500), openedFor(50_000)];
    expect(small).toBeLessThan(120);
    // 100 times the size is 7 more levels.
    expect(large).toBeLessThan(small + 120);
  });

  it('should list appended and dropped history positions', () => {
    const history = new IndexedHistory<object>();
    history.push({}, {}, {});
    const next = history.fork();
    next.push({ added: 3 });
    expect([...next.changesSince(history)]).toEqual([[3, undefined, { added: 3 }]]);
    expect([...next.changesSince(null)]).toHaveLength(4);
    const dropped = [...new IndexedHistory<object>().changesSince(history)];
    expect(dropped.map(([position, , now]) => [position, now])).toEqual([[0, undefined], [1, undefined], [2, undefined]]);
  });
});
