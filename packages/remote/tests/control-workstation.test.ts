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

