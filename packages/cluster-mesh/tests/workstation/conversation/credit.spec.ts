import { describe, expect, it, vi } from 'vitest';
import { findClaudeSession } from '../../../src/workstation/conversation/claude-session.js';
import { CONVERSATION_POLL_MS, createConversationModule } from '../../../src/workstation/conversation/index.js';
import { ConversationJournal } from '../../../src/workstation/conversation/journal.js';
import { answer, fakeClaude, turnEnd, user } from './fixtures.js';
import { idle, Reader, start, until, wait } from './reader.js';

describe('flow control and independent readers', () => {
  it('parks for two minutes across wall clock jumps with a continuous boot clock', async () => {
    const claude = fakeClaude(null);
    let wall = 1_700_000_000_000;
    const bootAtDetach = 900_000;
    let boot = bootAtDetach;
    const module = createConversationModule({ env: claude.env, findSession: async () => null,
      now: () => wall, readBootMs: () => boot });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const reader = new Reader(module, claude);
      reader.grant();
      module.detach(reader.ch);
      wall += 3_600_000;
      boot = bootAtDetach + 119_999;
      vi.advanceTimersByTime(CONVERSATION_POLL_MS);
      expect(module.parkedSids()).toEqual([reader.channel.sid]);
      wall -= 7_200_000;
      boot = bootAtDetach + 120_000;
      vi.advanceTimersByTime(CONVERSATION_POLL_MS);
      expect(module.parkedSids()).toEqual([]);
    } finally {
      vi.useRealTimers();
      await module.dispose();
    }
  });

  it.each(['missing at detach', 'missing at poll', 'regressed', 'invalid', 'throws'])(
    'drops the reader when suspend time is unknown (boot clock %s)', async fault => {
      const claude = fakeClaude(null);
      let boot: number | null = fault === 'missing at detach' ? null : 10_000;
      let asleep = false;
      const module = createConversationModule({ env: claude.env, findSession: async () => null,
        monotonicNow: () => 100, readBootMs: () => {
          if (asleep && fault === 'throws') throw new Error('clock unavailable');
          return boot;
        } });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const reader = new Reader(module, claude);
        reader.grant();
        module.detach(reader.ch);
        if (fault !== 'missing at detach') {
          boot = 11_000;
          vi.advanceTimersByTime(CONVERSATION_POLL_MS);
          expect(module.parkedSids()).toEqual([reader.channel.sid]);
          asleep = true;
          boot = fault === 'regressed' ? 10_500 : fault === 'invalid' ? NaN : null;
          vi.advanceTimersByTime(CONVERSATION_POLL_MS);
        }
        expect(module.parkedSids()).toEqual([]);
      } finally {
        vi.useRealTimers();
        await module.dispose();
      }
    });

  it('drops all readers on a bad clock and parks new ones after the next good reading', async () => {
    const claude = fakeClaude(null);
    let boot: number | null = 10_000;
    const module = createConversationModule({ env: claude.env, findSession: async () => null, readBootMs: () => boot });
    try {
      const reader = new Reader(module, claude);
      for (const reading of [10_000, null, 500, 120_500]) {
        boot = reading;
        reader.grant();
        module.detach(reader.ch);
        expect(module.parkedSids()).toEqual(reading === null ? [] : [reader.channel.sid]);
      }
    } finally { await module.dispose(); }
  });

  it.each(['expired', 'unavailable'])('starts a new producer before the next poll if the deadline is %s', async state => {
    const claude = fakeClaude(idle);
    let boot: number | null = 10_000;
    const module = createConversationModule({ env: claude.env, readBootMs: () => boot,
      findSession: pid => findClaudeSession(pid, claude) });
    try {
      const first = new Reader(module, claude);
      first.grant();
      await until(() => first.text === 'onetwo');
      first.open = false;
      module.detach(first.ch);
      boot = state === 'expired' ? boot + 120_000 : null;
      const next = new Reader(module, claude, 3);
      next.producer = first.events[0]!.producer;
      next.grant();
      await until(() => next.events.length > 0);
      expect(next.events[0]!.producer).not.toBe(next.producer);
    } finally { await module.dispose(); }
  });

  it.each(['sendLimitSeq', 'sendLimitBytes'] as const)('checks %s again at the ledger with an accurate ACK', field => {
    const sid = 'native:demo';
    const journal = new ConversationJournal(sid);
    const initial = { v: 1, t: 'x-sx-watch', ch: 2, s: 1, sid, producer: null, afterCliSeq: 0,
      receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 1, sendLimitBytes: 8192 } as const;
    expect(journal.attach(initial, false)).toBe(true);
    journal.capabilities(1, false);
    journal.append([{ turnId: 'one', kind: 'done', data: { finishReason: 'stop' } }]);
    expect(journal.send({ ch: 2, sid, identity: sid, pid: 42, allowed: () => true, send: () => 321,
      handoff: async send => send(() => true) }, () => true)).toBe(true);
    const grant = { ...initial, s: 2, receivedThroughSeq: 1, receivedThroughBytes: 321,
      sendLimitSeq: 9, sendLimitBytes: 131_393 };
    expect(journal.grant({ ...grant, [field]: grant[field] + 1 })).toBe(false);
    expect(journal.writable).toBe(false);
    expect(journal.grant(grant)).toBe(true);
    expect(journal.writable).toBe(true);
  });

  it('refuses credit for bytes never sent, then drains a long answer over real windows', async () => {
    const long = '🌎"\n'.repeat(20_000);
    const claude = fakeClaude([user('u', 'go'), answer('a', long), turnEnd('e')]);
    const module = start(claude);
    const reader = new Reader(module, claude, 2, false);
    reader.grant();
    await until(() => reader.events.length === 8);
    module.watch(reader.channel, { v: 1, t: 'x-sx-watch', ch: 2, s: 2, sid: reader.channel.sid,
      producer: null, afterCliSeq: 0, receivedThroughSeq: 8, receivedThroughBytes: 1,
      sendLimitSeq: 16, sendLimitBytes: 131_073 });
    await wait(20);
    expect(reader.events).toHaveLength(8);
    for (let window = 1; window < 6 && reader.kinds.at(-1) !== 'done'; window++) {
      reader.grant();
      await until(() => reader.events.length === 8 * (window + 1) || reader.kinds.at(-1) === 'done');
    }
    expect(reader.text).toBe(long);
  });

  it('keeps another channel moving during a simulated slow consent read', async () => {
    const claude = fakeClaude(idle);
    const module = start(claude);
    const slow = new Reader(module, claude);
    const active = new Reader(module, claude, 3);
    slow.grant();
    active.grant();
    await until(() => slow.text === 'onetwo' && active.text === 'onetwo');
    let release!: (allowed: boolean) => void;
    const held = new Promise<boolean>(resolve => { release = resolve; });
    slow.channel.allowed = () => held;
    await wait(20);
    claude.append(user('u3', 'next'), answer('a3', 'three'), turnEnd('e3'));
    try {
      await until(() => active.text === 'onetwothree');
    } finally { release(false); }
    expect(slow.text).toBe('onetwo');
  });
});

