import { createPublicKey } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { createTrunkAdapter } from '../../../remote/src/server/trunk-v1.ts';
import { InMemoryControlStateStore } from '../../../remote/src/server/control-state-store.ts';
import { loadNodeKey } from '../../src/workstation/local/h2a/runtime/remote-agent/node-key.js';
import { querySite } from '../workstation/fixtures/query-site.js';
import { FAKE_ENROLMENT } from '../workstation/fixtures/remote-agent-sandbox.js';
import { epoch } from '../workstation/fixtures/rolling-link.js';

vi.mock('#cluster-mesh/trunk', () => import('../../src/trunk/index.js'));

it('leaves the legacy adapter with no record, lookup, attachment, audit or control change after discovery', () => {
  const { box, sockets, advance, start } = querySite();
  const key = loadNodeKey(box);
  if (key.state !== 'present') throw new Error(key.state);
  const now = () => epoch;
  const publicKey = createPublicKey(key.publicKeyPem);
  const lookup = vi.fn(() => ({ publicKey, operate: true, expiresAt: epoch + 120_000 }));
  const record = vi.fn();
  const admitted = vi.fn(() => ({ receive() {}, disconnect() {} }));
  const controlState = new InMemoryControlStateStore({ now });
  const site = createTrunkAdapter({
    ...FAKE_ENROLMENT, userId: 'owner', publicKey, lookup, controlState,
    clock: { now, schedule: () => () => {} },
    authority: () => ({ brokerGeneration: 1, stateGeneration: 1, bootId: 'b', trunkId: '', authorityExpiresAtMs: epoch + 5800 }),
    v1ExpiresAtMs: epoch + 120_000, audit: { record } as never,
  });
  site.install({ onAdmitted: admitted }, '/trunk/v1');
  sockets[0].peer.onError(new Error('lost before hello'));
  start();
  advance(0);
  expect(sockets).toHaveLength(2);
  const probe = sockets[1];
  const before = controlState.snapshot();
  const wire: Uint8Array[] = [];
  const headers = { connection: 'upgrade', upgrade: 'websocket', 'sec-websocket-key': 'sample' };
  site.dial(new Request('https://example.invalid/trunk/v1', { headers }), {
    onMessage(send) { probe.send = vi.fn(send); },
    onClose(close) { probe.close.mockImplementation(close); },
    write(data) { wire.push(data); return true; },
    async flush() {}, close() {},
  });
  expect(wire).toHaveLength(1);
  probe.peer.onMessage(wire[0]);
  expect(probe.send).not.toHaveBeenCalled();
  expect(probe.close).toHaveBeenCalledOnce();
  expect(lookup).not.toHaveBeenCalled();
  expect(admitted).not.toHaveBeenCalled();
  expect(site.activeLinkCount()).toBe(0);
  expect(controlState.snapshot()).toEqual(before);
  expect(record).not.toHaveBeenCalled();
});
