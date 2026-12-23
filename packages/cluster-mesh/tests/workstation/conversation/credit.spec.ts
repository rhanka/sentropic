import { describe, expect, it } from 'vitest';
import { ConversationJournal } from '../../../src/workstation/conversation/journal.js';
import { answer, fakeClaude, turnEnd, user } from './fixtures.js';
import { idle, Reader, start, until, wait } from './reader.js';

describe('flow control and independent readers', () => {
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
