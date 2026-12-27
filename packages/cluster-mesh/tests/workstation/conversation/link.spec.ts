import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { trunkRecordJcsBytes } from '../../../src/trunk/wire.js';
import { clearShareOptIn } from '../../../src/workstation/local/h2a/runtime/remote-agent/share-allowlist.js';
import { createStaticTrunkContractProvider } from '../../../src/workstation/local/h2a/runtime/remote-agent/trunk-contract.js';
import { answer, turnEnd, user } from './fixtures.js';
import { shared, until } from './broker.js';

describe('conversation over the workstation link', () => {
  it('keeps the terminal open but withholds pinned Claude updates during missed lists until withdrawal', async () => {
    const { broker, watch, claude, catalogue, readNativeInventory, replay, native, sid, where, revision } =
      await shared(true, { name: 'Synthetic terminal', status: 'idle', pinnedAnonymous: true });
    watch();
    await until(() => broker.of('sx.event').length === 4);
    readNativeInventory.mockClear().mockResolvedValue({ complete: false, sessions: [] });
    await until(() => readNativeInventory.mock.calls.length >= 3);
    expect(catalogue.getProjection()?.rows[0]).toMatchObject({ operable: true, host: 'claude', shareRevision: revision });
    expect(await catalogue.conversationAllowed(sid, revision, native.generation, native.incarnation)).toBe(false);
    claude.append(user('u2', 'go'), answer('a2', 'withheld while the owner is missing'), turnEnd('e2'));
    native.latestSeq = 1;
    replay.chunks.push({ seq: 1, data: 'still here' });
    broker.say({ t: 'credit', ch: 2, receivedThroughSeq: 0, receivedThroughBytes: 0,
      sendLimitSeq: 8, sendLimitBytes: 131_072 });
    await until(() => broker.of('term.out').length === 1);
    expect(broker.of('term.out')[0]).toMatchObject({ ch: 2, sid });
    expect(broker.of('sx.event')).toHaveLength(4);
    expect(broker.of('term.opened')).toHaveLength(1);
    expect(broker.of('term.close')).toHaveLength(0);
    expect(broker.of('cat.delta')).toHaveLength(0);
    expect(clearShareOptIn(sid, where).ok).toBe(true);
    claude.append(user('u3', 'WITHDRAWN'));
    await until(() => broker.of('term.close').length === 1);
    expect(broker.of('err')).toMatchObject([{ ch: 2, code: 'excluded', retryable: false }]);
    await until(() => broker.of('cat.delta').some(record => record.removes.includes(sid)));
    expect(broker.of('sx.event')).toHaveLength(4);
  });

  it.each([false, true])('closes only the expired channel and permits a fresh open (credit=%s)', async credit => {
    const { broker, watch, client, catalogue, readNativeInventory, native, sid, revision, claude, replay } = await shared(true);
    watch();
    await until(() => broker.of('sx.event').length === 4);
    readNativeInventory.mockClear().mockResolvedValue({ complete: false, sessions: [] });
    await until(() => readNativeInventory.mock.calls.length > 0);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() + 10_000);
      replay.chunks.push({ seq: ++native.latestSeq, data: 'unconfirmed' });
      if (credit) broker.say({ t: 'credit', ch: 2, receivedThroughSeq: 0, receivedThroughBytes: 0,
        sendLimitSeq: 8, sendLimitBytes: 131_072 });
      await until(() => catalogue.getProjection()?.rows[0]?.operable === false);
      await until(() => broker.of('term.close').length === 1);
      expect(broker.of('err')).toEqual([{ v: 1, s: expect.any(Number), t: 'err', ch: 2, sid,
        generation: 'g1', incarnation: 'i1', code: 'catalogue-stale', retryable: true }]);
      expect(broker.of('term.out')).toHaveLength(0);
      expect(broker.of('term.exit')).toHaveLength(0);
      expect(catalogue.getProjection()?.rows[0]).toMatchObject({ state: 'unknown', operable: false });
      broker.say({ t: 'term.open', ch: 3, sid, mode: 'observe', afterSeq: null, receivedSegBytes: 0, shareRevision: revision });
      await until(() => broker.of('err').length === 2);
      expect(broker.of('err')[1]).toEqual({ v: 1, s: expect.any(Number), t: 'err', ch: 3, sid,
        code: 'catalogue-stale', retryable: true });
      claude.append(user('u2', 'again'), answer('a2', 'resumed'), turnEnd('e2'));
      readNativeInventory.mockResolvedValue({ complete: true, sessions: [native] });
      await until(() => catalogue.getProjection()?.rows[0]?.operable === true);
      expect(broker.of('term.opened')).toHaveLength(1);
      expect(broker.of('sx.event')).toHaveLength(4);
      broker.say({ t: 'term.open', ch: 4, sid, mode: 'observe', afterSeq: null, receivedSegBytes: 0, shareRevision: revision });
      await until(() => broker.of('term.opened').length === 2);
      broker.say({ t: 'x-sx-watch', ch: 4, sid, producer: null, afterCliSeq: 0, receivedThroughSeq: 0,
        receivedThroughBytes: 0, sendLimitSeq: 8, sendLimitBytes: 131_072 });
      await until(() => broker.of('sx.event').some(e => e.ch === 4 && e.payload.data.delta === 'resumed'));
      expect(client.getState()).toBe('ready');
    } finally { vi.useRealTimers(); }
  });

  it('rejects inflated follow-up watches at the link and still accepts a valid grant', async () => {
    const { broker, sid, client } = await shared(true);
    const grant = { t: 'x-sx-watch', ch: 2, sid, producer: null, afterCliSeq: 0,
      receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 1, sendLimitBytes: 8192 };
    broker.say(grant);
    await until(() => broker.of('sx.event').length === 1);
    const bytes = broker.heard.find(item => item.record.t === 'sx.event')!.body.byteLength;
    const next = { ...grant, receivedThroughSeq: 1, receivedThroughBytes: bytes, sendLimitSeq: 9,
      sendLimitBytes: bytes + 131_072 };
    broker.say({ ...next, sendLimitSeq: 10 });
    broker.say({ ...next, sendLimitBytes: next.sendLimitBytes + 1 });
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(broker.of('sx.event')).toHaveLength(1);
    broker.say(next);
    await until(() => broker.of('sx.event').length === 4);
    expect(client.getState()).toBe('ready');
  });

  it('publishes one human summary per change and stops with the list', async () => {
    const { broker, sid, claude, revision, client } = await shared(true, 'Build fixes');
    const summaries = () => broker.of('x-sx-summary');
    await until(() => summaries().length === 1);
    expect(summaries()[0]).toMatchObject({ ch: 0, sid, shareRevision: revision,
      name: 'Build fixes', state: 'idle', lastLine: 'answer' });
    claude.setSession({ name: 'Build fixes', status: 'busy' });
    claude.append(user('u2', 'new question'), answer('a2', 'intro\n' + '🌎'.repeat(200)));
    await until(() => summaries().length === 2);
    expect(summaries()[1]).toMatchObject({ state: 'busy', lastLine: '🌎'.repeat(160) });
    broker.say({ t: 'watch.stop', ch: 1 });
    claude.append(answer('a3', 'PRIVATE'));
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(summaries()).toHaveLength(2);
    expect(client.getState()).toBe('ready');
  });

  it('uses a prompt for an identifier-like name and withholds summaries after withdrawal', async () => {
    const { broker, sid, claude, where } = await shared(true, '11111111-2222-4333-8444-555555555555');
    await until(() => broker.of('x-sx-summary').length === 1);
    expect(broker.of('x-sx-summary')[0]!.name).toBe('question');
    clearShareOptIn(sid, where);
    claude.append(user('u2', 'PRIVATE'));
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(broker.of('x-sx-summary')).toHaveLength(1);
  });

  it('does not send after a suspend that outlasts the link authority', async () => {
    let boot = 10_000;
    const { broker, claude, watch } = await shared(true, 'demo', () => boot);
    watch();
    await until(() => broker.of('sx.event').length === 4);
    boot += 8_000;
    claude.append(user('u', 'AFTER_SUSPEND'));
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(JSON.stringify(broker.heard.map(item => item.record))).not.toContain('AFTER_SUSPEND');
  });

  it('drains large escaped replies with the real encoder, eight records per grant', async () => {
    const { broker, claude, watch, client, sid } = await shared(true);
    const long = '🌎\\\n"'.repeat(12_000);
    claude.append(user('u', 'test'), answer('a', long), turnEnd('end'));
    watch();
    const frames = () => broker.heard.filter(item => item.record.t === 'sx.event');
    await until(() => frames().length === 8);
    for (let round = 1; round <= 3 && frames().at(-1)!.record.kind !== 'done'; round++) {
      const rows = frames();
      const bytes = rows.reduce((sum, item) => sum + item.body.byteLength, 0);
      broker.say({ t: 'x-sx-watch', ch: 2, sid, producer: null, afterCliSeq: 0,
        receivedThroughSeq: rows.length, receivedThroughBytes: bytes, sendLimitSeq: rows.length + 8, sendLimitBytes: bytes + 131_072 });
      await until(() => frames().at(-1)!.record.kind === 'done' || frames().length === rows.length + 8);
    }
    const events = broker.of('sx.event');
    expect(events.filter(event => event.kind === 'content_delta').map(event => event.payload.data.delta).join('')).toBe('answer' + long);
    expect(frames().every(item => item.body.byteLength <= 8192)).toBe(true);
    const single = events.find(event => event.kind === 'content_delta')!;
    expect(() => createStaticTrunkContractProvider().encodeFrame({ ...single, payload: { ...single.payload, data: { delta: long.slice(0, 5000) } } }))
      .toThrow('signalling-record-too-large');
    expect(client.getState()).toBe('ready');
  });

  it('answers a watch with the last turn, then with the new one, in canonical frames', async () => {
    const { broker, claude, client, watch } = await shared(true);
    watch();
    await until(() => broker.of('sx.event').length === 4);
    claude.append(user('u2', 'next'), answer('a2', 'more'), turnEnd('e2'));
    await until(() => broker.of('sx.event').length === 7);
    const events = broker.of('sx.event');
    expect(events.map(event => event.payload.data.status ?? event.kind)).toEqual(
      ['capabilities', 'user_message', 'content_delta', 'done', 'user_message', 'content_delta', 'done']);
    expect(events.every(event => event.ch === 2)).toBe(true);
    for (const { record, body } of broker.heard) expect(body).toEqual(Buffer.from(trunkRecordJcsBytes(record as never)));
    expect(client.getState()).toBe('ready');
  });

  it.each([false, 'terminal'] as const)('keeps the terminal without conversation or answers (agreement=%s)', async agreed => {
    const { broker, client, watch, sid, claude, native, replay } = await shared(agreed);
    claude.setSession({ status: 'waiting', waitingFor: 'permission prompt', statusUpdatedAt: Date.now() });
    watch();
    broker.say({ t: 'sx.permission', ch: 2, sid, epoch: 7, grantExpiresAtMs: Date.now() + 60_000,
      requestId: crypto.randomUUID(), argsDigest: 'a'.repeat(64), decision: 'allow' });
    replay.chunks.push({ seq: ++native.latestSeq, data: 'terminal only' });
    broker.say({ t: 'credit', ch: 2, receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 8, sendLimitBytes: 131_072 });
    await until(() => broker.of('term.out').length === 1);
    await new Promise(resolve => setTimeout(resolve, 100));
    expect([broker.of('sx.event'), broker.of('x-sx-summary'), client.getState()]).toEqual([[], [], 'ready']);
    expect(existsSync(join(claude.env.HOME, '.config', 'sentropic', 'live-text'))).toBe(false);
  });

  it('stops at once when the share is withdrawn', async () => {
    const { broker, claude, sid, where, watch } = await shared(true);
    watch();
    await until(() => broker.of('sx.event').length === 4);
    clearShareOptIn(sid, where);
    claude.append(user('u2', 'secret'), answer('a2', 'secret'), turnEnd('e2'));
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(broker.of('sx.event').length).toBe(4);
    expect(JSON.stringify(broker.heard.map(({ record }) => record))).not.toContain('secret');
  });
});
