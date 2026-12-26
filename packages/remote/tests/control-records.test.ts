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
  await owner.take();
  const asked = () => node.socket.all('term.ctl').filter(({ action }) => action === 'acquire').length;
  assert.equal(asked(), 1);
  const states = () => owner.socket.all('term.ctl.state').map(({ state }) => state);
  assert.deepEqual(states(), ['refused-held'], 'only the duplicate acquire was refused');
  node.states(ch, 'refused-held', 7);
  assert.deepEqual(states(), ['refused-held'], 'an epoch that is not the current one answers nothing');
  h.clock.advance(30_000);
  assert.deepEqual(states(), ['refused-held', 'refused-held'], 'the original acquire times out');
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

test('a record of a link already gone answers nothing, and one that names another session ends the link', async () => {
  const h = controlledPages();
  const { node, owner, ch } = await h.inControl();
  // The next link numbers its channels from the start again: the same number is another channel.
  node.drop();
  const back = h.workstation();
  assert.equal(back.socket.last('term.open').ch, ch);
  back.opened(ch, 1);
  back.receive({ t: 'term.in.synced', ch, sid: terminal.sid, epoch: 1, syncedThroughInSeq: 0, evicted: false });
  node.states(ch, 'taken-back', 1);
  node.receive({ t: 'err', ch, code: 'not-controller', retryable: false });
  node.receive({ t: 'term.close', ch, sid: terminal.sid });
  assert.deepEqual([owner.state().state, owner.socket.all('err')], ['granted', []]);
  await owner.type(1);
  assert.equal(h.typed(back), 1, 'the lease goes on, on the next link');
  // A channel carries one session: a record of control that names another one is not the workstation's.
  back.receive({ t: 'term.ctl.state', ch, sid: second.sid, state: 'taken-back', epoch: 1 } as never);
  assert.equal(back.socket.closed, 'protocol-error');
});

