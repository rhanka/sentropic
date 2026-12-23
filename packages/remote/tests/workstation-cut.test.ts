import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AWAY_MS } from '../src/ui/terminal/view.ts';
import { terminal } from './fixtures/broker/scenario.ts';
import { address, browserFixture, button, opened, snapshotEnd, snapshotPart, work } from './fixtures/ui/browser.ts';
import { joined } from './fixtures/ui/joined.ts';
import { mountRemote } from '../src/ui/catalogue/index.ts';

const timeout = 5_000;
const offline = (catSeq: number) => ({ t: 'cat.snapshot.end', ch: 1, catSeq, nodeId: 'desk', snapId: 'cut', partCount: 0,
  totalRows: 0, truncatedRows: 0, offline: true }) as const;

test('a short cut of the workstation keeps the terminal, its content and its control', { timeout }, async t => {
  const j = await joined(t);
  const page = j.pages[0];
  const before = page.sent.length;
  const given = () => page.sent.slice(before).filter(record => record.t !== 'credit');
  j.drop();
  assert.deepEqual(j.shown(), { panels: 1, text: 'before the cut', status: 'Reconnecting…' });
  assert.deepEqual(given(), [], 'the page gives nothing up');
  j.type();
  assert.deepEqual(given(), [], 'nothing typed leaves during the cut');

  const back = j.s.node();
  const again = back.socket.last('term.open');
  assert.equal(again.afterSeq, 1, 'the output resumes where it stopped');
  back.opened(again.ch, 7);
  back.receive({ t: 'term.in.ack', ch: again.ch, inSeq: 1, result: 'applied' });
  back.receive({ t: 'term.in.synced', ch: again.ch, sid: terminal.sid, epoch: 7, syncedThroughInSeq: 1, evicted: false });
  j.output(back, 2, ', after it');
  assert.equal(j.shown().status, 'Reconnecting…', 'the list has not confirmed the session yet');
  j.type();
  assert.equal(back.socket.all('term.in').length, 0);

  back.catalogue();
  j.pump();
  assert.deepEqual(j.shown(), { panels: 1, text: 'before the cut, after it', status: 'You have control' });
  assert.equal(j.f.surfaces.length, 1, 'the same screen all along');
  j.type();
  assert.equal(back.socket.all('term.in').length, 1);
  assert.equal(page.sent.some(({ t: type }) => type === 'term.close' || type === 'resume'), false);
});

test('a session withdrawn during the cut closes when the workstation returns', { timeout }, async t => {
  const j = await joined(t);
  j.drop();
  const back = j.s.node();
  back.receive({ v: 1, ch: 1, s: 1, catSeq: 1, t: 'cat.snapshot.end', nodeId: 'node', snapId: 'none', partCount: 0,
    totalRows: 0, truncatedRows: 0 }, 180);
  j.pump();
  assert.equal(j.shown().panels, 0);
  assert.equal(j.f.surfaces[0].disposed, true);
});
