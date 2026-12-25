import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { expect, it, vi } from 'vitest';
import * as records from '../../../src/workstation/conversation/claude-record.js';
import { ClaudeTurns, type TurnEvent } from '../../../src/workstation/conversation/claude-turns.js';
import { History } from '../../../src/workstation/conversation/history.js';
import { readPage, SNAPSHOT_LIMITS, type PageLimits, type TranscriptPage } from '../../../src/workstation/conversation/snapshot.js';
import { identifyFile, MAX_LINE_BYTES, MAX_SCAN_BYTES, READ_WINDOW_BYTES } from '../../../src/workstation/conversation/transcript-file.js';
import { answer, SESSION, temporaryFolder, toolResult, toolUse, turnEnd, user } from './fixtures.js';
import { opened } from './poll.js';
import { until } from './reader.js';

const history = { turns: 20, events: 48, bytes: 48 * 1024, ms: 100 };

function results(uuid: string, ids: string[], padding = '') {
  const content = ids.map(id => ({ type: 'tool_result', tool_use_id: id, content: `result ${id}${padding}` }));
  return user(uuid, '', { message: { role: 'user', content } });
}

async function comparePages(rows: string[], initial: PageLimits = SNAPSHOT_LIMITS, older = history, now = () => 0) {
  const path = join(temporaryFolder(), 'history.jsonl');
  writeFileSync(path, rows.join(''));
  const file = (await identifyFile(path))!;
  const joined: TurnEvent[] = [];
  let before: number | undefined;
  let prefix: TranscriptPage['prefix'];
  do {
    const limits = before === undefined ? initial : older;
    const page = (await readPage(file, SESSION, limits, before, now, undefined, prefix))!;
    expect(page.events.filter(e => e.kind === 'status' && e.data.status === 'user_message').length)
      .toBeLessThanOrEqual(limits.turns);
    expect(page.events.length).toBeLessThanOrEqual(limits.events);
    expect(page.events.reduce((n, event) => n + Buffer.byteLength(JSON.stringify(event)), 0))
      .toBeLessThanOrEqual(limits.bytes!);
    if (page.before === before && isDeepStrictEqual(page.prefix, prefix)) throw new Error('Stuck cursor');
    joined.unshift(...page.events);
    ({ before, prefix } = page);
  } while (before);

  const turns = new ClaudeTurns(SESSION);
  let start = 0;
  const whole = rows.flatMap(text => {
    const bytes = Buffer.byteLength(text);
    const events = turns.read({ text, bytes, start, oversized: bytes > MAX_LINE_BYTES });
    start += bytes;
    return events;
  });
  const mismatch = whole.findIndex((event, i) => !isDeepStrictEqual(joined[i], event));
  if (mismatch >= 0) expect(joined[mismatch], `event ${mismatch}`).toStrictEqual(whole[mismatch]);
  expect(joined).toHaveLength(whole.length);
}

function conversation(seed: number) {
  const pick = (n: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return (seed >>> 8) % n;
  };
  const rows: string[] = [];
  for (let turn = 0; turn < 25; turn++) {
    rows.push(user(`u${turn}`, `question ${turn}`));
    const count = pick(8) === 0 ? 30 : pick(5);
    for (let step = 0; step < count; step++) {
      const id = `${turn}-${step}`;
      if (pick(4) === 0) {
        const ids = Array.from({ length: 2 + pick(4) }, (_, i) => `${id}-${i}`);
        ids.forEach((call, i) => rows.push(toolUse(`c${call}`, call, { command: call }, i === 1 ? 'Agent' : 'Bash')));
        rows.push(results(`r${id}`, ids.reverse()));
        continue;
      }
      const ask = pick(3) === 0;
      rows.push(answer(`a${id}`, `step ${id}`, null),
        toolUse(`c${id}`, id, ask ? { questions: [{ question: id }] } : { command: id }, ask ? 'AskUserQuestion' : 'Bash'),
        toolResult(`r${id}`, id, `result ${id}`, pick(5) === 0));
    }
    rows.push(answer(`b${turn}`, `answer ${turn} ` + 'x'.repeat(pick(4) ? pick(50) : 70_000)));
    if (pick(4)) rows.push(pick(3) ? turnEnd(`e${turn}`) : user(`i${turn}`, '[Request interrupted by user]'));
  }
  return rows;
}

