import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LIMIT, above, distinct, joined, projection, turnsOf } from '../src/ui/chat/model.ts';
import type { Message } from '../src/ui/chat/model.ts';
import type { ChatEvent } from '../src/ui/chat/reader.ts';
import { saveReport, tape, weeklyReport } from './fixtures/ui/tape.ts';

const read = (events: readonly ChatEvent[], model = projection()) => {
  for (const event of events) model.apply(event);
  return model;
};
/** A conversation as a person reads it. */
const told = (messages: readonly Message[]) => messages.map(({ role, blocks, end, gap }) => [
  role, ...(gap ? ['(gap)'] : []),
  ...blocks.map((block) => block.type === 'text' ? block.text : block.type === 'tool-call' ? `${block.name} ${block.status}` : block.target),
  ...(end ? [end] : []),
]);
const keysOf = (messages: readonly Message[]) => messages.map(({ key }) => key);

test('a turn is read in the order of its text and its tools', () => {
  assert.deepEqual(told(read(weeklyReport()).messages), [
    ['user', 'Fix the weekly total and show me the chart.'],
    ['assistant', 'The export skips Monday. I’ll check the input and fix the date range.', 'Read completed', 'Edit completed',
      'The seven days add up to 1,284 sales.', 'Bash failed', 'One test still expects six points.', 'Bash completed', 'All three checks passed.', 'stop'],
  ]);
  assert.deepEqual(told(turnsOf(weeklyReport())), told(read(weeklyReport()).messages), 'an older page says the same');
});

test('the answer has its place before its first word, and a tool started earlier ends in its own place', () => {
  const turn = tape('t');
  turn.user('Check the build');
  assert.deepEqual(told(read(turn.events).messages), [['user', 'Check the build'], ['assistant']]);
  turn.emit('tool_call_start', { tool_call_id: 'x', name: 'Bash', args: '{"command":' });
  turn.emit('tool_call_delta', { tool_call_id: 'x', delta: '"make test"}' });
  turn.emit('content_delta', { delta: 'It runs.' });
  const model = read(turn.events);
  const [tool] = model.messages[1].blocks;
  assert.deepEqual([tool.type === 'tool-call' && tool.args, tool.type === 'tool-call' && tool.status], ['{"command":"make test"}', 'running']);
  turn.emit('tool_call_result', { tool_call_id: 'x', result: { status: 'failed', output: '<img src=x>' }, truncated: true });
  read(turn.events, model);
  assert.deepEqual(told(model.messages)[1], ['assistant', 'Bash failed', 'It runs.']);
  assert.equal(tool.type === 'tool-call' && tool.cut, true);
});

test('an exact repeat changes nothing, and what does not follow stops the reading', () => {
  const turn = tape('t');
  turn.user('Hello');
  turn.words('One two');
  const model = read(turn.events);
  const { version } = model.messages[1];
  const [prompt, , last] = turn.events;
  assert.equal(model.apply(last), false);
  const { message } = prompt.data as { message: object };
  assert.equal(model.apply({ ...prompt, data: { ...prompt.data, message: { ...message, createdAt: 'later' } } }), false, 'the site dates its receipt');
  assert.equal(model.messages[1].version, version);
  assert.throws(() => model.apply({ ...last, data: { delta: 'other' } }), /conflict/);
  assert.throws(() => model.apply({ ...last, sequence: 9 }), /conflict/);
  assert.throws(() => model.apply({ ...last, sequence: 0 }), /Invalid/);
  assert.throws(() => model.apply({ ...last, sequence: 4, data: { state: 'gap' } }), /gap/);
  assert.deepEqual(told(model.messages)[1], ['assistant', 'One two']);
  assert.ok(model.apply({ ...last, streamId: 'other', sequence: 1 }), 'each turn has its own positions');
});

test('what the feed says of itself is not a message, and follows no position', () => {
  const model = read(weeklyReport());
  const status = (sequence: number, data: object) => model.apply({ type: 'status', streamId: 'view:1', sequence, data } as ChatEvent);
  assert.ok(status(1, { state: 'capabilities', revision: 1 }));
  assert.ok(status(7, { state: 'delivery', inputId: 'a', disposition: 'applied' }));
  assert.ok(status(8, { state: 'capabilities', revision: 2 }));
  assert.equal(model.capabilities?.revision, 2);
  assert.equal(model.messages.length, 2);
});

