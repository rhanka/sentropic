import assert from 'node:assert/strict';
import { test } from 'node:test';
import { controlledPages, second, settle } from './fixtures/broker/controlled-pages.ts';
import { terminal } from './fixtures/broker/scenario.ts';

// One state machine for a session that stops being shared (BRANCH.md, « Withdrawal and removal »):
// A channel withdrawal or a list departure takes only that session's rights.

type Harness = ReturnType<typeof controlledPages>;
type Workstation = ReturnType<Harness['workstation']>;
type Page = ReturnType<Harness['page']>;
type Shown = typeof terminal;

const third = { sid: 'sid-3', generation: 'gen-host-1', incarnation: 'host-3' };
const invalidated = (h: Harness) => h.receipts.filter(({ event, reason }) =>
  event === 'authorizations-invalidated' && reason === 'share-revoked').length;
const revoked = (h: Harness, sid: string) => h.receipts.filter((receipt) => receipt.event === 'share-revoked' && receipt.sid === sid).length;
const opens = (node: Workstation, sid: string) => node.socket.all('term.open').filter((frame) => frame.sid === sid).length;
const acquires = (node: Workstation) => node.socket.all('term.ctl').filter(({ action }) => action === 'acquire').length;
const invalidations = (h: Harness) => h.receipts.filter(({ event }) => event === 'authorizations-invalidated').length;
/** The last control state that the page read on its channel `number`. */
const held = (page: Page, number: number) => page.socket.all('term.ctl.state').filter(({ ch }) => ch === number).at(-1)?.state;
const open = (page: Page, sid: string, number: number) => page.send({
  t: 'term.open', ch: number, sid, nodeId: 'node', mode: 'observe', afterSeq: null, receivedSegBytes: 0, cols: 80, rows: 24,
});

/** A page in control of `shown` at epoch 1, through its sign-in grant. */
async function controlling(h: Harness, node: Workstation, shown: Shown, number: number, page = h.page()) {
  const ch = page.open(node, shown, number);
  const acquire = () =>
    page.send({ t: 'term.ctl', ch: number, ...shown, action: 'acquire' });
  /** Asks again on the sign-in, and the workstation grants `epoch`. */
  const regain = async (epoch: number) => {
    acquire();
    await settle();
    node.receive({ t: 'term.ctl.state', ch, ...shown, state: 'granted', epoch });
    assert.deepEqual([page.state().state, page.grant()], ['granted', true]);
  };
  await regain(1);
  return { page, ch, regain };
}

/** A page whose request for `second` waits for its intent to be written, grant already issued. */
async function holding(h: Harness, node: Workstation) {
  const other = h.page();
  other.open(node, second, 3);
  const intent = h.hold('term-ctl-intent');
  other.send({ t: 'term.ctl', ch: 3, ...second, action: 'acquire' });
  await settle();
  assert.equal(other.grant(), true, 'the grant of the other page');
  return { other, intent };
}

type State = 'shared' | 'withdrawn' | 'left out';
type Event = 'withdrawal' | 'removal' | 'omission' | 'listing' | 'snapshot' | 'redial' | 'open';
/**
 * The table of BRANCH.md, with the workspace verifier enabled.
 * A session left out has no removal: the last list shows it no more. The check column is below.
 */
const table: Record<State, Partial<Record<Event, State>>> = {
  shared: { withdrawal: 'withdrawn', removal: 'left out', omission: 'left out', listing: 'shared', snapshot: 'shared', redial: 'shared', open: 'shared' },
  withdrawn: { withdrawal: 'withdrawn', removal: 'withdrawn', omission: 'withdrawn', listing: 'shared', snapshot: 'shared', redial: 'withdrawn', open: 'withdrawn' },
  'left out': { withdrawal: 'withdrawn', omission: 'left out', listing: 'shared', snapshot: 'shared', redial: 'left out', open: 'left out' },
};

// Every cell: one invalidation at most, and shared again only when a list names the session.
for (const [state, events] of Object.entries(table) as [State, Partial<Record<Event, State>>][]) {
  for (const [event, next] of Object.entries(events) as [Event, State][]) {
    const cell = `${state} × ${event}`;
    test(`withdrawal table: ${cell} → ${next}`, async () => {
      const h = checkedPages();
      const owner = h.page();
      const node = h.workstation();
      await settle();
      const { ch } = await controlling(h, node, terminal, 2, owner);
      const b = await controlling(h, node, second, 3);
      if (state === 'withdrawn') node.receive({ t: 'term.closed', ch, sid: terminal.sid, reason: 'opt-out' });
      if (state === 'left out') node.changes({ removes: [terminal.sid] });
      await settle();
      const before = h.broker.authorizationFence();
      const from = node.socket.frames.length;
      const late = h.page();
      let link = node;
      if (event === 'withdrawal') node.receive({ t: 'err', ch, code: 'excluded', retryable: false });
      if (event === 'removal') node.changes({ removes: [terminal.sid] });
      if (event === 'omission') node.snapshot([h.row(second)]);
      if (event === 'listing') node.changes({ upserts: [h.row(terminal)] });
      if (event === 'snapshot') node.snapshot([h.row(terminal), h.row(second)]);
      if (event === 'redial') {
        node.drop();
        late.send({ t: 'credit', ch: 1, receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 8, sendLimitBytes: 131_072 });
        assert.equal(late.socket.last('cat.snapshot.end').offline, true);
        if (state === 'shared') open(late, terminal.sid, 2);
        else denied(late);
        link = h.workstation(null);
        if (state !== 'shared') denied(late);
        assert.equal(opens(link, terminal.sid), state === 'shared' ? 2 : 0, cell);
        assert.equal(opens(link, second.sid), 1, cell);
        const resumed = link.socket.all('term.open').find(frame => frame.sid === second.sid)!.ch;
        link.opened(resumed, 1, second);
        assert.equal(link.socket.last('term.in.sync').ch, resumed);
        link.receive({ t: 'term.in.synced', ch: resumed, sid: second.sid, epoch: 1, syncedThroughInSeq: 0, evicted: false });
        link.snapshot(state === 'shared' ? [h.row(terminal), h.row(second)] : [h.row(second)]);
      }
      await settle();
      // O is also the postcondition of every other transition. Count only these two requests.
      const opened = opens(link, terminal.sid);
      if (next === 'shared') {
        open(late, terminal.sid, 4);
        late.send({ t: 'resume', ch: 5, nodeId: 'node', ...terminal, epoch: null, lastAckedInSeq: 0, afterSeq: null, receivedSegBytes: 0 });
        assert.equal(late.socket.all('err').length, 0, cell);
      } else denied(late, 4);
      assert.equal(opens(link, terminal.sid), opened + (next === 'shared' ? 2 : 0), cell);
      b.page.send({ t: 'term.in', ch: 3, ...second, epoch: 1, inSeq: 1, ackThrough: 0, origin: 'user', dataB64: 'YQ==' });
      await settle();
      assert.equal(link.socket.last('term.in').sid, second.sid, cell);
      const leaves = state === 'shared' && ['withdrawal', 'removal', 'omission'].includes(event);
      assert.equal(h.broker.authorizationFence(), before, cell);
      assert.equal(invalidated(h), 0, cell);
      assert.deepEqual([b.page.grant(), b.page.state().state], [true, 'granted'], cell);
      if (link === node) assert.deepEqual(node.socket.frames.slice(from).filter((frame) => frame.ch === ch), [], `${cell}: nothing back at once`);
      if (state === 'shared' && (event === 'removal' || event === 'omission')) {
        // The list establishes loss of opt-in. Only a workstation withdrawal confirms an opt-out.
        assert.deepEqual(owner.socket.all('term.exit').map(({ reason }) => reason), ['not-opted-in'], cell);
      }
      if (next === 'withdrawn' && link === node && state !== 'left out' && event !== 'removal' && event !== 'omission') {
        // A row the list still has is shown to a new page as not shared: not operable, excluded.
        const viewer = h.page();
        // The list reaches a page once it grants its window.
        viewer.send({ t: 'credit', ch: 1, receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 8, sendLimitBytes: 131_072 });
        const rows = viewer.socket.all('cat.snapshot.part').flatMap((part) => part.rows);
        const shown = rows.find((row) => row.sid === terminal.sid);
        assert.deepEqual([shown?.operable, shown?.excluded], [false, true], `${cell}: the row a new page reads`);
      }
      assert.equal(revoked(h, terminal.sid), state === 'shared' && !leaves ? 0 : 1, `${cell}: withdrawn once`);
      assert.equal(link.socket.closed, undefined, cell);
    });
  }
}