it.each(['attach', 'restart'])('drops receipt reservations on journal %s', action => {
  const sid = 'native:demo';
  const journal = new ConversationJournal(sid);
  const watch = { v: 1, t: 'x-sx-watch', ch: 2, s: 1, sid, producer: null, afterCliSeq: 0,
    receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 2, sendLimitBytes: 8192 } as const;
  expect(journal.attach(watch, false)).toBe(true);
  expect(journal.reserve('view:a', 'a')).toBe(true);
  if (action === 'restart') journal.restart();
  else expect(journal.attach({ ...watch, sendLimitBytes: 100 }, false)).toBe(true);
  expect(journal.reserved).toBe(false);
});

it('counts both held and queued bytes up to the last byte of a receipt', () => {
  const sid = 'native:demo';
  const journal = new ConversationJournal(sid);
  const max = Number.MAX_SAFE_INTEGER;
  const size = (cliSeq: number, kind: string, turnId: string, data: unknown) =>
    Buffer.byteLength(JSON.stringify({ v: 1, t: 'sx.event', sid, producer: journal.producer,
      ch: max, s: max, cliSeq, kind, payload: { turnId, sequence: 1, data } }));
  const done = { finishReason: 'stop' } as const;
  const receipt = size(max, 'status', 'view:a', { status: 'delivery',
    metadata: { requestId: 'a', disposition: 'refused', reason: 'already-answered' } });
  const bytes = size(3, 'done', 'ordinary', done) + 2 * receipt;
  const watch = { v: 1, t: 'x-sx-watch', ch: 2, s: 1, sid, producer: null, afterCliSeq: 0,
    receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 3, sendLimitBytes: bytes - 1 } as const;
  expect(journal.attach(watch, false)).toBe(true);
  journal.append([{ turnId: 'ordinary', kind: 'done', data: done }]);
  expect(journal.reserve('view:a', 'a')).toBe(true);
  expect(journal.reserve('view:b', 'b')).toBe(false);
  expect(journal.grant({ ...watch, s: 2, sendLimitBytes: bytes })).toBe(true);
  expect(journal.reserve('view:b', 'b')).toBe(true);
});

