import assert from 'node:assert/strict';
import { test } from 'node:test';
import { controlledPages, second, settle } from './fixtures/broker/controlled-pages.ts';
import { terminal } from './fixtures/broker/scenario.ts';

// One state machine for a session that stops being shared (BRANCH.md, « Withdrawal and removal »):
// the workstation withdraws it on a channel, or its list names it no more. Every grant goes once,
// and the session is not shared again until a list names it.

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
const open = (page: Page, sid: string, number: number) => page.send({
  t: 'term.open', ch: number, sid, nodeId: 'node', mode: 'observe', afterSeq: null, receivedSegBytes: 0, cols: 80, rows: 24,
});

/** A page in control of `shown` at epoch 1, through its own passkey step. */
async function controlling(h: Harness, node: Workstation, shown: Shown, number: number, page = h.page()) {
  const ch = page.open(node, shown, number);
  const acquire = (acquireChallengeId?: string) =>
    page.send({ t: 'term.ctl', ch: number, ...shown, action: 'acquire', ...(acquireChallengeId ? { acquireChallengeId } : {}) });
  /** Asks again with a new passkey, and the workstation grants `epoch`. */
  const regain = async (epoch: number) => {
    acquire();
    await settle();
    acquire(page.confirm().challenge);
    await settle();
    node.receive({ t: 'term.ctl.state', ch, ...shown, state: 'granted', epoch });
    assert.deepEqual([page.state().state, page.grant()], ['granted', true]);
  };
  await regain(1);
  return { page, ch, regain };
}

/** A page with the passkey step done for `second`, whose next request waits for its intent to be written. */
async function holding(h: Harness, node: Workstation) {
  const other = h.page();
  other.open(node, second, 3);
  const acquire = (acquireChallengeId?: string) =>
    other.send({ t: 'term.ctl', ch: 3, ...second, action: 'acquire', ...(acquireChallengeId ? { acquireChallengeId } : {}) });
  acquire();
  await settle();
  const { challenge } = other.confirm();
  const intent = h.hold('term-ctl-intent');
  acquire(challenge);
  await settle();
  assert.equal(other.grant(), true, 'the grant of the other page');
  return { other, intent };
}

type State = 'shared' | 'withdrawn' | 'left out';
type Event = 'withdrawal' | 'removal' | 'omission' | 'listing' | 'redial' | 'open';
/**
 * The table of BRANCH.md: what follows each event, in each state, on a list the site does not check.
 * A session left out has no removal: the last list shows it no more. The check column is below.
 */
const table: Record<State, Partial<Record<Event, State>>> = {
  shared: { withdrawal: 'withdrawn', removal: 'left out', omission: 'left out', listing: 'shared', redial: 'shared', open: 'shared' },
  withdrawn: { withdrawal: 'withdrawn', removal: 'withdrawn', omission: 'withdrawn', listing: 'shared', redial: 'withdrawn', open: 'withdrawn' },
  'left out': { withdrawal: 'withdrawn', omission: 'left out', listing: 'shared', redial: 'left out', open: 'left out' },
};

