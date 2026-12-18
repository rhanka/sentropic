import { test } from 'node:test';
import assert from 'node:assert/strict';
import { advance, CursorSeal } from '../../src/chat/cursor.ts';

test('seals a view-local frontier under 512 bytes even with eight wide positions', () => {
  const seal = new CursorSeal();
  const max = Number.MAX_SAFE_INTEGER;
  const open = new Map(Array.from({ length: 8 }, (_, i) =>
    ['turn-' + i, { ordinal: max - 8 + i, sequence: max }] as const));
  const cursor = seal.seal('owner/tab', 'a'.repeat(16), max, { ordinal: max, open });
  assert.ok(cursor.length < 512);
  assert.ok(seal.authentic('owner/tab', cursor));
  assert.ok(!new CursorSeal().authentic('owner/tab', cursor));
  for (const scope of ['owner/tab2', 'other/tab']) assert.ok(!seal.authentic(scope, cursor));
  for (const bad of ['', 'x', cursor + '=', cursor.slice(1), 'x'.repeat(512),
    (cursor[0] === 'a' ? 'b' : 'a') + cursor.slice(1)]) assert.ok(!seal.authentic('owner/tab', bad));
});

test('eight open turns allow a closed snapshot, then require resync for a ninth turn', () => {
  let frontier = { ordinal: 0, open: new Map() };
  for (let i = 0; i < 8; i++) frontier = advance(frontier, { streamId: String(i), sequence: 1 }, false)!;
  const control = advance(frontier, { streamId: 'control', sequence: 1 }, true)!;
  assert.equal(control.open.size, 8);
  assert.equal(control.ordinal, 9);
  assert.equal(advance(control, { streamId: 'new', sequence: 1 }, false), undefined);
  assert.equal(advance(control, { streamId: '2', sequence: 3 }, false), undefined);
  const next = advance(control, { streamId: '2', sequence: 2 }, true)!;
  assert.equal(advance(next, { streamId: 'new', sequence: 1 }, false)?.open.size, 8);
});