test('a permission is read with its outcome', () => {
  const model = read(saveReport());
  const request = model.messages[1].blocks.at(-1)!;
  assert.equal(request.type === 'permission' && request.target, 'reports/weekly.svg');
  const { version } = model.messages[1];
  model.apply({ type: 'status', streamId: 'other', sequence: 1, data: { state: 'approval_resolved', displayId: 'save', outcome: 'allow-once' } });
  assert.equal(request.type === 'permission' && request.outcome, 'allow-once');
  assert.notEqual(model.messages[1].version, version, 'a message whose content changes gets another version');
});

test('something missing before the first event is said once, where it is missing', () => {
  assert.deepEqual(read(weeklyReport(), projection(true)).messages.map(({ gap }) => gap), [true, undefined]);
  const [, , ...rest] = weeklyReport();
  assert.equal(read(rest).messages[0].gap, true, 'a turn that starts in its middle');
  assert.equal(read(weeklyReport()).messages[0].gap, undefined);
});

test('a long conversation loses its oldest blocks first, and says so', () => {
  const model = projection();
  const text = 'x'.repeat(4096);
  for (let turn = 0; turn < 6; turn++) for (let sequence = 1; sequence <= 60; sequence++) {
    model.apply({ type: 'content_delta', streamId: 't' + turn, sequence, data: { delta: text } } as ChatEvent);
  }
  assert.equal(model.messages[0].gap, true);
  assert.notEqual(model.messages[0].key, 'assistant:t0');
  assert.equal(model.messages.at(-1)!.key, 'assistant:t5');
  const one = projection();
  for (let sequence = 1; sequence <= 300; sequence++) one.apply({ type: 'content_delta', streamId: 't', sequence, data: { delta: text + sequence } } as ChatEvent);
  const [block] = one.messages[0].blocks;
  assert.ok(block.type === 'text' && block.text.length < LIMIT && block.text.endsWith('x300'), 'one text too long by itself keeps its end');
});

test('a request that is too long keeps its start, which names its file, and says that it is cut', () => {
  const start = '{"file_path":"/home/zoe/report/weekly.ts","content":"';
  const asking = (pieces: number) => {
    const turn = tape('t');
    turn.emit('tool_call_start', { tool_call_id: 'w', name: 'Write', args: start });
    for (let at = 0; at < pieces; at++) turn.emit('tool_call_delta', { tool_call_id: 'w', delta: at + 'x'.repeat(4096) });
    return turn.events;
  };
  const callOf = ([{ blocks: [call], gap }]: readonly Message[]) => { assert.ok(call.type === 'tool-call'); return { ...call, gap }; };
  const { args, cut, gap } = callOf(read(asking(400)).messages);
  assert.ok(args.startsWith(start + '0x') && args.length < LIMIT / 8, 'its start stays, and not much more');
  assert.deepEqual([cut, gap], [true, undefined], 'the end is missing, not what came before');
  assert.equal(callOf(read(asking(4)).messages).cut, false);
  const events = asking(400);
  assert.equal(callOf(joined([turnsOf(events.slice(0, 200)), turnsOf(events.slice(200))])).args, args, 'what follows a cut is not glued to it');
  assert.equal(callOf(joined([turnsOf(events.slice(0, 3)), turnsOf(events.slice(3, 9))])).args, callOf(turnsOf(events.slice(0, 9))).args);
});

test('a page that ends inside a turn is one turn with what follows, and the text on screen keeps its name', () => {
  const events = weeklyReport();
  const cut = events.findIndex(({ type, data }) => type === 'tool_call_result' && data.tool_call_id === 'test');
  const live = turnsOf(events.slice(cut));
  const names = live[0].blocks.map(({ key }) => key);
  const whole = joined([turnsOf(events.slice(0, 6)), turnsOf(events.slice(6, cut)), live]);
  assert.deepEqual(told(whole), told(turnsOf(events)));
  const blocks = whole[1].blocks.map(({ key }) => key);
  assert.equal(new Set(blocks).size, blocks.length, 'no name twice in a message');
  assert.deepEqual(blocks.slice(-names.length), names);
  assert.deepEqual(told([live[0]])[0][1], ' failed', 'a joined part is not changed itself');
});