// B1: the list is the evidence. No channel of the session, or one the site forgot, is needed. r5: it
// takes the grant of that session only, and a request held on it meanwhile asks nothing.
test('a session that leaves the list takes its grant even with no channel of it, and a request held on it meanwhile asks nothing', async () => {
  for (const history of ['never opened', 'closed and forgotten'] as const) {
    const h = controlledPages();
    const owner = h.page();
    const node = h.workstation();
    if (history === 'closed and forgotten') {
      owner.open(node);
      owner.send({ t: 'term.close', ch: 2, sid: terminal.sid });
      // The site remembers 256 channels: newer ones push this one out.
      for (let i = 0; i < 256; i++) {
        open(owner, second.sid, 2);
        owner.send({ t: 'term.close', ch: 2, sid: second.sid });
      }
    }
    const { other, intent } = await holding(h, node);
    const asked = acquires(node);
    node.changes({ removes: [terminal.sid] });
    await intent.go();
    // The request held is on the session still listed: it goes on.
    assert.equal(acquires(node), asked + 1, `${history}: the request on the other session goes on`);
    assert.equal(invalidated(h), 0, history);
    // Listed again, an explicit acquire re-issues the grant for that session.
    node.changes({ upserts: [h.row(terminal)] });
    other.open(node, terminal, 5);
    other.send({ t: 'term.ctl', ch: 5, ...terminal, action: 'acquire' });
    await settle();
    assert.deepEqual([acquires(node), held(other, 5), other.grant()], [asked + 2, undefined, true],
      `${history}: the session that left is taken again on the sign-in`);
  }
});

// r5: a held request on the session that leaves the list asks nothing, and the other keeps its grant.
test('a request held on a session that leaves the list asks nothing, and the session still listed keeps its grant', async () => {
  const h = controlledPages();
  const page = h.page();
  const node = h.workstation();
  page.open(node, terminal, 2);
  const intent = h.hold('term-ctl-intent');
  page.send({ t: 'term.ctl', ch: 2, ...terminal, action: 'acquire' });
  await settle();
  const asked = acquires(node);
  node.changes({ removes: [terminal.sid] });
  await intent.go();
  assert.equal(acquires(node), asked, 'the held request asks nothing');
  assert.equal(invalidated(h), 0);
  // The sign-in grant holds for the session still listed: no new proof on it.
  const chB = page.open(node, second, 3);
  page.send({ t: 'term.ctl', ch: 3, ...second, action: 'acquire' });
  await settle();
  assert.equal(acquires(node), asked + 1, 'the other session is taken on the sign-in grant');
  node.receive({ t: 'term.ctl.state', ch: chB, ...second, state: 'granted', epoch: 1 });
  assert.equal(page.state().state, 'granted');
});

// M2: one list can remove several sessions. All of them end here first, and nothing goes back on a
// channel that the workstation has retired. r5: the session still listed keeps its lease.
test('sessions that leave one list end first, the one still listed keeps its lease, and nothing goes back to them', async () => {
  for (const write of ['written', 'not written'] as const) {
    const h = controlledPages();
    const first = h.page();
    const node = h.workstation([h.row(terminal), h.row(second), h.row(third)]);
    const a = await controlling(h, node, terminal, 2, first);
    const b = await controlling(h, node, second, 3);
    const c = await controlling(h, node, third, 4);
    const from = node.socket.frames.length;
    if (write === 'not written') {
      const send = node.socket.write;
      node.socket.write = (frame) => frame.t !== 'term.ctl' && send(frame);
    }
    node.changes({ removes: [terminal.sid, second.sid] });
    const said = () => node.socket.frames.slice(from).filter((frame) => frame.ch !== 1).map(({ t, ch }) => `${t} ${ch}`);
    assert.deepEqual(said(), [], `${write}: nothing goes at once, not even a release of the terminal still shared`);
    assert.deepEqual([invalidated(h), revoked(h, terminal.sid), revoked(h, second.sid)], [0, 1, 1], write);
    for (const gone of [a, b]) assert.deepEqual(gone.page.socket.all('term.exit').map(({ reason }) => reason), ['not-opted-in'], write);
    assert.equal(c.page.socket.all('term.exit').length, 0, `${write}: the third terminal stays`);
    assert.deepEqual([c.page.state().state, c.page.grant()], ['granted', true], `${write}: and keeps its lease and grant`);
    h.clock.advance(4_999);
    assert.deepEqual(said(), [], 'not before 5 s');
    h.clock.advance(1);
    // No release is due, so none fails to be written: the link stays.
    assert.deepEqual(said().sort(), [`term.close ${a.ch}`, `term.close ${b.ch}`], `${write}: closed 5 s later`);
    assert.equal(node.socket.closed, undefined, write);
  }
});

// The check column: a session that only the list left out, here by a check of its workspace that
// failed, is shared again when a check passes. One that the workstation withdrew is not.
test('withdrawal table: a check of its workspace that passes again shares only a session that the list alone left out', async () => {
  for (const story of ['the check only', 'the workstation, then the check', 'the check, then the workstation'] as const) {
    let refusing = false;
    const h = controlledPages({
      verifyWorkspace: async ({ workspaceId }) => refusing && workspaceId === 'w-a' ? null : { workspaceId, name: 'Work' },
      personalWorkspace: async () => 'workspace-1',
    });
    const owner = h.page();
    const node = h.workstation([h.row(terminal, { workspaceId: 'w-a' }), h.row(second)]);
    await settle();
    const { ch } = await controlling(h, node, terminal, 2, owner);
    const b = await controlling(h, node, second, 3);
    /** Any list makes the site check the workspace of every row again. */
    const check = async (refuse: boolean) => {
      refusing = refuse;
      node.changes({ upserts: [h.row(second)] });
      await settle();
    };
    await check(false);
    assert.deepEqual([held(owner, 2), revoked(h, terminal.sid)], ['granted', 0]);
    const from = node.socket.frames.length;
    if (story === 'the workstation, then the check') node.receive({ t: 'term.closed', ch, sid: terminal.sid, reason: 'opt-out' });
    await check(true);
    denied(owner);
    assert.deepEqual([revoked(h, terminal.sid), held(b.page, 3), b.page.grant()], [1, 'granted', true]);
    assert.deepEqual(node.socket.frames.slice(from).filter(frame => frame.ch === ch), []);
    assert.deepEqual(owner.socket.all('term.exit').map(({ reason }) => reason),
      [story === 'the workstation, then the check' ? 'opt-out' : 'not-opted-in']);
    if (story === 'the check, then the workstation') node.receive({ t: 'err', ch, code: 'excluded', retryable: false });
    await check(false);
    assert.deepEqual([invalidated(h), revoked(h, terminal.sid)], [0, 1], story);
    const late = h.page();
    const before = opens(node, terminal.sid);
    open(late, terminal.sid, 2);
    if (story === 'the check only') assert.equal(opens(node, terminal.sid), before + 1, `${story}: shared again`);
    else assert.deepEqual([opens(node, terminal.sid), late.socket.last('err').code], [before, 'not-available'], story);
    assert.equal(node.socket.closed, undefined, story);
  }
});

