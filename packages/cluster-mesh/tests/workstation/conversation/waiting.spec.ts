import { existsSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { CONVERSATION_POLL_MS } from '../../../src/workstation/conversation/index.js';
import { ConversationStream } from '../../../src/workstation/conversation/stream.js';
import * as transcript from '../../../src/workstation/conversation/transcript-file.js';
import { answer, sample, toolResult, toolUse, turnEnd, user } from './fixtures.js';
import { ask, waiting } from './poll.js';
import { host, piece } from './plugin-host.js';
import { examples, terminalHost } from './plugin-terminal.js';
import { until } from './reader.js';

const required = 'approval_required';
const resolved = 'approval_resolved';

function pairedHost(home: string) {
  // The plugin advances manually, so put filesystem renewal on the same
  // clock. Start ahead of real filesystem write times used at creation.
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 1000 });
  onTestFinished(() => { vi.useRealTimers(); });
  const h = host(-1, false, join(home, '.config'));
  vi.setSystemTime(h.now());
  return {
    ...h,
    async advance(ms: number) {
      vi.setSystemTime(h.now() + ms);
      await h.advance(ms);
    },
  };
}

it.each(['before list', 'during read'] as const)('admits permission details across a poll renewal (%s)', async hook => {
  const { claude, status, now, path, stream, kinds, last } = await waiting();
  const h = host(-1, false, join(claude.env.HOME, '.config'));
  let clock = Math.ceil(statSync(path('want')).mtimeMs) + 10;
  vi.useFakeTimers({ toFake: ['Date'], now: clock });
  now.mockImplementation(() => clock);
  h.setClock(() => clock);
  let entered = false;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  onTestFinished(() => {
    release();
    vi.useRealTimers();
  });
  if (hook === 'before list') {
    const list = h.engine.fs.list;
    h.engine.fs.list = async dir => {
      if (!entered) { entered = true; await gate; }
      return list(dir);
    };
  } else {
    const read = h.engine.fs.read;
    h.engine.fs.read = async file => {
      if (!entered && file === path('want')) { entered = true; await gate; }
      return read(file);
    };
  }
  status({ statusUpdatedAt: clock });
  h.permission({ tool_name: 'Bash', tool_input: { command: 'ls' } });
  h.state();
  await h.advance(0);
  expect(entered).toBe(true);
  vi.setSystemTime(clock += CONVERSATION_POLL_MS);
  await stream.tick();
  release();
  await h.advance(0);
  expect(existsSync(path('ask'))).toBe(true);
  await stream.tick();
  expect(kinds()).toContain(required);
  expect(last()).toMatchObject({ toolName: 'Bash', target: 'ls' });
});

it.each(['late open', 'reopen', 'text only', 'withdrawal'])('delivers the screened sentence once on %s during a wait', async mode => {
  const notices = mode !== 'text only';
  const { claude, stream, status, now, channel, watch, sent, kinds, path, poll, allowed, closed } = await waiting(8, notices);
  const h = pairedHost(claude.env.HOME);
  const sentence = 'I will <system-reminder>PRIVATE</system-reminder>check files.';
  const visible = notices ? ['I will check files.', required] : ['I will check files.'];
  status({ statusUpdatedAt: h.now() });
  await h.run([piece(sentence), { kind: 'tool', index: 1 }], undefined, 'end');
  h.permission();
  await h.advance(0);
  if (mode !== 'reopen') {
    stream.detach();
    await until(() => !existsSync(path('want')));
  }
  h.state();
  await h.advance(0);
  if (mode === 'reopen') {
    now.mockReturnValue(h.now());
    await poll();
    expect(kinds()).toEqual(visible);
    stream.detach();
    await until(() => readdirSync(h.dir).length === 0);
  }
  const cut = sent.length;
  const calls = h.calls.length;
  await h.advance(8000);
  expect(h.calls.slice(calls)).not.toContain('write');
  const current = new ConversationStream(stream.identity, channel.sid, stream.options);
  const received = () => sent.slice(cut + 2).map(e => e.payload.data.status ?? e.payload.data.delta ?? e.kind);
  try {
    expect(current.attach(channel, watch, false)).toBe(true);
    now.mockReturnValue(h.now());
    await current.tick();
    await h.advance(1000);
    now.mockReturnValue(h.now());
    await current.tick();
    await current.tick();
    expect(received()).toEqual(visible);
    expect(existsSync(path('ask'))).toBe(notices);
    if (mode === 'withdrawal') {
      allowed.mockReturnValue(false);
      await current.tick();
      expect(closed).toHaveBeenCalledExactlyOnceWith('access-refused');
      await until(() => readdirSync(h.dir).length === 0);
      const cut = h.calls.length;
      await h.advance(1000);
      expect(h.calls.slice(cut)).not.toContain('write');
      expect(received()).toEqual(visible);
      return;
    }
    h.state('busy');
    await h.advance(0);
    claude.setSession({ status: 'busy' });
    claude.append(answer('a', sentence, null), toolUse('t', 'call', ask.input), toolResult('r', 'call', 'ok'));
    await current.tick();
    expect(received()).toEqual([...visible, ...(notices ? [resolved] : []), 'tool_call_start', 'tool_call_result']);
    expect(JSON.stringify(sent)).not.toContain('PRIVATE');
  } finally { current.close(); }
});

