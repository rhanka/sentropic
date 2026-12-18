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

import { ChatViews } from '../../src/chat/views.ts';
const owner = { siteSessionId: 'site', userId: 'user', tenantId: 'tenant', meshId: 'mesh' };
const view = { connectionId: 'connection', channelId: 'channel', sid: 's', chatViewRef: 'v' };
const next = { ...view, chatViewRef: 'next' };

test('only an authenticated parked channel can carry a checkpoint to a new mapping', () => {
  for (const change of [{}, { channelId: 'other' }, { shareRevision: 'new' }, { connectionId: 'other' }]) {
    const views = new ChatViews();
    const { feed } = views.open(owner, view, 0)!;
    feed.receive({ sid: 's', producer: 'p', cliSeq: 1, kind: 'content_delta',
      payload: { turnId: 'turn', sequence: 1, data: { delta: 'part' } } }, 0);
    const cursor = feed.store.head.cursor;
    views.park(view, 1);
    assert.equal(views.get(view), undefined);
    const reopened = views.open(owner, { ...next, ...change }, 2, cursor)!;
    assert.equal(reopened.continued, Object.keys(change).length === 0);
    assert.notEqual(reopened.feed.store.head.cursor, cursor);
    assert.equal(reopened.feed.store.lookup(cursor, 2), undefined);
    assert.equal(reopened.feed.store.head.cliSeq, reopened.continued ? 1 : 0);
  }
});

test('expired parking and cross-owner cursors become visible gaps', () => {
  for (const at of [1, 30_000]) {
    const views = new ChatViews();
    const { feed } = views.open(owner, view, 0)!;
    const cursor = feed.store.head.cursor;
    views.park(view, 0);
    const session = at === 1 ? { ...owner, siteSessionId: 'another' } : owner;
    assert.equal(views.open(session, next, at, cursor)?.feed.reason, 'gap');
  }
});
