// Immutable AVL nodes: indexed updates copy only their search path. Captured
// roots share all untouched subtrees and require no historical enumeration.
export interface IndexedNode<V> {
  readonly key: string;
  readonly value: V;
  readonly left: IndexedNode<V> | null;
  readonly right: IndexedNode<V> | null;
  readonly height: number;
  readonly size: number;
}
type Tree<V> = IndexedNode<V> | null;
const height = <V>(tree: Tree<V>): number => tree?.height ?? 0;
const node = <V>(entry: { readonly key: string; readonly value: V }, left: Tree<V>, right: Tree<V>): IndexedNode<V> => Object.freeze({
  key: entry.key, value: entry.value, left, right,
  height: 1 + Math.max(height(left), height(right)),
  size: 1 + (left?.size ?? 0) + (right?.size ?? 0),
});

const balance = <V>(entry: IndexedNode<V>): IndexedNode<V> => {
  const delta = height(entry.left) - height(entry.right);
  if (delta > 1) {
    const left = entry.left!;
    if (height(left.left) < height(left.right)) {
      const pivot = left.right!;
      return node(pivot, node(left, left.left, pivot.left), node(entry, pivot.right, entry.right));
    }
    return node(left, left.left, node(entry, left.right, entry.right));
  }
  if (delta < -1) {
    const right = entry.right!;
    if (height(right.right) < height(right.left)) {
      const pivot = right.left!;
      return node(pivot, node(entry, entry.left, pivot.left), node(right, pivot.right, right.right));
    }
    return node(right, node(entry, entry.left, right.left), right.right);
  }
  return entry;
};

export const findIndexed = <V>(tree: Tree<V>, key: string): IndexedNode<V> | null => {
  let current = tree;
  while (current) {
    if (key === current.key) return current;
    current = key < current.key ? current.left : current.right;
  }
  return null;
};

export const indexedAt = <V>(tree: Tree<V>, ordinal: number): IndexedNode<V> | null => {
  if (!Number.isSafeInteger(ordinal) || ordinal < 0) return null;
  let current = tree;
  let index = ordinal;
  while (current) {
    const left = current.left?.size ?? 0;
    if (index === left) return current;
    if (index < left) current = current.left;
    else { index -= left + 1; current = current.right; }
  }
  return null;
};

export const putIndexed = <V>(tree: Tree<V>, key: string, value: V): IndexedNode<V> => {
  if (!tree) return node({ key, value }, null, null);
  if (key === tree.key) return node({ key, value }, tree.left, tree.right);
  return balance(key < tree.key
    ? node(tree, putIndexed(tree.left, key, value), tree.right)
    : node(tree, tree.left, putIndexed(tree.right, key, value)));
};

export const removeIndexed = <V>(tree: Tree<V>, key: string): Tree<V> => {
  if (!tree) return null;
  if (key < tree.key) return balance(node(tree, removeIndexed(tree.left, key), tree.right));
  if (key > tree.key) return balance(node(tree, tree.left, removeIndexed(tree.right, key)));
  if (!tree.left) return tree.right;
  if (!tree.right) return tree.left;
  let successor = tree.right;
  while (successor.left) successor = successor.left;
  return balance(node(successor, tree.left, removeIndexed(tree.right, successor.key)));
};

export function* indexedEntries<V>(tree: Tree<V>): IterableIterator<[string, V]> {
  if (!tree) return;
  yield* indexedEntries(tree.left);
  yield [tree.key, tree.value];
  yield* indexedEntries(tree.right);
}

type Change<V> = readonly [key: string, before: Tree<V>, after: Tree<V>];
interface Step<V> { readonly node: IndexedNode<V>; readonly opened: boolean; }
const openTop = <V>(pending: Step<V>[]): void => {
  const { node: top } = pending.pop()!;
  if (top.right) pending.push({ node: top.right, opened: false });
  pending.push({ node: top, opened: true });
  if (top.left) pending.push({ node: top.left, opened: false });
};

/** Keys whose value object differs between two roots, in key order. Both
 * roots are walked together and a subtree held by both is skipped unopened,
 * so the cost follows the edits between them and not their size. At the same
 * position the taller side is opened first, and equal heights open both. */
export function* changedIndexed<V>(before: Tree<V>, after: Tree<V>): IterableIterator<Change<V>> {
  const left: Step<V>[] = before ? [{ node: before, opened: false }] : [];
  const right: Step<V>[] = after ? [{ node: after, opened: false }] : [];
  while (left.length > 0 || right.length > 0) {
    const a = left.at(-1);
    const b = right.at(-1);
    if (a && b && a.opened === b.opened && a.node === b.node) { left.pop(); right.pop(); continue; }
    const leftHeight = a && !a.opened ? a.node.height : 0;
    const rightHeight = b && !b.opened ? b.node.height : 0;
    if (leftHeight > 0 || rightHeight > 0) {
      if (leftHeight >= rightHeight) openTop(left);
      if (rightHeight >= leftHeight) openTop(right);
      continue;
    }
    if (a && (!b || a.node.key < b.node.key)) { left.pop(); yield [a.node.key, a.node, null]; continue; }
    if (b && (!a || b.node.key < a.node.key)) { right.pop(); yield [b.node.key, null, b.node]; continue; }
    left.pop(); right.pop();
    if (a!.node.value !== b!.node.value) yield [a!.node.key, a!.node, b!.node];
  }
}
