import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { controlledPages } from './fixtures/broker/controlled-pages.ts';
import { meshWorkstation, NativeTerminal } from './fixtures/broker/mesh-workstation.ts';
import { terminal } from './fixtures/broker/scenario.ts';

// The requests for control, answered by the workstation as cluster-mesh 0.48.3 runs it: its
// records of refusal and loss name the channel and the session only. Each case keeps the link.

const turn = () => new Promise<void>((done) => setImmediate(done));
async function until(what: string, done: () => boolean, turns = 400) {
  for (let i = 0; i < turns && !done(); i++) await turn();
  assert.ok(done(), what);
}
/** Time passes on both sides; each side answers the pings of the other meanwhile. */
async function pass(h: { clock: { advance(ms: number): void } }, ms: number) {
  for (let at = 0; at < ms; at += 500) {
    h.clock.advance(Math.min(500, ms - at));
    for (let i = 0; i < 10; i++) await turn();
  }
}
/** Lets a native operation wait until `go`. */
function gate() {
  let go = () => {};
  const held = new Promise<void>((done) => { go = done; });
  return { held, go };
}

async function desk(t: TestContext, native = new NativeTerminal()) {
  const h = controlledPages();
  const ws = meshWorkstation(h.broker, h.clock, native);
  t.after(() => ws.dispose());
  // The list travels only while a page of the owner is there.
  h.page();
  ws.start();
  await until('the list reaches the site', () => ws.client.some(({ t: type }) => type === 'cat.snapshot.end'));
  await turn();
  /** A page of the owner with the terminal open, and its passkey done when `ready`. */
  async function page(ready = true, previousId?: string) {
    const page = h.page(previousId);
    page.send({ t: 'term.open', ch: 2, sid: terminal.sid, nodeId: ws.nodeId, mode: 'observe', afterSeq: null, receivedSegBytes: 0, cols: 80, rows: 24 });
    await until('the terminal opens', () => page.socket.all('term.opened').length > 0);
    if (ready) {
      await page.take();
      assert.equal(page.state().state, 'refused-step-up-required');
    }
    return page;
  }
  async function inControl() {
    const owner = await page();
    await owner.take(owner.confirm().challenge);
    await until('control', () => owner.state().state === 'granted');
    return owner;
  }
  const states = () => ws.client.filter(({ t: type }) => type === 'term.ctl.state');
  const kept = () => assert.deepEqual(ws.ends, [], 'the link is kept');
  return { h, ws, native, page, inControl, states, kept };
}

test('a person typing at the workstation: its refusal reaches the page at once, and the link stays', async (t) => {
  const { h, native, page, states, kept } = await desk(t);
  native.recentHuman = true;
  const phone = await page();
  await phone.take(phone.confirm().challenge);
  await until('the refusal', () => phone.state().state === 'refused-recent-human');
  const [refusal] = states();
  assert.equal('generation' in refusal! || 'incarnation' in refusal!, false, 'the record names neither');
  assert.deepEqual([phone.state().generation, phone.state().incarnation], [terminal.generation, terminal.incarnation]);
  await pass(h, 60_000);
  kept();
  native.recentHuman = false;
  await phone.take();
  await until('control, with no passkey', () => phone.state().state === 'granted');
});

test('a person who types at the workstation takes control back: the page is told, and the link stays', async (t) => {
  const { h, native, inControl, kept } = await desk(t);
  const phone = await inControl();
  const { epoch } = phone.state();
  native.humanTakes();
  h.clock.advance(250);
  await until('taken back', () => phone.state().state === 'taken-back');
  assert.equal(phone.state().epoch, epoch);
  await phone.type(epoch!);
  assert.deepEqual(native.written, []);
  kept();
});

test('a page of the same person takes control over the one it left behind', async (t) => {
  const { native, page, inControl, kept } = await desk(t);
  const desktop = await inControl();
  desktop.drop();
  const phone = await page();
  await phone.take(phone.confirm().challenge);
  await until('control', () => phone.state().state === 'granted');
  assert.equal(phone.state().epoch, 2);
  await phone.type(2);
  await until('written', () => native.written.length === 1);
  assert.deepEqual(native.written.map(({ epoch }) => epoch), [2]);
  kept();
});