/** One page in control of `terminal` and of `second`, both on the same sign-in grant. */
async function both(h: Harness, node: Workstation, page: Page) {
  const a = await controlling(h, node, terminal, 2, page);
  const chB = page.open(node, second, 3);
  page.send({ t: 'term.ctl', ch: 3, ...second, action: 'acquire' });
  await settle();
  node.receive({ t: 'term.ctl.state', ch: chB, ...second, state: 'granted', epoch: 1 });
  assert.deepEqual([held(page, 2), held(page, 3), h.proofReads.count], ['granted', 'granted', 0], 'one sign-in grant for both, no proof');
  return { page, chA: a.ch, chB };
}

// r5, FL12 reversed: a session that leaves the list takes only its own grant, lease, request and
// channels. The other session keeps its grant and lease, and no passkey is asked on it.
test('a session that leaves the list takes only what is its own: the other keeps its grant and lease', async () => {
  for (const how of ['removal', 'omission', 'failed workspace check', 'excluded', 'opt-out'] as const) {
    let refusing = false;
    const h = controlledPages({
      verifyWorkspace: async ({ workspaceId }) => refusing && workspaceId === 'w-a' ? null : { workspaceId, name: 'Work' },
      personalWorkspace: async () => 'workspace-1',
    });
    const page = h.page();
    const node = h.workstation([h.row(terminal, { workspaceId: 'w-a' }), h.row(second)]);
    await settle();
    const { chA } = await both(h, node, page);
    const before = invalidations(h);
    if (how === 'excluded' || how === 'opt-out') {
      if (how === 'excluded') node.receive({ t: 'err', ch: chA, code: how, retryable: false });
      else node.receive({ t: 'term.closed', ch: chA, sid: terminal.sid, reason: how });
      h.clock.advance(how === 'excluded' ? 400 : 1_200);
      assert.deepEqual([page.grant(), held(page, 3), revoked(h, terminal.sid)], [true, 'granted', 1], how);
      node.changes({ removes: [terminal.sid] });
      assert.equal(revoked(h, terminal.sid), 1);
    }
    if (how === 'removal') node.changes({ removes: [terminal.sid] });
    if (how === 'omission') node.snapshot([h.row(second)]);
    if (how === 'failed workspace check') {
      refusing = true;
      node.changes({ upserts: [h.row(second)] });
    }
    await settle();
    assert.equal(page.socket.all('term.exit').filter(({ ch }) => ch === 2).length, 1, `${how}: the session that left ends`);
    assert.equal(invalidations(h), before, `${how}: no grant of another session goes`);
    assert.deepEqual([page.grant(), held(page, 3)], [true, 'granted'], `${how}: the other keeps its grant and lease`);
    const typed = h.typed(node);
    page.send({ t: 'term.in', ch: 3, ...second, epoch: 1, inSeq: 1, ackThrough: 0, origin: 'user', dataB64: 'YQ==' });
    await settle();
    assert.equal(h.typed(node), typed + 1, `${how}: the other is still typed in`);
    assert.equal(h.proofReads.count, 0, `${how}: no proof is consumed on the other`);
    // Listed again, an explicit acquire re-issues the grant for that session alone.
    refusing = false;
    node.changes({ upserts: [h.row(terminal, { workspaceId: 'w-a' })] });
    await settle();
    const asked = acquires(node);
    page.open(node, terminal, 4);
    page.send({ t: 'term.ctl', ch: 4, ...terminal, action: 'acquire' });
    await settle();
    assert.deepEqual([acquires(node), h.proofReads.count, held(page, 3)], [asked + 1, 0, 'granted'], `${how}: re-acquired on the sign-in, on it only`);
    assert.equal(page.grant(), true);
    assert.equal(node.socket.closed, undefined, how);
  }
});

// r5: everything goes only when the whole workstation goes, on an emergency stop, or when the
// workstation comes back under another identity (its key or owner), with or without its link.
test('a withdrawal of the whole workstation, an emergency stop and a change of its identity each take every grant and lease', async () => {
  for (const what of ['whole withdrawal', 'explicit withdrawal', 'emergency stop', 'another key', 'another owner', 'another key, link live'] as const) {
    const h = controlledPages();
    const page = h.page();
    const node = h.workstation();
    const { chA, chB } = await both(h, node, page);
    const asked = acquires(node);
    if (what === 'whole withdrawal') {
      // `h2a remote off`: each session leaves the list, then the workstation withdraws each channel.
      node.changes({ removes: [terminal.sid, second.sid] });
      node.receive({ t: 'term.closed', ch: chA, sid: terminal.sid, reason: 'opt-out' });
      node.receive({ t: 'term.closed', ch: chB, sid: second.sid, reason: 'opt-out' });
    }
    else if (what === 'explicit withdrawal') h.broker.invalidateAuthorizations('workstation-withdrawn');
    else if (what === 'emergency stop') h.broker.killAll();
    else {
      if (what !== 'another key, link live') node.drop();
      h.workstation(undefined, what === 'another owner' ? { userId: 'someone-else' } : { enrolmentRef: 'enrolled-again' });
    }
    await settle();
    assert.notEqual(held(page, 2), 'granted', `${what}: no lease on the first`);
    assert.notEqual(held(page, 3), 'granted', `${what}: no lease on the second`);
    if (what === 'whole withdrawal') {
      // Listed again, each session is taken again on the sign-in grant.
      node.changes({ upserts: [h.row(terminal), h.row(second)] });
      for (const [shown, number] of [[terminal, 4], [second, 5]] as const) {
        page.open(node, shown, number);
        page.send({ t: 'term.ctl', ch: number, ...shown, action: 'acquire' });
        await settle();
        assert.notEqual(held(page, number), 'refused-step-up-required', `${what}: ${shown.sid} asks no passkey`);
      }
      assert.equal(acquires(node), asked + 2, what);
      assert.equal(page.grant(), true);
      continue;
    }
    assert.equal(page.grant(), false, `${what}: every grant goes`);
    assert.ok(invalidations(h) >= 1, what);
  }
});

test('a failed first loss write cannot close either removed channel early', async () => {
  const h = controlledPages();
  const page = h.page();
  const node = h.workstation([h.row(terminal), h.row(second), h.row(third)]);
  const a = await controlling(h, node, terminal, 2, page);
  open(page, second.sid, 3);
  const b = node.socket.last('term.open').ch;
  const c = await controlling(h, node, third, 4);
  const from = node.socket.frames.length;
  const send = page.socket.write;
  page.socket.write = (frame) => frame.t !== 'term.ctl.state' && send(frame);
  node.changes({ removes: [terminal.sid, second.sid] });
  assert.equal(page.socket.closed, 'disconnected');
  const replies = () => node.socket.frames.slice(from).filter(({ ch }) => ch === a.ch || ch === b);
  h.clock.advance(4_999);
  assert.deepEqual(replies(), []);
  h.clock.advance(1);
  assert.deepEqual(replies().map(({ t, ch }) => [t, ch]), [['term.close', a.ch], ['term.close', b]]);
  assert.deepEqual([revoked(h, terminal.sid), revoked(h, second.sid), invalidations(h)], [1, 1, 0]);
  c.page.send({ t: 'term.in', ch: 4, ...third, epoch: 1, inSeq: 1, ackThrough: 0, origin: 'user', dataB64: 'YQ==' });
  await settle();
  assert.deepEqual([node.socket.last('term.in').ch, c.page.grant(), node.socket.closed], [c.ch, true, undefined]);
});

test('an exclusion tells both pages opt-out once and closes only surviving allocations after five seconds', async () => {
  for (const opened of [true, false]) {
    const h = controlledPages();
    const first = h.page();
    const sibling = h.page();
    const node = h.workstation();
    open(first, terminal.sid, 2);
    const ch = node.socket.last('term.open').ch;
    if (opened) node.opened(ch);
    const other = sibling.open(node);
    const from = node.socket.frames.length;
    node.receive({ t: 'err', ch, code: 'excluded', retryable: false });
    node.receive({ t: 'err', ch: other, code: 'excluded', retryable: false });
    for (const page of [first, sibling]) {
      assert.deepEqual(page.socket.all('err'), []);
      assert.deepEqual(page.socket.all('term.exit').map(({ ch, reason }) => [ch, reason]), [[2, 'opt-out']]);
    }
    h.clock.advance(4_999);
    assert.deepEqual(node.socket.frames.slice(from), []);
    h.clock.advance(1);
    assert.deepEqual(node.socket.all('term.close').map(({ ch }) => ch), opened ? [ch, other] : [other]);
    assert.equal(revoked(h, terminal.sid), 1);
  }
});

