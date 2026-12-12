import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mountRemote } from '../src/ui/catalogue/index.ts';
import { browserFixture, button, opened, snapshotEnd, snapshotPart, work } from './fixtures/ui/browser.ts';

test('should publish independent node snapshots atomically and display omitted sessions', async (t) => {
  const fixture = browserFixture();
  const app = mountRemote(fixture.root, fixture);
  t.after(async () => { app.dispose(); await fixture.window.happyDOM.close(); });
  const [socket] = fixture.sockets;
  socket.ready();
  assert.deepEqual(socket.sent[0], {
    t: 'credit', ch: 1, receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 8, sendLimitBytes: 131072,
  });
  socket.emit(snapshotPart(1, 'desk', 'a', [work]));
  assert.doesNotMatch(fixture.root.textContent!, /Build review/);
  socket.emit(snapshotEnd(2, 'desk', 'a', 3));
  socket.emit(snapshotPart(3, 'laptop', 'b', [{ ...work, name: 'Read only', operable: false }]));
  socket.emit(snapshotEnd(4, 'laptop', 'b'));
  socket.emit(snapshotPart(5, 'desk', 'c', [{ ...work, name: '<b>Replacement</b>' }]));
  assert.match(fixture.root.textContent!, /Build review.*3 sessions omitted/s);
  socket.emit(snapshotEnd(6, 'desk', 'c'));
  assert.match(fixture.root.textContent!, /<b>Replacement<\/b>/);
  assert.equal(fixture.root.querySelector('b'), null);
  assert.doesNotMatch(fixture.root.textContent!, /Build review|sessions omitted/);
  assert.match(fixture.root.textContent!, /Read only.*Terminal unavailable/s);
  assert.equal(fixture.root.querySelectorAll('ul button').length, 1);
});

test('should purge old rows, staged data, terminal and late socket callbacks when switching tenants', async (t) => {
  const fixture = browserFixture();
  const app = mountRemote(fixture.root, fixture);
  t.after(async () => { app.dispose(); await fixture.window.happyDOM.close(); });
  const [previous] = fixture.sockets;
  previous.ready();
  previous.emit(snapshotPart(1, 'desk', 'a', [work]));
  previous.emit(snapshotEnd(2, 'desk', 'a'));
  button(fixture.root, work.name!).click();
  previous.emit(opened);
  previous.emit(snapshotPart(3, 'desk', 'pending', [{ ...work, name: 'Old staged title' }]));
  app.switchTenant();
  assert.equal(previous.closed, true);
  assert.deepEqual(previous.sent.at(-1), { t: 'term.close', ch: 2, sid: work.sid });
  assert.equal(fixture.surfaces[0].disposed, true);
  const next = fixture.sockets[1];
  next.ready();
  previous.emit(snapshotEnd(4, 'desk', 'pending'));
  previous.handlers.close();
  next.emit(snapshotPart(1, 'desk', 'a', [{ ...work, name: 'Other tenant' }]));
  next.emit(snapshotEnd(2, 'desk', 'a'));
  assert.doesNotMatch(fixture.root.textContent!, /Build review|Old staged title|Connection closed/);
  assert.match(fixture.root.textContent!, /Other tenant/);
  assert.equal(fixture.root.querySelector('[aria-label="Terminal output"]'), null);
  assert.equal(fixture.window.localStorage.length + fixture.window.sessionStorage.length, 0);
});
