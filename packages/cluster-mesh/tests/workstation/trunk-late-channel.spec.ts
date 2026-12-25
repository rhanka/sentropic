import { createHash } from 'node:crypto';
import { screenedEvent } from '../../src/workstation/conversation/wire-screen.js';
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

function readyLink(onWrite?: (record: Record<string, unknown>) => void) {
  const sandbox = createRemoteAgentSandbox();
  const { root, configDir, env, nodeId } = sandbox;
  const contract = createStaticTrunkContractProvider();
  const dispatch = vi.fn();
  const replies: Record<string, unknown>[] = [];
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
      return { send(frame) {
        const record = JSON.parse(Buffer.from(frame.subarray(4)).toString());
        replies.push(record);
        onWrite?.(record);
      }, close() {} };
    } },
    terminalConsumer: {
      onOpen({ ch, sid }, ctx) {
        if (sid === 'excluded') return { ok: false, code: 'excluded' };
        channels.set(ch, ctx);
        if (sid === 'pending') return;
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
  return { client, send, dispatch, channels, open, replies, advance(ms: number) { boot += ms; } };
}

it('charges the conversation for its own frame when the socket answers a ping inline', () => {
  const { channels, open, send, replies } = readyLink(record => {
    if (record.t === 'x-sx-page') send(0, { t: 'ping', at: 8 });
  });
  open(2);
  const bytes = channels.get(2)!.sendMeasured({ t: 'x-sx-page', sid: identity.sid, producer: 'producer',
    requestId: 'page', index: 0, last: true, partial: false, before: null }, () => true);
  expect(replies.slice(-2).map(r => r.t)).toEqual(['x-sx-page', 'pong']);
  expect(bytes).toBe(Buffer.byteLength(JSON.stringify(replies.at(-2))));
});

it.each(['sx.event', 'x-sx-page'])('refuses raw content given directly to the event helper on %s', t => {
  const { channels, open, replies } = readyLink();
  open(2);
  const first = replies.length;
  const event = screenedEvent('a', 'content_delta', { delta: 'password: orchid' });
  const base = { t, sid: identity.sid, producer: 'p' };
  const record = t === 'sx.event'
    ? { ...base, cliSeq: 1, kind: event.kind, payload: { turnId: 'a', sequence: 1, data: event.data } }
    : { ...base, requestId: 'one', index: 0, last: true, partial: false, before: null, event };
  expect(channels.get(2)!.sendMeasured(record, () => true)).toBe(0);
  expect(replies).toHaveLength(first);
});

it('refuses unscreened or unknown conversation records even on an authorized channel', () => {
  const { channels, open, replies, client } = readyLink();
  open(2);
  const channel = channels.get(2)!;
  const first = replies.length;
  const event = { turnId: 'a', kind: 'content_delta', data: { delta: 'password=orchid' } };
  const page = { t: 'x-sx-page', sid: identity.sid, producer: 'p', requestId: 'one', index: 0, last: true, partial: false, before: null };
  for (const record of [
    { t: 'x-sx-future', event }, { t: 'x-unreviewed', event }, { ...page, event },
    { ...page, event: { ...event, kind: 'future' } }, { ...page, text: 'token=orchid' },
    { t: 'x-sx-summary', name: 'token=orchid' },
    { ...page, event: { turnId: 'token=orchid', kind: 'done', data: { finishReason: 'stop' } } },
    { t: 'sx.event', sid: identity.sid, producer: 'p', cliSeq: 1, kind: 'status',
      payload: { turnId: 'view:1', sequence: 1, data: { status: 'future', metadata: {} } } },
    { t: 'sx.event', sid: identity.sid, producer: 'p', cliSeq: 1, kind: 'error',
      payload: { turnId: 'token=orchid', sequence: 1, data: { code: 'failed' } } },
    { t: 'sx.event', sid: identity.sid, producer: 'p', cliSeq: 1, kind: event.kind,
      payload: { turnId: 'a', sequence: 1, data: event.data } },
  ]) expect(channel.sendMeasured(record, () => true)).toBe(0);
  expect(channel.sendControl({ t: 'x-sx-future', event })).toBe(false);
  expect(channel.sendControl({ t: 'cat.delta', upserts: [{ name: 'token=orchid' }] })).toBe(false);
  expect(replies).toHaveLength(first);
  expect(client.getState()).toBe('ready');
});

it('refuses to reallocate a retired number before its ordered peer close', () => {
  const { channels, client, open, replies } = readyLink();
  open(2);
  channels.get(2)!.close();
  open(2, 'new');
  expect(client.readLinkStatus()?.reason).toBe('unallocated-channel');
  expect(replies.filter(record => record.t === 'term.opened')).toHaveLength(1);
});

it('isolates an old context from a later allocation on the same link', async () => {
  const { channels, open, send, replies } = readyLink();
  open(2);
  const old = channels.get(2)!;
  const checking = old.authorized();
  old.close();
  send(2, { t: 'term.close', sid: identity.sid });
  open(2, 'new');
  expect(await checking).toBe(false);
  expect(await old.authorized()).toBe(false);
  expect(old.sendMeasured({ t: 'x-sx-page', text: 'private' }, () => true)).toBe(0);
  old.close();
  expect(await channels.get(2)!.authorized()).toBe(true);
  expect(replies.at(-1)).toMatchObject({ t: 'term.opened', sid: 'new' });
});

it.each(['excluded', 'pending'])('addresses controls for a channel closed before term.opened (%s)', sid => {
  const { client, send, open, channels, replies, dispatch } = readyLink();
  open(3, 'sibling');
  open(2, sid);
  if (sid === 'pending') channels.get(2)!.close();
  const before = replies.length;
  send(2, { t: 'term.ctl', ...identity, action: 'acquire' });
  send(2, { t: 'term.ctl', ...identity, action: 'release', epoch: 1 });
  send(2, { t: 'term.in.sync', ...identity, epoch: 1, lastAckedInSeq: 0 });
  expect(replies.slice(before)).toEqual([1, 2, 3].map(offset => ({
    v: 1, ch: 2, s: before + offset, t: 'err', sid, code: 'channel-not-ready', retryable: false,
  })));
  expect(dispatch).not.toHaveBeenCalled();
  send(3, credit);
  expect(dispatch).toHaveBeenCalledExactlyOnceWith(3, { records: 1, bytes: 64 });
  expect(client.getState()).toBe('ready');
});

it('answers crossing control requests with the closed attachment identity and never operates on it', () => {
  const { client, send, open, channels, replies, dispatch } = readyLink();
  open(2);
  open(3, 'sibling');
  channels.get(2)!.close();
  const before = replies.length;
  const stale = { ...identity, generation: 'wrong', incarnation: 'wrong' };
  send(2, { t: 'term.ctl', ...stale, action: 'acquire' });
  send(2, { t: 'term.ctl', ...identity, action: 'release', epoch: 1 });
  send(2, { t: 'term.in.sync', ...identity, epoch: 1, lastAckedInSeq: 0 });
  expect(replies.slice(before)).toEqual([1, 2, 3].map(offset => ({
    v: 1, ch: 2, s: before + offset, t: 'err', ...identity, code: 'channel-not-ready', retryable: false,
  })));
  expect(dispatch).not.toHaveBeenCalled();
  send(3, { t: 'term.ctl', ...identity, sid: 'sibling', action: 'acquire' });
  expect(dispatch).toHaveBeenCalledExactlyOnceWith(3, expect.objectContaining({ t: 'term.ctl' }));
  expect(client.getState()).toBe('ready');
});

it('keeps the longer credit ledger separate from the short watch window and retires both on close', () => {
  const { open, send, client, advance } = readyLink();
  for (let ch = 2; ch <= 66; ch++) open(ch, 'excluded');
  advance(5_000);
  send(2, credit);
  send(2, { t: 'term.close', sid: 'excluded' });
  expect(client.getState()).toBe('ready');
  expect(client.getDroppedLateRecordCount()).toBe(2);
  send(2, credit);
  expect(client.readLinkStatus()?.reason).toBe('unallocated-channel');
});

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
