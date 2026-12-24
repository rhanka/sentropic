import assert from 'node:assert/strict';
import { test } from 'node:test';
import { controlledPages, second, settle } from './fixtures/broker/controlled-pages.ts';
import { b64, terminal } from './fixtures/broker/scenario.ts';

// The trunk does not check a record of control: the site reads one only where it can be the answer
// it waits for. A workstation that retires channels gets no frame back for them, and a session it
// withdraws counts no more for any page.

test('a record of control changes the lease only when it can be its answer', async () => {
  const h = controlledPages();
  const { node, owner, ch } = await h.inControl();
  const seen = owner.socket.all('term.ctl.state').length;
  // A loss names the epoch it ends; a refusal never ends a lease (M5); nothing is asked.
  node.states(ch, 'taken-back');
  node.states(ch, 'refused-recent-human', 1);
  node.states(ch, 'refused-held');
  for (const epoch of [1.5, '1', -1, 0]) node.receive({ t: 'term.ctl.state', ch, sid: terminal.sid, state: 'released', epoch } as never);
  node.receive({ t: 'term.ctl.state', ch, sid: terminal.sid, state: 'paused', epoch: 1 } as never);
  // M2: the workstation repeats the grant of the lease bound to this channel.
  node.receive({ t: 'term.ctl.state', ch, ...terminal, state: 'granted', epoch: 1 });
  assert.equal(owner.socket.all('term.ctl.state').length, seen, 'the page hears none of them');
  assert.equal(node.socket.closed, undefined, 'the link is kept');
  await owner.type(1);
  assert.equal(h.typed(node), 1, 'the lease goes on');
  node.states(ch, 'taken-back', 1);
  assert.deepEqual([owner.state().state, owner.state().epoch], ['taken-back', 1]);
});

test('one request at a time: a late answer never speaks for a later one', async () => {
  const h = controlledPages();
  const owner = h.page();
  const node = h.workstation();
  const ch = owner.open(node);
  await owner.take();
  await owner.take(owner.confirm().challenge);
  const asked = () => node.socket.all('term.ctl').filter(({ action }) => action === 'acquire').length;
  assert.equal(asked(), 1);
  node.states(ch, 'refused-held', 7);
  assert.equal(owner.state().state, 'refused-step-up-required', 'an epoch that is not the current one answers nothing');
  h.clock.advance(30_000);
  assert.equal(owner.state().state, 'refused-held');
  await owner.take();
  assert.equal(asked(), 1, 'not sent while the first one has no answer');
  const seen = owner.socket.frames.length;
  node.states(ch, 'refused-recent-human');
  assert.equal(owner.socket.frames.length, seen, 'the late answer: its page was answered already');
  await owner.take();
  assert.equal(asked(), 2);
  h.granted(node, 1);
  assert.equal(owner.state().state, 'granted');
  node.states(ch, 'refused-recent-human');
  await owner.type(1);
  assert.equal(h.typed(node), 1, 'a refusal that nothing asked for ends nothing');
});

test('a channel that ends names its own session, or the link ends', async () => {
  for (const where of ['closing', 'parked'] as const) {
    const h = controlledPages();
    const { node, owner, ch } = await h.inControl();
    if (where === 'closing') node.receive({ t: 'err', ch, code: 'host-unavailable', retryable: false });
    else {
      owner.drop();
      h.page(owner.id).send({ t: 'resume', ch: 2, nodeId: 'node', ...terminal, epoch: 1, lastAckedInSeq: 0, afterSeq: null, receivedSegBytes: 0 });
    }
    node.receive({ t: 'term.close', ch, sid: second.sid });
    assert.equal(node.socket.closed, 'protocol-error', where);
  }
});

test('a session withdrawn on a channel that closes leaves every page and takes every grant, with no frame back', async () => {
  for (const withdrawal of [
    { t: 'err', code: 'excluded', retryable: false }, { t: 'term.closed', sid: terminal.sid, reason: 'opt-out' },
  ] as const) {
    const h = controlledPages();
    const { node, owner, ch } = await h.inControl();
    const viewer = h.page();
    viewer.open(node);
    // The error of one operation: the site closes that channel later, unless the workstation does.
    node.receive({ t: 'err', ch, code: 'host-unavailable', retryable: false });
    assert.equal(owner.grant(), true);
    const from = node.socket.frames.length;
    node.receive({ ...withdrawal, ch });
    assert.deepEqual(viewer.socket.all('term.exit').map(({ reason }) => reason), ['opt-out'], withdrawal.t);
    assert.equal(owner.grant(), false, 'every grant goes');
    assert.deepEqual(node.socket.frames.slice(from), [], 'nothing goes back at once');
    h.clock.advance(5_000);
    assert.equal(node.socket.closed, undefined);
  }
});

