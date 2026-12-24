import assert from 'node:assert/strict';

type Found = Element | null | undefined;
const named = (node: Found) =>
  node ? `<${node.localName}> ${(node.getAttribute('aria-label') ?? node.textContent ?? '').trim().slice(0, 80)}` : String(node);

/**
 * The very same node of the page, or none. `assert.equal` asks for no more, but when it fails it prints the
 * whole page that the node leads to, and can take all the memory: here both nodes are named by their text.
 */
export function same(actual: Found, expected: Found, message = 'the same node'): void {
  assert.ok(actual === expected, `${message}: ${named(actual)}, expected ${named(expected)}`);
}

/** The same nodes, in the same order. */
export function sameAll(actual: readonly Found[], expected: readonly Found[], message?: string): void {
  assert.deepEqual(actual.map(named), expected.map(named), message);
  actual.forEach((node, at) => same(node, expected[at], message));
}