it.each(['open', 'recent open', 'resume', 'recent resume', 'no plugin'])('shows just one first card on %s during a wait', async mode => {
  const { claude, stream, channel, watch, producer, now, poll, status, path, kinds, last } = await waiting();
  const h = pairedHost(claude.env.HOME);
  status({ statusUpdatedAt: h.now() });
  const resume = mode.endsWith('resume');
  if (resume) await poll(2); // Already looked twice before the cut, with no delivery.
  if (mode !== 'no plugin') {
    h.permission();
    await h.advance(0);
  }
  stream.detach();
  await until(() => !existsSync(path('want')));
  if (mode !== 'no plugin') {
    h.state();
    await h.advance(0);
  }
  if (!mode.startsWith('recent')) await h.advance(1000);
  expect(existsSync(path('ask'))).toBe(false);

  const current = resume ? stream : new ConversationStream(stream.identity, channel.sid, stream.options);
  try {
    expect(current.attach(channel, resume ? { ...watch, producer, afterCliSeq: 2 } : watch, resume)).toBe(true);
    const start = h.now();
    // At the one-second boundary the reader wins the race with the plugin's timer.
    for (let ms = 0; ms <= 1000; ms += CONVERSATION_POLL_MS) {
      now.mockReturnValue(start + ms);
      await current.tick();
      if (ms === 250) await current.tick(); // Extra work for credit must not consume the refresh interval.
      if (ms) await h.advance(CONVERSATION_POLL_MS);
    }
    expect(kinds()).not.toContain(required);
    expect(existsSync(path('ask'))).toBe(mode !== 'no plugin');
    now.mockReturnValue(start + 1250);
    await current.tick();
    expect(kinds().filter(kind => kind === required)).toHaveLength(1);
    expect(last()).toMatchObject(mode === 'no plugin'
      ? { toolName: 'unknown', target: 'terminal' } : { toolName: 'Bash', target: 'ls' });
  } finally { current.close(); }
});

it('shows the command first even when the first publication of a fresh wait fails', async () => {
  const { claude, status, now, poll, kinds, last } = await waiting();
  const h = pairedHost(claude.env.HOME);
  status({ statusUpdatedAt: h.now() });
  h.faults.add('write');
  h.permission();
  h.state();
  await h.advance(0);
  for (let ms = 0; ms < 1000; ms += CONVERSATION_POLL_MS) {
    now.mockReturnValue(h.now());
    await poll();
    await h.advance(CONVERSATION_POLL_MS);
  }
  expect(kinds()).toEqual([]);
  now.mockReturnValue(h.now());
  await poll();
  expect(kinds()).toEqual([required]);
  expect(last().target).toBe('ls');
});

it('allows one refresh plus a poll for missing details on both fresh and older waits', async () => {
  const { at, now, status, poll, kinds, last } = await waiting();
  now.mockReturnValue(at + 500);
  await poll(3);
  expect(kinds()).toEqual([]);
  now.mockReturnValue(at + 1750);
  await poll();
  expect(kinds()).toEqual([required]);
  status({ statusUpdatedAt: at + 2000 });
  for (const ms of [2501, 2751, 3001, 3251, 3501]) {
    now.mockReturnValue(at + ms);
    await poll();
  }
  expect(kinds()).toEqual([required, resolved]);
  now.mockReturnValue(at + 3751);
  await poll();
  expect(kinds()).toEqual([required, resolved, required]);
  expect(last().toolName).toBe('unknown');
});

