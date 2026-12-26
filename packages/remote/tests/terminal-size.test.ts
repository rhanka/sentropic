import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LARGEST, gridOf } from '../src/ui/terminal/size.ts';

test('should take the size of a terminal that a page can draw, and only its two numbers', () => {
  for (const size of [{ cols: 1, rows: 1 }, { cols: 80, rows: 24 }, { cols: 254, rows: 68 }, LARGEST]) {
    assert.deepEqual(gridOf({ ...size, title: 'desk' }), size);
  }
});

test('should refuse any other size', () => {
  const { cols, rows } = LARGEST;
  // A terminal that nobody sized says the largest number that its field holds.
  const refused = [0, -1, 80.5, NaN, Infinity, 2 ** 53, 65_535, '80', null, undefined];
  for (const value of [...refused, cols + 1]) assert.equal(gridOf({ cols: value, rows: 24 }), undefined, `${value} columns`);
  for (const value of [...refused, rows + 1]) assert.equal(gridOf({ cols: 80, rows: value }), undefined, `${value} rows`);
  for (const size of [undefined, null, {}, [], '80x24', 80, { cols: 80 }, { rows: 24 }, [80, 24]]) assert.equal(gridOf(size), undefined, JSON.stringify(size));
});