const checkedPages = () => controlledPages({
  verifyWorkspace: async ({ workspaceId }) => ({ workspaceId, name: 'Work' }),
  personalWorkspace: async () => 'workspace-1',
});

function denied(page: Page, ch = 6) {
  const before = page.socket.all('err').length;
  open(page, terminal.sid, ch);
  page.send({ t: 'resume', ch: ch + 1, nodeId: 'node', ...terminal, epoch: 1, lastAckedInSeq: 0, afterSeq: null, receivedSegBytes: 0 });
  assert.deepEqual(page.socket.all('err').slice(before).map(({ ch, code }) => [ch, code]),
    [[ch, 'not-available'], [ch + 1, 'not-available']]);
}

for (const when of ['credit fails', 'watch stopped']) {
  test(`a confirmed removal holds offline and on admission when ${when}`, async () => {
    const h = checkedPages();
    const page = h.page();
    const node = h.workstation();
    await settle();
    await both(h, node, page);
    const fence = h.broker.authorizationFence();
    if (when === 'credit fails') {
      const send = node.socket.write;
      node.socket.write = (frame) => !(frame.t === 'credit' && frame.ch === 1) && send(frame);
    } else {
      page.drop();
      assert.equal(node.socket.all('watch.stop').length, 1);
    }
    node.changes({ removes: [terminal.sid] });
    assert.equal(revoked(h, terminal.sid), 1);
    assert.equal(h.broker.authorizationFence(), fence);
    const late = h.page();
    if (when === 'watch stopped') {
      assert.equal(node.socket.all('watch.start').length, 2);
      denied(late);
      node.drop();
    } else {
      assert.equal(page.grant(), true);
      assert.deepEqual(page.socket.all('term.exit').map(({ ch, reason }) => [ch, reason]), [[2, 'not-opted-in']]);
    }
    assert.equal(node.socket.closed, 'disconnected');
    denied(late);
    const next = h.workstation(null);
    denied(late);
    assert.equal(opens(next, terminal.sid), 0);
    next.snapshot([h.row(second)]);
    await settle();
    assert.equal(revoked(h, terminal.sid), 1);
    if (when === 'credit fails') {
      const { ch } = next.socket.last('term.open');
      next.opened(ch, 1, second);
      next.receive({ t: 'term.in.synced', ch, sid: second.sid, epoch: 1, syncedThroughInSeq: 0, evicted: false });
      page.send({ t: 'term.in', ch: 3, ...second, epoch: 1, inSeq: 1, ackThrough: 0, origin: 'user', dataB64: 'YQ==' });
      await settle();
      assert.equal(h.typed(next), 1);
      next.changes({ upserts: [h.row(terminal)] });
      await settle();
      page.open(next);
      await page.take();
      assert.equal(page.grant(), true, 'shared again, the sign-in grant takes control');
      assert.equal(next.socket.all('term.ctl').filter(({ action }) => action === 'acquire').length, 1);
    }
  });
}

test('a staged row cannot undo a later withdrawal at snapshot end or on verification', async () => {
  let check = Promise.resolve();
  const h = controlledPages({
    verifyWorkspace: async ({ workspaceId }) => ({ workspaceId, name: 'Work' }),
    personalWorkspace: async () => { await check; return 'workspace-1'; },
  });
  const page = h.page();
  const node = h.workstation();
  await settle();
  const ch = page.open(node);
  const end = node.stage([h.row(terminal), h.row(second)]);
  node.receive({ t: 'err', ch, code: 'excluded', retryable: false });
  const b = await controlling(h, node, second, 3);
  let finish = () => {};
  check = new Promise<void>((resolve) => { finish = resolve; });
  end();
  denied(page);
  finish();
  await settle();
  denied(page);
  node.snapshot([h.row(second)]);
  await settle();
  assert.deepEqual([revoked(h, terminal.sid), b.page.grant(), held(b.page, 3)], [1, true, 'granted']);
  assert.equal(opens(node, terminal.sid), 1);
  node.snapshot([h.row(terminal), h.row(second)]);
  await settle();
  page.open(node);
  assert.equal(opens(node, terminal.sid), 2);
  // W received after N still names this SID. The peer sends no share revision with it.
  node.receive({ t: 'term.closed', ch, sid: terminal.sid, reason: 'opt-out' });
  denied(page);
  assert.equal(revoked(h, terminal.sid), 2);
});

test('4,096 other departures cannot unmask a withdrawn row before or after redial', async () => {
  const h = controlledPages();
  const { node, owner, ch } = await h.inControl();
  node.receive({ t: 'err', ch, code: 'excluded', retryable: false });
  for (let i = 0; i < 4096; i += 16) {
    const removes = Array.from({ length: 16 }, (_, j) => `temporary-${i + j}`);
    node.changes({ upserts: removes.map(sid => h.row({ ...third, sid })) });
    node.changes({ removes });
  }
  assert.equal(node.socket.closed, undefined);
  denied(owner);
  node.drop();
  denied(owner);
  const next = h.workstation(null);
  denied(owner);
  assert.equal(opens(next, terminal.sid), 0);
  next.snapshot([h.row(second)]);
  assert.equal(revoked(h, terminal.sid), 1);
  next.changes({ upserts: [h.row(terminal)] });
  owner.open(next);
  assert.equal(opens(next, terminal.sid), 1);
});

test('one list removes A now and B on refusal, even while C is still being checked', async () => {
  let denyB = false;
  let waitB = Promise.resolve();
  let waitC = Promise.resolve();
  const h = controlledPages({
    verifyWorkspace: async ({ workspaceId }) => {
      await (workspaceId === 'b' ? waitB : waitC);
      return workspaceId === 'b' && denyB ? null : { workspaceId, name: 'Work' };
    },
    personalWorkspace: async () => 'personal',
  });
  const owner = h.page();
  const node = h.workstation([h.row(terminal), h.row(second, { workspaceId: 'b' }), h.row(third, { workspaceId: 'c' })]);
  await settle();
  await both(h, node, owner);
  const fence = h.broker.authorizationFence();
  let answer = () => {};
  let finish = () => {};
  waitB = new Promise<void>((resolve) => { answer = resolve; });
  waitC = new Promise<void>((resolve) => { finish = resolve; });
  denyB = true;
  node.changes({ removes: [terminal.sid] });
  const exits = () => owner.socket.all('term.exit').map(({ ch, reason }) => [ch, reason]);
  assert.deepEqual(exits(), [[2, 'not-opted-in']]);
  assert.equal(held(owner, 3), 'granted');
  const c = await controlling(h, node, third, 4);
  answer();
  await settle();
  assert.deepEqual(exits(), [[2, 'not-opted-in'], [3, 'not-opted-in']]);
  assert.deepEqual([revoked(h, terminal.sid), revoked(h, second.sid)], [1, 1]);
  assert.deepEqual([c.page.grant(), held(c.page, 4), h.broker.authorizationFence()], [true, 'granted', fence]);
  finish();
  await settle();
  node.changes({ removes: [second.sid] }); // R after a refusal, with the raw row still present.
  await settle();
  assert.deepEqual([revoked(h, second.sid), invalidations(h)], [1, 0]);
  assert.equal(node.socket.closed, undefined);
});

