import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { sxWireVectors, trunkRecordJcsBytes } from '#cluster-mesh/trunk';
import type { SxEvent } from '#cluster-mesh/trunk';
import { attachment, b64, scenario, terminal } from './fixtures/broker/scenario.ts';

const owner = { ...attachment, siteSessionId: 'session', expiresAt: 60_000 };
const events = sxWireVectors().nodeToApp;

async function reader(t: TestContext) {
  const s = scenario(t);
  const node = s.node();
  const tab = await s.browser();
  node.catalogue();
  tab.open(9);
  const ch = node.socket.last('term.open').ch;
  node.opened(ch);
  const ref = tab.socket.last('term.opened').chatViewRef;
  const view = s.service.resolveChatView(owner, ref)!;
  const states: string[] = [];
  const sink = {
    onEvent(event: SxEvent) { states.push(event.kind); },
    onUnavailable() { states.push('unavailable'); },
    onClose(reason: string) { states.push(reason); },
  };
  function send(source: SxEvent, cliSeq = source.cliSeq) {
    const event = { ...source, sid: terminal.sid, ch, cliSeq, s: cliSeq + 3 };
    const bytes = trunkRecordJcsBytes(event).length;
    node.receive(event, bytes);
    return bytes;
  }
  return { ...s, node, tab, view, states, sink, send, ch, watch: s.service.watchChat };
}

test('a silent peer leaves the terminal usable and a late snapshot upgrades the same watch', async t => {
  const { node, tab, view, sink, watch, states, clock, send, ch } = await reader(t);
  assert.equal(node.socket.all('x-sx-watch').length, 0);
  assert.equal(watch({ ...view }, sink), false);
  assert.equal(watch(view, sink), true);
  assert.equal(watch(view, sink), false);
  assert.deepEqual(node.socket.last('x-sx-watch'), {
    t: 'x-sx-watch', ch, sid: terminal.sid, producer: null, afterCliSeq: 0,
    receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 8, sendLimitBytes: 131072,
  });
  clock.advance(2000);
  assert.deepEqual(states, ['unavailable']);
  const bytes = send(events[0]);
  assert.deepEqual(states, ['unavailable', 'status']);
  assert.equal(node.socket.last('x-sx-watch').receivedThroughBytes, bytes);
  tab.send({ t: 'term.close', ch: 9, sid: terminal.sid });
  send(events[1]);
  assert.deepEqual(states, ['unavailable', 'status', 'closed']);
  assert.equal(watch(view, sink), false);
  assert.equal(node.socket.closed, undefined);
});

test('a slow reader cannot stall PTY traffic and close cancels deferred grants', async t => {
  const { node, tab, view, sink, watch, send, ch, states } = await reader(t);
  let release!: () => void;
  const stalled = new Promise<void>(resolve => { release = resolve; });
  watch(view, { ...sink, onEvent: () => stalled });
  for (let i = 1; i <= 8; i++) send(i === 1 ? events[0] : events[3], i);
  assert.equal(node.socket.all('x-sx-watch').length, 1);
  tab.credit(9);
  for (let i = 1; i <= 8; i++) {
    node.receive({ t: 'term.out', ch, sid: terminal.sid, incarnation: terminal.incarnation,
      firstSeq: i, lastSeq: i, seg: 0, segLast: true, dataB64: b64('x') });
  }
  assert.equal(tab.socket.all('term.out').length, 8);
  node.drop();
  assert.deepEqual(states, ['parked']);
  release();
  await stalled;
  assert.equal(node.socket.all('x-sx-watch').length, 1);
});