it.each(Array.from({ length: 98 }, (_, i) => i + 1))('matches a single read of conversation %i', async seed => {
  await comparePages(conversation(seed));
});

it.each([1, 2, 3, 4])('keeps every event when a page holds %i, even inside a line', async events => {
  const limits = { ...history, turns: 1, events };
  await comparePages([
    user('u', 'go'), answer('a', 'first', null), answer('b', 'y'.repeat(7_000), null),
    toolUse('t', 'ask', { questions: [{ question: 'q'.repeat(18_000) }] }, 'AskUserQuestion'),
    toolResult('r', 'ask', 'yes'), answer('c', 'last'), user('v', 'next'), turnEnd('e'),
  ], limits, limits);
});

it('pairs only visible calls across pages and keeps the place of an oversized line', async () => {
  const limits = { ...history, events: 3 };
  await comparePages([
    user('u', 'go'), toolUse('t', 'visible', {}), toolResult('big', 'visible', 'x'.repeat(MAX_LINE_BYTES)),
    toolUse('h', 'hidden', {}, 'Agent'), toolResult('r', 'hidden', 'private'),
    toolResult('s', 'visible', 'verified'), answer('a', 'done'), turnEnd('e'),
  ], limits, limits);
});

// The scan floor is the newline just before `visible`. The oversized row starts a new turn.
function acrossScan(earlier: string[], visible: string[]) {
  const tail = [...visible, turnEnd('end')];
  const padding = MAX_SCAN_BYTES - Buffer.byteLength(tail.join('')) - 2;
  return [...earlier, ...tail, 'x'.repeat(padding) + '\n'];
}

it('revisits an unpaired result when the scan stops just short of its call', async () => {
  await comparePages(acrossScan([user('u', 'go'), toolUse('t', 'call', {})], [toolResult('r', 'call', 'success')]));
});

it('leaves a whole result row for the older page when only its last event fits', async () => {
  const path = join(temporaryFolder(), 'history.jsonl');
  const row = results('r', ['two', 'one']);
  const earlier = user('u', 'go') + toolUse('a', 'one', {}) + toolUse('b', 'two', {}) + row;
  writeFileSync(path, earlier + answer('a2', 'done') + turnEnd('e'));
  const page = (await readPage((await identifyFile(path))!, SESSION, { ...history, events: 3 }))!;
  expect(page.events.map(e => e.kind)).toEqual(['content_delta', 'done']);
  expect(page.before).toBe(Buffer.byteLength(earlier));
});

it.each([2, 3, 4, 5])('recovers a row of %i reordered results when the first scan misses a call', async count => {
  const ids = Array.from({ length: count - 1 }, (_, i) => `near${i}`);
  const calls = ids.map((id, i) => toolUse(`c${id}`, id, { command: id }, i === 2 ? 'Agent' : 'Bash'));
  const limits = { ...history, events: 3 };
  await comparePages(acrossScan([
    user('u', 'go'), toolUse('c', 'far', { command: 'x'.repeat(18_000) }),
  ], [...calls, results('r', [...ids.reverse(), 'far'])]), limits, limits);
});

it('withholds a text tail after a tool when the image marker starts outside the scan', async () => {
  const content = [{ type: 'tool_use', id: 'call', name: 'Bash', input: {} },
    { type: 'text', text: 'age/png;base64,PRIVATE' }];
  await comparePages(acrossScan([user('u', 'go'), answer('a', 'data:im', null)], [
    answer('b', '', null, { message: { role: 'assistant', content } }),
  ]), { ...history, events: 3 });
});

