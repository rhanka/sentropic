import { appendFileSync, renameSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { type TurnEvent } from '../../../src/workstation/conversation/claude-turns.js';
import { Follower } from '../../../src/workstation/conversation/follower.js';
import { readPage } from '../../../src/workstation/conversation/snapshot.js';
import {
  identifyFile, MAX_LINE_BYTES, readBack, READ_WINDOW_BYTES, withFile, type TranscriptLine,
} from '../../../src/workstation/conversation/transcript-file.js';
import { answer, SESSION, temporaryFolder, toolResult, toolUse, turnEnd, user } from './fixtures.js';

const text = (events: readonly TurnEvent[]) =>
  events.map(event => event.kind === 'content_delta' ? event.data.delta : '').join('');
const kinds = (events: readonly TurnEvent[]) =>
  events.map(event => event.kind === 'status' ? event.data.status : event.kind);

async function file(content: string) {
  const path = join(temporaryFolder(), 'a.jsonl');
  writeFileSync(path, content);
  return (await identifyFile(path))!;
}

async function backwards(content: string, scan?: number) {
  const lines: TranscriptLine[] = [];
  const result = await withFile(await file(content), (handle, size) =>
    readBack(handle, size, line => { lines.push(line); return true; }, scan));
  return { lines, before: result!.before };
}

describe('bounded transcript reads', () => {
  it('checks the birth time on the opened descriptor even when path, device and inode match', async () => {
    const source = await file('synthetic\n');
    const earlier = { ...source, birthtimeNs: String(BigInt(source.birthtimeNs!) - 1n) };
    let read = false;
    expect(await withFile(earlier, async () => { read = true; })).toBeNull();
    expect(read).toBe(false);
  });

  it('gives every line once, newest first, whatever its place in the read windows', async () => {
    const rows = [10, READ_WINDOW_BYTES - 1, READ_WINDOW_BYTES, READ_WINDOW_BYTES + 1, 1, 3 * READ_WINDOW_BYTES, 5]
      .map((size, index) => String(index).repeat(size) + '\n');
    const { lines, before } = await backwards(rows.join(''));
    expect(lines.map(line => line.text)).toEqual([...rows].reverse());
    expect(before).toBe(0);
    expect(lines.every(line => line.end - line.start === line.bytes && !line.oversized)).toBe(true);
  });

  it('keeps the place of a line above the limit without loading it, and goes on', async () => {
    const large = 'x'.repeat(MAX_LINE_BYTES + 1) + '\n';
    const { lines } = await backwards(`first\n${large}last\n`);
    expect(lines.map(line => [line.oversized, line.bytes])).toEqual([[false, 5], [true, large.length], [false, 6]]);
    expect(lines[1]!.text.length).toBe(4096);
  });

  it('stops at its scan budget and says where an older read resumes', async () => {
    const content = 'a'.repeat(99) + '\n' + 'b'.repeat(99) + '\n';
    const { lines, before } = await backwards(content, 150);
    expect([lines.length, before]).toEqual([1, 100]);
    expect((await backwards(content, 50)).before).toBe(150);
  });

  it('follows new lines, waits for the end of a partial one, and reports a replaced or cut file', async () => {
    const source = await file('old\n');
    const follower = new Follower(source, 4);
    appendFileSync(source.path, 'one\ntw');
    expect(await follower.poll()).toMatchObject({ state: 'ok', lines: [{ text: 'one\n', start: 4, end: 8 }] });
    appendFileSync(source.path, 'o\n' + 'y'.repeat(MAX_LINE_BYTES + 10) + '\nend\n');
    const lines: TranscriptLine[] = [];
    for (let turn = 0; turn < 3; turn += 1) {
      const result = await follower.poll();
      if (result.state === 'ok') lines.push(...result.lines);
    }
    expect(lines.map(line => [line.text.slice(0, 4), line.oversized])).toEqual([['two\n', false], ['yyyy', true], ['end\n', false]]);
    truncateSync(source.path, 3);
    expect(await follower.poll()).toEqual({ state: 'cut' });
    writeFileSync(source.path + '.new', 'other\n');
    renameSync(source.path + '.new', source.path);
    expect(await follower.poll()).toEqual({ state: 'lost' });
  });

  it('refuses a link in place of the file', async () => {
    const source = await file('a\n');
    symlinkSync(source.path, source.path + '.link');
    await expect(identifyFile(source.path + '.link')).rejects.toMatchObject({ reason: 'access-refused' });
  });
});

describe('last complete turns', () => {
  const turn = (index: number) => [user(`u${index}`, `question ${index}`), answer(`a${index}`, `answer ${index}`), turnEnd(`e${index}`)];

  it('gives the last turns of an idle session, in order, with their own identifiers', async () => {
    const page = await readPage(await file([0, 1, 2, 3, 4].flatMap(turn).join('')), SESSION, { turns: 3, events: 48, ms: 100 });
    expect(page!.partial).toBe(false);
    expect(page!.events.map(event => event.turnId)).toEqual(['u2', 'u3', 'u4'].flatMap(id => [id, id, id]));
    expect(kinds(page!.events).slice(-3)).toEqual(['user_message', 'content_delta', 'done']);
    expect(text(page!.events)).toBe('answer 2answer 3answer 4');
    expect(page!.before).toBeGreaterThan(0);
  });

  it('says that it starts inside a turn when the turn is longer than the page', async () => {
    const tools = Array.from({ length: 500 }, (_, index) => toolUse(`t${index}`, `toolu_${index}`, { index }));
    const page = await readPage(await file([user('u', 'go'), ...tools, answer('a', 'finished')].join('')), SESSION);
    expect(page!.partial).toBe(true);
    expect(text(page!.events)).toBe('finished');
    expect(page!.turns.endingSoon).toBe(true);
  });

  it('includes one record larger than the read window, and marks the cut result', async () => {
    const output = 'z'.repeat(2 * READ_WINDOW_BYTES);
    const page = await readPage(await file([user('u', 'go'), toolUse('t', 'toolu_1', {}),
      toolResult('r', 'toolu_1', output), answer('a', 'done')].join('')), SESSION);
    const result = page!.events.find(event => event.kind === 'tool_call_result')!;
    expect(result.data).toMatchObject({ toolCallId: 'toolu_1', truncated: true, originalBytes: output.length });
    expect(page!.partial).toBe(false);
  });

  it('marks an oversized fragment without trusting its tool ID or consuming the real result', async () => {
    const output = 'z'.repeat(MAX_LINE_BYTES + 1);
    const fragment = toolResult('r', 'toolu_1', output);
    const page = await readPage(await file([user('u', 'go'), toolUse('t', 'toolu_1', {}),
      fragment, toolResult('real', 'toolu_1', 'verified'), answer('a', 'done')].join('')), SESSION);
    expect(page!.events[2]).toEqual({ turnId: 'u', kind: 'content_delta',
      data: { delta: '[hidden: message too large]' } });
    expect(page!.events.filter(event => event.kind === 'tool_call_result').map(event => event.data))
      .toEqual([{ toolCallId: 'toolu_1', output: 'verified', isError: false }]);
    expect(text(page!.events)).toBe('[hidden: message too large]done');
    const single = await readPage(await file('{}\n' + fragment), SESSION);
    expect(single!.events[0]?.turnId).not.toContain('at:');
  });
});
