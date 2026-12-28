import { existsSync, readdirSync, renameSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { Follower } from '../../../src/workstation/conversation/follower.js';
import { History } from '../../../src/workstation/conversation/history.js';
import { CONVERSATION_POLL_MS } from '../../../src/workstation/conversation/index.js';
import { ConversationJournal } from '../../../src/workstation/conversation/journal.js';
import { findClaudeSession } from '../../../src/workstation/conversation/claude-session.js';
import { ShareUpdateInProgress } from '../../../src/workstation/conversation/read-gate.js';
import { ConversationStream } from '../../../src/workstation/conversation/stream.js';
import { agreementWritten, answer, fakeClaude, liveProof, sample, SESSION, toolResult, toolUse, turnEnd, user } from './fixtures.js';
import { idle, Reader, start, until, wait } from './reader.js';
import { opened } from './poll.js';
import { host, piece } from './plugin-host.js';

function updating(): never { throw new ShareUpdateInProgress('writing'); }

describe('a handoff that fails before any decision', () => {
  function fault(): never { throw Object.assign(new Error('pin'), { code: 'EMFILE' }); }

  it('sends nothing, ignores grants until the next poll and resets its budget on success', async () => {
    const { stream, claude, watch, sent, closed, handoff, lookup } = await opened();
    for (const text of ['first', 'second']) {
      claude.append(answer(text, text, null));
      const count = sent.length;
      for (let i = 0; i < 3; i++) {
        handoff.mockImplementationOnce(fault);
        await stream.tick();
        const polls = lookup.mock.calls.length;
        stream.grant({ ...watch, s: polls });
        expect(lookup).toHaveBeenCalledTimes(polls);
        expect(sent).toHaveLength(count);
        expect(closed).not.toHaveBeenCalled();
      }
      await stream.tick();
      expect(sent.at(-1)?.payload.data.delta).toContain(text);
    }
  });

  it('bounds a persistent fault without reporting a refusal', async () => {
    const { stream, claude, closed, handoff, sent } = await opened();
    claude.append(answer('a', 'private'));
    handoff.mockImplementation(fault);
    for (let i = 0; i < 5; i++) await stream.tick();
    expect(handoff).toHaveBeenCalledTimes(6);
    expect(closed).toHaveBeenCalledExactlyOnceWith('transcript-unavailable');
    expect(sent).toHaveLength(2);
  });

  it('resumes a history page at the failed handoff, even when pin cleanup then throws', async () => {
    const rows = user('old', 'question') + answer('a', 'answer') + turnEnd('end') +
      Array.from({ length: 20 }, (_, i) => user('u' + i, 'recent')).join('');
    const { stream, pages, older, closed, handoff, channel } = await opened(2, rows);
    handoff.mockReturnValueOnce(true).mockImplementationOnce(fault);
    older();
    await until(() => handoff.mock.calls.length === 4);
    expect(pages).toHaveLength(1);
    expect(closed).not.toHaveBeenCalled();
    channel.handoff = async send => { send(() => true); fault(); };
    await stream.tick();
    await stream.tick();
    expect(pages.map(p => p.index)).toEqual([0, 1, 2]);
    expect(closed).not.toHaveBeenCalled();
  });
});

describe('a sharing store being updated', () => {
  it.each(['permission', 'handoff'])('defers queued records at %s even across a grant', async gate => {
    const { stream, sent, claude, allowed, handoff, watch, closed } = await opened(2);
    claude.append(answer('a', 'held'), turnEnd('end'));
    await stream.tick();
    const more = { ...watch, s: 2, sendLimitSeq: 8 };
    if (gate === 'permission') allowed.mockImplementationOnce(updating);
    else handoff.mockImplementationOnce(updating);
    if (gate === 'handoff') {
      stream.grant(more);
      await until(() => handoff.mock.calls.length === 3);
    } else await stream.tick();
    const checks = allowed.mock.calls.length;
    stream.grant({ ...more, s: 3 });
    expect(allowed).toHaveBeenCalledTimes(checks);
    expect(sent).toHaveLength(2);
    expect(closed).not.toHaveBeenCalled();
    await stream.tick();
    expect(sent.slice(2).map(e => e.payload.data.delta ?? e.kind)).toEqual(['held', 'done']);
  });

  it.each(['before reading', 'between records', 'at handoff'])('continues one history request %s', async gate => {
    const first = user('old', 'question') + answer('a', 'answer') + turnEnd('end');
    const recent = Array.from({ length: 20 }, (_, i) => user('u' + i, 'recent')).join('');
    const { stream, pages, older, sent, closed, allowed, handoff } = await opened(2, first + recent);
    const busy = vi.fn(updating);
    if (gate === 'before reading') allowed.mockReturnValueOnce(true).mockReturnValueOnce(true).mockImplementationOnce(busy);
    else if (gate === 'between records') {
      allowed.mockImplementation(() => pages.length === 1 && !busy.mock.calls.length ? busy() : true);
    } else handoff.mockReturnValueOnce(true).mockImplementationOnce(busy);
    older();
    await until(() => busy.mock.calls.length === 1);
    expect(pages).toHaveLength(gate === 'before reading' ? 0 : 1);
    older('competing');
    expect(closed).not.toHaveBeenCalled();
    await stream.tick();
    expect(pages.map(p => [p.requestId, p.index, p.last, p.event.turnId])).toEqual([
      ['older', 0, false, 'old'], ['older', 1, false, 'old'], ['older', 2, true, 'old'],
    ]);
    expect(pages[2]!.before).toBeNull();
    expect(sent).toHaveLength(2);
  });

  it.each(['permission', 'handoff'])('retries the last gap after an update at %s', async gate => {
    const { stream, lookup, sent, allowed, handoff, closed } = await opened();
    lookup.mockResolvedValue(null);
    for (let i = 0; i < 3; i++) await stream.tick();
    if (gate === 'permission') allowed.mockReturnValueOnce(true).mockImplementationOnce(updating);
    else handoff.mockImplementationOnce(updating);
    await stream.tick();
    expect(closed).not.toHaveBeenCalled();
    expect(sent).toHaveLength(2);
    await stream.tick();
    expect(sent).toHaveLength(3);
    expect(sent[2]).toMatchObject({ cliSeq: 3,
      payload: { data: { status: 'gap', metadata: { reason: 'transcript-unavailable' } } } });
    expect(closed).toHaveBeenCalledExactlyOnceWith('transcript-unavailable');
  });

  it.each(['recovered', 'withdrawn'])('rechecks a %s source instead of sending a stale final gap', async state => {
    const { stream, claude, lookup, sent, allowed, handoff, closed } = await opened();
    for (let i = 0; i < 4; i++) lookup.mockResolvedValueOnce(null);
    handoff.mockImplementationOnce(updating);
    for (let i = 0; i < 4; i++) await stream.tick();
    expect(closed).not.toHaveBeenCalled();
    claude.append(answer('a', 'back'));
    if (state === 'withdrawn') allowed.mockReturnValue(false);
    await stream.tick();
    if (state === 'withdrawn') {
      expect(closed).toHaveBeenCalledExactlyOnceWith('access-refused');
      expect(sent).toHaveLength(2);
    } else {
      expect(closed).not.toHaveBeenCalled();
      expect(sent.slice(2)).toMatchObject([{ cliSeq: 3, payload: { data: { delta: 'back' } } }]);
    }
  });
});

describe('live text under the same consent, handoff and journal as finished text', () => {
  async function live(limit = 8) {
    const test = await opened(limit, user('u', 'go', { promptId: 'prompt-1' }), true);
    const dir = join(test.claude.env.HOME, '.config', 'sentropic', 'live-text');
    const want = join(dir, SESSION + '.want');
    expect(existsSync(want)).toBe(true);
    const proof = liveProof(test.claude);
    const put = (text: string, more = {}) =>
      writeFileSync(join(dir, SESSION + '.live'), JSON.stringify(sample(text, { ...proof, ...more })), { mode: 0o600 });
    const deltas = () => test.sent.filter(e => e.kind === 'content_delta').map(e => e.payload.data.delta);
    return { ...test, dir, want, put, deltas };
  }

  it('resumes a delivered preview after a cut with the same producer and only the unseen suffix', async () => {
    const { stream, claude, channel, dir, want, watch, sent, deltas, producer } = await live();
    const h = host(-1, false, join(claude.env.HOME, '.config'));
    try {
      await h.run([piece('on the '), piece('train ')]);
      await stream.tick();
      expect(deltas()).toEqual(['on the ']);
      stream.detach();
      await until(() => readdirSync(dir).length === 0);
      await h.advance(5000);
      expect(readdirSync(dir)).toEqual([]);
      expect(stream.attach(channel, { ...watch, producer, afterCliSeq: 3 }, true)).toBe(true);
      await stream.tick();
      expect(existsSync(want)).toBe(true);
      await h.advance(200);
      expect(h.read()).toEqual(sample('on the train ', {}, claude));
      await stream.tick();
      expect(deltas()).toEqual(['on the ', 'train ']);
      await h.end();
      claude.append(answer('a', 'on the train now'), turnEnd('end'));
      await stream.tick();
      expect(sent.map(e => e.payload.data.status ?? e.payload.data.delta ?? e.kind))
        .toEqual(['capabilities', 'user_message', 'on the ', 'capabilities', 'train ', 'now', 'done']);
      expect(sent.map(e => e.cliSeq)).toEqual([1, 2, 3, 4, 5, 6, 7]);
      expect(sent.every(e => e.producer === producer)).toBe(true);
    } finally { stream.close(); }
  });

  it.each([
    { when: 'during dispatch', during: true, full: false },
    { when: 'after dispatch', during: false, full: false },
    { when: 'after exactly eight records', during: false, full: true },
  ])('reads a republished word on reopen when credit arrives $when', async ({ during, full }) => {
    // With capabilities and the current question, eight records use the entire first window.
    const history = full ? idle : [...idle, user('prev', 'before'), answer('old', 'three'), turnEnd('end')];
    const { stream, channel, watch, claude, sent } = await opened(2,
      history.join('') + user('current', 'go', { promptId: 'prompt-1' }), true);
    claude.setSession({ status: 'busy' });
    const h = host(-1, false, join(claude.env.HOME, '.config'));
    h.beforePiece(async i => {
      if (!i) return;
      stream.detach();
      await until(() => readdirSync(h.dir).length === 0);
    });
    await h.run([piece('first '), piece('more ')]);
    for (let ms = 0; ms < 2000; ms += 200) await h.advance(200);
    expect(existsSync(h.file('live'))).toBe(false);

    const back = new ConversationStream(stream.identity, channel.sid, stream.options);
    const rows = () => sent.slice(2);
    try {
      const start = { ...watch, ch: 3, sendLimitSeq: 8 };
      const grant = async () => {
        expect(existsSync(h.file('want'))).toBe(true);
        await h.advance(200);
        expect(h.read().text).toBe('first more ');
        await h.advance(CONVERSATION_POLL_MS - 200);
        if (!during) await back.tick();
        expect(rows()).toHaveLength(8);
        const bytes = rows().reduce((sum, record) => sum + Buffer.byteLength(JSON.stringify(record)), 0);
        back.grant({ ...start, s: 2, receivedThroughSeq: 8, receivedThroughBytes: bytes,
          sendLimitSeq: 16, sendLimitBytes: bytes + 131072 });
      };
      expect(back.attach({ ...channel, ch: 3, handoff: async (send, source) => {
        await channel.handoff(send, source);
        if (during && rows().length === 8) await grant();
      } }, start, false)).toBe(true);
      await back.tick();
      if (!during) await grant();
      // No further timer tick. The grant alone can finish the snapshot and read the word.
      await until(() => rows().length === history.length + 3);
      expect(rows().slice(-2).map(e => e.payload.data.status ?? e.payload.data.delta))
        .toEqual(['user_message', 'first more ']);
    } finally { back.close(); }
  });

  it.each(['live', 'finished', 'changed'])('validates in-flight deltas against the %s text before replay', async source => {
    const { stream, channel, watch, producer, sent, put, claude, want } = await live();
    try {
      for (const value of ['read ', 'read two ', 'read two 🌻 ']) {
        put(value);
        await stream.tick();
      }
      const missed = sent.slice(3);
      expect(missed.map(e => e.payload.data.delta)).toEqual(['two ', '🌻 ']);
      stream.detach();
      await until(() => !existsSync(want));
      expect(stream.attach(channel, { ...watch, producer, afterCliSeq: 3 }, true)).toBe(true);
      await stream.tick();
      expect(sent).toHaveLength(5);
      const final = source === 'changed' ? 'read something else' : 'read two 🌻 more ';
      if (source === 'live') put(final);
      else claude.append(answer('a', final), turnEnd('e'));
      await stream.tick();
      await stream.tick();
      if (source === 'changed') {
        expect(stream.producer).not.toBe(producer);
        expect(sent.slice(5).filter(e => e.kind === 'content_delta').map(e => e.payload.data.delta)).toEqual([final]);
      } else {
        expect(stream.producer).toBe(producer);
        expect(sent.slice(5, 7)).toEqual(missed);
        expect(sent.slice(7, 9).map(e => e.payload.data.status ?? e.payload.data.delta)).toEqual(['capabilities', 'more ']);
      }
    } finally { stream.close(); }
  });

  it('survives a second cut while the last handoff still needs fresh text and consent', async () => {
    const { stream, channel, watch, producer, put, handoff, want, deltas } = await live();
    try {
      put('seen ');
      await stream.tick();
      put('seen next ');
      handoff.mockImplementationOnce(updating);
      await stream.tick();
      for (let i = 0; i < 2; i++) {
        stream.detach();
        await until(() => !existsSync(want));
        expect(stream.attach(channel, { ...watch, producer, afterCliSeq: 3 }, true)).toBe(true);
        await stream.tick();
        expect(deltas()).toEqual(['seen ']);
      }
      put('seen next last ');
      await stream.tick();
      await stream.tick();
      expect(deltas().join('')).toBe('seen next last ');
      expect(stream.producer).toBe(producer);
    } finally { stream.close(); }
  });

  it.each(['match', 'conflict'])('checks the finished prefix on return to the list entry (%s)', async outcome => {
    const claude = fakeClaude([user('u', 'go', { promptId: 'prompt-1' })]);
    const module = start(claude);
    const dir = join(claude.env.HOME, '.config', 'sentropic', 'live-text');
    const first = new Reader(module, claude);
    first.grant();
    await until(() => agreementWritten(join(dir, SESSION + '.want')));
    writeFileSync(join(dir, SESSION + '.live'), JSON.stringify(sample('hello 🌻 ', {}, claude)), { mode: 0o600 });
    await until(() => first.text === 'hello 🌻 ');
    const last = first.events.at(-1)!;
    module.detach(2);
    await until(() => readdirSync(dir).length === 0);
    const final = outcome === 'match' ? 'hello 🌻 again' : 'other 🌻 again';
    claude.append(answer('a', final), turnEnd('e'));
    const back = new Reader(module, claude, 3);
    back.producer = last.producer;
    back.after = last.cliSeq;
    back.grant();
    await until(() => back.kinds.at(-1) === 'done');
    expect(back.events[0]).toMatchObject({ producer: last.producer, cliSeq: last.cliSeq + 1 });
    if (outcome === 'match') {
      expect(back.kinds).toEqual(['capabilities', 'content_delta', 'done']);
      expect(back.text).toBe('again');
    } else {
      expect(back.kinds).toEqual(['capabilities', 'gap', 'capabilities', 'user_message', 'content_delta', 'done']);
      expect(back.text).toBe(final);
    }
  });

  it('holds credit, history and live samples through a miss and a racing live consent check', async () => {
    const { stream, claude, want, allowed, watch, lookup, older, deltas, sent, closed } = await live(2);
    claude.append(answer('a', 'confirmed'));
    await stream.tick(); // the finished text awaits credit
    lookup.mockResolvedValueOnce(null);
    await stream.tick();
    await until(() => !existsSync(want));
    const request = vi.spyOn(History.prototype, 'request');
    try {
      allowed.mockClear();
      older();
      stream.grant({ ...watch, s: 2, sendLimitSeq: 8 });
      expect(request).not.toHaveBeenCalled();
      expect(allowed).not.toHaveBeenCalled();
      expect(sent).toHaveLength(2);
      allowed.mockReturnValueOnce(true).mockReturnValueOnce(true).mockImplementationOnce(updating);
      await stream.tick();
      expect(existsSync(want)).toBe(false);
      expect(deltas()).toEqual([]);
      expect(closed).not.toHaveBeenCalled();
      await stream.tick();
      expect(deltas()).toEqual(['confirmed']);
    } finally { request.mockRestore(); stream.close(); }
  });

  it('resnapshots after the follower throws past a consumed line, even across a busy handoff', async () => {
    const { stream, claude, want, put, producer, sent, closed, older, watch, handoff, allowed } = await live();
    put('unconfirmed ');
    claude.append(answer('a', 'intact'), turnEnd('end'));
    const poll = Follower.prototype.poll;
    const fault = vi.spyOn(Follower.prototype, 'poll').mockImplementationOnce(async function (this: Follower) {
      await poll.call(this);
      throw Object.assign(new Error('read failed'), { code: 'EIO' });
    });
    try {
      await stream.tick();
      await until(() => !existsSync(want));
      expect(sent).toHaveLength(2);
      expect(closed).not.toHaveBeenCalled();
      handoff.mockImplementationOnce(updating);
      await stream.tick();
      expect(stream.producer).not.toBe(producer);
      allowed.mockClear();
      older();
      stream.grant({ ...watch, s: 2 });
      expect(allowed).not.toHaveBeenCalled();
      expect(sent).toHaveLength(2);
      await stream.tick();
      expect(sent.slice(2).map(e => e.payload.data.status ?? e.payload.data.delta ?? e.kind))
        .toEqual(['capabilities', 'user_message', 'intact', 'done']);
    } finally { fault.mockRestore(); stream.close(); }
  });

  it('does not renew live text or admit history while a conflict gap waits for the next poll', async () => {
    const { stream, claude, put, dir, older, handoff, watch, allowed, sent } = await live();
    const lease = join(dir, SESSION + '.lease');
    put('preview ');
    await stream.tick();
    utimesSync(lease, 0, 0);
    claude.append(answer('a', 'different'));
    handoff.mockImplementationOnce(updating);
    await stream.tick();
    expect(statSync(lease).mtimeMs).toBe(0);
    const request = vi.spyOn(History.prototype, 'request');
    try {
      allowed.mockClear();
      older();
      stream.grant({ ...watch, s: 2 });
      expect(request).not.toHaveBeenCalled();
      expect(allowed).not.toHaveBeenCalled();
      expect(sent).toHaveLength(3);
      await stream.tick();
      expect(sent.at(-1)?.payload.data.status).toBe('gap');
    } finally { request.mockRestore(); stream.close(); }
  });

  it('coalesces the latest full prefix with no credit and lets the transcript finish it', async () => {
    const { stream, put, sent, watch, claude, deltas } = await live(2);
    for (const update of ['hello ', 'hello world ', 'hello world again ']) {
      put(update);
      await stream.tick();
    }
    expect(sent).toHaveLength(2);
    const bytes = sent.reduce((sum, event) => sum + Buffer.byteLength(JSON.stringify(event)), 0);
    stream.grant({ ...watch, s: 2, receivedThroughSeq: 2, receivedThroughBytes: bytes,
      sendLimitSeq: 10, sendLimitBytes: bytes + 131072 });
    await stream.tick();
    expect(deltas()).toEqual(['hello world again ']);
    put('hello world again PRIVATE ');
    claude.append(answer('a', 'hello world again now'), turnEnd('e'));
    await stream.tick();
    expect(deltas()).toEqual(['hello world again ', 'now']);
    expect(sent.slice(1).map(e => e.payload.sequence)).toEqual([1, 2, 3, 4]);
    stream.close();
  });

  it('does not read ahead of a partial transcript line or reuse a prefix across replacement', async () => {
    const { stream, claude, put, deltas, sent, producer } = await live();
    put('PRIVATE ', { prompt: 'foreign' });
    await stream.tick();
    const line = answer('a', 'true text', null);
    claude.append(line.slice(0, -2));
    put('PRIVATE ');
    await stream.tick();
    expect(deltas()).toEqual([]);
    claude.append(line.slice(-2));
    put('true ');
    await stream.tick();
    expect(deltas()).toEqual(['true text']);
    put('more text ', { block: 1 });
    await stream.tick();
    expect(deltas().at(-1)).toBe('\n\nmore text ');
    renameSync(claude.path, claude.path + '.old');
    claude.append(user('u', 'go', { promptId: 'prompt-1' }), answer('b', 'other'), turnEnd('e'));
    await stream.tick();
    expect(stream.producer).not.toBe(producer);
    expect(sent.at(-1)?.kind).toBe('done');
    expect(sent.some(e => e.payload.data.status === 'gap')).toBe(false);
    stream.close();
  });

  it('issues one gap per conflict, blocks the dropped step on reread and stops after two', async () => {
    const { stream, claude, sent, put, producer, want, watch } = await live();
    const grant = () => {
      const bytes = sent.reduce((sum, event) => sum + Buffer.byteLength(JSON.stringify(event)), 0);
      stream.grant({ ...watch, s: sent.length, receivedThroughSeq: sent.length, receivedThroughBytes: bytes,
        sendLimitSeq: sent.length + 8, sendLimitBytes: bytes + 131072 });
    };
    put('dropped ');
    await stream.tick();
    put('retry ', { attempt: 1 });
    await stream.tick();
    expect(sent.at(-1)).toMatchObject({ producer, cliSeq: 4, kind: 'status', payload: {
      turnId: 'view:display-gap', sequence: 1, data: { status: 'gap', metadata: { reason: 'display-conflict', liveBoundary: 0 } },
    } });
    grant();
    await stream.tick();
    const next = stream.producer;
    expect(next).not.toBe(producer);
    await stream.tick();
    expect(sent.slice(4).map(e => e.payload.data.status)).toEqual(['capabilities', 'user_message']);
    claude.append(answer('a', 'retry true'), turnEnd('e'), user('v', 'again', { promptId: 'p2' }));
    await stream.tick();
    grant();
    put('incorrect ', { prompt: 'p2' });
    await stream.tick();
    claude.append(answer('b', 'right'), turnEnd('e2'));
    await stream.tick();
    expect(sent.at(-1)?.payload.data.status).toBe('gap');
    grant();
    await stream.tick();
    expect(stream.producer).not.toBe(next);
    expect(sent.filter(e => e.payload.data.status === 'gap')).toHaveLength(2);
    expect(sent.slice(-7).map(e => e.payload.data.status ?? e.payload.data.delta ?? e.kind))
      .toEqual(['capabilities', 'user_message', 'retry true', 'done', 'user_message', 'right', 'done']);
    await until(() => !existsSync(want));
    stream.close();
  });

  it('keeps the first dropped step blocked and counts the next conflict after a resume', async () => {
    const { stream, channel, sent, want, put, watch, deltas } = await live();
    put('wrong ');
    await stream.tick();
    put('retry ', { attempt: 1 });
    await stream.tick();
    await stream.tick();
    const last = sent.at(-1)!;
    expect(last.payload.data.status).toBe('user_message');
    stream.detach();
    expect(stream.attach(channel, { ...watch, producer: last.producer, afterCliSeq: last.cliSeq }, true)).toBe(true);
    await stream.tick();
    put('retry ', { attempt: 1 });
    await stream.tick();
    expect(deltas()).toEqual(['wrong ']);
    put('next ', { step: 1 });
    await stream.tick();
    expect(deltas()).toEqual(['wrong ', 'next ']);
    put('another retry ', { step: 1, attempt: 1 });
    await stream.tick();
    expect(sent.at(-1)?.payload.data.status).toBe('gap');
    await until(() => !existsSync(want));
    stream.close();
  });

  it.each(['gap', 'reread', 'snapshot'])('keeps live text off across a link cut at the second %s until a new watch', async cut => {
    const claude = fakeClaude([user('u', 'go', { promptId: 'prompt-1' })]);
    const module = start(claude);
    const dir = join(claude.env.HOME, '.config', 'sentropic', 'live-text');
    const want = join(dir, SESSION + '.want');
    const put = (text: string, step: number, attempt = 0) =>
      writeFileSync(join(dir, SESSION + '.live'), JSON.stringify(sample(text, { step, attempt }, claude)), { mode: 0o600 });
    const first = new Reader(module, claude);
    let held = false;
    const send = first.channel.handoff;
    first.channel.handoff = async dispatch => {
      if (cut === 'reread' && first.kinds.filter(k => k === 'gap').length === 2) {
        held = true;
        updating();
      }
      await send(dispatch);
    };
    const receive = first.channel.send;
    first.channel.send = (record, current) => {
      const bytes = receive(record, current);
      if (cut === 'gap' && first.kinds.filter(k => k === 'gap').length === 2) {
        first.open = false;
        queueMicrotask(() => module.detach(2));
      }
      return bytes;
    };
    first.grant();
    await until(() => first.kinds.at(-1) === 'user_message');
    for (const step of [0, 1]) {
      put('wrong ' + step + ' ', step);
      await until(() => first.text.endsWith('wrong ' + step + ' '));
      put('retry ', step, 1);
      await until(() => first.kinds.filter(k => k === 'gap').length === step + 1);
      if (step === 0 || cut === 'snapshot') await until(() => first.kinds.at(-1) === 'user_message');
    }
    if (cut === 'reread') await until(() => held);
    const last = first.events.at(-1)!;
    expect(first.kinds.at(-1)).toBe(cut === 'snapshot' ? 'user_message' : 'gap');
    first.open = false;
    module.detach(2);
    await until(() => !existsSync(want));
    const resumed = new Reader(module, claude, 3);
    resumed.producer = last.producer;
    resumed.after = last.cliSeq;
    resumed.grant();
    await until(() => resumed.kinds.includes('capabilities'));
    expect(existsSync(want)).toBe(false);
    claude.append(answer('a', 'finished'), turnEnd('e'), user('v', 'again', { promptId: 'prompt-1' }));
    await until(() => resumed.kinds.at(-1) === 'user_message' && resumed.text === 'finished');
    expect(existsSync(want)).toBe(false);
    module.detach(3);
    const reopened = new Reader(module, claude, 4);
    reopened.grant();
    await until(() => agreementWritten(want));
    put('back ', 0);
    await until(() => reopened.text === 'finishedback ');
  });

  it('corrects a withheld image and still advances the source tail on the fresh reading', async () => {
    const { stream, put, claude, sent, producer } = await live();
    put('first DaTa:im');
    await stream.tick();
    expect(sent.at(-1)?.payload.data.delta).toBe('first ');
    claude.append(answer('a', 'first DaTa:im\nage/png;base64,PRIVATE', null), answer('b', 'safe'), turnEnd('e'));
    await stream.tick();
    await stream.tick();
    expect(stream.producer).not.toBe(producer);
    expect(sent.slice(3).map(e => e.payload.data.status ?? e.payload.data.delta ?? e.kind))
      .toEqual(['gap', 'capabilities', 'user_message', 'safe', 'done']);
    stream.close();
  });

  it('recovers the whole text if the journal rejects a provisional delta', async () => {
    const { stream, put, claude, deltas, sent, producer } = await live();
    put('never sent ');
    const fail = vi.spyOn(ConversationJournal.prototype, 'append')
      .mockImplementationOnce(() => { throw new Error('event failed'); });
    try {
      await stream.tick();
      expect(sent.at(-1)?.payload.data.status).toBe('gap');
      claude.append(answer('a', 'never sent before'), turnEnd('end'));
      await stream.tick();
      expect(stream.producer).not.toBe(producer);
      expect(deltas()).toEqual(['never sent before']);
    } finally { fail.mockRestore(); stream.close(); }
  });

  it('withdraws after reading but before handoff and discards even a late file', async () => {
    const { stream, handoff, closed, dir, put, sent } = await live();
    put('PRIVATE ');
    handoff.mockReturnValueOnce(false);
    await stream.tick();
    expect(closed).toHaveBeenCalledWith('access-refused');
    await until(() => readdirSync(dir).length === 0);
    put('late PRIVATE ');
    await stream.tick();
    expect(sent).toHaveLength(2);
  });
});

describe('temporary loss of the Claude files', () => {
  const preamble = '{"type":"file-history-snapshot","messageId":"early"}\n{"type":"queue-operation"}\n';

  it.each([1_500, 10_000])('waits %i ms for the first identified message', async delay => {
    const { stream, claude, now, closed, sent, producer } = await opened(8, null, true);
    claude.append(preamble);
    for (let elapsed = 0; elapsed < delay; elapsed += CONVERSATION_POLL_MS) {
      now.mockReturnValue(elapsed);
      await stream.tick();
    }
    expect(closed).not.toHaveBeenCalled();
    expect(sent).toEqual([]);
    expect(existsSync(join(claude.env.HOME, '.config', 'sentropic', 'live-text'))).toBe(false);
    now.mockReturnValue(delay);
    claude.append(user('first', 'ready'));
    await stream.tick();
    expect(sent).toMatchObject([
      { producer, cliSeq: 1, payload: { data: { status: 'capabilities' } } },
      { producer, cliSeq: 2, payload: { turnId: 'first', data: { status: 'user_message' } } },
    ]);
    stream.close();
  });

  it('pins a newly appeared file and leaves all three retries for an empty replacement', async () => {
    const { stream, claude, closed, sent } = await opened(8, null);
    claude.append(preamble);
    await stream.tick();
    renameSync(claude.path, claude.path + '.old');
    writeFileSync(claude.path, '');
    for (let i = 0; i < 3; i++) await stream.tick();
    expect(closed).not.toHaveBeenCalled();
    await stream.tick();
    expect(closed).toHaveBeenCalledExactlyOnceWith('transcript-unavailable');
    expect(sent).toEqual([]);
  });

  it('waits for the first prompt but bounds a stalled first line without advertising a source', async () => {
    const { claude, stream, sent, closed } = await opened(8, '');
    for (let i = 0; i < 5; i++) await stream.tick();
    const line = user('u', 'go');
    for (const part of [line.slice(0, 30), line.slice(30, -1)]) {
      claude.append(part);
      for (let i = 0; i < 4; i++) await stream.tick();
      expect(closed).not.toHaveBeenCalled();
    }
    await stream.tick();
    expect(closed).toHaveBeenCalledWith('transcript-unavailable');
    expect(sent).toHaveLength(0);
  });

  it('resumes at the same byte after partial metadata, a missing transcript and a split line', async () => {
    const { claude, closed, stream, sent, producer } = await opened();
    const line = answer('a', 'intact');
    claude.append(line.slice(0, -5));
    await stream.tick();
    writeFileSync(join(claude.env.HOME, '.claude', 'sessions', claude.pid + '.json'), '{"pid":');
    await stream.tick();
    claude.setSession({});
    renameSync(claude.path, claude.path + '.away');
    await stream.tick();
    expect(closed).not.toHaveBeenCalled();
    expect(sent).toHaveLength(2);
    renameSync(claude.path + '.away', claude.path);
    claude.append(line.slice(-5), turnEnd('e'));
    await stream.tick();
    expect(sent.slice(2)).toMatchObject([
      { producer, cliSeq: 3, payload: { turnId: 'u', data: { delta: 'intact' } } }, { producer, cliSeq: 4, kind: 'done' },
    ]);
  });

  it('requalifies a replacement at the same path before sending a new snapshot', async () => {
    const { claude, closed, stream, sent, producer } = await opened();
    claude.append(answer('fragment', 'PRIVATE').slice(0, -4));
    await stream.tick();
    renameSync(claude.path, claude.path + '.old');
    claude.append(user('u', 'go').slice(0, -5));
    await stream.tick();
    expect(sent).toHaveLength(2);
    writeFileSync(claude.path, user('u', 'go') + answer('a', 'result') + turnEnd('e'));
    await stream.tick();
    expect(closed).not.toHaveBeenCalled();
    expect(stream.producer).not.toBe(producer);
    expect(sent.slice(2).map(e => [e.cliSeq, e.payload.data.status ?? e.payload.data.delta ?? e.kind]))
      .toEqual([[1, 'capabilities'], [2, 'user_message'], [3, 'result'], [4, 'done']]);
    expect(JSON.stringify(sent)).not.toContain('PRIVATE');
  });

  it('recovers when the transcript disappears between discovery and the follower read', async () => {
    const { claude, lookup, stream, sent, closed, producer } = await opened();
    lookup.mockImplementationOnce(async pid => {
      const session = await findClaudeSession(pid, claude);
      renameSync(claude.path, claude.path + '.away');
      return session;
    });
    await stream.tick();
    expect(closed).not.toHaveBeenCalled();
    renameSync(claude.path + '.away', claude.path);
    claude.append(answer('a', 'back'), turnEnd('end'));
    await stream.tick();
    expect(sent.slice(2)).toMatchObject([
      { producer, cliSeq: 3, payload: { data: { delta: 'back' } } }, { producer, cliSeq: 4, kind: 'done' },
    ]);
  });

  it('discards queued text from the replaced file without replenishing the credit window', async () => {
    const { claude, stream, sent, watch, producer } = await opened(2);
    claude.append(answer('a', 'STALE'));
    await stream.tick();
    renameSync(claude.path, claude.path + '.old');
    claude.append(user('v', 'new'), answer('b', 'fresh'), turnEnd('end'));
    await stream.tick();
    expect(stream.producer).not.toBe(producer);
    expect(sent).toHaveLength(2);
    const bytes = sent.reduce((sum, entry) => sum + Buffer.byteLength(JSON.stringify(entry)), 0);
    stream.grant({ ...watch, s: 2, receivedThroughSeq: 2, receivedThroughBytes: bytes,
      sendLimitSeq: 10, sendLimitBytes: bytes + 131072 });
    await until(() => sent.at(-1)?.kind === 'done');
    expect(sent.slice(2).map(e => e.payload.data.status ?? e.payload.data.delta ?? e.kind))
      .toEqual(['capabilities', 'user_message', 'fresh', 'done']);
  });

  it('bounds read errors, resets after recovery and never retries a permission error', async () => {
    const { lookup, stream, sent, closed } = await opened();
    for (let i = 0; i < 2; i++) {
      lookup.mockRejectedValueOnce(Object.assign(new Error('busy'), { code: 'EIO' }));
      await stream.tick();
      lookup.mockResolvedValueOnce(null);
      await stream.tick();
      await stream.tick();
    }
    expect(closed).not.toHaveBeenCalled();
    lookup.mockRejectedValueOnce(Object.assign(new Error('forbidden'), { code: 'EACCES' }));
    await stream.tick();
    expect(closed).toHaveBeenCalledWith('access-refused');
    expect(sent).toHaveLength(2);
  });

  it.each([2, 8])('bounds consecutive misses and reports the gap only inside credit %i', async limit => {
    const { claude, closed, stream, sent, producer } = await opened(limit);
    renameSync(claude.path, claude.path + '.away');
    for (let i = 0; i < 3; i++) await stream.tick();
    expect(closed).not.toHaveBeenCalled();
    await stream.tick();
    expect(closed).toHaveBeenCalledWith('transcript-unavailable');
    if (limit === 8) expect(sent[2]).toMatchObject({ producer, cliSeq: 3,
      payload: { data: { status: 'gap', metadata: { reason: 'transcript-unavailable' } } } });
    renameSync(claude.path + '.away', claude.path);
    claude.append(answer('a', 'too late'));
    await stream.tick();
    expect(sent).toHaveLength(limit === 8 ? 3 : 2);
  });

  it('rechecks consent during recovery and closes before another lookup when withdrawn', async () => {
    const { allowed, lookup, stream, sent, closed } = await opened();
    lookup.mockResolvedValueOnce(null);
    await stream.tick();
    expect(closed).not.toHaveBeenCalled();
    allowed.mockReturnValue(false);
    await stream.tick();
    expect(closed).toHaveBeenCalledWith('access-refused');
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(sent).toHaveLength(2);
  });

  it('counts stalled polls of an unfinished line, keeping partial bytes off the wire', async () => {
    const { claude, stream, sent, closed } = await opened();
    claude.append(answer('a', 'PRIVATE').slice(0, -5));
    await stream.tick();
    for (let i = 0; i < 4; i++) await stream.tick();
    expect(closed).toHaveBeenCalledWith('transcript-unavailable');
    expect(JSON.stringify(sent)).not.toContain('PRIVATE');
  });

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

  it('refuses an ended session even while its files still exist', async () => {
    const { claude, closed, stream, sent } = await opened();
    claude.setSession({ status: 'ended' });
    claude.append(answer('a', 'PRIVATE'));
    await stream.tick();
    expect(closed).toHaveBeenCalledWith('session-ended');
    expect(sent).toHaveLength(2);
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

it.each([false, true])('keeps native picker rows out of snapshot and live turns (%s)', async live => {
  const native = {
    rowSource: 'local', entrypoint: 'cli', version: '2.1.358', promptId: 'fixture',
  };
  const rows = [
    user('picker', '<command-name>/effort</command-name>\n            <command-message>effort</command-message>\n            <command-args></command-args>', native),
    user('cancelled', '<local-command-stdout>Cancelled</local-command-stdout>', { ...native, parentUuid: 'picker' }),
  ];
  const claude = fakeClaude(live ? idle : [...idle, ...rows]);
  const reader = new Reader(start(claude), claude);
  reader.grant();
  await until(() => reader.text === 'onetwo');
  if (live) claude.append(...rows);
  claude.append(user('after-picker', 'continue'), answer('next', 'three'), turnEnd('last'));
  await until(() => reader.text === 'onetwothree');
  expect(reader.kinds.filter(kind => kind === 'user_message')).toHaveLength(3);
  expect(JSON.stringify(reader.events)).not.toContain('/effort');
});

it('answers repeated observer queries on an old host without asking for control or sending a key', async () => {
  const station = await opened();
  onTestFinished(() => station.stream.close());
  const observe = vi.fn(async () => 'no-guard' as const);
  const begin = vi.fn();
  Object.assign(station.channel, { claudeChange: { observe, begin, now: Date.now, busy: () => false } });
  const query = { v: 1, t: 'x-sx-claude', ch: station.channel.ch, sid: station.channel.sid, kind: 'query' } as const;
  await station.stream.claude({ ...query, s: 2 }, true);
  await station.stream.claude({ ...query, s: 3 }, true);
  expect(observe).toHaveBeenCalledTimes(2);
  expect(begin).not.toHaveBeenCalled();
  expect(station.sent.filter(frame => frame.t === 'x-sx-claude')).toEqual(
    Array(2).fill(expect.objectContaining({ kind: 'state', value: expect.objectContaining({
      availability: 'unavailable', reason: 'no-guard', revision: null, choices: [],
    }) })),
  );
});