test('older parts of a turn that all begin with text keep apart, whatever comes above them', () => {
  const part = (id: string, first: string, last: string) => {
    const turn = tape('t');
    turn.words(first);
    turn.tool(id, 'Read', {}, 'ok');
    turn.words(last);
    return turnsOf(turn.events);
  };
  const [oldest, middle, live] = [part('a', 'A1 ', 'A2 '), part('b', 'B1 ', 'B2 '), part('c', 'C1 ', 'C2')];
  const before = joined([middle, live])[0].blocks.map(({ key }) => key);
  const now = joined([oldest, middle, live])[0].blocks;
  assert.deepEqual(told([joined([oldest, middle, live])[0]]), [['assistant', 'A1 ', 'Read completed', 'A2 B1 ', 'Read completed', 'B2 C1 ', 'Read completed', 'C2']]);
  assert.deepEqual(now.slice(-before.length).map(({ key }) => key), before, 'a new page renames nothing that is on screen');
  assert.equal(new Set(now.map(({ key }) => key)).size, now.length);
});

test('older pages that name the turn otherwise are one answer with it, and no name is given twice', () => {
  const events = weeklyReport();
  const other = (streamId: string, from: number, to: number) => turnsOf(events.slice(from, to).map((event) => ({ ...event, streamId })));
  const live = turnsOf(events.slice(40));
  const whole = [other('w', 0, 10), other('x', 10, 25), other('y', 25, 40), live];
  assert.deepEqual([told(joined(whole)), keysOf(joined(whole))], [told(turnsOf(events)), ['user:w', 'assistant:weekly']]);
  assert.deepEqual(keysOf(joined(whole, true)), ['user:w', 'assistant:w'], 'the part that has been on screen for longer names it');
  assert.deepEqual(keysOf(joined([turnsOf(events), other('x', 25, 40)])), ['user:weekly', 'assistant:weekly', 'assistant:x'], 'an answer that is over does not go on');
  const hole = [{ ...live[0], gap: true }];
  assert.deepEqual(keysOf(joined([other('x', 10, 25), hole])), ['assistant:x', 'assistant:weekly'], 'nor does one over a missing part');
  assert.deepEqual(keysOf(distinct([...turnsOf(events.slice(0, 10)), ...hole])), ['user:weekly', 'assistant:weekly', 'assistant:weekly +']);
});

test('a newer reading takes the place of the turns that it tells again, and nothing else', () => {
  const [a, b, c, d] = ['a', 'b', 'c', 'd'].map((id) => { const turn = tape(id); turn.user('Ask ' + id); turn.words('Say ' + id); return turnsOf(turn.events); });
  const shown = [...a, ...b, ...c];
  assert.deepEqual([keysOf(above(shown, [...c, ...d]).messages), above(shown, [...c, ...d]).near], [keysOf([...a, ...b]), true]);
  assert.deepEqual([keysOf(above(shown, [c[1], ...d]).messages), above(shown, [c[1]]).near], [keysOf([...a, ...b, c[0]]), true], 'a turn told without its question');
  assert.deepEqual([keysOf(above(shown, d).messages), above(shown, d).near], [keysOf(shown), false], 'nothing proves that they follow each other');
  assert.deepEqual([keysOf(above([...a, ...c], [...b, ...c]).messages), above([...a, ...c], [...b, ...c]).near], [keysOf(a), false]);
  assert.deepEqual(above([], a).messages, []);
});

test('the same turns told again go on from what is on screen', () => {
  const events = weeklyReport();
  const model = read(events.slice(0, 12));
  assert.ok(model.continues(events));
  assert.ok(model.continues(events.slice(4, 14)));
  assert.equal(model.continues(events.slice(13)), false, 'a position is missing');
  assert.equal(model.continues([]), false);
  assert.equal(model.continues(weeklyReport('other')), false);
  assert.equal(model.continues(events.map((event, index) => index === 3 ? { ...event, data: { delta: 'other' } } : event)), false);
  assert.ok(model.continues([...events, ...weeklyReport('next')]), 'then another turn');
});