it('requests live text alone when notices are disabled, without even staging the arguments', async () => {
  const { claude, poll, path, kinds } = await waiting(8, false);
  const h = pairedHost(claude.env.HOME);
  await h.run([piece('Check files'), { kind: 'tool', index: 1 }], undefined, 'end');
  await h.advance(0);
  const before = h.calls.length;
  h.permission({ tool_input: { command: 'PRIVATE' } });
  h.state();
  await h.advance(0);
  await h.advance(1000);
  expect(h.calls.slice(before)).not.toContain('write');
  expect(existsSync(path('ask'))).toBe(false);
  await poll(3);
  expect(kinds()).toEqual(['Check files']);
});

it('carries the plugin files through the real reader and the journal while the terminal decides', async () => {
  const { claude, poll, status, now, kinds, last, path } = await waiting();
  const h = pairedHost(claude.env.HOME);
  now.mockReturnValue(h.now());
  status({ statusUpdatedAt: h.now() });
  await h.run([piece('Check files'), { kind: 'tool', index: 1 }], undefined, 'end');
  h.permission();
  h.state();
  await h.advance(0);
  await poll();
  expect(kinds()).toEqual(['Check files', required]);
  expect(last()).toMatchObject({ toolName: 'Bash', target: 'ls' });
  h.state('busy');
  claude.setSession({ status: 'busy' });
  await h.advance(0);
  await poll();
  expect(existsSync(path('ask'))).toBe(false);
  expect(kinds().at(-1)).toBe(resolved);
});

it.each(['before', 'after'])('shows the question without a transcript call if the child fails %s the offer', async failure => {
  const { claude, poll, status, at, now, kinds, last, path } = await waiting();
  vi.useFakeTimers({ toFake: ['Date'], now: at + 1000 });
  onTestFinished(() => vi.useRealTimers());
  const { h, ask: dispatch } = await terminalHost('question', 'off', {}, claude);
  now.mockReturnValue(h.now());
  status({ statusUpdatedAt: h.now(), waitingFor: 'input needed' });
  if (failure === 'before') h.faults.add('spawn');
  dispatch();
  const result = h.reply();
  h.state();
  let offer;
  if (failure === 'after') {
    await until(() => existsSync(path('ask')));
    offer = h.read('ask');
    await poll();
    expect(kinds()).toEqual([required]);
    expect(last().requestId).toBe(offer.asks[0].id);
    expect(last().requestId).toBeTruthy();
    h.children[0]!.exit(1);
  }
  await h.advance(0);
  expect(await result).toEqual({});
  await poll();
  expect(kinds()).toEqual(offer ? [required, resolved, required] : [required]);
  const { tool, input: { questions: [question] } } = examples.cards.question.ask.asks[0];
  expect(last()).toMatchObject({ toolName: tool, detail: question.question,
    target: question.options.map(({ label }: { label: string }) => label).join(', ') });
  expect(last()).not.toHaveProperty('requestId');
  if (offer) {
    writeFileSync(path('ask'), JSON.stringify(offer));
    await poll();
    expect(last()).toMatchObject({ toolName: 'unknown' });
    expect(last()).not.toHaveProperty('requestId');
  }
});

it.each(['wait start', 'prompt', 'arguments', 'command'])('keeps a missing ID ambiguous when it also changes the %s', async change => {
  const { at, now, poll, put, last } = await waiting();
  const card = change === 'command' ? 'bash' : 'question';
  const { id, ...notice } = examples.cards[card].ask.asks[0];
  put({}, { ...notice, id });
  await poll();
  expect(last().requestId).toBe(id);
  if (change === 'prompt') notice.prompt = 'other-prompt';
  if (change === 'arguments') notice.input = examples.cards.twoQuestions.ask.asks[0].input;
  now.mockReturnValue(at + 1);
  put({ at: at + 1, since: change === 'wait start' ? at + 1 : at }, notice);
  await poll();
  expect(last().toolName).toBe('unknown');
  expect(last()).not.toHaveProperty('requestId');
});

it('does not adopt a previous wait’s late file when the first reading had no content', async () => {
  const { at, put, status, poll, now, kinds, last } = await waiting();
  await poll();
  now.mockReturnValue(at + 250);
  status({ statusUpdatedAt: at + 250 });
  put({ since: at + 10, at: at + 20 });
  await poll(3);
  expect(kinds()).toEqual([required]);
  expect(last().toolName).toBe('unknown');
});