it('defers a large result row when ignored records use up the scan inside a turn', async () => {
  const tail = [toolUse('b', 'two', {}), toolUse('c', 'three', {}), results('r', ['three', 'two', 'one'])];
  const bytes = MAX_SCAN_BYTES - Buffer.byteLength(tail.join('')) - 1;
  const ignored = (size: number) => '{}'.padEnd(size - 1) + '\n';
  await comparePages([user('u', 'go'), toolUse('a', 'one', {}), ...tail,
    ignored(MAX_LINE_BYTES), ignored(bytes - MAX_LINE_BYTES)], { ...history, events: 1 });
});

it.each([[49, 0], [8, 7_000]])('pages one row of %i results with %i bytes of padding', async (count, size) => {
  const ids = Array.from({ length: count }, (_, i) => `call${i}`);
  await comparePages([user('u', 'go'), ...ids.map(id => toolUse(`c${id}`, id, {})),
    results('r', ids.reverse(), 'x'.repeat(size)), turnEnd('end')], history);
});

async function expireDuringScan(at: string, check: (now: () => number) => Promise<void>) {
  let ms = 0;
  const parse = records.parseRecord;
  const spy = vi.spyOn(records, 'parseRecord').mockImplementation((line, ...args) => {
    if (line.text === at) ms = 100;
    return parse(line, ...args);
  });
  try {
    await check(() => ms);
    expect(ms).toBe(100);
  } finally { spy.mockRestore(); }
}

it.for([19, 20])('opens at the live boundary or closes once after %i slow reads', async (slow, { onTestFinished }) => {
  const { stream, claude, sent, closed, older, pages } = await opened(8, null);
  const hidden = toolUse('h', 'hidden', {}, 'Agent');
  claude.append(user('u', 'go'), 'x'.repeat(MAX_SCAN_BYTES) + '\n', hidden,
    answer('large', 'x'.repeat(220_000) + 'data:im', null));
  let ms = 0;
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => ms += 100);
  onTestFinished(() => { clock.mockRestore(); stream.close(); });
  for (let i = 0; i < slow; i++) await stream.tick();
  expect(sent).toEqual([]);
  if (slow === 20) return expect(closed).toHaveBeenCalledExactlyOnceWith('transcript-unavailable');
  expect(closed).not.toHaveBeenCalled();
  await expireDuringScan(hidden, async now => {
    clock.mockImplementation(now);
    await stream.tick();
  });
  expect(sent).toMatchObject([{ payload: { data: { status: 'capabilities',
    metadata: { reason: 'partial-history', liveBoundary: 1 } } } }]);
  claude.append(toolResult('r', 'hidden', 'PRIVATE'), answer('b', 'age/png;base64,PRIVATE', null), answer('c', 'live'));
  await stream.tick();
  expect(sent.at(-1)?.payload.data.delta.trim()).toBe('live');
  older();
  await until(() => pages.at(-1)?.last);
  expect(pages.at(-1)?.event.data.delta).toMatch(/data:im$/);
  expect(JSON.stringify([sent, pages])).not.toContain('PRIVATE');
  expect(closed).not.toHaveBeenCalled();
});

it('keeps an open conversation while a line grows past 8 MiB', async () => {
  const { stream, claude, sent, closed } = await opened();
  const rows = answer('big', 'x'.repeat(MAX_SCAN_BYTES + READ_WINDOW_BYTES), null) + answer('next', 'live');
  for (let i = 0; i < rows.length; i += READ_WINDOW_BYTES) {
    claude.append(rows.slice(i, i + READ_WINDOW_BYTES));
    await stream.tick();
  }
  expect(closed).not.toHaveBeenCalled();
  expect(sent.at(-1)?.payload.data.delta.trim()).toBe('live');
  stream.close();
});

