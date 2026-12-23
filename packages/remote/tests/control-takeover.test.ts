import assert from 'node:assert/strict';
import { test } from 'node:test';
import { controlledPages, settle } from './fixtures/broker/controlled-pages.ts';
import { terminal } from './fixtures/broker/scenario.ts';

// A page that closes while it holds control leaves its lease behind for 30 seconds. The same
// person asks again from another page: the old lease ends, on the workstation too, then the
// new page gets its own. Every check of an ordinary request still applies.

type Pages = ReturnType<typeof controlledPages>;
type Node = ReturnType<Pages['workstation']>;

/** What the broker said about control and closed channels on the trunk, in order. */
function said(node: Node, from = 0): string[] {
  return node.socket.frames.slice(from).flatMap((frame) => {
    if (frame.t === 'term.close') return [`close ${frame.ch}`];
    if (frame.t !== 'term.ctl') return [];
    return [frame.action === 'release' ? `release ${frame.ch} epoch ${frame.epoch}` : `acquire ${frame.ch}`];
  });
}

/** Another page on the same terminal, its passkey step done: its next request is authorized. */
async function ready(h: Pages, node: Node, session = h.session) {
  const page = h.page(undefined, session);
  const ch = page.open(node);
  await page.take();
  assert.equal(page.state().state, 'refused-step-up-required');
  return { page, ch, challenge: page.confirm().challenge };
}

/** The page of `owner` is gone and another page of the same person is ready to take control. */
async function left(options?: Parameters<typeof controlledPages>[0]) {
  const h = controlledPages(options);
  const { node, owner, ch: old, proof } = await h.inControl();
  owner.drop();
  return { h, node, owner, old, proof, next: await ready(h, node), from: node.socket.frames.length };
}

test('a page opened again takes control back at once, after the workstation has ended the old lease', async () => {
  const { h, node, old, next, from } = await left();
  const at = h.clock.now();
  await next.page.take(next.challenge);
  assert.deepEqual(said(node, from), [`release ${old} epoch 1`], 'no acquire before the answer of the workstation');
  node.states(old, 'released', 1);
  await settle();
  assert.deepEqual(said(node, from), [`release ${old} epoch 1`, `close ${old}`, `acquire ${next.ch}`]);
  h.granted(node, 2);
  assert.deepEqual([next.page.state().state, next.page.state().epoch], ['granted', 2]);
  assert.equal(h.clock.now(), at, 'one round trip, no delay');
  await next.page.type(2);
  assert.deepEqual([node.socket.last('term.in').ch, node.socket.last('term.in').epoch], [next.ch, 2]);

  const intent = h.receipts.filter(({ event }) => event === 'term-ctl-intent').at(-1)!;
  assert.deepEqual(h.receipts.filter(({ event }) => event === 'control-taken-over'), [{
    event: 'control-taken-over', count: 1, opId: intent.opId, reason: 'page-gone',
    nodeId: 'node', sid: terminal.sid, epoch: 1, connectionId: next.page.id,
  }]);
});

test('a refusal or a loss that names only the channel reaches the page, and cuts nothing', async () => {
  const h = controlledPages();
  const owner = h.page();
  const node = h.workstation();
  const ch = owner.open(node);
  await owner.take();
  await owner.take(owner.confirm().challenge);
  node.states(ch, 'refused-recent-human');
  const { state, generation, incarnation } = owner.state();
  assert.deepEqual([state, generation, incarnation], ['refused-recent-human', terminal.generation, terminal.incarnation]);
  h.clock.advance(60_000);
  assert.equal(node.socket.closed, undefined);

  await owner.take();
  h.granted(node, 1);
  node.states(ch, 'taken-back', 1);
  assert.deepEqual([owner.state().state, owner.state().epoch], ['taken-back', 1]);
  await owner.type(1);
  assert.equal(h.typed(node), 0);

  // An instance that is named has to be the right one.
  await owner.take();
  node.receive({ t: 'term.ctl.state', ch, ...terminal, incarnation: 'host-0', state: 'refused-recent-human' });
  assert.equal(owner.state().state, 'taken-back');
});