// Every cell: one invalidation at most, and shared again only when a list names the session.
for (const [state, events] of Object.entries(table) as [State, Partial<Record<Event, State>>][]) {
  for (const [event, next] of Object.entries(events) as [Event, State][]) {
    const cell = `${state} × ${event}`;
    test(`withdrawal table: ${cell} → ${next}`, async () => {
      const h = controlledPages();
      const { node, owner, ch } = await h.inControl();
      const b = await controlling(h, node, second, 3);
      // The page of `second` takes control again after the first invalidation: a second one would end it (M1).
      if (state === 'withdrawn') node.receive({ t: 'term.closed', ch, sid: terminal.sid, reason: 'opt-out' });
      if (state === 'left out') node.changes({ removes: [terminal.sid] });
      if (state !== 'shared') await b.regain(2);
      const before = invalidated(h);
      const from = node.socket.frames.length;
      const late = h.page();
      let link = node;
      if (event === 'withdrawal') node.receive({ t: 'err', ch, code: 'excluded', retryable: false });
      if (event === 'removal') node.changes({ removes: [terminal.sid] });
      if (event === 'omission') node.snapshot([h.row(second)]);
      if (event === 'listing') node.changes({ upserts: [h.row(terminal)] });
      if (event === 'redial') {
        node.drop();
        // M3: a page that opens the session while the workstation is away, before the next list.
        open(late, terminal.sid, 2);
        // The workstation lists only what it shares (cluster-mesh leaves an excluded session out).
        link = h.workstation(state === 'shared' ? [h.row(terminal), h.row(second)] : [h.row(second)]);
        assert.equal(opens(link, terminal.sid), state === 'shared' ? 2 : 0, `${cell}: what opens on the next link`);
        assert.equal(opens(link, second.sid), 1, `${cell}: the other terminal resumes`);
      }
      const revokes = state === 'shared' && ['withdrawal', 'removal', 'omission'].includes(event);
      assert.equal(invalidated(h) - before, revokes ? 1 : 0, `${cell}: invalidations`);
      assert.equal(b.page.grant(), !revokes, `${cell}: the grant of the other page`);
      if (link === node) assert.deepEqual(node.socket.frames.slice(from).filter((frame) => frame.ch === ch), [], `${cell}: nothing back at once`);
      if (state === 'shared' && (event === 'removal' || event === 'omission')) {
        // m2: the list confirms no cause: the page reads a plain end, not a confirmed opt-out.
        assert.deepEqual(owner.socket.all('term.exit').map(({ reason }) => reason), [undefined], cell);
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
      // The state that follows: a fresh open goes to the workstation only when the session is shared.
      const opened = opens(link, terminal.sid);
      open(late, terminal.sid, 4);
      if (next === 'shared') assert.equal(opens(link, terminal.sid), opened + 1, `${cell} → ${next}`);
      else assert.deepEqual([opens(link, terminal.sid), late.socket.last('err').code], [opened, 'not-available'], `${cell} → ${next}`);
      assert.equal(revoked(h, terminal.sid), state === 'shared' && !revokes ? 0 : 1, `${cell}: withdrawn once`);
      assert.equal(link.socket.closed, undefined, cell);
    });
  }
}

// B1: the list is the evidence. No channel of the session, or one the site forgot, is needed.
test('a session that leaves the list takes every grant even with no channel of it, and a request held meanwhile asks nothing', async () => {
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
    assert.equal(other.grant(), false, `${history}: every grant goes`);
    assert.equal(acquires(node), asked, `${history}: the held request asks nothing`);
    assert.equal(invalidated(h), 1, history);
  }
});

// M2: one list can remove several sessions. All of them end here first: the one invalidation then
// finds no lease of theirs to release on a channel that the workstation has retired.
test('sessions that leave one list end first, then every grant goes once, and nothing goes back to them', async () => {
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
    assert.deepEqual(said(), write === 'written' ? [`term.ctl ${c.ch}`] : [], `${write}: only the terminal still shared is released`);
    assert.deepEqual([invalidated(h), revoked(h, terminal.sid), revoked(h, second.sid)], [1, 1, 1], write);
    for (const gone of [a, b]) assert.deepEqual(gone.page.socket.all('term.exit').map(({ reason }) => reason), [undefined], write);
    assert.equal(c.page.socket.all('term.exit').length, 0, `${write}: the third terminal stays`);
    if (write === 'not written') {
      assert.equal(node.socket.closed, 'disconnected', 'a release that cannot be written ends the link, and nothing else');
      continue;
    }
    h.clock.advance(4_999);
    assert.deepEqual(said(), [`term.ctl ${c.ch}`], 'not before 5 s');
    h.clock.advance(1);
    assert.deepEqual(said().slice(1).sort(), [`term.close ${a.ch}`, `term.close ${b.ch}`], 'closed 5 s later');
    assert.equal(node.socket.closed, undefined);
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
    const ch = owner.open(node);
    /** Any list makes the site check the workspace of every row again. */
    const check = async (refuse: boolean) => {
      refusing = refuse;
      node.changes({ upserts: [h.row(second)] });
      await settle();
    };
    if (story === 'the workstation, then the check') node.receive({ t: 'term.closed', ch, sid: terminal.sid, reason: 'opt-out' });
    await check(true);
    if (story === 'the check, then the workstation') node.receive({ t: 'err', ch, code: 'excluded', retryable: false });
    await check(false);
    assert.equal(invalidated(h), 1, `${story}: once`);
    const late = h.page();
    const before = opens(node, terminal.sid);
    open(late, terminal.sid, 2);
    if (story === 'the check only') assert.equal(opens(node, terminal.sid), before + 1, `${story}: shared again`);
    else assert.deepEqual([opens(node, terminal.sid), late.socket.last('err').code], [before, 'not-available'], story);
    assert.equal(node.socket.closed, undefined, story);
  }
});