async function verifying(personal = false) {
  let answer: 'yes' | 'miss' | 'no' | 'timeout' = 'yes';
  const h = controlledPages({
    verifyWorkspace: async ({ workspaceId }) => {
      if (answer === 'timeout') return new Promise<never>(() => {});
      return answer === 'yes' ? { workspaceId, name: 'Lab' } : answer === 'no' ? null : undefined;
    },
    personalWorkspace: async () => {
      if (answer === 'miss') throw new Error('query failed');
      return answer === 'no' ? null : 'personal';
    },
  });
  const owner = h.page();
  const row = h.row(terminal, personal ? {} : { workspaceId: 'lab' });
  const node = h.workstation([row]);
  await settle();
  const check = async (next: typeof answer, name = true) => {
    answer = next;
    node.changes({ upserts: name ? [{ ...row, name: 'unchecked' }] : [] });
    await settle();
  };
  return { h, owner, node, check };
}

for (const personal of [false, true]) {
  test(`one missed ${personal ? 'personal' : 'named'} workspace check keeps control until a real answer`, async () => {
    const { h, node, owner, check } = await verifying(personal);
    await controlling(h, node, terminal, 2, owner);
    await check('miss');
    h.clock.advance(9_999);
    await owner.type(1);
    assert.deepEqual([h.typed(node), held(owner, 2), revoked(h, terminal.sid)], [1, 'granted', 0]);
    await check('yes');
    h.clock.advance(10_001);
    await owner.type(1);
    assert.equal(h.typed(node), 2);
    await check('miss');
    await check('no');
    assert.deepEqual(owner.socket.all('term.exit').map(({ reason }) => reason), ['not-opted-in']);
    denied(owner);
    assert.equal(revoked(h, terminal.sid), 1);
  });
}

test('an admitted observer waits through a missed workspace check and a remap until a real answer', async () => {
  const { h, node, owner, check } = await verifying();
  open(owner, terminal.sid, 2);
  await check('miss');
  node.opened(node.socket.last('term.open').ch, 0, terminal);
  h.broker.sweep();
  assert.deepEqual(owner.socket.all('err').map(f => [f.retryable, f.resuming]), [[true, true]]);
  assert.equal(opens(node, terminal.sid), 1);
  assert.deepEqual(owner.socket.all('term.exit'), []);
  await check('yes');
  h.broker.sweep();
  assert.equal(opens(node, terminal.sid), 1);
  h.broker.reconfirmObservations();
  assert.equal(opens(node, terminal.sid), 2);
  node.opened(node.socket.last('term.open').ch, 0, terminal);
  assert.deepEqual(owner.socket.all('term.opened').map(f => f.ch), [2]);
  await check('no');
  assert.deepEqual(owner.socket.all('term.exit').map(f => [f.ch, f.reason]), [[2, 'not-opted-in']]);
});

test('repeated misses cannot extend ten seconds of control, even offline or with no more lists', async () => {
  for (const offline of [false, true]) {
    const { h, node, owner, check } = await verifying();
    await controlling(h, node, terminal, 2, owner);
    await check('timeout');
    h.clock.advance(2_000);
    await settle();
    h.clock.advance(9_999);
    await check('miss');
    if (offline) node.drop();
    assert.equal(held(owner, 2), 'granted');
    h.clock.advance(1);
    assert.deepEqual([held(owner, 2), revoked(h, terminal.sid)], ['released', 0]);
    assert.deepEqual(owner.socket.all('term.exit'), []);
    assert.equal(owner.socket.last('err').resuming, true);
    denied(owner);
    if (offline) assert.equal(opens(h.workstation(null), terminal.sid), 0);
    else {
      await check('miss');
      denied(owner);
    }
  }
});

for (const point of ['click', 'health', 'grant']) {
  test(`no new control during a workspace miss at ${point}`, async () => {
    const { h, node, owner, check } = await verifying();
    owner.open(node);
    if (point === 'click') {
      await check('miss');
      await owner.take();
      assert.equal('startTicket' in owner.state(), false);
      return;
    }
    const wait = h.hold(point);
    await owner.take();
    await check('miss');
    if (point === 'grant') {
      h.granted(node, 1);
      assert.equal(h.releases(node), 1);
    } else {
      await wait.go();
      assert.equal(owner.grant(), false);
      assert.equal(acquires(node), 0);
      assert.equal(h.proofReads.count, 0);
    }
    assert.notEqual(owner.state().state, 'granted');
  });
}

test('a workspace miss blocks pending approvals and previews while terminal input still works', async () => {
  const { h, node, owner, check } = await verifying();
  await controlling(h, node, terminal, 2, owner);
  const ref = owner.socket.last('term.opened').chatViewRef;
  const view = h.broker.resolveChatView(h.session, ref)!;
  assert.ok(view);
  // As the composition root does at bootstrap: the workstation has room to send the receipt.
  assert.ok(h.broker.watchChat(view, { onEvent() {}, onUnavailable() {}, onClose() {} }));
  const wait = h.hold('sx-permission-intent');
  const pending = h.broker.mutateChat(h.session, view, {
    payload: { t: 'sx.permission', requestId: 'native-alias', argsDigest: 'b'.repeat(64), decision: 'allow' },
    epoch: 1, byteCount: 160, current: () => true, dispatch: () => () => {},
  });
  await settle();
  await check('miss');
  await wait.go();
  assert.equal(await pending, 409);
  assert.equal(node.socket.all('sx.permission').length, 0);
  assert.equal(h.broker.resolveChatView(h.session, ref), undefined);
  const viewer = h.page();
  viewer.send({ t: 'credit', ch: 1, receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 8, sendLimitBytes: 131_072 });
  const rows = viewer.socket.last('cat.snapshot.part').rows;
  assert.deepEqual(rows.map(({ sid, name }) => [sid, name]), [[terminal.sid, undefined]]);
  denied(viewer);
  await owner.type(1);
  assert.equal(h.typed(node), 1);
  await check('yes');
  assert.equal(h.broker.resolveChatView(h.session, ref), view);
  // The viewer's first request on channel 6 is still waiting for the lock.
  open(viewer, terminal.sid, 2);
  assert.equal(opens(node, terminal.sid), 1);
  h.broker.reconfirmObservations();
  assert.equal(opens(node, terminal.sid), 2);
  node.opened(node.socket.last('term.open').ch);
  assert.equal(viewer.socket.last('term.opened').ch, 6);
});

for (const state of ['shared', 'withdrawn', 'left out'] as const) {
  test(`withdrawal table: ${state} × positive snapshot, pending check and refusal`, async () => {
    const { h, node, owner, check } = await verifying();
    const ch = owner.open(node);
    if (state === 'withdrawn') node.receive({ t: 'err', ch, code: 'excluded', retryable: false });
    if (state === 'left out') await check('no');
    const before = revoked(h, terminal.sid);
    const late = h.page();
    // Same row as before W. Its presence in the raw list is insufficient.
    const pending = check('no');
    if (state !== 'shared') denied(late);
    await pending;
    denied(late);
    assert.equal(revoked(h, terminal.sid), state === 'shared' ? before + 1 : before);
    await check('yes');
    node.snapshot([h.row(terminal, { workspaceId: 'lab' })]);
    await settle();
    owner.open(node);
    assert.equal(opens(node, terminal.sid), 2);
    assert.equal(node.socket.closed, undefined);
  });
}

test('a failed catalogue cannot hide the next confirmed omission behind a failed credit write', async () => {
  const h = checkedPages();
  const page = h.page();
  const node = h.workstation();
  await settle();
  await both(h, node, page);
  node.receive({ t: 'err', ch: 1, code: 'catalogue-too-large', retryable: false });
  denied(page);
  const end = node.stage([h.row(second)]);
  const send = node.socket.write;
  node.socket.write = (frame) => frame.t !== 'credit' && send(frame);
  end();
  assert.equal(node.socket.closed, 'disconnected');
  assert.deepEqual([revoked(h, terminal.sid), held(page, 2), held(page, 3)], [1, 'released', 'granted']);
});