it('never adopts a previous request as a clock 600 ms ahead comes back into range', async () => {
  const { at, put, status, poll, now, kinds, last, sent } = await waiting();
  // The first wait fits between polls. Its delayed cleanup overlaps the next wait.
  put({ since: at + 600, at: at + 610 }, { input: { command: 'PRIVATE' } });
  status({ statusUpdatedAt: at + 200 });
  for (const ms of [250, 500, 750, 1000]) {
    now.mockReturnValue(at + ms);
    await poll();
  }
  expect(kinds()).toEqual([required]);
  expect(last().toolName).toBe('unknown');
  expect(JSON.stringify(sent)).not.toContain('PRIVATE');

  // A different wait may match at the inclusive one-second boundary.
  status({ statusUpdatedAt: at + 2000 });
  now.mockReturnValue(at + 2250);
  put({ since: at + 1000, at: at + 2000 });
  await poll();
  expect(last().toolName).toBe('Bash');
});

it('withholds an unobserved earlier wait when the plugin clock is 600 ms behind', async () => {
  const { at, put, poll, last, sent } = await waiting();
  put({ since: at - 800, at: at - 600 }, { input: { command: 'PRIVATE' } });
  await poll(3);
  expect(last().toolName).toBe('unknown');
  expect(JSON.stringify(sent)).not.toContain('PRIVATE');
});

it('does not promote a lone main request after observing an agent during that wait', async () => {
  const { put, poll, kinds, last } = await waiting();
  put({}, { agent: 'sub' });
  await poll();
  put();
  await poll(3);
  expect(kinds()).toEqual([required]);
  expect(last().toolName).toBe('unknown');
});

it('matches the prompt once the file catches up with a new wait', async () => {
  const { put, poll, claude, kinds, last } = await waiting();
  put({}, { prompt: 'prompt-2' });
  claude.append(user('v', 'next', { promptId: 'prompt-2' }));
  await poll(3);
  expect(kinds()).toEqual(['done', 'user_message', required]);
  expect(last().toolName).toBe('Bash');
});

it.each(['busy', 'unreadable', 'exit', 'withdrawal', 'changed'])('retires the request immediately on %s', async why => {
  const { poll, put, claude, closed, allowed, lookup, last, kinds, dir, sent } = await waiting();
  put();
  await poll();
  expect(kinds()).toEqual([required]);
  const displayId = last().displayId;
  if (why === 'unreadable') lookup.mockResolvedValueOnce(null);
  if (why === 'busy') claude.setSession({ status: 'busy' });
  if (why === 'exit') claude.setSession({ status: 'exited' });
  if (why === 'changed') claude.setSession({ sessionId: 'another-session' });
  if (why === 'withdrawal') allowed.mockReturnValue(false);
  await poll();
  if (why === 'unreadable' || why === 'busy') {
    expect(kinds()).toEqual([required, resolved]);
    expect(last()).toEqual({ displayId, outcome: 'cancelled' });
    expect(closed).not.toHaveBeenCalled();
  } else {
    expect(sent).toHaveLength(3);
    expect(closed).toHaveBeenCalledExactlyOnceWith(
      why === 'exit' ? 'session-ended' : why === 'changed' ? 'identity-changed' : 'access-refused');
    await until(() => readdirSync(dir).length === 0);
  }
});

it('publishes consecutive waits together but never borrows a recent file from the previous one', async () => {
  const { at, now, put, status, last, poll, kinds, sent } = await waiting();
  put();
  await poll();
  const first = last().displayId;
  now.mockReturnValue(at + 200);
  status({ statusUpdatedAt: at + 200 });
  put({ since: at + 200, at: at + 200 }, { input: { command: 'second' } });
  await poll();
  expect(kinds()).toEqual([required, resolved, required]);
  expect(sent[3]!.payload.data.metadata.displayId).toBe(first);
  expect(last().target).toBe('second');
  now.mockReturnValue(at + 300);
  status({ statusUpdatedAt: at + 300 });
  await poll(3);
  expect(kinds()).toEqual([required, resolved, required, resolved, required]);
  expect(last().toolName).toBe('unknown');
});

it('keeps a fresh request when the poll read the previous wait before its publication', async () => {
  const { at, now, put, status, last, poll, kinds, lookup, claude } = await waiting();
  await poll(); // The previous wait has no details.
  const previous = await lookup(claude.pid);
  expect(previous?.statusUpdatedAt).toBe(at);

  const next = at + 50;
  status({ statusUpdatedAt: next });
  put({ since: next, at: next }, { input: { command: 'fresh request' } });
  now.mockReturnValue(next);
  lookup.mockResolvedValueOnce(previous); // Only the poll's first row read was before the transition.
  await poll();
  await poll();
  expect(kinds()).toEqual([required]);
  expect(last()).toMatchObject({ toolName: 'Bash', target: 'fresh request' });
});