it('accounts for two independent receipts, including byte credit, cancellation and exact consumption', () => {
  const sid = 'native:demo';
  const journal = new ConversationJournal(sid);
  const watch = { v: 1, t: 'x-sx-watch', ch: 2, s: 1, sid, producer: null, afterCliSeq: 0,
    receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 2, sendLimitBytes: 8192 } as const;
  const sent: unknown[] = [];
  const channel = { ch: 2, sid, identity: sid, pid: 42, allowed: () => true,
    send(record: Record<string, unknown>) { sent.push(record.cliSeq); return Buffer.byteLength(JSON.stringify(record)); },
    handoff: async () => {} };
  const receipt = (id: string) => ({ turnId: 'view:' + id, kind: 'status',
    data: { status: 'delivery', metadata: { requestId: id, disposition: 'applied', reason: 'taken' } } } as const);
  expect(journal.attach({ ...watch, sendLimitBytes: 100 }, false)).toBe(true);
  expect(journal.reserve('view:a', 'a')).toBe(false);
  expect(journal.attach(watch, false)).toBe(true);
  expect(journal.reserve('view:a', 'a')).toBe(true);
  expect(journal.reserve('view:a', 'a')).toBe(false);
  expect(journal.reserve('view:b', 'b')).toBe(true);
  expect(journal.reserve('view:c', 'c')).toBe(false);
  journal.cancelReservations();
  expect(journal.canSample).toBe(true);
  for (const id of ['a', 'b']) expect(journal.reserve('view:' + id, id)).toBe(true);
  journal.append([{ turnId: 'ordinary', kind: 'done', data: { finishReason: 'stop' } }]);
  expect(journal.writable).toBe(false);
  expect(journal.send(channel, () => true)).toBe(false);
  expect(journal.send(channel, () => true, receipt('b'))).toBe(true);
  expect(journal.send(channel, () => true, receipt('b'))).toBe(false);
  expect(journal.send(channel, () => true, receipt('a'))).toBe(true);
  expect(journal.reserved).toBe(false);
  expect(sent).toEqual([1, 2]);
  expect(journal.grant({ ...watch, s: 2, sendLimitSeq: 3 })).toBe(true);
  expect(journal.send(channel, () => true)).toBe(true);
  expect(sent).toEqual([1, 2, 3]);
});
