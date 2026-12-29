// SPDX-License-Identifier: Apache-2.0

import { existsSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { createRegistry, cliHost } from '../../../src/workstation/conversation/adapters/registry.js';
import type { Adapter, Caps, Cli, Page, Root, Source } from '../../../src/workstation/conversation/adapters/contract.js';
import type { ConversationChannel } from '../../../src/workstation/conversation/journal.js';
import { ConversationStream } from '../../../src/workstation/conversation/stream.js';
import { permitsConversation } from '../../../src/workstation/conversation/wire-screen.js';

const root: Root = { sid: 'native:example', identity: 'instance-1', pid: 22, start: '100', uid: 10 };
const caps: Caps = { history: true, follow: true, pieces: false, waits: true, context: true, reply: true, typed: true };
const next = (items: Page['items'] = [], cursor = 'live-1', before?: string): Page =>
  ({ items, cursor, before, partial: before !== undefined });

function fixture(adapterAvailable = true, installed = true, cli: Exclude<Cli, 'claude'> = 'codex') {
  const snapshot = vi.fn<Source['snapshot']>().mockResolvedValue(next());
  const poll = vi.fn<Source['poll']>().mockResolvedValue(next());
  const close = vi.fn<Source['close']>().mockResolvedValue(undefined);
  const source: Source = { snapshot, poll, close, caps: () => ({ ...caps }), summary: async () => ({ state: 'idle' }) };
  const binding = { cli, root, pid: 24, start: '120', cwd: '/tmp/example', nativeId: 'native-thread',
    sourceKey: '42:23', version: 'fixture' } as const;
  const adapter: Adapter = { cli, probe: vi.fn(async () => ({ state: 'bound', binding })),
    open: vi.fn(async () => source) };
  const inspectRoot = vi.fn(async () => root as Root | null);
  const allowed = vi.fn(() => true);
  const records: Record<string, any>[] = [];
  const stream = new ConversationStream(root.identity, root.sid, {
    adapterFor: async host => host === cli && adapterAvailable ? adapter : null,
    cliHost: cli, inspectRoot, installed: () => installed, now: () => 1, onWithdrawn: vi.fn(),
  });
  const watch = { v: 1, t: 'x-sx-watch', s: 1, ch: 2, sid: root.sid, producer: null, afterCliSeq: 0,
    receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 8, sendLimitBytes: 131072 } as const;
  const channel: ConversationChannel = {
    ...root, root, ch: 2, cliHost: cli, allowed,
    handoff: async dispatch => dispatch(() => allowed()),
    send(record) {
      expect(permitsConversation({ ...record, ch: 2 })).toBe(true);
      records.push(record);
      return Buffer.byteLength(JSON.stringify(record));
    },
  };
  expect(stream.attach(channel, watch, false)).toBe(true);
  return { records, stream, adapter, inspectRoot, allowed, snapshot, poll, close, binding, channel };
}

it.each(['codex', 'vibe', 'gemini', 'agy', 'muse', 'opencode'] as const)(
  'checks the exact %s reader before snapshot and again when buffered history leaves', async cli => {
    const { stream, channel, binding, snapshot, records } = fixture(true, true, cli);
    const permit = vi.fn<ConversationChannel['allowed']>(source => !source ||
      ('cli' in source && source.sourceKey === binding.sourceKey && source.root.identity === root.identity));
    channel.allowed = permit;
    snapshot.mockImplementation(async before => {
      expect.soft(permit.mock.calls.at(-1)?.[0]).toEqual(binding);
      return before ? next([{ kind: 'user', key: 'old', turn: 'old', text: 'old page' }]) : next([], 'live', 'earlier');
    });
    await stream.tick();
    expect(records).toHaveLength(1);
    // A new selection would pass a source-free check after the page was read.
    let checked = false;
    channel.handoff = async (dispatch, source) => {
      checked = true;
      expect.soft(source).toEqual(binding);
      if (!source || ('cli' in source && source.sourceKey === 'new')) dispatch(() => true);
    };
    stream.history({ v: 1, t: 'x-sx-history', ch: 2, s: 2, sid: root.sid, producer: stream.producer,
      requestId: 'older', before: null });
    await vi.waitFor(() => expect(checked).toBe(true));
    expect(snapshot).toHaveBeenLastCalledWith('earlier');
    expect(records).toHaveLength(1);
    stream.close();
  });

it('reads its pages with the polled reader, which the registry keeps beside the fresh one', async () => {
  const { stream, adapter, records } = fixture(true, true, 'muse');
  const { probe, open } = adapter;
  const fresh = vi.fn<Adapter['probe']>(async () => ({ state: 'refused' }));
  const polling = new ConversationStream(root.identity, root.sid, {
    adapterFor: async () => ({ cli: 'muse', probe: fresh, open, polled: { cli: 'muse', probe, open } }),
    cliHost: 'muse', inspectRoot: async () => root, installed: () => true, now: () => 1, onWithdrawn: vi.fn(),
  });
  stream.close();
  const watch = { v: 1, t: 'x-sx-watch', s: 1, ch: 3, sid: root.sid, producer: null, afterCliSeq: 0,
    receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 8, sendLimitBytes: 131072 } as const;
  expect(polling.attach({ ...root, root, ch: 3, cliHost: 'muse', allowed: () => true,
    handoff: async dispatch => dispatch(() => true),
    send(record) { records.push(record); return Buffer.byteLength(JSON.stringify(record)); } }, watch, false)).toBe(true);
  await polling.tick();
  expect(probe).toHaveBeenCalled();
  expect(fresh).not.toHaveBeenCalled();
  polling.close();
  const registry = createRegistry();
  expect((await registry('muse'))?.polled?.cli).toBe('muse');
  expect((await registry('codex'))?.polled).toBeUndefined();
});

it('selects only known hosts and loads each adapter present in the tree', async () => {
  const registry = createRegistry();
  expect(cliHost('../../other')).toBeNull();
  expect(await registry(null)).toBeNull();
  for (const host of ['claude', 'codex', 'gemini', 'agy', 'vibe', 'muse', 'opencode'] as const) {
    const entry = new URL(`../../../src/workstation/conversation/adapters/${host}/index.ts`, import.meta.url);
    if (existsSync(entry)) expect((await registry(host))?.cli).toBe(host);
    else expect(await registry(host)).toBeNull();
  }
});

it('sends an explicit unavailable capability on a shared terminal with no adapter', async () => {
  const { stream, records, adapter } = fixture(false);
  await stream.tick();
  await stream.tick();
  expect(adapter.probe).not.toHaveBeenCalled();
  expect(records).toHaveLength(1);
  expect(records[0]?.payload.data.metadata).toMatchObject({
    reason: 'capture-unsupported', structuredDeltas: 'unavailable', readyForInput: false,
  });
  stream.close();
});

it('starts with capabilities, deduplicates history and emits only screened, paired events', async () => {
  const { stream, records, snapshot, poll } = fixture();
  const user = { kind: 'user', key: 'prompt', turn: 'native-turn', text: 'What changed?' } as const;
  const call = { kind: 'call', key: 'call', turn: user.turn, call: 'native-call', name: 'Read', args: '{}' } as const;
  snapshot.mockResolvedValue(next([user, call]));
  poll.mockResolvedValue(next([user, { kind: 'result', key: 'orphan', turn: user.turn, call: 'orphan',
    output: 'ignore me', error: false }, { kind: 'result', key: 'result', turn: user.turn, call: call.call,
    output: '{"password":"example-fixture-sensitive"}', error: false },
  { kind: 'text', key: 'answer', turn: user.turn, text: 'It changed.' }]));
  await stream.tick();
  await stream.tick();
  expect(records.map(record => record.payload.data.status ?? record.kind)).toEqual([
    'capabilities', 'user_message', 'started', 'tool_call_start', 'tool_call_result', 'content_delta',
  ]);
  expect(records[0]?.payload.data.metadata).toMatchObject({
    liveBoundary: 4, structuredDeltas: 'installed-qualified', permissionResponse: 'unavailable', readyForInput: false,
  });
  expect(JSON.stringify(records)).not.toMatch(/example-fixture-sensitive|ignore me|native-turn|native-call/);
  stream.close();
});

it('keeps fixture evidence at contract-only and retires a source when its owner changes', async () => {
  const { stream, records, inspectRoot, poll, close, snapshot } = fixture(true, false);
  await stream.tick();
  expect(records[0]?.payload.data.metadata).toMatchObject({ structuredDeltas: 'contract-only', reason: 'capture-unqualified' });
  expect(snapshot).not.toHaveBeenCalled();
  inspectRoot.mockResolvedValue({ ...root, start: '999' });
  await stream.tick();
  expect(close).toHaveBeenCalledTimes(1);
  expect(poll).not.toHaveBeenCalled();
  expect(records[1]?.payload.data.metadata).toMatchObject({ structuredDeltas: 'unavailable', reason: 'capture-changed' });
  expect(records[0]?.producer).not.toBe(records[1]?.producer);
  stream.close();
});

it('does not open a source after share consent is withdrawn', async () => {
  const { stream, records, adapter, allowed, binding } = fixture();
  vi.mocked(adapter.probe).mockImplementation(async () => {
    allowed.mockReturnValue(false);
    return { state: 'bound', binding };
  });
  await stream.tick();
  expect(adapter.open).not.toHaveBeenCalled();
  expect(records).toHaveLength(0);
});

it('pages older history without moving the live watermark or reopening a wait', async () => {
  const { stream, records, snapshot, poll } = fixture();
  snapshot.mockResolvedValueOnce(next([], 'live-1', 'private-before'))
    .mockResolvedValueOnce(next([{ kind: 'user', key: 'older', turn: 'old-turn', text: 'Older question.' },
      { kind: 'wait', key: 'wait', turn: 'old-turn', request: 'old-request', call: 'old-call', name: 'Read',
        args: '{}', target: 'file', scope: 'file', expiresAt: 100, choices: ['allow', 'deny'] }], 'ignored-watermark'));
  await stream.tick();
  stream.history({ v: 1, t: 'x-sx-history', ch: 2, s: 2, sid: root.sid, producer: stream.producer,
    requestId: 'older', before: null });
  await vi.waitFor(() => expect(records.filter(record => record.t === 'x-sx-page')).toHaveLength(1));
  expect(snapshot).toHaveBeenLastCalledWith('private-before');
  expect(poll).toHaveBeenLastCalledWith('live-1');
  expect(records.at(-1)?.event.data).toMatchObject({ status: 'user_message', metadata: { text: 'Older question.' } });
  expect(JSON.stringify(records)).not.toContain('private-before');
  stream.close();
});

it('answers a Claude picker query and order on another tool without reserving the terminal', async ({ onTestFinished }) => {
  const { stream, channel, records } = fixture();
  onTestFinished(() => stream.close());
  await stream.tick();
  const begin = vi.fn();
  Object.assign(channel, { claudeChange: { begin } });
  const envelope = { t: 'x-sx-claude', v: 1, ch: channel.ch, sid: channel.sid } as const;
  await stream.claude({ ...envelope, s: 2, kind: 'query' }, true);
  const orderId = '1:00000000-0000-4000-8000-000000000001';
  await stream.claude({ ...envelope, s: 3, kind: 'order', orderId, epoch: 1, grantExpiresAtMs: 30_000,
    capRevision: 1, action: { inspect: true } }, true);
  expect(records.slice(-2)).toMatchObject([
    { t: envelope.t, kind: 'state', value: { availability: 'unavailable', reason: 'tool' } },
    { t: envelope.t, kind: 'result', receipt: { orderId, disposition: 'refused', reason: 'tool' } },
  ]);
  expect(begin).not.toHaveBeenCalled();
});