for (const how of ['withdrawal', 'removal']) {
  test(`${how} ends a waiting request only on the departing session`, async () => {
    const h = checkedPages();
    const proving = h.page();
    const node = h.workstation();
    await settle();
    const ch = proving.open(node);
    const health = h.hold('health');
    await proving.take();
    const other = h.page();
    other.open(node, second, 3);
    const otherHealth = h.hold('health');
    other.send({ t: 'term.ctl', ch: 3, ...second, action: 'acquire' });
    await settle();
    if (how === 'withdrawal') node.receive({ t: 'err', ch, code: 'excluded', retryable: false });
    else node.changes({ removes: [terminal.sid] });
    await health.go();
    assert.deepEqual([acquires(node), proving.grant(), revoked(h, terminal.sid), h.broker.authorizationFence()], [0, false, 1, 0]);
    await otherHealth.go();
    await settle();
    assert.deepEqual([acquires(node), other.grant()], [1, true]);
  });
}

test('a first open during a missed workspace check waits for both a new check and reconfirmation', async () => {
  const { h, node, owner, check } = await verifying();
  await check('miss');
  open(owner, terminal.sid, 2);
  assert.equal(owner.socket.last('err').resuming, true);
  open(owner, terminal.sid, 3);
  assert.equal(owner.socket.last('err').ch, 3);
  assert.equal(opens(node, terminal.sid), 0);
  await check('yes');
  assert.equal(opens(node, terminal.sid), 0);
  h.broker.reconfirmObservations();
  assert.equal(opens(node, terminal.sid), 1);
  node.drop(); // The answer to the first open never arrived.
  const next = h.workstation(null);
  assert.equal(opens(next, terminal.sid), 0);
  next.snapshot([h.row(terminal, { workspaceId: 'lab' })]);
  await settle();
  assert.equal(opens(next, terminal.sid), 1);
});

test('workspace grace expiry stops keys and output until rechecked on the same link', async () => {
  const { h, node, owner, check } = await verifying();
  const { ch } = await controlling(h, node, terminal, 2, owner);
  owner.send({ t: 'credit', ch: 2, receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 4, sendLimitBytes: 8192 });
  const output = { t: 'term.out', ch, sid: terminal.sid, incarnation: terminal.incarnation,
    firstSeq: 1, lastSeq: 1, seg: 0, segLast: true, dataB64: 'YQ==' } as const;
  node.receive(output);
  const before = node.socket.all('credit');
  await check('miss');
  h.clock.advance(10_000);
  const second = { ...output, firstSeq: 2, lastSeq: 2 };
  node.receive(second);
  await owner.type(1);
  await check('miss');
  h.broker.sweep();
  assert.deepEqual(owner.socket.all('term.exit'), []);
  assert.equal(owner.socket.last('err').resuming, true);
  assert.equal(h.typed(node), 0);
  assert.equal(opens(node, terminal.sid), 1);
  assert.deepEqual(node.socket.all('credit').filter(f => f.ch === ch), before.filter(f => f.ch === ch));
  assert.equal(owner.socket.all('term.out').length, 1);
  h.broker.reconfirmObservations();
  assert.equal(opens(node, terminal.sid), 1);
  await check('yes');
  const request = node.socket.last('term.open');
  assert.deepEqual([request.afterSeq, request.mode], [1, 'observe']);
  node.opened(request.ch);
  node.receive({ ...second, ch: request.ch });
  assert.deepEqual(owner.socket.all('term.out').map(f => f.firstSeq), [1, 2]);
  assert.equal(held(owner, 2), 'released');
});

test('continuous lists cannot outrun unanswered workspace checks', async () => {
  const { h, node, owner, check } = await verifying();
  await controlling(h, node, terminal, 2, owner);
  for (let i = 0; i < 12; i++) {
    await check('timeout');
    h.clock.advance(1_000);
    await settle();
    if (i === 1) denied(h.page());
    if (i < 11) assert.equal(held(owner, 2), 'granted');
  }
  assert.deepEqual([revoked(h, terminal.sid), held(owner, 2)], [0, 'released']);
});

test('a returning link cannot take a new cursor or send credit before its first checked list', async () => {
  const { h, node, owner } = await verifying();
  const ch = owner.open(node);
  owner.send({ t: 'credit', ch: 2, receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 4, sendLimitBytes: 8192 });
  node.receive({ t: 'term.out', ch, sid: terminal.sid, incarnation: terminal.incarnation,
    firstSeq: 1, lastSeq: 1, seg: 0, segLast: true, dataB64: 'YQ==' });
  h.broker.invalidateAuthorizations('authority-expired');
  node.drop();
  h.broker.reconfirmObservations();
  const next = h.workstation(null);
  owner.send({ t: 'resume', ch: 2, nodeId: 'node', ...terminal, epoch: null, lastAckedInSeq: 0,
    afterSeq: 99, receivedSegBytes: 0 });
  owner.send({ t: 'term.resize', ch: 2, sid: terminal.sid, cols: 90, rows: 24 });
  const finish = next.stage([h.row(terminal, { workspaceId: 'lab' })]);
  h.broker.sweep();
  h.broker.refreshConnState();
  assert.deepEqual(next.socket.all('term.open'), []);
  assert.deepEqual(next.socket.all('credit').filter(f => f.ch !== 1), []);
  finish();
  assert.deepEqual(next.socket.all('term.open'), [], 'the workspace recheck is pending');
  await settle();
  assert.deepEqual(next.socket.all('term.open').map(f => f.afterSeq), [1]);
  assert.equal(next.socket.all('credit').filter(f => f.ch !== 1).length, 1);
  assert.deepEqual(owner.socket.all('err').map(f => f.resuming), [true, true]);
});

test('a failed close during reconfirmation still requires the next link’s first verified list', async () => {
  const { h, node, owner } = await verifying();
  owner.open(node);
  owner.send({ t: 'credit', ch: 2, receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 4, sendLimitBytes: 8192 });
  h.broker.invalidateAuthorizations('authority-expired');
  const write = node.socket.write;
  node.socket.write = frame => frame.t !== 'term.close' && write(frame);
  h.broker.reconfirmObservations();
  assert.equal(node.socket.closed, 'disconnected');
  const next = h.workstation(null);
  const finish = next.stage([h.row(terminal, { workspaceId: 'lab' })]);
  finish();
  assert.deepEqual(next.socket.all('term.open'), []);
  assert.deepEqual(next.socket.all('credit').filter(f => f.ch !== 1), []);
  await settle();
  assert.equal(opens(next, terminal.sid), 1);
  assert.equal(next.socket.all('credit').filter(f => f.ch !== 1).length, 1);
});

test('a list disabling a held share ends it even while the next workspace query is unanswered', async () => {
  const { h, node, owner, check } = await verifying();
  owner.open(node);
  await check('miss');
  h.clock.advance(10_000);
  node.changes({ upserts: [h.row(terminal, { workspaceId: 'lab', operable: false })] });
  assert.deepEqual(owner.socket.all('term.exit').map(f => [f.ch, f.reason]), [[2, 'not-opted-in']]);
  await settle();
  h.broker.reconfirmObservations();
  assert.equal(opens(node, terminal.sid), 1);
});

test('a catalogue error cannot erase a workspace deadline or revive an expired lease', async () => {
  const { h, node, owner, check } = await verifying();
  await controlling(h, node, terminal, 2, owner);
  await check('miss');
  node.receive({ t: 'err', ch: 1, code: 'catalogue-too-large', retryable: false });
  h.clock.advance(10_000);
  assert.deepEqual([revoked(h, terminal.sid), held(owner, 2)], [0, 'released']);
  denied(owner);
});

test('a newer verification supersedes an unanswered check', async () => {
  const { h, node, owner, check } = await verifying();
  await controlling(h, node, terminal, 2, owner);
  await check('timeout');
  await check('yes');
  h.clock.advance(12_000);
  await owner.type(1);
  assert.deepEqual([h.typed(node), revoked(h, terminal.sid)], [1, 0]);
});

