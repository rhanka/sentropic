import assert from 'node:assert/strict';
import { test } from 'node:test';
import { controlledPages, second, settle } from './fixtures/broker/controlled-pages.ts';
import { controlled, scenario, terminal } from './fixtures/broker/scenario.ts';

// A page that closes while it holds control leaves its lease behind for 30 seconds. The same
// person asks again from another page: once that request is authorized, the old channel closes
// and the request follows it on the same ordered link, in the same turn. The workstation ends
// the old lease as it reads the close, before it reads the request. Every check of an ordinary
// request still applies.

type Pages = ReturnType<typeof controlledPages>;
type Node = ReturnType<Pages['workstation']>;
type Page = ReturnType<Pages['page']>;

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

/** The page comes back on a terminal that the workstation reports under `epoch`. */
function resume(page: Page, node: Node, epoch: number) {
  page.send({ t: 'resume', ch: 2, nodeId: 'node', ...terminal, epoch: 1, lastAckedInSeq: 0, afterSeq: null, receivedSegBytes: 0 });
  const { ch } = node.socket.last('term.open');
  node.opened(ch, epoch);
  node.receive({ t: 'term.in.synced', ch, sid: terminal.sid, epoch: 1, syncedThroughInSeq: 0, evicted: false });
}

test('a page opened again takes control back at once: the old channel closes, and the request follows it', async () => {
  const { h, node, old, next, from } = await left();
  const at = h.clock.now();
  await next.page.take(next.challenge);
  assert.deepEqual(said(node, from), [`close ${old}`, `acquire ${next.ch}`]);
  const frames = node.socket.frames.slice(from).map(({ t }) => t);
  assert.deepEqual(frames.slice(frames.indexOf('term.close')), ['term.close', 'term.ctl'], 'nothing in between');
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

test('a request that is refused or abandoned leaves the old lease as it is', async () => {
  const { h, node, owner, proof, next, from } = await left();
  const { challenge } = next.page.confirm({ jti: proof.jti });
  await next.page.take(challenge);
  assert.equal(next.page.state().reason, 'step-up-already-consumed');
  next.page.drop();
  const back = h.page(owner.id);
  resume(back, node, 1);
  assert.deepEqual(back.socket.all('term.ctl.state'), [], 'the old page has lost nothing');
  assert.deepEqual(said(node, from).filter((line) => !line.startsWith('close')), []);
  const other = h.page();
  other.open(node);
  await other.take();
  assert.equal(other.state().state, 'refused-held', 'its lease still counts');
});

test('without a takeover the lease ends 30 seconds after the page left', async () => {
  for (const other of [{ userId: 'somebody-else' }, { tenantId: 'another-tenant' }, { meshId: 'another-mesh' }]) {
    const h = controlledPages();
    const { node, owner, ch } = await h.inControl();
    owner.drop();
    // Nobody else sees this terminal, so nobody else can ask for it.
    const stranger = h.page(undefined, { ...h.session, ...other });
    stranger.send({ t: 'term.open', ch: 2, sid: terminal.sid, nodeId: 'node', mode: 'control', afterSeq: null, receivedSegBytes: 0, cols: 80, rows: 24 });
    await stranger.take();
    assert.equal(stranger.socket.last('err').code, 'not-available', Object.keys(other)[0]);
    h.clock.advance(29_999);
    assert.equal(h.releases(node), 0);
    h.clock.advance(1);
    assert.deepEqual(said(node).slice(-2), [`release ${ch} epoch 1`, `close ${ch}`]);
    assert.deepEqual(stranger.socket.all('term.ctl.state'), []);
  }
});

test('a request for another terminal of the workstation leaves the lease left behind as it is', async () => {
  const { h, node, old } = await left();
  const phone = h.page();
  const ch = phone.open(node, second, 3);
  const from = node.socket.frames.length;
  const ask = (acquireChallengeId?: string) =>
    phone.send({ t: 'term.ctl', ch: 3, ...second, action: 'acquire', ...(acquireChallengeId ? { acquireChallengeId } : {}) });
  ask();
  await settle();
  ask(phone.confirm().challenge);
  await settle();
  assert.deepEqual(said(node, from), [`acquire ${ch}`]);
  node.receive({ t: 'term.ctl.state', ch, ...second, state: 'granted', epoch: 1 });
  assert.equal(phone.state().state, 'granted');
  h.clock.advance(30_000);
  assert.deepEqual(said(node, from).slice(1), [`release ${old} epoch 1`, `close ${old}`], 'its grace ends it');
});

test('the old page that comes back learns that it lost control, and does not get it back by itself', async () => {
  for (const answered of [false, true]) {
    const { h, node, owner, next } = await left();
    await next.page.take(next.challenge);
    if (answered) h.granted(node, 2);
    const back = h.page(owner.id);
    resume(back, node, answered ? 2 : 1);
    assert.deepEqual([back.state().state, back.state().epoch], ['released', 1]);
    await back.take();
    assert.equal(back.state().state, 'refused-held', answered ? 'the new page has control' : 'the new page is first');
    if (!answered) h.granted(node, 2);
    await back.type(1);
    assert.equal(back.socket.last('term.in.ack').reason, 'stale-epoch');
    assert.equal(h.typed(node), 0);
    assert.equal(next.page.state().state, 'granted');
  }
});

test('the old page that is back before the request is authorized keeps its lease', async () => {
  const { h, node, owner, next, from } = await left();
  const authorizing = h.hold('term-ctl-intent');
  await next.page.take(next.challenge);
  h.page(owner.id);
  await authorizing.go();
  assert.equal(next.page.state().state, 'refused-held');
  assert.deepEqual(said(node, from), []);
  const { opId } = h.receipts.filter(({ event }) => event === 'term-ctl-intent').at(-1)!;
  assert.deepEqual(h.receipts.filter((receipt) => receipt.opId === opId).map(({ event, reason }) => [event, reason]),
    [['term-ctl-intent', undefined], ['term-ctl-outcome', 'refused-held']]);
});

test('between two open pages nothing changes, and nothing tells the refused page that control is free', async () => {
  for (const freed of ['release', 'page left'] as const) {
    const h = controlledPages();
    const { node, owner } = await h.inControl();
    const other = h.page();
    other.open(node);
    await other.take();
    assert.equal(other.state().state, 'refused-held');
    assert.equal(h.releases(node), 0);
    const seen = other.socket.frames.length;
    if (freed === 'release') owner.send({ t: 'term.ctl', ch: 2, ...terminal, action: 'release', epoch: 1 });
    else owner.drop();
    h.clock.advance(30_000);
    await settle();
    assert.equal(h.releases(node), 1, 'control is free');
    assert.equal(other.socket.frames.length, seen, 'the page has to ask again');
    await other.take();
    assert.equal(other.state().state, 'refused-step-up-required');
  }
});

test('a workstation cut is not a page that is gone', async () => {
  const h = controlledPages();
  const { node, owner } = await h.inControl();
  const other = h.page();
  other.open(node);
  node.drop();
  const back = h.workstation();
  const [owners, others] = back.socket.all('term.open').map(({ ch }) => ch);
  back.opened(others, 1);
  await other.take();
  assert.equal(other.state().state, 'refused-held');
  back.opened(owners, 1);
  back.receive({ t: 'term.in.synced', ch: owners, sid: terminal.sid, epoch: 1, syncedThroughInSeq: 0, evicted: false });
  await owner.type(1);
  assert.equal(h.typed(back), 1, 'the lease goes on');

  // Page gone and workstation cut: no channel is left to end the old lease on.
  owner.drop();
  back.drop();
  const again = h.workstation();
  again.opened(again.socket.last('term.open').ch, 1);
  await other.take();
  assert.equal(other.state().state, 'refused-held');
  assert.equal(h.releases(again), 0);
});

test('the same user signed in on another device can take control over', async () => {
  const h = controlledPages();
  const { node, owner, ch: old } = await h.inControl();
  owner.drop();
  const phone = await ready(h, node, { ...h.session, siteSessionId: 'site-2' });
  const from = node.socket.frames.length;
  await phone.page.take(phone.challenge);
  assert.deepEqual(said(node, from), [`close ${old}`, `acquire ${phone.ch}`]);
  h.granted(node, 2);
  assert.equal(phone.page.state().state, 'granted');
});

test('two pages that ask at the same moment: exactly one takes control', async () => {
  const { h, node, old, next, from } = await left();
  const second = await ready(h, node);
  await Promise.all([next.page.take(next.challenge), second.page.take(second.challenge)]);
  assert.equal(second.page.state().state, 'refused-held');
  await second.page.take();
  assert.equal(second.page.state().state, 'refused-held', 'again before the answer');
  assert.deepEqual(said(node, from), [`close ${old}`, `acquire ${next.ch}`]);
  h.granted(node, 2);
  assert.equal(next.page.state().state, 'granted');
});

test('a page that leaves before the answer gets nothing, and the workstation decides for the next one', async () => {
  const { h, node, old, next, from } = await left();
  await next.page.take(next.challenge);
  next.page.drop();
  assert.deepEqual(said(node, from), [`close ${old}`, `acquire ${next.ch}`, `close ${next.ch}`]);
  // Its grant crosses the close, which ends it there.
  node.receive({ t: 'term.ctl.state', ch: next.ch, ...terminal, state: 'granted', epoch: 2 });
  assert.equal(node.socket.closed, undefined);
  const later = await ready(h, node);
  await later.page.take(later.challenge);
  h.granted(node, 3);
  assert.equal(later.page.state().state, 'granted');
  assert.equal(h.releases(node), 0);
});

test('without an answer of the workstation the request is refused, the link is kept, and a late grant is given back', async () => {
  const { h, node, old, next, from } = await left();
  await next.page.take(next.challenge);
  // None of these answers the request.
  node.states(old, 'released', 1);
  node.states(next.ch, 'released', 1);
  node.receive({ t: 'term.ctl.state', ch: next.ch, sid: terminal.sid, state: 'refused-held', epoch: 5 } as never);
  node.receive({ t: 'term.ctl.state', ch: next.ch, sid: terminal.sid, state: 'refused-busy' } as never);
  h.clock.advance(29_999);
  await settle();
  assert.equal(next.page.state().state, 'refused-step-up-required', 'still waiting');
  h.clock.advance(1);
  await settle();
  assert.equal(next.page.state().state, 'refused-held');
  assert.equal(node.socket.closed, undefined, 'the link is kept');
  const { opId } = h.receipts.filter(({ event }) => event === 'term-ctl-intent').at(-1)!;
  assert.deepEqual(h.receipts.filter((receipt) => receipt.opId === opId && receipt.event === 'term-ctl-outcome')
    .map(({ reason }) => reason), ['no-answer']);
  // One request at a time: asking again waits for the answer to the first one.
  await next.page.take();
  assert.equal(next.page.state().state, 'refused-held');
  assert.deepEqual(said(node, from), [`close ${old}`, `acquire ${next.ch}`]);
  const seen = next.page.socket.frames.length;
  h.granted(node, 2);
  assert.deepEqual(said(node, from).slice(2), [`release ${next.ch} epoch 2`]);
  assert.equal(next.page.socket.frames.length, seen, 'the page was answered already');
  // Asking again needs no passkey.
  await next.page.take();
  h.granted(node, 3);
  assert.deepEqual([next.page.state().state, next.page.state().epoch], ['granted', 3]);
});

test('a link that is cut during the wait ends the request with a refusal', async () => {
  const { node, next } = await left();
  await next.page.take(next.challenge);
  node.drop();
  await settle();
  assert.equal(next.page.state().state, 'refused-held');
});

test('a workstation that has already closed the old channel decides on the new request alone', async () => {
  for (const answer of [
    { t: 'err', code: 'host-unavailable', retryable: false }, { t: 'term.exit', sid: terminal.sid },
    { t: 'term.closed', sid: terminal.sid }, { t: 'term.close', sid: terminal.sid },
  ] as const) {
    const { h, node, old, next, from } = await left();
    node.receive({ ...answer, ch: old });
    await next.page.take(next.challenge);
    h.clock.advance(5_000);
    // Only a channel that may still be allocated there is closed, and later.
    assert.deepEqual(said(node, from), [`acquire ${next.ch}`, ...answer.t === 'err' ? [`close ${old}`] : []], answer.t);
    assert.equal(node.socket.closed, undefined);
  }
});

test('a page that came back and left again: both of its channels close before the request', async () => {
  const { h, node, owner, old } = await left();
  const back = h.page(owner.id);
  back.send({ t: 'resume', ch: 2, nodeId: 'node', ...terminal, epoch: 1, lastAckedInSeq: 0, afterSeq: null, receivedSegBytes: 0 });
  const { ch: second } = node.socket.last('term.open');
  node.opened(second, 1);
  back.drop();
  const next = await ready(h, node);
  const from = node.socket.frames.length;
  await next.page.take(next.challenge);
  assert.deepEqual(said(node, from), [`close ${old}`, `close ${second}`, `acquire ${next.ch}`]);
});

test('an input of the old page that was still being recorded is never sent', async () => {
  const h = controlledPages();
  const { node, owner } = await h.inControl();
  const recording = h.hold('term-in-intent');
  await owner.type(1);
  owner.drop();
  const next = await ready(h, node);
  await next.page.take(next.challenge);
  h.granted(node, 2);
  await recording.go();
  assert.equal(h.typed(node), 0);
  await next.page.type(2, 'user', 'b');
  assert.deepEqual(node.socket.all('term.in').map(({ epoch, dataB64 }) => [epoch, dataB64]), [[2, 'Yg==']]);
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

test('a close of the page left behind that cannot be written ends the request once, and tells the page', async () => {
  for (const failing of ['parked', 'current'] as const) {
    const { h, node, owner, old } = await left();
    const back = h.page(owner.id);
    back.send({ t: 'resume', ch: 2, nodeId: 'node', ...terminal, epoch: 1, lastAckedInSeq: 0, afterSeq: null, receivedSegBytes: 0 });
    const { ch: current } = node.socket.last('term.open');
    node.opened(current, 1);
    back.drop();
    const next = await ready(h, node);
    // The socket of the link is gone, or its queue is full: that close is not written.
    const { write } = node.socket;
    const refused = failing === 'parked' ? old : current;
    node.socket.write = (frame) => frame.t === 'term.close' && frame.ch === refused ? false : write(frame);
    await next.page.take(next.challenge);
    assert.equal(node.socket.closed, 'disconnected', failing);
    const { opId } = h.receipts.filter(({ event }) => event === 'term-ctl-intent').at(-1)!;
    assert.deepEqual(h.receipts.filter((receipt) => receipt.opId === opId && receipt.event === 'term-ctl-outcome')
      .map(({ outcome, reason }) => [outcome, reason]), [['refused', 'link-lost']], failing);
    assert.equal(next.page.state().state, 'refused-held', `${failing}: the page is told`);
  }
});

test('without an audit, a close of the page left behind that cannot be written ends the request too', async (t) => {
  const s = scenario(t);
  const { browser, node, ch } = await controlled(s);
  browser.drop();
  const next = await s.browser();
  next.open();
  node.opened(node.socket.last('term.open').ch, 7);
  const { write } = node.socket;
  node.socket.write = (frame) => frame.t === 'term.close' && frame.ch === ch ? false : write(frame);
  next.acquire();
  assert.deepEqual([node.socket.closed, next.socket.last('term.ctl.state').state], ['disconnected', 'refused-held']);
});
