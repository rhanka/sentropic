import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createBrowserTransport, createTrunkTransport, type MeshTransportPeer,
} from '../src/server/mesh-transport.ts';

interface FakePeerState {
  sent: (string | Uint8Array)[];
  closeCodes: number[];
}

function fakePeer(options: { readonly sendError?: Error; readonly sendThrows?: Error; readonly bufferedAmount?: number } = {}) {
  const state: FakePeerState = { sent: [], closeCodes: [] };
  const peer: MeshTransportPeer = {
    readyState: 1,
    OPEN: 1,
    bufferedAmount: options.bufferedAmount ?? 0,
    send(_data: string | Uint8Array, ...rest: unknown[]) {
      if (options.sendThrows) throw options.sendThrows;
      const callback = rest[rest.length - 1] as (error?: Error) => void;
      state.sent.push(_data as string | Uint8Array);
      callback(options.sendError);
    },
    close(code: number) { state.closeCodes.push(code); },
  };
  return { peer, state };
}

test('a failed browser write is reported by flush instead of a silent success', async () => {
  const { peer } = fakePeer({ sendError: new Error('transport write failed') });
  const transport = createBrowserTransport({ peer, maxBufferedBytes: 1024 });
  assert.equal(transport.write({ v: 1, s: 1, t: 'welcome' }), true, 'the frame is handed to the transport');
  await assert.rejects(transport.flush(), /transport write failed/);
});

test('a failed trunk write is reported by flush instead of a silent success', async () => {
  const { peer } = fakePeer({ sendError: new Error('trunk write failed') });
  const transport = createTrunkTransport({ peer, maxBufferedBytes: 1024 });
  assert.equal(transport.write(new Uint8Array([1, 2, 3])), true, 'the frame is handed to the transport');
  await assert.rejects(transport.flush(), /trunk write failed/);
});

// M2 (round 2): a peer whose send throws synchronously instead of reporting
// through its callback must latch the persistent failure state, so every
// later flush fails too — not only the flush that settles the throwing write.
test('a synchronous send exception latches the failure so later flushes fail', async () => {
  const trunkPeer = fakePeer({ sendThrows: new Error('sync trunk send exploded') });
  const trunk = createTrunkTransport({ peer: trunkPeer.peer, maxBufferedBytes: 1024 });
  assert.equal(trunk.write(new Uint8Array([1, 2, 3])), true, 'the frame is handed to the transport');
  await assert.rejects(trunk.flush(), /sync trunk send exploded/);
  await assert.rejects(trunk.flush(), /sync trunk send exploded/, 'the failure stays latched after the write settles');

  const browserPeer = fakePeer({ sendThrows: new Error('sync browser send exploded') });
  const browser = createBrowserTransport({ peer: browserPeer.peer, maxBufferedBytes: 1024 });
  assert.equal(browser.write({ v: 1, s: 1, t: 'welcome' }), true);
  await assert.rejects(browser.flush(), /sync browser send exploded/);
  await assert.rejects(browser.flush(), /sync browser send exploded/, 'the browser failure stays latched too');
});

test('a flush with no failed write resolves and releases its accounting', async () => {
  const { peer, state } = fakePeer();
  const transport = createTrunkTransport({ peer, maxBufferedBytes: 1024 });
  assert.equal(transport.write(new Uint8Array([4, 5, 6])), true);
  await transport.flush();
  assert.equal(state.sent.length, 1);
});

test('a write past the hard cap closes the peer instead of buffering without bound', () => {
  const { peer, state } = fakePeer({ bufferedAmount: 2048 });
  const transport = createBrowserTransport({ peer, maxBufferedBytes: 1024 });
  assert.equal(transport.write({ v: 1, s: 1, t: 'late' }), false);
  assert.deepEqual(state.closeCodes, [1009]);
  assert.deepEqual(state.sent, [], 'a refused write never reaches the transport');
});