it.each([2, 3])('answers once after %i slow reads and preserves the split cursor', async slow => {
  const { stream, channel, producer, claude, lookup } = await opened();
  claude.append(answer('a', 'x'.repeat(56_000)));
  const session = (await lookup(claude.pid))!;
  const start = (await readPage(session.transcript!, SESSION, history, undefined, () => 0))!;
  const reader = new History(session, start, producer);
  const request = (before: string | null) => reader.request({ v: 1, t: 'x-sx-history', s: 2, ch: channel.ch,
    sid: channel.sid, producer, requestId: before ? 'retry' : 'first', before }, channel);
  const pages: Record<string, any>[] = [];
  const drain = () => reader.drain(channel, async () => true, async record => { pages.push(record); return true; });
  expect(request(null)).toBe(true);
  let ms = 0;
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => ms += 100);
  try {
    await drain();
    await drain();
    expect(pages).toEqual([]);
    if (slow === 3) await drain();
  } finally { clock.mockRestore(); }
  if (slow === 3) {
    expect(pages).toMatchObject([{ requestId: 'first', index: 0, last: true, partial: true, before: expect.any(String) }]);
    expect(pages[0]).not.toHaveProperty('event');
    await drain();
    expect(request(null)).toBe(false);
    expect(request(pages[0]!.before)).toBe(true);
  }
  await drain();
  await drain();
  expect(pages.filter(p => p.last)).toHaveLength(slow === 3 ? 2 : 1);
  expect(pages.filter(p => p.event).map(p => p.event.kind)).toEqual(['status', 'content_delta', 'content_delta']);
  expect(pages.at(-1)).toMatchObject({ requestId: slow === 3 ? 'retry' : 'first', last: true, before: null });
  stream.close();
});

it('never starts or resumes a split with incomplete context after a scan timeout', async () => {
  const path = join(temporaryFolder(), 'split.jsonl');
  const ids = Array.from({ length: 8 }, (_, i) => `call${i}`);
  const calls = ids.map(id => toolUse(`c${id}`, id, {}));
  const order = [...ids].reverse();
  writeFileSync(path, user('u', 'go') + calls.join('') + results('r', order, 'x'.repeat(7_000)));
  const file = (await identifyFile(path))!;
  await expireDuringScan(calls[1]!, async now => {
    expect(await readPage(file, SESSION, history, undefined, now)).toMatchObject({ events: [], partial: true, verified: true });
  });
  const page = (await readPage(file, SESSION, history, undefined, () => 0))!;
  expect(page.events).toHaveLength(6);
  await expireDuringScan(calls[1]!, async now => {
    expect(await readPage(file, SESSION, history, page.before, now, undefined, page.prefix))
      .toMatchObject({ events: [], partial: true, before: page.before, prefix: page.prefix });
  });
  const retry = (await readPage(file, SESSION, history, page.before, () => 0, undefined, page.prefix))!;
  expect([...retry.events, ...page.events].flatMap(e => e.kind === 'tool_call_result' ? [e.data.toolCallId] : []))
    .toEqual(order);
});

it.each(['visible', 'hidden'])('recovers results after a scan timeout with a %s next row', async kind => {
  const near = toolUse('n', 'near', {});
  const rows = [user('u', 'go'), toolUse('f', 'far', {}), near, results('r', ['near', 'far']),
    turnEnd('e'), kind === 'visible' ? answer('next', 'after') : toolUse('next', 'hidden', {}, 'Agent')];
  await expireDuringScan(near, now => comparePages(rows, { ...history, events: 4 }, history, now));
});

it('discards incomplete call context when the replay runs out of time', async () => {
  const path = join(temporaryFolder(), 'timeout.jsonl');
  const call = toolUse('t', 'id', {});
  writeFileSync(path, user('u', 'go') + call + toolUse('h', 'id', {}, 'Agent') +
    toolResult('r', 'id', 'private') + answer('a', 'last'));
  let ms = 0;
  const read = ClaudeTurns.prototype.readAsync;
  const spy = vi.spyOn(ClaudeTurns.prototype, 'readAsync').mockImplementation(function (this: ClaudeTurns, line) {
    if (line.text === call) ms = 100;
    return read.call(this, line);
  });
  try {
    const page = await readPage((await identifyFile(path))!, SESSION, { ...history, events: 2 }, undefined, () => ms);
    expect(ms).toBe(100);
    expect(page!.events.map(e => e.kind)).toEqual(['status', 'content_delta']);
  } finally { spy.mockRestore(); }
});
