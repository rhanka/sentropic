import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createBrowserTransport, createTrunkTransport, type MeshTransportPeer,
} from '../src/server/mesh-transport.ts';

interface FakePeerState {
  sent: (string | Uint8Array)[];
  closeCodes: number[];
}

function fakePeer(options: { readonly sendError?: Error; readonly bufferedAmount?: number } = {}) {
  const state: FakePeerState = { sent: [], closeCodes: [] };
  const peer: MeshTransportPeer = {
    readyState: 1,
    OPEN: 1,
    bufferedAmount: options.bufferedAmount ?? 0,
    send(_data: string | Uint8Array, ...rest: unknown[]) {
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
