import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { expect, it, vi } from 'vitest';
import { ClaudeTurns, type TurnEvent } from '../../../src/workstation/conversation/claude-turns.js';
import { readPage, SNAPSHOT_LIMITS, type PageLimits } from '../../../src/workstation/conversation/snapshot.js';
import { identifyFile, MAX_LINE_BYTES, MAX_SCAN_BYTES } from '../../../src/workstation/conversation/transcript-file.js';
import { answer, SESSION, temporaryFolder, toolResult, toolUse, turnEnd, user } from './fixtures.js';

const history = { turns: 20, events: 48, bytes: 48 * 1024, ms: 100 };

async function comparePages(rows: string[], initial: PageLimits = SNAPSHOT_LIMITS, older = history) {
  const path = join(temporaryFolder(), 'history.jsonl');
  writeFileSync(path, rows.join(''));
  const file = (await identifyFile(path))!;
  const turns = new ClaudeTurns(SESSION);
  let start = 0;
  const whole = rows.flatMap(text => {
    const bytes = Buffer.byteLength(text);
    const events = turns.read({ text, bytes, start, oversized: bytes > MAX_LINE_BYTES });
    start += bytes;
    return events;
  });

  const joined: TurnEvent[] = [];
  let before: number | undefined;
  let prefix: number | undefined;
  do {
    const limits = before === undefined ? initial : older;
    // Keep the comparison independent of scheduling. The deadline has its own test below.
    const page = (await readPage(file, SESSION, limits, before, () => 0, undefined, prefix))!;
    expect(page.events.filter(e => e.kind === 'status' && e.data.status === 'user_message').length)
      .toBeLessThanOrEqual(limits.turns);
    expect(page.events.length).toBeLessThanOrEqual(limits.events);
    expect(page.events.reduce((n, event) => n + Buffer.byteLength(JSON.stringify(event)), 0))
      .toBeLessThanOrEqual(limits.bytes!);
    if (before !== undefined && page.before === before && page.prefix === prefix) throw new Error('Stuck cursor');
    joined.unshift(...page.events);
    ({ before, prefix } = page);
  } while (before);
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

it('revisits an unpaired result when the scan stops just short of its call', async () => {
  const result = toolResult('r', 'call', 'success');
  const end = turnEnd('e');
  // The scan starts on the newline after the call. The oversized row belongs to the next turn.
  const oversized = 'x'.repeat(MAX_SCAN_BYTES - Buffer.byteLength(result + end) - 2) + '\n';
  await comparePages([user('u', 'go'), toolUse('t', 'call', {}), result, end, oversized]);
});

it('discards incomplete call context when the replay runs out of time', async () => {
  const path = join(temporaryFolder(), 'timeout.jsonl');
  const call = toolUse('t', 'id', {});
  writeFileSync(path, user('u', 'go') + call + toolUse('h', 'id', {}, 'Agent') +
    toolResult('r', 'id', 'private') + answer('a', 'last'));
  let ms = 0;
  const read = ClaudeTurns.prototype.read;
  const spy = vi.spyOn(ClaudeTurns.prototype, 'read').mockImplementation(function (this: ClaudeTurns, line) {
    if (line.text === call) ms = 100;
    return read.call(this, line);
  });
  try {
    const page = await readPage((await identifyFile(path))!, SESSION, { ...history, events: 2 }, undefined, () => ms);
    expect(ms).toBe(100);
    expect(page!.events.map(e => e.kind)).toEqual(['status', 'content_delta']);
  } finally { spy.mockRestore(); }
});