it('keeps a fresh request when the send handoff reads across a wait transition', async () => {
  const { at, now, put, status, last, poll, kinds, lookup, claude } = await waiting();
  const previous = await lookup(claude.pid);
  put();
  const next = at + 50;
  lookup.mockResolvedValueOnce(previous).mockImplementationOnce(async () => {
    status({ statusUpdatedAt: next });
    put({ since: next, at: next }, { input: { command: 'handoff request' } });
    now.mockReturnValue(next);
    return previous;
  });
  await poll();
  expect(kinds()).toEqual([]);
  await poll();
  expect(kinds()).toEqual([required]);
  expect(last()).toMatchObject({ toolName: 'Bash', target: 'handoff request' });
});

it('skips row confirmation for an ask outside the start skew window', async () => {
  const { at, now, put, poll, kinds, lookup } = await waiting();
  const next = at + 1001;
  put({ since: next, at: next });
  now.mockReturnValue(next);
  lookup.mockClear();
  await poll();
  expect(lookup).toHaveBeenCalledTimes(1);
  expect(kinds()).toEqual([]);
});

it('keeps the same card across a rename during the read, only until the last confirmed refresh expires', async () => {
  const { at, now, put, path, last, poll, kinds } = await waiting();
  put();
  await poll();
  const id = last().displayId;
  now.mockReturnValue(at + 1000);
  const read = transcript.readRange;
  const refresh = vi.spyOn(transcript, 'readRange').mockImplementation(async (...args) => {
    const bytes = await read(...args);
    if (bytes.includes('"asks":')) {
      writeFileSync(path('part'), JSON.stringify({ ...JSON.parse(bytes.toString()), at: at + 1000 }), { mode: 0o600 });
      renameSync(path('part'), path('ask'));
    }
    return bytes;
  });
  try { await poll(); } finally { refresh.mockRestore(); }
  expect(kinds()).toEqual([required]);
  await poll(); // This time the refresh can be verified.
  now.mockReturnValue(at + 3999);
  await poll();
  expect(kinds()).toEqual([required]);
  expect(last().displayId).toBe(id);
  renameSync(path('ask'), path('old'));
  now.mockReturnValue(at + 4000);
  await poll();
  expect(kinds()).toEqual([required, resolved, required]);
  expect(last().toolName).toBe('unknown');
});

it('tolerates only one missing reading and only for the same wait', async () => {
  const { at, put, path, status, last, poll, kinds } = await waiting();
  put();
  await poll();
  renameSync(path('ask'), path('old'));
  await poll();
  expect(kinds()).toEqual([required]);
  await poll();
  expect(kinds()).toEqual([required, resolved, required]);
  expect(last().toolName).toBe('unknown');
  put();
  await poll();
  expect(last().toolName).toBe('Bash');
  renameSync(path('ask'), path('old'));
  status({ statusUpdatedAt: at + 1 });
  await poll();
  expect(kinds().at(-1)).toBe(resolved);
});

it.each(['second', 'subagent', 'different', 'expired'])('withdraws the content at once on %s', async why => {
  const { at, now, put, last, poll, kinds } = await waiting();
  put();
  await poll();
  expect(kinds()).toEqual([required]);
  const first = last().displayId;
  if (why === 'second') put({ asks: [ask, ask] });
  if (why === 'subagent') put({ asks: [ask, { ...ask, agent: 'child' }] });
  if (why === 'different') put({}, { input: { command: 'other' } });
  if (why === 'expired') now.mockReturnValue(at + 3000);
  await poll();
  expect(kinds()[1]).toBe(resolved);
  await poll(2);
  expect(last()).toMatchObject({ toolName: 'unknown', target: 'terminal' });
  expect(last().displayId).not.toBe(first);
  if (['second', 'subagent', 'different'].includes(why)) {
    put(); // even a racing old rename cannot restore certainty
    await poll();
    expect(kinds()).toEqual([required, resolved, required]);
  }
});

it('upgrades a late observation and keeps one card and its original expiry through refreshes', async () => {
  const { at, now, put, last, poll, kinds } = await waiting();
  await poll(3);
  expect(kinds()).toEqual([]);
  now.mockReturnValue(at + 1250);
  await poll();
  expect(kinds()).toEqual([required]);
  expect(last().toolName).toBe('unknown');
  now.mockReturnValue(at + 600_000);
  put({ at: at + 600_000 });
  await poll();
  expect(kinds()).toEqual([required, resolved, required]);
  expect(last().target).toBe('ls -l');
  for (const delta of [601_000, 602_000, 800_000]) {
    now.mockReturnValue(at + delta);
    put({ at: at + delta });
    await poll();
  }
  expect(kinds()).toEqual([required, resolved, required]);
});