test('a channel that the page and the workstation close at the same moment gets nothing more', async () => {
  for (const end of [
    { t: 'term.close', sid: terminal.sid }, { t: 'term.exit', sid: terminal.sid }, { t: 'err', code: 'host-unavailable', retryable: false },
  ] as const) {
    const h = controlledPages();
    const { node, owner, ch } = await h.inControl();
    // M4 (r2): counted from before the close of the page, which crosses the end of the workstation.
    // The page asks for it: the release of its lease and the close go at once, and only once.
    const from = node.socket.frames.length;
    owner.send({ t: 'term.close', ch: 2, sid: terminal.sid });
    const closed = node.socket.frames.slice(from);
    assert.deepEqual(closed.map((frame) => frame.t), ['term.ctl', 'term.close'], end.t);
    node.receive({ ...end, ch });
    h.clock.advance(5_000);
    assert.deepEqual([node.socket.frames.slice(from + closed.length), node.socket.closed], [[], undefined], end.t);
  }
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

test('a session withdrawn on a channel that closes leaves every page and keeps the connection grant, with no frame back', async () => {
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
    assert.equal(owner.grant(), true);
    assert.deepEqual(node.socket.frames.slice(from), [], 'nothing goes back at once');
    h.clock.advance(5_000);
    assert.equal(node.socket.closed, undefined);
  }
});

test('while a new list is checked, what it withdraws counts no more', async () => {
  for (const change of ['removed', 'inoperable', 'shared anew'] as const) {
    let checking = Promise.resolve();
    const h = controlledPages({
      verifyWorkspace: async ({ workspaceId }) => ({ workspaceId, name: 'Work' }),
      personalWorkspace: async () => { await checking; return 'workspace-1'; },
    });
    const owner = h.page();
    const node = h.workstation();
    await settle();
    const ch = owner.open(node);
    await owner.take();
    assert.equal(node.socket.last('term.ctl').action, 'acquire');
    let checked = () => {};
    checking = new Promise<void>((done) => { checked = done; });
    if (change === 'removed') node.changes({ removes: [terminal.sid] });
    else node.changes({ upserts: [h.row(terminal, change === 'inoperable' ? { operable: false } : { shareRevision: 'revision-2' })] });
    // The answer to the request asked before the change arrives during the check.
    node.receive({ t: 'term.ctl.state', ch, ...terminal, state: 'granted', epoch: 1 });
    assert.equal(owner.socket.all('term.ctl.state').some(({ state }) => state === 'granted'), false, change);
    if (change === 'removed') assert.equal(owner.socket.last('term.exit').reason, 'not-opted-in');
    else assert.equal(owner.state().state, 'refused-step-up-required', change);
    // A row that is gone closes the terminal: there is no lease to give back.
    assert.equal(h.releases(node), change === 'removed' ? 0 : 1, `${change}: the lease goes back`);
    const other = h.page();
    other.send({ t: 'term.open', ch: 2, sid: terminal.sid, nodeId: 'node', mode: 'observe', afterSeq: null, receivedSegBytes: 0, cols: 80, rows: 24 });
    assert.equal(other.socket.last('err').code, 'not-available', change);
    checked();
    await settle();
  }
});

test('an input still being recorded when its page leaves ends nothing: the lease keeps its grace', async () => {
  for (const point of ['health', 'term-in-intent'] as const) {
    const h = controlledPages();
    const { node, owner } = await h.inControl();
    const recording = h.hold(point);
    await owner.type(1);
    owner.drop();
    await recording.go();
    assert.deepEqual([h.typed(node), h.releases(node)], [0, 0], point);
    h.clock.advance(30_000);
    assert.equal(h.releases(node), 1, `${point}: the grace ends it`);
  }
});

test('a late close of a socket replaced under the same id leaves the grant and acquire of the new one', async () => {
  const h = controlledPages();
  const { node, owner } = await h.inControl();
  owner.drop();
  // Its lease keeps the connection: the page comes back under the same id.
  const back = h.page(owner.id);
  assert.equal(back.id, owner.id);
  assert.equal(back.grant(), false, 'the new socket starts without a grant');
  const ch = back.open(node, second, 3);
  const intent = h.hold('term-ctl-intent');
  back.send({ t: 'term.ctl', ch: 3, ...second, action: 'acquire' });
  await settle();
  assert.equal(back.grant(), true, 'the new socket holds its grant');
  const asked = () => node.socket.all('term.ctl').filter((frame) => frame.ch === ch && frame.action === 'acquire');
  assert.equal(asked().length, 0, 'the new acquire is still waiting for audit');
  owner.drop();
  await intent.go();
  assert.equal(asked().length, 1, 'the new grant still authorizes forwarding');
  node.receive({ t: 'term.ctl.state', ch, ...second, state: 'granted', epoch: 1 });
  assert.deepEqual([back.state().state, back.state().epoch], ['granted', 1]);
});

test('a drain answers the request that waits for the workstation before what was written is flushed', async () => {
  const h = controlledPages();
  const owner = h.page();
  const node = h.workstation();
  owner.open(node);
  await owner.take();
  assert.equal(node.socket.last('term.ctl').action, 'acquire');
  const { opId } = h.receipts.filter(({ event }) => event === 'term-ctl-intent').at(-1)!;
  const outcomes = () => h.receipts.filter((receipt) => receipt.opId === opId && receipt.event === 'term-ctl-outcome')
    .map(({ reason }) => reason);
  const drained = h.broker.drain();
  assert.deepEqual(outcomes(), ['draining']);
  h.clock.advance(30_000);
  await drained;
  assert.deepEqual(outcomes(), ['draining'], 'nothing after the flush');
});

test('a workstation that leaves a question unanswered is away for its pages at once, and comes back on a new link', async () => {
  const h = controlledPages();
  const { node, owner, ch } = await h.inControl();
  for (const number of [1, 2]) {
    owner.send({ t: 'credit', ch: number, receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 8, sendLimitBytes: 131_072 });
  }
  const output = (seq: number) => node.receive({
    t: 'term.out', ch, sid: terminal.sid, incarnation: terminal.incarnation, firstSeq: seq, lastSeq: seq, seg: 0, segLast: true, dataB64: b64('x'),
  });
  output(1);
  assert.equal(owner.socket.all('term.out').length, 1);
  node.quiet(true);
  assert.equal((owner.socket.last('cat.snapshot.end') as { offline?: boolean }).offline, true, 'away at once');
  output(2);
  assert.equal(owner.socket.all('term.out').length, 1, 'nothing is shown meanwhile');
  assert.equal(node.socket.closed, undefined, 'the link waits for its answer');
  node.quiet(false);
  assert.equal(node.socket.closed, 'disconnected', 'it answers: its link starts again');
  const back = h.workstation();
  const again = back.socket.last('term.open');
  assert.equal(again.afterSeq, 1, 'from what the page last received');
  back.opened(again.ch, 1);
  back.receive({ t: 'term.in.synced', ch: again.ch, sid: terminal.sid, epoch: 1, syncedThroughInSeq: 0, evicted: false });
  await owner.type(1);
  assert.equal(h.typed(back), 1, 'the page keeps control');
});

// M1: a share revision that goes, or one that comes, names another share than the one the lease has.
test('a share revision that goes or comes ends what the lease may do, once the list is checked too', async () => {
  for (const verified of [false, true]) for (const change of ['goes', 'comes'] as const) {
    const h = controlledPages(verified ? {
      verifyWorkspace: async ({ workspaceId }) => ({ workspaceId, name: 'Work' }), personalWorkspace: async () => 'workspace-1',
    } : {});
    const owner = h.page();
    const node = h.workstation();
    await settle();
    if (change === 'comes') node.changes({ upserts: [h.row(terminal, { shareRevision: undefined })] });
    await settle();
    owner.open(node);
    await owner.take();
    h.granted(node, 1);
    assert.equal(owner.state().state, 'granted', `${change} ${verified}`);
    node.changes({ upserts: [h.row(terminal, { shareRevision: change === 'goes' ? undefined : 'revision-2' })] });
    await settle();
    await owner.type(1);
    assert.equal(h.typed(node), 0, `${change}, checked ${verified}: nothing typed under another share`);
  }
});

// B2 (r2): a stop or a resize waits for the site; the lease it was asked under can end meanwhile,
// and the same page can hold the next one.
test('a stop or a resize asked under a lease that ended meanwhile does nothing to the next lease', async () => {
  for (const op of ['stop', 'resize'] as const) for (const wait of ['health', 'written', 'not written'] as const) {
    for (const loss of ['refused', 'taken back'] as const) {
      const h = controlledPages();
      const { node, owner, ch } = await h.inControl();
      const event = op === 'stop' ? 'term-stop-intent' : 'term-resize-intent';
      const held = h.hold(wait === 'health' ? 'health' : event);
      owner.send(op === 'stop' ? { t: 'term.stop', ch: 2, ...terminal, confirm: 'terminate-cli' }
        : { t: 'term.resize', ch: 2, sid: terminal.sid, cols: 100, rows: 30 });
      await settle();
      if (loss === 'refused') node.receive({ t: 'err', ch, code: 'not-controller', retryable: false });
      else node.states(ch, 'taken-back', 1);
      await owner.take();
      h.granted(node, 2);
      assert.deepEqual([owner.state().state, owner.state().epoch], ['granted', 2]);
      const seen = owner.socket.frames.length;
      if (wait === 'health') h.site.healthy = false;
      await (wait === 'not written' ? held.fail() : held.go());
      const name = `${op}, ${wait}, ${loss}`;
      assert.equal(node.socket.all(op === 'stop' ? 'term.stop' : 'term.resize').length, 0, `${name}: nothing goes`);
      if (wait === 'not written') continue;
      // A write that fails takes every lease; a site that does not answer for the old one takes none.
      assert.equal(node.socket.all('term.ctl').filter(({ action, epoch }) => action === 'release' && epoch === 2).length, 0, name);
      assert.deepEqual(owner.socket.frames.slice(seen), [], `${name}: the page hears nothing of it`);
      if (wait === 'written') {
        const { opId } = h.receipts.filter((receipt) => receipt.event === event).at(-1)!;
        assert.deepEqual(h.receipts.filter((receipt) => receipt.opId === opId && receipt.phase === 'outcome')
          .map(({ outcome, reason, epoch }) => [outcome, reason, epoch]), [['refused', 'revoked-during-audit-wait', 1]], name);
      }
    }
  }
});

test('an input of a lease that ended while it was recorded is not refused to the page under the next lease', async () => {
  for (const point of ['health', 'term-in-intent'] as const) {
    const h = controlledPages();
    const { node, owner, ch } = await h.inControl();
    const recording = h.hold(point);
    await owner.type(1);
    node.states(ch, 'taken-back', 1);
    await owner.take();
    h.granted(node, 2);
    const seen = owner.socket.frames.length;
    await recording.go();
    // The page numbers the inputs of epoch 2 from 1 again: a refusal of « 1 » would be read as one of them.
    assert.deepEqual([owner.socket.frames.slice(seen), h.typed(node)], [[], 0], point);
    await owner.type(2);
    assert.equal(h.typed(node), 1, `${point}: the next lease goes on`);
  }
});

test('on an open channel, an exit or a withdrawal that names no session ends the link', async () => {
  for (const record of [{ t: 'term.exit' }, { t: 'term.closed', reason: 'opt-out' }, { t: 'term.closed' }] as const) {
    const h = controlledPages();
    const { node, ch } = await h.inControl();
    node.receive({ ...record, ch } as never);
    assert.equal(node.socket.closed, 'protocol-error', JSON.stringify(record));
  }
});

/** A page whose request for `second` waits for its intent to be written, grant already issued. */
async function holding(h: ReturnType<typeof controlledPages>, node: ReturnType<ReturnType<typeof controlledPages>['workstation']>) {
  const other = h.page();
  other.open(node, second, 3);
  const intent = h.hold('term-ctl-intent');
  other.send({ t: 'term.ctl', ch: 3, ...second, action: 'acquire' });
  await settle();
  assert.equal(other.grant(), true, 'the grant of the other page');
  return { other, intent };
}

// B1 (r2): the workstation withdraws a session as cluster-mesh does, after the last page of it left.
test('a session withdrawn after its last page left preserves a held request on another session', async () => {
  const h = controlledPages();
  const { node, owner, ch } = await h.inControl();
  const { other, intent } = await holding(h, node);
  const asked = node.socket.all('term.ctl').filter(({ action }) => action === 'acquire').length;
  owner.drop();
  node.states(ch, 'released', 1);
  node.receive({ t: 'err', ch, code: 'excluded', retryable: false });
  node.receive({ t: 'term.close', ch, sid: terminal.sid });
  await intent.go();
  assert.equal(other.grant(), true);
  assert.equal(node.socket.all('term.ctl').filter(({ action }) => action === 'acquire').length, asked + 1);
  // Until the list of the workstation says it again, the session is not shared.
  const late = h.page();
  late.send({ t: 'term.open', ch: 2, sid: terminal.sid, nodeId: 'node', mode: 'observe', afterSeq: null, receivedSegBytes: 0, cols: 80, rows: 24 });
  assert.equal(late.socket.last('err').code, 'not-available');
  node.changes({ upserts: [h.row(terminal, { shareRevision: 'revision-2' })] });
  late.send({ t: 'term.open', ch: 4, sid: terminal.sid, nodeId: 'node', mode: 'observe', afterSeq: null, receivedSegBytes: 0, cols: 80, rows: 24 });
  assert.equal(node.socket.last('term.open').sid, terminal.sid, 'shared again');
  assert.equal(node.socket.closed, undefined);
});

// M (r2): a channel the site closed at once still names its session: what ends it must name the same.
test('after a close of the site, a record that ends the channel names its session, and a withdrawal counts', async () => {
  for (const record of [
    { t: 'term.closed', sid: second.sid, reason: 'opt-out' }, { t: 'term.closed', reason: 'opt-out' }, { t: 'term.exit' },
    { t: 'err', code: 'excluded', retryable: false },
  ] as const) {
    const h = controlledPages();
    const { node, owner, ch } = await h.inControl();
    const viewer = h.page();
    viewer.open(node, second, 3);
    owner.send({ t: 'term.close', ch: 2, sid: terminal.sid });
    node.receive({ ...record, ch } as never);
    const name = JSON.stringify(record);
    if (record.t === 'err') {
      assert.equal(node.socket.closed, undefined, name);
      assert.equal(viewer.socket.all('term.exit').length, 0, `${name}: the other session stays`);
      assert.equal(viewer.grant(), false, name);
      assert.equal(owner.grant(), true, name);
      node.changes({ upserts: [h.row(terminal)] });
      owner.open(node);
      await owner.take();
      h.granted(node, 2);
      assert.equal(owner.state().state, 'granted', 'shared again, the sign-in grant takes control');
    } else assert.equal(node.socket.closed, 'protocol-error', name);
  }
});

// FL7: the workstation retires the channel that it withdraws: nothing goes back to it, and its page
// reads one exit, with its cause.
test('a withdrawal on an open channel sends nothing back and tells its page once, with its cause', async () => {
  const h = controlledPages();
  const { node, owner, ch } = await h.inControl();
  const from = node.socket.frames.length;
  node.receive({ t: 'term.closed', ch, sid: terminal.sid, reason: 'opt-out' });
  assert.deepEqual(owner.socket.all('term.exit').map(({ reason }) => reason), ['opt-out']);
  assert.equal(owner.grant(), true);
  h.clock.advance(5_000);
  assert.deepEqual([node.socket.frames.slice(from), node.socket.closed], [[], undefined]);
});

// FL8: a session that leaves the list is retired by the workstation too, in either order.
test('a session that leaves the list closes its channels later, and not at all once the workstation did', async () => {
  for (const order of ['list first', 'workstation first'] as const) {
    const h = controlledPages();
    const { node, owner, ch } = await h.inControl();
    const viewer = h.page();
    const live = viewer.open(node, second, 3);
    const from = node.socket.frames.length;
    if (order === 'workstation first') node.receive({ t: 'term.exit', ch, sid: terminal.sid });
    node.changes({ removes: [terminal.sid] });
    // The list has its own flow control: only what goes to a terminal channel counts.
    const said = () => node.socket.frames.slice(from).filter((frame) => frame.ch !== 1);
    assert.deepEqual(said(), [], `${order}: nothing at once`);
    if (order === 'list first') node.receive({ t: 'term.exit', ch, sid: terminal.sid });
    h.clock.advance(5_000);
    assert.deepEqual([said(), node.socket.closed], [[], undefined], order);
    assert.equal(owner.socket.all('term.exit').length, 1, order);
    assert.equal(viewer.socket.all('term.exit').length, 0, `${order}: the other terminal stays`);
    assert.equal(node.socket.all('term.close').some((frame) => frame.ch === live), false);
  }
});

// M5 (r2): a refusal that names the epoch of its channel is the answer to the request; a record
// that names its terminal in part answers nothing.
test('a refusal with the epoch of the channel answers the request, and a record that names its terminal in part answers nothing', async () => {
  const h = controlledPages();
  const { node, owner, ch } = await h.inControl();
  const asked = () => node.socket.all('term.ctl').filter(({ action }) => action === 'acquire').length;
  for (const named of [{ generation: terminal.generation }, { incarnation: terminal.incarnation }]) {
    node.receive({ t: 'term.ctl.state', ch, sid: terminal.sid, ...named, state: 'taken-back', epoch: 1 } as never);
  }
  assert.equal(owner.state().state, 'granted', 'a loss named in part ends nothing');
  node.states(ch, 'taken-back', 1);
  await owner.take();
  assert.equal(asked(), 2);
  node.states(ch, 'refused-held', 2);
  node.receive({ t: 'term.ctl.state', ch, sid: terminal.sid, incarnation: terminal.incarnation, state: 'refused-held', epoch: 1 } as never);
  assert.notEqual(owner.state().state, 'refused-held', 'neither answers the request');
  node.states(ch, 'refused-held', 1);
  assert.equal(owner.state().state, 'refused-held', 'the epoch of the channel answers it');
  await owner.take();
  assert.equal(asked(), 3, 'the next press asks');
  assert.equal(node.socket.closed, undefined);
});

// Residual (r2, timeout): the workstation never answers a request; another terminal of the link
// keeps its control and its input meanwhile, and after.
test('a request that the workstation never answers ends for its page only, and another terminal goes on', async () => {
  const h = controlledPages();
  // The list travels only while a page watches.
  const owner = h.page();
  const node = h.workstation();
  const other = h.page();
  const chB = other.open(node, second, 3);
  const acquire = () =>
    other.send({ t: 'term.ctl', ch: 3, ...second, action: 'acquire' });
  acquire();
  await settle();
  node.receive({ t: 'term.ctl.state', ch: chB, ...second, state: 'granted', epoch: 1 });
  let inSeq = 0;
  const typedB = async () => {
    other.send({ t: 'term.in', ch: 3, ...second, epoch: 1, inSeq: ++inSeq, ackThrough: 0, origin: 'user', dataB64: b64('b') });
    await settle();
    return node.socket.all('term.in').filter(({ ch }) => ch === chB).length;
  };
  const chA = owner.open(node);
  await owner.take();
  const asked = () => node.socket.all('term.ctl').filter(({ ch, action }) => ch === chA && action === 'acquire').length;
  assert.equal(asked(), 1);
  assert.equal(await typedB(), 1, 'the other terminal types while the request waits');
  h.clock.advance(30_000);
  assert.equal(owner.state().state, 'refused-held', 'the request ends for its page');
  assert.equal(await typedB(), 2, 'the other terminal types after');
  await owner.take();
  assert.equal(asked(), 1, 'the terminal asks nothing more until the workstation answers (FL10)');
  assert.deepEqual([node.socket.closed, other.socket.last('term.ctl.state').state], [undefined, 'granted']);
});

// m1 (r3): the site remembers 256 channels. One whose close still waits is not forgotten among them,
// and when all of them wait, the oldest close goes at once.
test('a close that waits goes in time, whatever number of channels end meanwhile', async () => {
  const h = controlledPages();
  const { node, owner, ch } = await h.inControl();
  // The error of one operation: the site closes that channel 5 s later, unless the workstation does.
  node.receive({ t: 'err', ch, code: 'host-unavailable', retryable: false });
  for (let i = 0; i < 256; i++) {
    owner.send({ t: 'term.open', ch: 3, sid: second.sid, nodeId: 'node', mode: 'observe', afterSeq: null, receivedSegBytes: 0, cols: 80, rows: 24 });
    owner.send({ t: 'term.close', ch: 3, sid: second.sid });
  }
  const closes = (number: number) => node.socket.all('term.close').filter((frame) => frame.ch === number).length;
  assert.equal(closes(ch), 0, 'not at once');
  h.clock.advance(5_000);
  assert.equal(closes(ch), 1, 'the close that waited goes');
  const waiting = Array.from({ length: 257 }, () => {
    const number = owner.open(node, second, 3);
    node.receive({ t: 'err', ch: number, code: 'host-unavailable', retryable: false });
    return number;
  });
  assert.deepEqual(waiting.map(closes).slice(0, 2), [1, 0], 'all of them wait: the oldest goes now');
  assert.equal(node.socket.closed, undefined);
});

// m3 (r3): the page closes its terminal and opens it again under the same number while an input of
// the old channel is still recorded: the refusal of that input is not for the new channel.
test('an input of a channel closed and opened again under the same number is not refused on the new one', async () => {
  for (const point of ['health', 'term-in-intent'] as const) {
    const h = controlledPages();
    const { node, owner } = await h.inControl();
    const recording = h.hold(point);
    await owner.type(1);
    owner.send({ t: 'term.close', ch: 2, sid: terminal.sid });
    owner.open(node);
    await owner.take();
    h.granted(node, 2);
    const seen = owner.socket.frames.length;
    await recording.go();
    assert.deepEqual([owner.socket.frames.slice(seen), h.typed(node)], [[], 0], point);
    await owner.type(2);
    assert.equal(h.typed(node), 1, `${point}: the new lease goes on`);
  }
});
