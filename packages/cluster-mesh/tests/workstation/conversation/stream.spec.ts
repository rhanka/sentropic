import { renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { isSxRecord } from '../../../src/trunk/sx.js';
import { ConversationJournal } from '../../../src/workstation/conversation/journal.js';
import { findClaudeSession, type ClaudeSession } from '../../../src/workstation/conversation/claude-session.js';
import { ConversationStream } from '../../../src/workstation/conversation/stream.js';
import { answer, fakeClaude, toolResult, toolUse, turnEnd, user } from './fixtures.js';
import { idle, Reader, start, until, wait } from './reader.js';

// Drive exactly one poll per step, without real waits or a running CLI.
async function opened(limit = 8, first = user('u', 'go')) {
  const claude = fakeClaude([first]);
  const closed = vi.fn();
  const lookup = vi.fn((pid: number, prior?: ClaudeSession | null) => findClaudeSession(pid, claude, prior));
  const allowed = vi.fn(() => true);
  const stream = new ConversationStream('share', 'native:demo', { now: Date.now, findSession: lookup, onWithdrawn: closed });
  const sent: Record<string, any>[] = [];
  const sid = 'native:demo';
  const watch = { v: 1, t: 'x-sx-watch', s: 1, ch: 2, sid, producer: null, afterCliSeq: 0,
    receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: limit, sendLimitBytes: 131072 } as const;
  const handoff = vi.fn(() => true);
  expect(stream.attach({
    ch: 2, sid, pid: claude.pid, identity: stream.identity, allowed,
    handoff: async send => { if (handoff() && allowed()) send(() => allowed()); },
    send(record) {
      expect(isSxRecord({ ...record, ch: 2, s: sent.length + 1 })).toBe(true);
      sent.push(record);
      return Buffer.byteLength(JSON.stringify(record));
    },
  }, watch, false)).toBe(true);
  await stream.tick();
  expect(sent).toHaveLength(first.endsWith('\n') ? 2 : 0);
  return { claude, closed, lookup, allowed, handoff, stream, sent, producer: stream.producer, watch };
}

describe('temporary loss of the Claude files', () => {
  it('stops immediately if the final handoff refuses a record', async () => {
    const { claude, lookup, handoff, stream, sent, closed } = await opened();
    handoff.mockReturnValueOnce(false);
    claude.append(answer('a', 'PRIVATE'));
    await stream.tick();
    expect(closed).toHaveBeenCalledWith('access-refused');
    await stream.tick();
    expect(sent).toHaveLength(2);
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  it.each(['access-refused', 'identity-changed', 'session-ended'])('never retries a definite %s', async reason => {
    const { claude, closed, lookup, stream, sent } = await opened();
    if (reason === 'access-refused') {
      renameSync(claude.path, claude.path + '.old');
      symlinkSync(claude.path + '.old', claude.path);
    } else if (reason === 'identity-changed') claude.setSession({ sessionId: 'different-session' });
    else renameSync(join(claude.proc, String(claude.pid)), join(claude.proc, 'gone'));
    await stream.tick();
    expect(closed).toHaveBeenCalledWith(reason);
    await stream.tick();
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(sent).toHaveLength(2);
  });
});

describe('conversation of one shared session', () => {
  it('drains queued events in the same tick even if appending the gap also fails', async () => {
    const claude = fakeClaude([user('u', 'go')]);
    const stream = new ConversationStream('one-share', 'native:demo', {
      now: Date.now, findSession: pid => findClaudeSession(pid, claude), onWithdrawn: () => {},
    });
    const sent: Record<string, any>[] = [];
    expect(stream.attach({
      ch: 2, sid: 'native:demo', pid: claude.pid, identity: stream.identity,
      allowed: () => true, handoff: async send => send(() => true),
      send(record) { sent.push(record); return Buffer.byteLength(JSON.stringify(record)); },
    }, { v: 1, t: 'x-sx-watch', s: 1, ch: 2, sid: 'native:demo', producer: null, afterCliSeq: 0,
      receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 8, sendLimitBytes: 131072 }, false)).toBe(true);
    await stream.tick();
    const original = stream.producer;
    const append = ConversationJournal.prototype.append;
    const fail = vi.spyOn(ConversationJournal.prototype, 'append')
      .mockImplementationOnce(append)
      .mockImplementationOnce(() => { throw new Error('event failed'); })
      .mockImplementationOnce(() => { throw new Error('gap failed'); });
    try {
      claude.append(answer('a', 'first', null), answer('b', 'second'), turnEnd('e'));
      await stream.tick();
      expect(sent.at(-1)).toMatchObject({ producer: original, cliSeq: 3, payload: { data: { delta: 'first' } } });
      await stream.tick();
      expect(stream.producer).not.toBe(original);
      expect(sent.slice(3).map(e => e.payload.data.status ?? e.payload.data.delta ?? e.kind))
        .toEqual(['capabilities', 'user_message', 'first', '\n\nsecond', 'done']);
    } finally { fail.mockRestore(); stream.close(); }
  });

  it('signals a gap and recovers the rest of a consumed batch after an append failure', async () => {
    const claude = fakeClaude([user('u1', 'go')]);
    const reader = new Reader(start(claude), claude);
    reader.grant();
    await until(() => reader.events.length === 2);
    const append = ConversationJournal.prototype.append;
    const fail = vi.spyOn(ConversationJournal.prototype, 'append')
      .mockImplementationOnce(append)
      .mockImplementationOnce(() => { throw new Error('simulated append failure'); });
    try {
      claude.append(answer('a', 'first', null), answer('b', 'second'), turnEnd('e'));
      await until(() => reader.kinds.includes('gap'));
      await until(() => reader.kinds.at(-1) === 'done');
      const first = reader.events[0]!.producer;
      const resumed = reader.events.filter(e => e.producer !== first);
      expect(resumed[0]!.payload.data).toMatchObject({ status: 'capabilities' });
      expect(resumed.map(e => e.cliSeq)).toEqual([1, 2, 3, 4, 5]);
      expect(resumed.map(e => e.kind === 'content_delta' && e.payload.data.delta).filter(Boolean))
        .toEqual(['first', '\n\nsecond']);
    } finally { fail.mockRestore(); }
  });

  it('gives its last answer while idle, then the new text and tools, without loss or repeat', async () => {
    const claude = fakeClaude(idle);
    const reader = new Reader(start(claude), claude);
    reader.grant();
    await until(() => reader.text === 'onetwo');
    expect(reader.kinds).toEqual(['capabilities', 'user_message', 'content_delta', 'done', 'user_message', 'content_delta', 'done']);
    expect(reader.events[0]!.payload.data).toMatchObject({ metadata: {
      structuredDeltas: 'installed-qualified', readyForInput: false, literalInput: 'unavailable', liveBoundary: 7 } });

    claude.append(user('u3', 'third'), toolUse('t3', 'toolu_1', { command: 'ls' }));
    claude.append(toolResult('r3', 'toolu_1', 'files'), answer('a3', 'three'), turnEnd('e3'));
    await until(() => reader.kinds.at(-1) === 'done' && reader.text === 'onetwothree');
    expect(reader.kinds.slice(7)).toEqual(['user_message', 'tool_call_start', 'tool_call_result', 'content_delta', 'done']);
    expect(reader.events.map(event => event.cliSeq)).toEqual(reader.events.map((_, index) => index + 1));
    expect(reader.events.slice(7).map(event => event.payload.sequence)).toEqual([1, 2, 3, 4, 5]);
  });

  it('continues a turn that was open when the reader arrived', async () => {
    const claude = fakeClaude([user('u1', 'go'), toolUse('t1', 'toolu_1', {})]);
    const reader = new Reader(start(claude), claude);
    reader.grant();
    await until(() => reader.events.length === 3);
    claude.append(toolResult('r1', 'toolu_1', 'ok'), answer('a1', 'fine'), turnEnd('e1'));
    await until(() => reader.kinds.at(-1) === 'done');
    expect(reader.events.slice(1).map(event => [event.payload.turnId, event.payload.sequence]))
      .toEqual([1, 2, 3, 4, 5].map(sequence => ['u1', sequence]));
  });

  it('never sends more than the site granted', async () => {
    const claude = fakeClaude([user('u1', 'go'), ...Array.from({ length: 20 }, (_, index) => toolUse(`t${index}`, `toolu_${index}`, {}))]);
    const reader = new Reader(start(claude), claude, 2, false);
    reader.grant();
    await until(() => reader.events.length === 8);
    await wait(40);
    expect(reader.events.length).toBe(8);
    reader.grant();
    await until(() => reader.events.length === 16);
  });

  it('resumes at the next record after a cut, with what happened meanwhile', async () => {
    const claude = fakeClaude(idle);
    const module = start(claude);
    const before = new Reader(module, claude);
    before.grant();
    await until(() => before.text === 'onetwo');
    before.open = false;
    module.detach(2);
    claude.append(user('u3', 'third'), answer('a3', 'three'), turnEnd('e3'));
    await wait(30);

    const after = new Reader(module, claude, 4);
    after.producer = before.events[0]!.producer;
    after.after = 5; // the page applied less than the workstation sent
    after.grant();
    await until(() => after.text === 'twothree');
    expect(after.events[0]!.cliSeq).toBe(6);
    expect(after.events.map(event => event.cliSeq)).toEqual(after.events.map((_, index) => index + 6));
    expect(after.kinds).toEqual(['content_delta', 'done', 'capabilities', 'user_message', 'content_delta', 'done']);
  });

  it('starts again from the file when the position is unknown', async () => {
    const claude = fakeClaude(idle);
    const reader = new Reader(start(claude), claude);
    reader.producer = 'another-worker';
    reader.after = 40;
    reader.grant();
    await until(() => reader.text === 'onetwo');
    expect([reader.kinds[0], reader.events[0]!.cliSeq]).toEqual(['capabilities', 1]);
    expect(reader.events[0]!.producer).not.toBe('another-worker');
  });

  it('gives each reader its own numbering', async () => {
    const claude = fakeClaude(idle);
    const module = start(claude);
    const readers = [new Reader(module, claude, 2), new Reader(module, claude, 3)];
    for (const reader of readers) reader.grant();
    await until(() => readers.every(reader => reader.text === 'onetwo'));
    expect(new Set(readers.map(reader => reader.events[0]!.producer)).size).toBe(2);
  });

  it('sends nothing without the agreement, and nothing more once it is withdrawn', async () => {
    const claude = fakeClaude(idle);
    const module = start(claude);
    const refused = new Reader(module, claude);
    refused.allowed = false;
    refused.grant();
    const reader = new Reader(module, claude, 3);
    reader.grant();
    await until(() => reader.text === 'onetwo');
    reader.allowed = false;
    const sent = reader.events.length;
    claude.append(user('u3', 'secret'), answer('a3', 'secret'), turnEnd('e3'));
    await wait(40);
    reader.grant();
    await wait(20);
    expect([refused.events.length, reader.events.length]).toEqual([0, sent]);
  });

  it('qualifies only after reading a transcript, and never follows a different session', async () => {
    const claude = fakeClaude(null);
    const reader = new Reader(start(claude), claude);
    reader.grant();
    await wait(40);
    expect(reader.kinds).toEqual([]);
    claude.append(user('u1', 'hello'), answer('a1', 'hi'), turnEnd('e1'));
    await until(() => reader.text === 'hi');
    const first = reader.events.at(-1)!.producer;
    claude.setSession({ sessionId: 'other-conversation' });
    await wait(40);
    expect(reader.events.at(-1)!.producer).toBe(first);
  });

  it('sends nothing for a process that is not a Claude session of this start', async () => {
    const claude = fakeClaude(idle);
    claude.setSession({ procStart: '776' });
    const reader = new Reader(start(claude), claude);
    reader.grant();
    await wait(40);
    expect(reader.events).toEqual([]);
  });
});