test('a workspace refusal schedules its delayed close without further traffic', async () => {
  const { h, node, owner, check } = await verifying();
  const { ch } = await controlling(h, node, terminal, 2, owner);
  await check('no');
  assert.deepEqual([held(owner, 2), revoked(h, terminal.sid)], ['released', 1]);
  h.clock.advance(4_999);
  assert.deepEqual(node.socket.all('term.close'), []);
  h.clock.advance(1);
  assert.deepEqual(node.socket.all('term.close').map(frame => frame.ch), [ch]);
});

for (const state of ['shared', 'withdrawn', 'left out'] as const) {
  async function start() {
    const fixture = await verifying();
    const { owner, node, check } = fixture;
    const ch = owner.open(node);
    if (state === 'withdrawn') node.receive({ t: 'err', ch, code: 'excluded', retryable: false });
    if (state === 'left out') await check('no');
    return { ...fixture, ch };
  }

  test(`withdrawal table: ${state} × global invalidation`, async () => {
    for (const cause of ['explicit', 'kill', 'key', 'owner']) {
      const h = checkedPages();
      const page = h.page();
      const node = h.workstation();
      await settle();
      const { chA } = await both(h, node, page);
      if (state === 'withdrawn') node.receive({ t: 'err', ch: chA, code: 'excluded', retryable: false });
      if (state === 'left out') node.changes({ removes: [terminal.sid] });
      await settle();
      assert.deepEqual([page.grant(), held(page, 3)], [true, 'granted']);
      const fence = h.broker.authorizationFence();
      if (cause === 'explicit') h.broker.invalidateAuthorizations('workstation-withdrawn');
      else if (cause === 'kill') h.broker.killAll();
      else h.workstation(null, cause === 'key' ? { enrolmentRef: 'replacement' } : { userId: 'new-owner' });
      assert.deepEqual([page.grant(), held(page, 3), h.broker.authorizationFence()], [false, 'released', fence + 1], cause);
    }
  });

  test(`withdrawal table: ${state} × no answer, expiry and successful check`, async () => {
    const { h, node, owner, check } = await start();
    await check('miss', false);
    denied(owner);
    h.clock.advance(9_999);
    assert.equal(revoked(h, terminal.sid), state === 'shared' ? 0 : 1);
    h.clock.advance(1);
    denied(owner);
    assert.equal(revoked(h, terminal.sid), state === 'shared' ? 0 : 1);
    h.broker.reconfirmObservations();
    await check('yes', false);
    if (state === 'withdrawn') denied(owner);
    if (state === 'left out') owner.open(node);
    assert.equal(opens(node, terminal.sid), state === 'withdrawn' ? 1 : 2);
    assert.equal(h.broker.authorizationFence(), 0);
  });

  test(`withdrawal table: ${state} × watch restart and withdrawal in a staged snapshot`, async () => {
    const { h, node, owner, ch, check } = await start();
    owner.drop();
    assert.equal(node.socket.all('watch.stop').length, 1);
    const late = h.page();
    assert.equal(node.socket.all('watch.start').length, 2);
    const end = node.stage([h.row(terminal, { workspaceId: 'lab' })]);
    if (state === 'shared') late.open(node);
    else denied(late);
    node.receive({ t: 'err', ch, code: 'excluded', retryable: false });
    end();
    await settle();
    await check('yes', false);
    denied(late);
    assert.deepEqual([revoked(h, terminal.sid), invalidations(h), node.socket.closed], [1, 0, undefined]);
  });

  test(`withdrawal table: ${state} × catalogue failure and verified recovery`, async () => {
    const { h, node, owner, check } = await start();
    const before = revoked(h, terminal.sid);
    await check('timeout', false);
    node.receive({ t: 'err', ch: 1, code: 'catalogue-too-large', retryable: false });
    h.clock.advance(2_000);
    await settle();
    denied(owner);
    assert.deepEqual([revoked(h, terminal.sid), invalidations(h), node.socket.closed], [before, 0, undefined]);
    node.snapshot([h.row(terminal, { workspaceId: 'lab' })]);
    denied(owner);
    await check('yes');
    h.page().open(node);
    assert.equal(opens(node, terminal.sid), 2);
  });
}

test('a miss retains even a disabled verified row but never previews an unverified replacement', async () => {
  let available = true;
  const h = controlledPages({ verifyWorkspace: async ({ workspaceId }) => available ? { workspaceId, name: 'Lab' } : undefined });
  const page = h.page();
  const row = h.row(terminal, { workspaceId: 'lab', operable: false, name: 'Verified' });
  const node = h.workstation([row]);
  await settle();
  available = false;
  node.changes({ upserts: [{ ...row, name: 'Unchecked', operable: true }, h.row(second, { workspaceId: 'lab' })] });
  await settle();
  page.send({ t: 'credit', ch: 1, receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 8, sendLimitBytes: 131_072 });
  assert.deepEqual(page.socket.all('cat.snapshot.part').flatMap(part => part.rows.map(r => [r.sid, r.name, r.operable])),
    [[terminal.sid, 'Verified', false]]);
  denied(page);
  h.clock.advance(10_000);
  assert.equal(page.socket.last('cat.snapshot.end').totalRows, 0);
});

test('a refused workspace withdraws the same verified row even when a newer check is pending', async () => {
  for (const newer of ['pending', 'verified']) {
    let refuse = () => {};
    let phase = 'initial';
    const h = controlledPages({
      verifyWorkspace: async ({ workspaceId }) => {
        if (phase === 'held') return new Promise<null>(resolve => { refuse = () => resolve(null); });
        if (phase === 'pending') return new Promise<never>(() => {});
        return { workspaceId, name: 'Lab' };
      },
    });
    const page = h.page();
    const node = h.workstation([h.row(terminal, { workspaceId: 'lab' })]);
    await settle();
    await controlling(h, node, terminal, 2, page);
    phase = 'held';
    node.changes({});
    await settle();
    phase = newer;
    node.changes({});
    await settle();
    refuse();
    await settle();
    if (newer === 'pending') {
      assert.deepEqual([held(page, 2), revoked(h, terminal.sid)], ['released', 1]);
      denied(page);
    } else {
      await page.type(1);
      assert.deepEqual([h.typed(node), revoked(h, terminal.sid)], [1, 0]);
    }
  }
});

test('continuous lists cannot leave a later workspace unchecked behind a timeout', async () => {
  let offline = false;
  const h = controlledPages({
    verifyWorkspace: async ({ workspaceId }) => {
      if (offline) return new Promise<never>(() => {});
      return { workspaceId, name: 'Lab' };
    },
  });
  const page = h.page();
  const node = h.workstation([h.row(terminal, { workspaceId: 'a' }), h.row(second, { workspaceId: 'b' })]);
  await settle();
  await both(h, node, page);
  offline = true;
  for (let i = 0; i < 12; i++) {
    node.changes({});
    await settle();
    h.clock.advance(1_000);
    await settle();
    if (i === 1) {
      const viewer = h.page();
      open(viewer, second.sid, 3);
      assert.deepEqual(viewer.socket.all('err').map(({ ch, code }) => [ch, code]), [[3, 'not-available']]);
    }
    if (i < 11) assert.deepEqual([held(page, 2), held(page, 3)], ['granted', 'granted']);
  }
  assert.deepEqual([held(page, 2), held(page, 3)], ['released', 'released']);
  assert.deepEqual([revoked(h, terminal.sid), revoked(h, second.sid)], [0, 0]);
});

test('a slow workspace cannot delay another workspace’s refusal or supersede its newer success', async () => {
  for (const outcome of ['refusal', 'success']) {
    let phase = 'initial';
    const h = controlledPages({
      verifyWorkspace: async ({ workspaceId }) => {
        if (phase === 'timeout' || (phase !== 'initial' && workspaceId === 'a')) return new Promise<never>(() => {});
        if (phase === 'refusal') return null;
        return { workspaceId, name: 'Lab' };
      },
    });
    const page = h.page();
    const node = h.workstation([h.row(terminal, { workspaceId: 'a' }), h.row(second, { workspaceId: 'b' })]);
    await settle();
    await both(h, node, page);
    phase = 'timeout';
    node.changes({});
    await settle();
    h.clock.advance(1_000);
    phase = outcome;
    node.changes({});
    await settle();
    assert.equal(held(page, 3), outcome === 'refusal' ? 'released' : 'granted');
    h.clock.advance(1_000);
    await settle();
    const viewer = h.page();
    open(viewer, second.sid, 3);
    assert.equal(opens(node, second.sid), outcome === 'refusal' ? 1 : 2);
    denied(viewer);
    await page.type(1);
    assert.equal(h.typed(node), 1);
  }
});

