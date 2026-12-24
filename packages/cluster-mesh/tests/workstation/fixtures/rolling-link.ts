import { createHash } from 'node:crypto';
import { expect, onTestFinished, vi } from 'vitest';
import {
  TrunkClient, type TrunkClientOptions, type TrunkConnectionHandlers,
} from '../../../src/workstation/local/h2a/runtime/remote-agent/trunk-client.js';
import { createStaticTrunkContractProvider } from '../../../src/workstation/local/h2a/runtime/remote-agent/trunk-contract.js';
import { createEmptyCatalogueSource } from '../../../src/workstation/local/h2a/runtime/remote-agent/up-runner.js';
import { createRemoteAgentSandbox, FAKE_ENROLMENT } from './remote-agent-sandbox.js';

export const epoch = 1_700_000_000_000;
export const identity = { brokerGeneration: '4', bootId: 'b', stateGeneration: '7', trunkId: 't' };

// The boot clock advances even when callbacks are frozen. Deliver complete wire
// frames either before or after overdue timers, as both orders occur in Node.
export async function rollingLink(options: Partial<TrunkClientOptions> = {}, hardMs = 120_000, box = createRemoteAgentSandbox(), stateRevision = 1) {
  onTestFinished(() => box.dispose());
  const { root, configDir, env, nodeId } = box;
  let elapsed = 0;
  const now = () => epoch + elapsed;
  const boot = () => 100_000 + elapsed;
  const store = { configDir, env, readBootMs: boot, now };
  const timers = new Map<() => void, number>();
  function advance(ms: number, run = true) {
    elapsed += ms;
    if (!run) return;
    for (const [fn, at] of [...timers].sort((a, b) => a[1] - b[1])) {
      if (at <= elapsed && timers.delete(fn)) fn();
    }
  }
  const contract = createStaticTrunkContractProvider();
  let peer!: TrunkConnectionHandlers;
  const sent: string[] = [];
  const open = vi.fn((_endpoint: string, handlers: TrunkConnectionHandlers) => {
    peer = handlers;
    return { send(frame: Uint8Array) {
      const decoded = contract.decodeFrame(frame);
      if (decoded.ok) sent.push(decoded.record.t);
    }, close() {} };
  });
  const client = new TrunkClient({
    root, configDir, env, enrolment: { ...FAKE_ENROLMENT, nodeId }, contract,
    connector: { open }, nodeKeyOptions: store, authorityStore: store,
    qualifiedClockSources: { bootTimeMs: boot, utcMs: now, utcErrorBoundMs: () => 10 },
    clock: { now, monotonicNow: () => elapsed, setTimeout(fn, ms) { timers.set(fn, elapsed + ms); return fn; },
      clearTimeout(fn) { timers.delete(fn as () => void); } },
    catalogue: createEmptyCatalogueSource(), random: () => 0.5, ...options,
  });
  let s = 0;
  function send(t: string, fields = {}) {
    const record = { v: 1, ch: 0, s: ++s, t, ...fields };
    peer.onMessage(contract.encodeFrame(record));
    return record;
  }
  const renew = (ms: number, fields = {}) =>
    send('authority.renew', { ...identity, authorityExpiresAtMs: epoch + ms, ...fields });
  const syncGeneration = 1;
  function welcome(linkGeneration: number) {
    s = 0;
    send('hello', { ...FAKE_ENROLMENT, nonce: 'n'.repeat(43), serverTime: now(), protocolVersions: [1, 2] });
    send('ready', { ...identity, linkGeneration, syncGeneration, stateSync: 'full', bindNonce: 'a'.repeat(22),
      serverTime: new Date(now()).toISOString(), hardExpiresAt: new Date(epoch + hardMs).toISOString(),
      authorityExpiresAtMs: now() + 5800 });
  }
  expect(client.start().ok).toBe(true);
  welcome(1);
  const begin = send('state.begin', { syncGeneration, stateRevision, partCount: 0, grantCount: 0, revocationCount: 0 });
  const imageSha256 = createHash('sha256').update(contract.canonicalStateRecordBytes(begin)).digest('hex');
  send('state.end', { syncGeneration, stateRevision, partCount: 0, imageSha256 });
  send('state.active', { syncGeneration, stateRevision, imageSha256 });
  await Promise.resolve();
  expect(client.getState()).toBe('ready');
  sent.length = 0;
  return { box, client, store, advance, send, renew, sent, open, peer, welcome, nextSeq: () => s + 1 };
}
