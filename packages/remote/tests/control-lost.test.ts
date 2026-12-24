import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TrunkRecord } from '../src/broker/protocol.ts';
import { b64, controlled, output, scenario, terminal } from './fixtures/broker/scenario.ts';
import type { Scenario } from './fixtures/broker/scenario.ts';

const timeout = 2_000;

type Node = ReturnType<Scenario['node']>;
type Page = Awaited<ReturnType<Scenario['browser']>>;

/**
 * A workstation that answers what the site sends to a channel that is not in control, as h2a does:
 * the operation is refused, and the channel stays open and goes on with its output.
 */
function refusing(node: Node) {
  let read = node.socket.frames.length;
  return () => {
    while (read < node.socket.frames.length) {
      const frame = node.socket.frames[read++];
      if (frame.t === 'term.in') {
        node.receive({ t: 'term.in.ack', ch: frame.ch, inSeq: frame.inSeq, result: 'refused', reason: 'stale-epoch' });
      } else if (frame.t === 'term.in.sync' || (frame.t === 'term.ctl' && frame.action === 'release')) {
        node.receive({ t: 'err', ch: frame.ch, code: 'not-controller', retryable: false });
      }
    }
  };
}

/** A person takes control back at the workstation. h2a names the session, not its generation. */
const takenBack = (ch: number) =>
  ({ t: 'term.ctl.state', ch, sid: terminal.sid, state: 'taken-back', epoch: 7 }) as TrunkRecord;

/** The page lost control and nothing else: it reads what follows, then takes control on the same channel. */
function goesOn(node: Node, page: Page, ch: number) {
  assert.deepEqual(page.socket.all('err'), [], 'the refusal of one operation does not end the terminal');
  assert.deepEqual(page.socket.all('term.exit'), []);
  page.credit();
  node.receive({
    t: 'term.out', ch, sid: terminal.sid, incarnation: terminal.incarnation,
    firstSeq: 1, lastSeq: 1, seg: 0, segLast: true, dataB64: b64(output),
  });
  assert.equal(page.socket.last('term.out').dataB64, b64(output));
  page.acquire();
  const asked = node.socket.last('term.ctl');
  assert.deepEqual([asked.action, asked.ch], ['acquire', ch]);
  node.receive({ t: 'term.ctl.state', ch, ...terminal, state: 'granted', epoch: 9 });
  page.type(9, 1);
  assert.deepEqual([node.socket.last('term.in').ch, node.socket.last('term.in').epoch], [ch, 9]);
  assert.equal(node.socket.closed, undefined);
}

// The page that comes back is a new connection for the site. Its former one still holds the control,
// here for 30 s and at the workstation as long as its channel is open: the sync is refused there.
test('should keep the terminal of a page that comes back after a short cut while it was in control', { timeout }, async (t) => {
  const s = scenario(t);
  const { browser, node, ch } = await controlled(s);
  browser.type(7, 1);
  node.receive({ t: 'term.in.ack', ch, inSeq: 1, result: 'applied' });
  browser.drop();
  s.clock.advance(5_000);

  const back = await s.browser();
  const answer = refusing(node);
  back.resume(7, 1);
  const live = node.socket.last('term.open').ch;
  assert.notEqual(live, ch);
  node.opened(live, 7);
  assert.equal(node.socket.last('term.in.sync').ch, live);
  answer();
  assert.equal(back.socket.last('term.ctl.state').state, 'released');

  s.clock.advance(25_000);
  goesOn(node, back, live);
});

// With the takeover of a page left behind, the first press gives control back, within the grace.
test('should give control back at the first press to the page that comes back after a short cut', { timeout }, async (t) => {
  const s = scenario(t);
  const { browser, node, ch } = await controlled(s);
  browser.type(7, 1);
  node.receive({ t: 'term.in.ack', ch, inSeq: 1, result: 'applied' });
  browser.drop();
  s.clock.advance(5_000);

  const back = await s.browser();
  const answer = refusing(node);
  back.resume(7, 1);
  const live = node.socket.last('term.open').ch;
  node.opened(live, 7);
  answer();
  assert.deepEqual(back.socket.all('err'), []);
  const sent = node.socket.frames.length;
  back.acquire();
  assert.deepEqual(node.socket.frames.slice(sent).map(({ t, ch: on }) => [t, on]), [['term.close', ch], ['term.ctl', live]],
    'the former channel closes, then the request follows');
  node.receive({ t: 'term.ctl.state', ch: live, ...terminal, state: 'granted', epoch: 8 });
  assert.equal(back.socket.last('term.ctl.state').state, 'granted');
  back.type(8, 1);
  assert.deepEqual([node.socket.last('term.in').ch, node.socket.last('term.in').epoch], [live, 8]);
});

test('should keep the terminal of a page that writes after control was taken back at the workstation', { timeout }, async (t) => {
  const s = scenario(t);
  const { browser, node, ch } = await controlled(s);
  const answer = refusing(node);
  node.receive(takenBack(ch));
  browser.type(7, 1);
  answer();
  assert.equal(browser.socket.last('term.in.ack').result, 'refused');
  // The page gives up a control that the workstation has already ended.
  browser.send({ t: 'term.ctl', action: 'release', ch: 2, ...terminal, epoch: 7 });
  answer();
  assert.notEqual(browser.socket.last('term.ctl.state').state, 'granted');
  goesOn(node, browser, ch);
});

// The same refusal when both ends give the control back at once, whatever the site does with `taken-back`.
test('should keep the terminal when the page gives control back while it is taken at the workstation', { timeout }, async (t) => {
  const s = scenario(t);
  const { browser, node, ch } = await controlled(s);
  const answer = refusing(node);
  browser.send({ t: 'term.ctl', action: 'release', ch: 2, ...terminal, epoch: 7 });
  node.receive(takenBack(ch));
  answer();
  goesOn(node, browser, ch);
});

// Server need 1: until the workstation answers the sync of a page that comes back, the site cannot
// ask for it. A press meanwhile is answered, never dropped: the page can press again.
test('should answer a press made while the workstation has not answered the sync of the page', { timeout }, async (t) => {
  const s = scenario(t);
  const { browser, node, ch } = await controlled(s);
  node.receive(takenBack(ch));
  browser.drop();
  const back = await s.browser();
  back.resume(7);
  const next = node.socket.last('term.open').ch;
  node.opened(next);
  assert.equal(back.socket.last('term.ctl.state').state, 'taken-back', 'the site knows the loss already');
  const asked = () => node.socket.all('term.ctl').filter(({ action }) => action === 'acquire').length;
  back.acquire();
  assert.deepEqual([asked(), back.socket.last('term.ctl.state').state], [1, 'refused-held']);
  node.receive({ t: 'term.in.synced', ch: next, sid: terminal.sid, epoch: 7, syncedThroughInSeq: 0, evicted: false });
  back.acquire();
  assert.deepEqual([asked(), node.socket.last('term.ctl').ch], [2, next]);
});