test('a channel withdrawal before list removal preserves another session’s waiting request', async () => {
  for (const when of ['health', 'term-ctl-intent']) {
    const h = checkedPages();
    const page = h.page();
    const node = h.workstation();
    await settle();
    const a = page.open(node);
    const b = page.open(node, second, 3);
    const gate = h.hold(when);
    page.send({ t: 'term.ctl', ch: 3, ...second, action: 'acquire' });
    await settle();
    node.receive({ t: 'err', ch: a, code: 'excluded', retryable: false });
    h.clock.advance(400);
    node.changes({ removes: [terminal.sid] });
    await gate.go();
    assert.deepEqual([acquires(node), page.grant(), h.proofReads.count, revoked(h, terminal.sid)], [1, true, 0, 1], when);
    node.receive({ t: 'term.ctl.state', ch: b, ...second, state: 'granted', epoch: 1 });
    assert.equal(held(page, 3), 'granted');
  }
});

for (const timing of ['after timeout', 'after credit failure', 'after a newer success']) {
  test(`a real workspace refusal ${timing} applies only to the still-verified row`, async () => {
    let refuse = () => {};
    let heldCheck = false;
    const h = controlledPages({
      verifyWorkspace: async ({ workspaceId }) => heldCheck
        ? new Promise<null>(resolve => { refuse = () => resolve(null); })
        : { workspaceId, name: 'Lab' },
    });
    const page = h.page();
    const node = h.workstation([h.row(terminal, { workspaceId: 'lab' })]);
    await settle();
    await controlling(h, node, terminal, 2, page);
    heldCheck = true;
    if (timing === 'after credit failure') {
      const send = node.socket.write;
      node.socket.write = frame => frame.t !== 'credit' && send(frame);
    }
    node.changes({});
    await settle();
    if (timing === 'after credit failure') assert.equal(node.socket.closed, 'disconnected');
    else {
      h.clock.advance(2_000);
      await settle();
      denied(h.page());
    }
    assert.equal(held(page, 2), 'granted');
    if (timing === 'after a newer success') {
      heldCheck = false;
      node.changes({});
      await settle();
    }
    refuse();
    await settle();
    if (timing === 'after a newer success') {
      await page.type(1);
      assert.deepEqual([h.typed(node), revoked(h, terminal.sid)], [1, 0]);
    } else {
      assert.deepEqual([held(page, 2), revoked(h, terminal.sid)], ['released', 1]);
      denied(page);
      if (timing === 'after credit failure') assert.equal(opens(h.workstation(null), terminal.sid), 0);
    }
  });
}

test('a check that times out offline starts the same fixed workspace deadline', async () => {
  const { h, node, owner, check } = await verifying();
  await controlling(h, node, terminal, 2, owner);
  await check('timeout');
  node.drop();
  h.clock.advance(2_000);
  await settle();
  h.clock.advance(9_999);
  assert.equal(held(owner, 2), 'granted');
  h.clock.advance(1);
  assert.deepEqual([held(owner, 2), revoked(h, terminal.sid)], ['released', 0]);
  assert.deepEqual(owner.socket.all('term.exit'), []);
  assert.equal(opens(h.workstation(null), terminal.sid), 0);
});

async function changing() {
  const h = controlledPages();
  const { owner, node, ch } = await h.inControl();
  const view = h.broker.resolveChatView(h.session, owner.socket.last('term.opened').chatViewRef)!;
  assert.ok(h.broker.watchChat(view, { onEvent() {}, onUnavailable() {}, onClose() {} }));
  assert.equal(h.broker.queryClaude(view), true);
  const outcomes: unknown[] = [];
  const start = () => h.broker.mutateChat(h.session, view, {
    epoch: 1, byteCount: 1, current: () => true,
    payload: { t: 'x-sx-claude', kind: 'order', orderId: '1:00000000-0000-4000-8000-000000000001',
      capRevision: 1, action: { inspect: true } },
    dispatch: (_ch, finish) => reason => {
      outcomes.push(reason);
      finish('uncertain', reason);
    },
  });
  const orders = () => node.socket.all('x-sx-claude').filter(frame => frame.kind === 'order');
  return { h, owner, node, ch, start, orders, outcomes };
}

test('Claude watch requires an explicit query after registration', async () => {
  const h = controlledPages();
  const { owner, node } = await h.inControl();
  const view = h.broker.resolveChatView(h.session, owner.socket.last('term.opened').chatViewRef)!;
  const sink = { onEvent() {}, onUnavailable() {}, onClose() {} };
  assert.ok(Reflect.apply(h.broker.watchChat, h.broker, [view, sink, undefined, true]));
  assert.equal(node.socket.all('x-sx-claude').length, 0);
  h.broker.queryClaude(view);
  assert.equal(node.socket.all('x-sx-claude').length, 1);
});

test('Claude emits one refused audit outcome if the share is withdrawn during intent', async () => {
  const { h, start, orders } = await changing();
  const intent = h.hold('sx-claude-intent');
  const post = start();
  await settle();
  assert.equal(orders().length, 0);
  h.broker.revokeShare(terminal.sid);
  await intent.go();
  assert.equal(await post, 409);
  assert.equal(orders().length, 0);
  const intents = h.receipts.filter(row => row.event === 'sx-claude-intent');
  const outcomes = h.receipts.filter(row => row.event === 'sx-claude-outcome');
  assert.equal(intents.length, 1);
  assert.deepEqual(outcomes.map(({ opId, outcome, reason }) => [opId, outcome, reason]), [[intents[0].opId, 'refused', 'revoked']]);
});

for (const loss of ['quiet', 'drop'] as const) {
  test(`Claude settles once on trunk ${loss} without a Claude loss sink`, async () => {
    const { h, node, start, orders, outcomes } = await changing();
    assert.equal(await start(), 202);
    assert.equal(orders().length, 1);
    if (loss === 'quiet') node.quiet(true);
    else node.drop();
    assert.deepEqual(outcomes, ['lost-link']);
    if (loss === 'quiet') node.drop();
    await settle();
    assert.deepEqual(outcomes, ['lost-link']);
    assert.deepEqual(h.receipts.filter(row => row.event === 'sx-claude-outcome')
      .map(({ outcome, reason }) => [outcome, reason]), [['uncertain', 'lost-link']]);
  });
}

test('Claude accepts an acknowledged input and refuses racing resize and newly numbered input', async () => {
  const { h, owner, node, ch, start, orders, outcomes } = await changing();
  await owner.type(1);
  node.receive({ t: 'term.in.ack', ch, inSeq: 1, result: 'written' });
  const resize = { t: 'term.resize', ch: 2, ...terminal, cols: 90, rows: 30 } as const;
  const resizeIntent = h.hold('term-resize-intent');
  owner.send(resize);
  await settle();
  assert.equal(await start(), 409, 'an audited resize already holds the mutation path');
  await resizeIntent.go();
  assert.equal(await start(), 202, 'the delivered input still in the pending map does not block');
  assert.equal(await start(), 409);
  owner.send(resize);
  assert.equal(owner.socket.last('err').code, 'change-busy');
  await owner.type(1);
  assert.equal(owner.socket.last('term.in.ack').reason, 'change-busy');
  assert.equal(node.socket.all('term.in').length, 1);
  assert.equal(node.socket.all('term.resize').length, 1);
  assert.equal(orders().length, 1);
  assert.deepEqual(outcomes, ['control-lost']);
  assert.equal(h.releases(node), 1);
});