test('a native host that still holds the old lease refuses the request, and nothing asks again by itself', async (t) => {
  const { native, page, inControl, kept, ws } = await desk(t);
  const desktop = await inControl();
  desktop.drop();
  const slow = gate();
  native.before = (operation) => operation === 'release' || operation === 'close' ? slow.held : undefined;
  const phone = await page();
  await phone.take(phone.confirm().challenge);
  await until('the refusal', () => phone.state().state === 'refused-held');
  const asked = ws.site.filter(({ t: type, action }) => type === 'term.ctl' && action === 'acquire').length;
  slow.go();
  for (let i = 0; i < 40; i++) await turn();
  assert.equal(ws.site.filter(({ t: type, action }) => type === 'term.ctl' && action === 'acquire').length, asked);
  native.before = () => {};
  await phone.take();
  await until('control', () => phone.state().state === 'granted');
  kept();
});

test('a page that leaves before the answer: the workstation decides for the next one, never two', async (t) => {
  const { native, page, kept } = await desk(t);
  const slow = gate();
  native.before = (operation) => operation === 'acquire' ? slow.held : undefined;
  const first = await page();
  await first.take(first.confirm().challenge);
  first.drop();
  const next = await page();
  native.before = () => {};
  await next.take(next.confirm().challenge);
  await until('an answer', () => ['granted', 'refused-held'].includes(next.state().state));
  slow.go();
  for (let i = 0; i < 40; i++) await turn();
  if (next.state().state !== 'granted') {
    await next.take();
    await until('control', () => next.state().state === 'granted');
  }
  assert.equal(native.holder, next.state().epoch, 'one controller, the page in control');
  kept();
});

test('the workstation stops sharing a terminal that a page controls: every page loses it, and the link stays', async (t) => {
  for (const parked of [false, true]) {
    await t.test(parked ? 'with a page that came back' : 'with its pages open', async (t) => {
      const { h, ws, page, inControl, kept } = await desk(t);
      const owner = await inControl();
      const viewer = await page(false);
      if (parked) {
        // The page comes back: its old channel stays, with the lease, until the new one is open.
        owner.drop();
        const back = h.page(owner.id);
        assert.equal(back.id, owner.id);
        back.send({ t: 'resume', ch: 2, nodeId: ws.nodeId, ...terminal, epoch: 1, lastAckedInSeq: 0, afterSeq: null, receivedSegBytes: 0 });
      }
      ws.exclude();
      await until('every page is told', () => viewer.socket.all('term.exit').length + viewer.socket.all('err').length > 0);
      assert.deepEqual(viewer.socket.all('term.exit').map(({ reason }) => reason), ['opt-out']);
      assert.deepEqual(viewer.socket.all('err'), []);
      // Past the delay after which the site closes a channel that the workstation did not close.
      await pass(h, 6_000);
      kept();
      assert.equal(viewer.grant(), false);
    });
  }
});

// B1 (r2): the last page of the terminal has left, and another page of the person holds a grant.
// The workstation withdraws the terminal with its own records, in its order.
test('the workstation stops sharing a terminal after its last page left: the connection grant and link stay', async (t) => {
  const { h, ws, page, inControl, kept } = await desk(t);
  // Another page of the person took control, gave it back and left the terminal: its grant stays.
  const other = await page();
  await other.take(other.confirm().challenge);
  await until('control', () => other.state().state === 'granted');
  other.send({ t: 'term.ctl', ch: 2, ...terminal, action: 'release', epoch: 1 });
  await until('released', () => other.state().state === 'released');
  other.send({ t: 'term.close', ch: 2, sid: terminal.sid });
  const owner = await inControl();
  assert.equal(other.grant(), true, 'the grant of the other page');
  owner.drop();
  await pass(h, 1_000);
  ws.exclude();
  await pass(h, 6_000);
  kept();
  assert.equal(other.grant(), true);
  assert.equal(h.receipts.filter(({ event }) => event === 'share-revoked').length, 1);
});

