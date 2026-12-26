import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ClaudeTurns, type TurnEvent } from '../../../src/workstation/conversation/claude-turns.js';
import { answer, sample, SESSION, thinking, toolResult, toolUse, turnEnd, user } from './fixtures.js';
import { answers } from './lab-answers.js';

const prompt = user('u', 'go', { promptId: 'prompt-1' });
const text = (events: TurnEvent[]) => events.map(e => e.kind === 'content_delta' ? e.data.delta : '').join('');
const gap = [{ turnId: 'view:display-gap', kind: 'status',
  data: { status: 'gap', metadata: { reason: 'display-conflict', liveBoundary: 0 } } }];

function open(first = prompt) {
  const turns = new ClaudeTurns(SESSION);
  const read = (line: string) => turns.read({ text: line, oversized: false, bytes: Buffer.byteLength(line), start: 0 });
  if (first) read(first);
  return { read, peek: (value: string, more = {}) => turns.preview(sample(value, more)) };
}

describe('live prefixes of Claude blocks', () => {
  it('keeps both previews when Claude 2.1.358 repeats the stop reason on its thinking row', () => {
    const rows = readFileSync(new URL('./thinking-row.jsonl', import.meta.url), 'utf8').trimEnd().split('\n');
    const first: string = JSON.parse(rows[2]!).message.content[0].text;
    const last: string = JSON.parse(rows[5]!).message.content[0].text;
    const { read, peek } = open(rows[0]!);
    const prompt = 'prompt-2';
    const a = peek(first.slice(0, 200), { prompt, block: 1 });
    const b = peek(first.slice(0, 400), { prompt, block: 1 });
    const middle = rows.slice(1, 5).flatMap(read);
    const c = peek(last.slice(0, 120), { prompt, step: 1 });
    const events = [...a, ...b, ...middle, ...c, ...rows.slice(5).flatMap(read)];
    expect(events).not.toContainEqual(gap[0]);
    for (const preview of [a, b, c]) expect(text(preview)).not.toBe('');
    expect(text(events)).toBe(first + last);
  });

  it('waits through thinking with end_turn but withdraws a preview still unconfirmed at turn end', () => {
    const { read, peek } = open();
    expect(text(peek('live ', { block: 1 }))).toBe('live ');
    const row = JSON.parse(thinking('t', 'PRIVATE'));
    row.message.stop_reason = 'end_turn';
    expect(read(JSON.stringify(row))).toEqual([]);
    expect(read(turnEnd('e'))).toEqual(gap);
  });

  it('releases the last word of a screened complete block once, even beyond one wire record', () => {
    const { peek, read } = open();
    const whole = 'Please <system-reminder>PRIVATE</system-reminder>' + '🌻'.repeat(2000);
    let sent = text(peek('Please '));
    for (let i = 0; i < 2; i++) sent += text(peek(whole, { end: true }));
    expect(sent).toBe('Please ' + '🌻'.repeat(2000));
    expect(peek(whole, { end: true })).toEqual([]);
    expect(read(answer('a', whole, null))).toEqual([]);
    expect(open().peek('data:image/png,PRIVATE', { end: true })).toEqual([]);
  });

  it.each(answers.map((value, i) => ({ i, value })))('reconciles lab answer $i at every cut', ({ value }) => {
    const final = answer('a', value);
    const expected = text(open().read(final));
    const growing = open();
    let sent = '';
    for (let i = 0; i <= value.length; i++) {
      const part = value.slice(0, i);
      const events = growing.peek(part);
      expect(events.length).toBeLessThanOrEqual(1);
      sent += text(events);
      expect(expected.startsWith(sent)).toBe(true);
      const single = open();
      expect(text(single.peek(part)) + text(single.read(final))).toBe(expected);
    }
    expect(sent.length).toBeGreaterThan(value.length / 2);
    expect(sent + text(growing.read(final))).toBe(value);
  });

  it('withholds every cut in a tag, an image URI, a key or an emoji, then screens the complete block', () => {
    const key = 'k'.repeat(40);
    const tags = ['system-reminder', 'task-notification', 'hook-additional-context', 'local-command-caveat'];
    for (const unit of [key, '👩🏽‍💻', 'Da\nta:\tim\rage/png;base64,PRIVATE',
      ...tags.map(name => '<' + name + ' x="a b">private words </' + name + '>')]) {
      const { peek, read } = open();
      expect(text(peek('before '))).toBe('before ');
      for (let i = 1; i <= unit.length; i++) expect(peek('before ' + unit.slice(0, i))).toEqual([]);
      const all = 'before ' + unit + ' after ';
      if (unit.startsWith('Da')) {
        expect(peek(all)).toEqual([]);
        expect(read(answer('a', all))).toEqual(gap);
        expect(text(open().read(answer('a', all)))).toBe('');
      } else {
        const expected = unit.startsWith('<') ? 'before  after ' : all;
        expect('before ' + text(peek(all)) + text(read(answer('a', all)))).toBe(expected);
      }
    }
  });

  it('never cuts an unfinished word at the escaped wire limit and sends at most one piece per read', () => {
    const start = '" '.repeat(2330);
    const value = start + 'k'.repeat(40) + ' 🌍\n'.repeat(3000);
    const { peek, read } = open();
    let sent = '';
    for (let i = 0; i < 3; i++) {
      const piece = peek(value);
      expect(piece).toHaveLength(1);
      expect(Buffer.byteLength(JSON.stringify(text(piece))) - 2).toBeLessThanOrEqual(7000);
      sent += text(piece);
      if (!i) expect(sent).toBe(start);
    }
    expect(sent + text(read(answer('a', value)))).toBe(value);
  });

  it('requires the prompt from the file, including a turn opened by an assistant block', () => {
    for (const first of ['', user('u', 'no id'), user('u', 'go', { promptId: 'other' })]) {
      expect(open(first).peek('PRIVATE ')).toEqual([]);
    }
    const { read, peek } = open('');
    read(answer('a', 'background', null, { promptId: 'prompt-1' }));
    expect(peek('PRIVATE ', { prompt: 'other' })).toEqual([]);
    expect(peek('stale attempt ', { attempt: 1 })).toEqual([]);
    expect(text(peek('follows here', { block: 1 }))).toBe('\n\nfollows ');
  });

  it('never repeats either finished block when the transcript won both races', () => {
    const { read, peek } = open();
    expect(text(read(answer('a', 'alpha block ', null)))).toBe('alpha block ');
    expect(text(read(answer('b', 'beta block ', null)))).toBe('\n\nbeta block ');
    expect(peek('alpha block ')).toEqual([]);
    expect(peek('dropped attempt ', { block: 1, attempt: 1 })).toEqual([]);
    expect(text(peek('third ', { block: 2 }))).toBe('\n\nthird ');
    expect(peek('alpha block ')).toEqual([]);
    expect(text(read(answer('c', 'third block')))).toBe('block');
  });

  it('waits for missing blocks mid-step instead of confirming block four against a similar block two', () => {
    const { read, peek } = open();
    read(thinking('t', 'PRIVATE'));
    read(answer('a', 'first', null));
    const early = peek('The plan is ', { block: 4 });
    const row = read(answer('b', '', null, { message: { role: 'assistant', content: [
      { type: 'text', text: 'The plan is done' }, { type: 'thinking', thinking: 'PRIVATE' },
      { type: 'text', text: 'The plan is final' },
    ] } }));
    expect(text([...early, ...row])).toBe('\n\nThe plan is done\n\nThe plan is final');
    expect(text(peek('five ', { block: 5 }))).toBe('\n\nfive ');
    expect(text(read(answer('c', 'five more', null)))).toBe('more');
    expect(text(peek('six ', { block: 6 }))).toBe('\n\nsix ');
    expect(early).toEqual([]);
  });

  it('rejects a matching prefix in a different block when a leading thinking row was expected', () => {
    const { read, peek } = open();
    expect(text(peek('The plan is ', { block: 1 }))).toBe('The plan is ');
    expect(read(answer('a', 'The plan is done', null))).toEqual(gap);
  });

  it('checks the explicit block index even when the page starts mid-turn', () => {
    const { read, peek } = open(answer('a', 'partial', null, { promptId: 'prompt-1', apiBlockIndex: 2 }));
    expect(text(peek('same ', { step: 3, block: 4 }))).toBe('\n\nsame ');
    expect(read(answer('b', 'same words', null, { apiBlockIndex: 3 }))).toEqual(gap);
  });

  it('counts hidden and grouped blocks and advances once after parallel tool results', () => {
    const { read, peek } = open();
    read(thinking('t', 'PRIVATE'));
    read(answer('a', 'first ', null));
    expect(peek('earlier attempt ', { block: 1 })).toEqual([]);
    read(toolUse('c', 'one', {}));
    read(toolUse('d', 'two', {}));
    read(toolResult('r', 'one', '1'));
    read(toolResult('s', 'two', '2'));
    read(answer('b', '', null, { message: { role: 'assistant', content: [
      { type: 'text', text: 'second ' }, { type: 'text', text: 'third ' },
    ] } }));
    expect(peek('first ', { block: 1 })).toEqual([]);
    expect(peek('second ', { step: 1 })).toEqual([]);
    expect(peek('superseded ', { step: 1, block: 1 })).toEqual([]);
    expect(text(peek('fourth ', { step: 1, block: 2 }))).toBe('\n\nfourth ');
  });

  it('ignores a late version even after a tool result, but keeps repeated words in another step', () => {
    const { read, peek } = open();
    const all = 'same words ';
    const events = [...peek(all), ...read(answer('a', all, null)), ...read(toolUse('c', 't', {}))];
    expect(peek('PRIVATE ', { step: 1 })).toEqual([]);
    events.push(...read(toolResult('r', 't', 'ok')));
    expect(peek('same ')).toEqual([]);
    expect(peek(all, { step: 1 })).toEqual([]);
    expect(text(peek(all + 'again ', { step: 1 }))).toBe(all + 'again ');
    expect(text(read(answer('b', all + 'again now')))).toBe('now');
    expect(events.map(e => e.kind)).toEqual(['content_delta', 'tool_call_start', 'tool_call_result']);
    expect(peek('late ', { step: 2 })).toEqual([]);
  });

  it('preserves identical text actually recorded in two steps', () => {
    const { read, peek } = open();
    const events = [...peek('same '), ...read(answer('a', 'same words', 'tool_use')),
      ...read(toolUse('c', 't', {})), ...read(toolResult('r', 't', 'ok')),
      ...peek('same words', { step: 1 }), ...read(answer('b', 'same words'))];
    expect(text(events)).toBe('same wordssame words');
    expect(events.map(e => e.kind)).toEqual(['content_delta', 'content_delta',
      'tool_call_start', 'tool_call_result', 'content_delta']);
  });

  it('accepts a finished sentence only at its prompt and step, once across the tool result', () => {
    const { read, peek } = open();
    const finished = { end: true, step: 1 };
    expect(peek('Too early', finished)).toEqual([]);
    read(toolUse('c', 'first', {}));
    read(toolResult('r', 'first', 'ok'));
    expect(peek('Previous', { end: true })).toEqual([]);
    expect(peek('Other prompt', { ...finished, prompt: 'prompt-2' })).toEqual([]);
    expect(text(peek('Next', finished))).toBe('Next');
    expect(peek('Next', finished)).toEqual([]);
    expect(read(answer('a', 'Next', null))).toEqual([]);
    expect(peek('Next', finished)).toEqual([]);
  });

  it('shows a repeated sentence before the second tool even when its first occurrence is already on file', () => {
    const { read, peek } = open();
    const sentence = 'I will check.';
    read(answer('a', sentence, null));
    read(toolUse('c', 'first', {}));
    read(toolResult('r', 'first', 'ok'));
    expect(peek(sentence, { end: true })).toEqual([]);
    expect(text(peek(sentence, { step: 1, end: true }))).toBe(sentence);
    expect(peek(sentence, { step: 1, end: true })).toEqual([]);
    expect(read(answer('b', sentence, null))).toEqual([]);
    expect(peek(sentence, { step: 1, end: true })).toEqual([]);
  });

  it('never reopens a confirmed block after a later one, or a late prefix cut inside a tag', () => {
    const { read, peek } = open();
    expect(text(peek('first '))).toBe('first ');
    read(answer('a', 'first block', null));
    read(answer('b', 'next <system-reminder>PRIVATE</system-reminder>line', null));
    expect(peek('first ')).toEqual([]);
    expect(peek('next <system-rem', { block: 1 })).toEqual([]);
    expect(text(peek('third block ', { block: 2 }))).toBe('\n\nthird block ');
    expect(text(read(answer('c', 'third block done')))).toBe('done');
  });

  it('rejects incompatible live and finished continuations, including invisible tools and stops', () => {
    for (const line of [answer('a', 'different'), toolUse('c', 't', {}), toolUse('c', 't', {}, 'Agent'),
      user('v', 'next'), user('i', '[Request interrupted by user]'), turnEnd('e'),
      answer('err', 'partial error', null, { isApiErrorMessage: true }), answer('a', '')]) {
      const { read, peek } = open();
      expect(text(peek('partial '))).toBe('partial ');
      expect(read(line)).toEqual(gap);
    }
    for (const update of [{ attempt: 1 }, { block: 1 }, { step: 1 }, {}]) {
      const { peek } = open();
      expect(text(peek('partial '))).toBe('partial ');
      expect(peek('other ', update)).toEqual(gap);
    }
  });
});
