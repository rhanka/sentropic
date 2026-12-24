import { createHash } from 'node:crypto';
import { expect, it, onTestFinished, vi } from 'vitest';
import {
  TrunkClient, type TrunkChannelContext, type TrunkConnectionHandlers,
} from '../../src/workstation/local/h2a/runtime/remote-agent/trunk-client.js';
import { createStaticTrunkContractProvider } from '../../src/workstation/local/h2a/runtime/remote-agent/trunk-contract.js';
import { createEmptyCatalogueSource } from '../../src/workstation/local/h2a/runtime/remote-agent/up-runner.js';
import { createRemoteAgentSandbox, FAKE_ENROLMENT } from './fixtures/remote-agent-sandbox.js';

const credit = { t: 'credit', receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 1, sendLimitBytes: 64 };
const identity = { sid: 'withdrawn', generation: '1', incarnation: 'i' };
const watch = { ...credit, t: 'x-sx-watch', sid: identity.sid, producer: null, afterCliSeq: 0 };

function readyLink() {
  const sandbox = createRemoteAgentSandbox();
  const { root, configDir, env, nodeId } = sandbox;
  const contract = createStaticTrunkContractProvider();
  const dispatch = vi.fn();
  const channels = new Map<number, TrunkChannelContext>();
  let receive!: TrunkConnectionHandlers['onMessage'];
  let boot = 0;
  let s = 0;
  const now = () => 1_700_000_000_000 + boot;
  const client = new TrunkClient({
    root, configDir, env, contract, enrolment: { ...FAKE_ENROLMENT, nodeId },
    nodeKeyOptions: { configDir, env }, authorityStore: { configDir, env, readBootMs: () => boot },
    clock: { now, setTimeout: () => 0, clearTimeout: () => {} },
    clockSampler: { sample: async () => ({ ok: false, reason: 'clock-unqualified' }) },
    catalogue: createEmptyCatalogueSource(),
    connector: { open(_, handlers) {
      receive = handlers.onMessage;
      return { send() {}, close() {} };
    } },
    terminalConsumer: {
      onOpen({ ch, sid }, ctx) {
        if (sid === 'excluded') return { ok: false, code: 'excluded' };
        channels.set(ch, ctx);
        return { ok: true, opened: { ...identity, sid, status: 'running', latestSeq: 0,
          holderKind: 'none', size: { cols: 80, rows: 24 } } };
      },
      onRecord: dispatch, onConversationWatch: dispatch, onCredit: dispatch, onClose: dispatch,
    },
  });
  onTestFinished(() => { client.stop(); sandbox.dispose(); });
  function send(ch: number, fields: Record<string, unknown>) {
    const record = { v: 1, ch, s: ++s, ...fields };
    receive(contract.encodeFrame(record));
    return record;
  }
  expect(client.start().ok).toBe(true);
  send(0, { t: 'hello', ...FAKE_ENROLMENT, nonce: 'n'.repeat(43), protocolVersions: [1], serverTime: now() });
  send(0, { t: 'ready', linkGeneration: 1, serverTime: new Date(now()).toISOString(), bindNonce: 'b'.repeat(22),
    syncGeneration: 1, stateSync: 'full', brokerGeneration: '1', stateGeneration: '1', bootId: 'b', trunkId: 't',
    authorityExpiresAtMs: now() + 30_000, hardExpiresAt: new Date(now() + 60_000).toISOString() });
  const sync = { syncGeneration: 1, stateRevision: 0 };
  const begin = send(0, { t: 'state.begin', ...sync, partCount: 0, revocationCount: 0, grantCount: 0 });
  const imageSha256 = createHash('sha256').update(contract.canonicalStateRecordBytes(begin)).digest('hex');
  send(0, { t: 'state.end', ...sync, partCount: 0, imageSha256 });
  send(0, { t: 'state.active', ...sync, imageSha256 });
  expect(client.getState()).toBe('ready');
  function open(ch: number, sid = identity.sid) {
    send(ch, { t: 'term.open', sid, mode: 'observe', afterSeq: null, receivedSegBytes: 0 });
  }
  return { client, send, dispatch, channels, open, advance(ms: number) { boot += ms; } };
}

it('keeps the sibling terminal live and never dispatches records crossing a local withdrawal', () => {
  const { client, send, dispatch, channels, open, advance } = readyLink();
  open(2);
  open(3, 'sibling');
  const ctx = channels.get(2)!;
  ctx.sendControl({ t: 'err', code: 'excluded', retryable: false });
  ctx.sendControl({ t: 'term.close', sid: identity.sid });
  ctx.close();
  advance(24);
  send(2, watch);
  send(2, { t: 'x-sx-history', sid: identity.sid });
  send(2, credit);
  send(2, { t: 'term.in.sync', ...identity, epoch: 1, lastAckedInSeq: 0 });
  send(2, { t: 'term.in', ...identity, epoch: 1, inSeq: 1, ackThrough: 0, origin: 'user', dataB64: 'YQ==' });
  send(2, { t: 'term.resize', ...identity, cols: 90, rows: 24 });
  send(2, { t: 'term.stop', ...identity });
  send(2, { t: 'term.ctl', ...identity, action: 'release', epoch: 1 });
  send(2, { t: 'term.close', sid: identity.sid });
  expect(client.getState(), client.readLinkStatus()?.reason).toBe('ready');
  expect(dispatch).not.toHaveBeenCalled();
  expect(ctx.availableOutput()).toEqual({ records: 0, bytes: 0 });
  expect(client.getDroppedLateRecordCount()).toBe(9);
  send(3, credit);
  expect(dispatch).toHaveBeenCalledExactlyOnceWith(3, { records: 1, bytes: 64 });
  send(2, credit);
  expect(client.readLinkStatus()).toMatchObject({ state: 'disconnected', reason: 'unallocated-channel' });
});

it.each(['unknown', 'expired', 'evicted', 'peer-closed'])('drops credit after refusal but faults on %s channels', kind => {
  const { client, send, open, advance } = readyLink();
  open(2, 'excluded');
  advance(4_999);
  send(2, credit);
  expect(client.getState(), client.readLinkStatus()?.reason).toBe('ready');
  if (kind === 'expired') advance(1);
  if (kind === 'evicted') for (let ch = 3; ch <= 66; ch++) open(ch, 'excluded');
  if (kind === 'peer-closed') {
    send(2, { t: 'term.close', sid: 'excluded' });
    open(2);
    send(2, { t: 'term.close', sid: identity.sid });
    expect(client.getState()).toBe('ready');
  }
  send(kind === 'unknown' ? 8 : 2, watch);
  expect(client.readLinkStatus()).toMatchObject({ state: 'disconnected', reason: 'unallocated-channel' });
});