it('releases a complete live sentence first, then lets the file confirm it and carry the result', async () => {
  const { put, path, claude, poll, kinds, sent } = await waiting();
  const sentence = 'Let me check';
  writeFileSync(path('live'), JSON.stringify(sample('Let me ch', {}, claude)), { mode: 0o600 });
  await poll();
  put();
  writeFileSync(path('live'), JSON.stringify(sample(sentence, { end: true }, claude)));
  await poll();
  expect(kinds()).toEqual(['Let me ', 'check', required]);
  claude.setSession({ status: 'busy' });
  claude.append(answer('a', sentence, null), toolUse('t', 'call', ask.input), toolResult('r', 'call', 'ok'), turnEnd('e'));
  await poll();
  expect(kinds()).toEqual(['Let me ', 'check', required, resolved, 'tool_call_start', 'tool_call_result']);
  expect(sent.slice(1).map(e => e.payload.sequence)).toEqual([1, 2, 3, 4, 5, 6, 7]);
});

it.each(['end', 'question'])('resolves before a turn %s and repeats a continuing wait in its own turn', async why => {
  const { poll, put, kinds, sent, claude, watch, stream } = await waiting();
  put();
  await poll();
  claude.append(why === 'end' ? turnEnd('e') : user('v', 'again', { promptId: 'other' }));
  await poll();
  const middle = why === 'end' ? [] : ['user_message'];
  expect(kinds()).toEqual([required, resolved, 'done', ...middle, 'started', required]);
  const own = sent.at(-1)!.payload;
  expect(own.turnId).not.toBe('u');
  expect(own.turnId).not.toBe('v');
  expect(own.data.metadata.displayId).not.toBe(sent[2]!.payload.data.metadata.displayId);
  claude.setSession({});
  const bytes = sent.reduce((sum, record) => sum + Buffer.byteLength(JSON.stringify(record)), 0);
  stream.grant({ ...watch, s: 2, receivedThroughSeq: sent.length, receivedThroughBytes: bytes,
    sendLimitSeq: sent.length + 8, sendLimitBytes: bytes + 131072 });
  await poll();
  expect(kinds().slice(-4)).toEqual(['started', required, resolved, 'done']);
  expect(sent.slice(-4).map(e => [e.payload.turnId, e.payload.sequence])).toEqual(
    [1, 2, 3, 4].map(seq => [own.turnId, seq]));
});

it('opens its own turn for a wait with no turn, then refuses a parked replay', async () => {
  const { claude, stream, put, poll, kinds, channel, watch, producer, path } = await waiting();
  claude.append(turnEnd('end'));
  put();
  await poll();
  expect(kinds()).toEqual(['done', 'started', required]);
  stream.detach();
  await until(() => !existsSync(path('want')));
  expect(stream.attach(channel, { ...watch, producer, afterCliSeq: 3 }, true)).toBe(false);
  expect(stream.producer).not.toBe(producer);
});

it.each([true, false])('rereads turns before the current wait when reconnecting, still waiting = %s', async still => {
  const { stream, claude, sent, put, poll, watch, channel, producer, kinds, last, path } = await waiting();
  put();
  await poll();
  expect(kinds()).toEqual([required]);
  const old = last().displayId;
  stream.detach();
  await until(() => !existsSync(path('want')));
  if (!still) claude.setSession({});
  claude.append(answer('a', 'during cut', null));
  const resume = { ...watch, producer, afterCliSeq: 2 };
  expect(stream.attach(channel, resume, true)).toBe(false);
  const current = new ConversationStream(stream.identity, channel.sid, stream.options);
  try {
    expect(current.attach(channel, resume, false)).toBe(true);
    await current.tick();
    expect(sent.slice(3).map(e => e.payload.data.status ?? e.payload.data.delta))
      .toEqual(['capabilities', 'user_message', 'during cut']);
    expect(sent[3]).toMatchObject({ producer: current.producer, cliSeq: 1 });
    put();
    for (let i = 0; i < 3; i++) await current.tick();
    if (still) {
      expect(kinds().at(-1)).toBe(required);
      expect(last().displayId).not.toBe(old);
    } else expect(kinds().at(-1)).toBe('during cut');
  } finally { current.close(); }
});