// Server need 1: the workstation refuses one operation with `err not-controller` and keeps the channel.
test('a page in control that comes back after a short cut keeps its terminal, and one press gives control back', async (t) => {
  const { h, ws, native, inControl, kept } = await desk(t);
  const owner = await inControl();
  owner.drop();
  await pass(h, 5_000);
  // A new connection: the former one keeps its lease and its channel, bound at the workstation.
  const back = h.page();
  back.send({ t: 'resume', ch: 2, nodeId: ws.nodeId, ...terminal, epoch: 1, lastAckedInSeq: 0, afterSeq: null, receivedSegBytes: 0 });
  // The page is told when the workstation refuses the sync, and presses at once.
  await until('the page is told', () => back.socket.all('term.ctl.state').length > 0);
  assert.equal(ws.client.some(({ t: type, code }) => type === 'err' && code === 'not-controller'), true, 'after the refusal');
  assert.deepEqual([back.socket.all('err'), back.socket.all('term.exit'), back.state().state], [[], [], 'released']);
  await back.take();
  assert.equal(back.state().state, 'refused-step-up-required', 'the first press is answered');
  await back.take(back.confirm().challenge);
  await until('control', () => back.state().state === 'granted');
  await back.type(2);
  await until('written', () => native.written.length === 1);
  assert.deepEqual(native.written.map(({ epoch }) => epoch), [2]);
  kept();
});

test('a page that gives control back as a person takes it at the workstation keeps its terminal', async (t) => {
  const { h, ws, native, inControl, kept } = await desk(t);
  const phone = await inControl();
  native.humanTakes();
  h.clock.advance(250);
  // The release crosses the loss: the workstation has no lease left to release.
  phone.send({ t: 'term.ctl', ch: 2, ...terminal, action: 'release', epoch: 1 });
  await until('the release is refused', () => ws.client.some(({ t: type, code }) => type === 'err' && code === 'not-controller'));
  for (let i = 0; i < 40; i++) await turn();
  assert.deepEqual([phone.socket.all('err'), phone.socket.all('term.exit')], [[], []]);
  await phone.take();
  await until('refused while the person types', () => phone.state().state === 'refused-recent-human');
  kept();
});

// FL3 (r2): the page is gone and the link of the workstation is cut too. The workstation keeps
// its own lease 30 s after the cut, with no channel left to release it on.
async function cutBoth(t: TestContext, reason: string) {
  const { h, ws, native, page, inControl } = await desk(t);
  const owner = await inControl();
  owner.drop();
  ws.cut(reason);
  const lists = () => ws.client.filter(({ t: type }) => type === 'cat.snapshot.end').length;
  let waited = 0;
  for (; waited < 60_000 && lists() < 2; waited += 1_000) await pass(h, 1_000);
  assert.equal(lists(), 2, 'the workstation dials again');
  const next = await page(false);
  const press = async () => {
    await next.take();
    if (next.state().state === 'refused-step-up-required') await next.take(next.confirm().challenge);
    await until('answered', () => next.state().state !== 'refused-step-up-required');
    return next.state().state;
  };
  const typed = async () => {
    await next.type(2);
    await until('written', () => native.written.length === 1);
    assert.deepEqual([native.written.map(({ epoch }) => epoch), ws.ends], [[2], ['site']]);
  };
  return { h, waited, press, typed };
}

test('after a cut of the page and of the workstation, a press is refused until both graces are over, then one press takes control', async (t) => {
  const { h, waited, press, typed } = await cutBoth(t, 'ws-close-1000');
  assert.ok(waited <= 2_000, 'the close frame arrives: the workstation dials again at once');
  assert.equal(await press(), 'refused-held', 'the workstation still holds its lease');
  await pass(h, 30_000);
  assert.equal(await press(), 'granted', 'one press once both graces are over');
  await typed();
});

test('after a cut whose close frame is lost, the workstation dials again past both graces, and the first press takes control', async (t) => {
  const { waited, press, typed } = await cutBoth(t, 'closed');
  assert.ok(waited > 30_000, 'it waits 47 s from its last pong (FL11)');
  assert.equal(await press(), 'granted');
  await typed();
});
