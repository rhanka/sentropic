import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LIMIT, above, distinct, joined, projection, turnsOf } from '../src/ui/chat/model.ts';
import type { Message } from '../src/ui/chat/model.ts';
import type { ChatEvent } from '../src/ui/chat/reader.ts';
import { saveMenuTest, tape, menuReview } from './fixtures/ui/tape.ts';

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
  assert.deepEqual(told(read(menuReview()).messages), [
    ['user', 'Fix the keyboard focus when the menu closes.'],
    ['assistant', 'The menu loses focus on Escape. I’ll check which button opened it.', 'Read completed', 'Edit completed',
      'The menu now restores focus to its trigger.', 'Bash failed', 'One test still expects focus on the first item.', 'Bash completed', 'All three checks passed.', 'stop'],
  ]);
  assert.deepEqual(told(turnsOf(menuReview())), told(read(menuReview()).messages), 'an older page says the same');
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
  const model = read(menuReview());
  const status = (sequence: number, data: object) => model.apply({ type: 'status', streamId: 'view:1', sequence, data } as ChatEvent);
  assert.ok(status(1, { state: 'capabilities', revision: 1 }));
  assert.ok(status(7, { state: 'delivery', inputId: 'a', disposition: 'applied' }));
  assert.ok(status(8, { state: 'capabilities', revision: 2 }));
  assert.equal(model.capabilities?.revision, 2);
  assert.equal(model.messages.length, 2);
});

test('a permission is read with its outcome', () => {
  const model = read(saveMenuTest());
  const request = model.messages[1].blocks.at(-1)!;
  assert.equal(request.type === 'permission' && request.target, 'tests/menu-focus.spec.ts');
  const { version } = model.messages[1];
  model.apply({ type: 'status', streamId: 'other', sequence: 1, data: { state: 'approval_resolved', displayId: 'save', outcome: 'allow-once' } });
  assert.equal(request.type === 'permission' && request.outcome, 'allow-once');
  assert.notEqual(model.messages[1].version, version, 'a message whose content changes gets another version');
});

test('something missing before the first event is said once, where it is missing', () => {
  assert.deepEqual(read(menuReview(), projection(true)).messages.map(({ gap }) => gap), [true, undefined]);
  const [, , ...rest] = menuReview();
  assert.equal(read(rest).messages[0].gap, true, 'a turn that starts in its middle');
  assert.equal(read(menuReview()).messages[0].gap, undefined);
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
  const events = menuReview();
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

test('a newer reading takes the place of the turns that it tells again, and nothing else', () => {
  const [a, b, c, d] = ['a', 'b', 'c', 'd'].map((id) => { const turn = tape(id); turn.user('Ask ' + id); turn.words('What there is to say of ' + id); return turnsOf(turn.events); });
  const shown = [...a, ...b, ...c];
  assert.deepEqual([keysOf(above(shown, [...c, ...d]).messages), above(shown, [...c, ...d]).near], [keysOf([...a, ...b]), true]);
  assert.deepEqual([keysOf(above(shown, [c[1], ...d]).messages), above(shown, [c[1]]).near], [keysOf([...a, ...b, c[0]]), true], 'a turn told without its question');
  assert.deepEqual([keysOf(above(shown, d).messages), above(shown, d).near], [keysOf(shown), false], 'nothing proves that they follow each other');
  assert.deepEqual([keysOf(above([...a, ...c], [...b, ...c]).messages), above([...a, ...c], [...b, ...c]).near], [keysOf(a), false]);
  assert.deepEqual(above([], a).messages, []);
});

/** The one answer that a newer reading makes with what is on screen, and its names. Without a proof of the place where it begins, everything stays. */
const continued = (before: readonly Message[], newer: readonly Message[]) => {
  const { messages, near } = above(before, newer);
  if (!near) { assert.deepEqual(told(messages), told(before)); return undefined; }
  const [answer, ...others] = joined([messages, newer], true);
  assert.equal(others.length, 0);
  return { words: told([answer])[0].slice(1), names: [answer.key, ...answer.blocks.map(({ key }) => key)] };
};
const events = (tell: (turn: ReturnType<typeof tape>) => void, streamId = 't') => { const turn = tape(streamId); tell(turn); return turn.events; };
const reading = (...one: Parameters<typeof events>) => turnsOf(events(...one));
const say = (...texts: string[]) => (turn: ReturnType<typeof tape>) => { for (const delta of texts) turn.emit('content_delta', { delta }); };
const asks = (displayId: string, target: string) => ({ state: 'approval_required', displayId, toolName: 'Bash', detail: 'Bash', target, scope: target, expiresAt: 1 });
const CHART = 'Then the chart of the week, with one point for each of its days and the total of all seven under it.';
const LOOK = 'I look at the next one of these files, and at the numbers that it gives for the whole week.';

test('an answer that is told again from inside a text is the same text, whatever spaces and names the newer reading gives it', () => {
  const names = ['assistant:t', 'tool:a', 'after:tool:a'];
  const words = ['Read completed', `First the numbers.\n\n${CHART} Done.`];
  for (const [between, again] of [['\n\n', '\n\n' + CHART], ['\n\n', CHART], ['\n\n', CHART.slice('Then '.length)], [' ', '\n\n' + CHART]]) {
    const before = reading((turn) => { turn.tool('a', 'Read', {}, 'ok'); say('First the numbers.', between + CHART)(turn); });
    assert.deepEqual(continued(before, reading(say(again, ' Done.'), 'other')), { words, names }, JSON.stringify([between, again]));
  }
  const before = reading((turn) => { turn.tool('a', 'Read', {}, 'ok'); say(CHART)(turn); });
  assert.deepEqual(continued(before, reading(say(CHART, ' Done.'), 'other')), { words: ['Read completed', CHART + ' Done.'], names }, 'also from its first word on');
});

test('a few words prove nothing, unless they end an answer of the same name', () => {
  const short = (words: string, name = 't') => reading(say(words), name);
  assert.deepEqual(continued(short('It is done.'), short('It is done. The chart is there.'))?.words, ['It is done. The chart is there.']);
  assert.deepEqual(continued(short('It is done.'), short('done.'))?.words, ['It is done.']);
  assert.equal(continued(short('It is done.'), short('It is done. The chart is there.', 'other')), undefined);
  assert.equal(continued(short('It is done. The chart is there.'), short('done.')), undefined);
  assert.equal(continued(short(CHART), short('the total of all seven under it. Done.')), undefined);
});

test('the same words said several times are found where the calls after them are the same, or else the last time', () => {
  const check = (...ids: string[]) => reading((turn) => { for (const id of ids) { say(LOOK)(turn); turn.tool(id, 'Read', {}, 'ok'); } });
  const calls = (...ids: string[]) => continued(check('a', 'b', 'c', 'd'), check(...ids))?.words.filter((word) => word === 'Read completed').length;
  assert.deepEqual([calls('c', 'd', 'e'), calls('a', 'b', 'c', 'd', 'e')], [5, 5]);
  assert.equal(continued(check('a'), check('x')), undefined, 'the words alone do not make them the same calls');
  const twice = reading(say(LOOK, ' ' + LOOK));
  assert.deepEqual(continued(twice, reading(say(LOOK, ' I fix it.')))?.words, [`${LOOK} ${LOOK} I fix it.`]);
  assert.deepEqual(continued(twice, reading(say(LOOK)))?.words, [`${LOOK} ${LOOK}`]);
});

test('calls whose beginning is not told again keep it, in the order of the screen', () => {
  const whole = events((turn) => {
    for (const id of ['a', 'b']) turn.emit('tool_call_start', { tool_call_id: id, name: 'Read ' + id, args: '' });
    for (const id of ['b', 'a']) turn.emit('tool_call_result', { tool_call_id: id, result: { status: 'completed', output: 'ok' } });
    say(CHART)(turn);
  });
  for (const from of [1, 2, 3, 4]) {
    const again = turnsOf(whole.slice(from).map((event) => ({ ...event, streamId: 'other' })));
    assert.deepEqual(continued(turnsOf(whole), again), { words: ['Read a completed', 'Read b completed', CHART], names: ['assistant:t', 'tool:a', 'tool:b', 'after:tool:b'] }, String(from));
  }
});

test('a request that is told again from inside it is on screen once, and older pages still bring its beginning', () => {
  const pieces = ['{"command":"', 'make', ' && make test', '"}'];
  const whole = events((turn) => {
    turn.emit('tool_call_start', { tool_call_id: 'a', name: 'Bash', args: pieces[0] });
    for (const delta of pieces.slice(1)) turn.emit('tool_call_delta', { tool_call_id: 'a', delta });
    turn.emit('tool_call_result', { tool_call_id: 'a', result: { status: 'completed', output: 'ok' } });
    say(CHART)(turn);
  });
  const asked = ([{ blocks: [call] }]: readonly Message[]) => call.type === 'tool-call' && call.args;
  for (const [before, from] of [[0, 1], [0, 3], [0, 4], [1, 3], [2, 1]]) {
    const newer = turnsOf(whole.slice(from));
    const { messages, near } = above(turnsOf(whole.slice(before)), newer);
    const all = pieces.slice(Math.min(before, from)).join('');
    assert.deepEqual([asked(joined([messages, newer], true)), near], [all, true], `${before} ${from}`);
    assert.equal(asked(joined([turnsOf(whole.slice(0, from)), newer])), pieces.join(''));
  }
});

test('words that were taken back while they were written leave, and so does a request whose end nobody will say', () => {
  const found = 'the export skips Monday, and the total of the week is the one of six days instead of seven. ';
  const before = reading((turn) => {
    say('I need to look at the numbers.')(turn);
    turn.tool('a', 'Read', {}, 'ok');
    turn.emit('status', asks('over', 'pwd'));
    turn.emit('status', { state: 'approval_resolved', displayId: 'over', outcome: 'cancelled' });
    turn.emit('status', asks('open', 'ls'));
    say('So ' + found + 'The first try')(turn);
  });
  const now = ['I need to look at the numbers.', 'Read completed', 'pwd', `So ${found}I fix it.`];
  assert.deepEqual(continued(before, reading(say(found + 'I fix it.')))?.words, now);
  // A request in a turn of its own comes after the answer. It does not hide where that one goes on.
  const asked = reading((turn) => turn.emit('status', asks('own', 'ls')), 'ask');
  assert.deepEqual(continued([...before, ...asked], reading(say(found + 'I fix it.')))?.words, now);
});

test('a reading that begins before a missing part brings it, and one that begins with its turn leaves the answer above alone', () => {
  const [head, tail] = [reading(say('First the numbers. ', LOOK)), reading(say(CHART))];
  const newer = reading(say(LOOK, ' It is right. ', CHART, ' Done.'), 'other');
  assert.deepEqual(continued([...head, { ...tail[0], key: 'assistant:t +', gap: true }], newer)?.words, [`First the numbers. ${LOOK} It is right. ${CHART} Done.`]);
  // Two answers can follow each other. The second one has not said a word yet: its name tells where it is.
  const begun = reading((turn) => turn.emit('status', { state: 'started' }), 'next');
  const { messages, near } = above([...head, ...begun], reading(say(LOOK, ' Done.'), 'next'));
  assert.deepEqual([told(messages), near], [told(head), true]);
});

test('what was read without its question leaves once it is told with it, and nothing else does', () => {
  const turn = (id: string, question: string, ...words: string[]) => reading((one) => { one.user(question); say(...words)(one); }, id);
  const [before, whole, next] = [turn('before', 'Is it there?', 'Yes.'), turn('week', 'What about the week?', 'First the numbers. ', LOOK, ' Yes.'), turn('next', 'And then?', 'Nothing.')];
  const kept = (shown: readonly Message[], newer: readonly Message[]) => { const { messages, near } = above(shown, newer); return [keysOf(messages), near]; };
  const part = reading(say(LOOK));
  assert.deepEqual(kept([...part, ...next], [...before, ...whole, ...next]), [[], false]);
  assert.deepEqual(kept([...before, { ...part[0], gap: true }, ...next], [...whole, ...next]), [keysOf(before), false]);
  assert.deepEqual(kept(part, turn('quote', LOOK, 'Yes.')), [keysOf(part), false], 'a question can have the words of an answer');
  assert.deepEqual(kept(reading(say('Yes.')), whole), [['assistant:t'], false], 'a few words prove nothing');
  const same = turn('same', 'Where are you?', LOOK);
  assert.deepEqual(kept(same, whole), [keysOf(same), false], 'the same words can answer another question');
});

test('an answer that took the names on screen gives each of them once, and still loses its oldest blocks once it is too long', () => {
  const model = read(events(say(LOOK, ' Monday is right.'), 'other'));
  assert.equal(above(reading(say('Before that. ', LOOK)), model.messages).near, true);
  assert.deepEqual(keysOf(model.messages), ['assistant:t']);
  for (let sequence = 1; sequence <= 300; sequence++) model.apply({ type: 'content_delta', streamId: 'next', sequence, data: { delta: 'x'.repeat(4096) } } as ChatEvent);
  assert.deepEqual(keysOf(model.messages), ['assistant:next']);
  // The call that names the text on screen has left it. The newer reading tells the end of this call after the same text.
  const [{ blocks, ...answer }] = reading((turn) => { turn.tool('a', 'Read', {}, 'ok'); say(LOOK, CHART)(turn); });
  const newer = reading((turn) => { say(LOOK)(turn); turn.emit('tool_call_result', { tool_call_id: 'a', result: { status: 'completed', output: 'ok' } }); say(CHART)(turn); });
  assert.equal(above([{ ...answer, blocks: blocks.slice(1) }], newer).near, true);
  assert.equal(new Set(newer[0].blocks.map(({ key }) => key)).size, 3);
  // The words that come first can be too long to be told.
  const unsaid = reading((turn) => { turn.emit('content_delta', { delta: '', truncated: true }); turn.emit('status', asks('open', 'ls')); say(LOOK)(turn); });
  assert.equal(above(reading(say(LOOK)), unsaid).near, true);
  assert.equal(new Set(unsaid[0].blocks.map(({ key }) => key)).size, 3);
});

test('older pages that name the turn otherwise are one answer with it, and no name is given twice', () => {
  const events = menuReview();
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

test('the same turns told again go on from what is on screen', () => {
  const events = menuReview();
  const model = read(events.slice(0, 12));
  assert.ok(model.continues(events));
  assert.ok(model.continues(events.slice(4, 14)));
  assert.equal(model.continues(events.slice(13)), false, 'a position is missing');
  assert.equal(model.continues([]), false);
  assert.equal(model.continues(menuReview('other')), false);
  assert.equal(model.continues(events.map((event, index) => index === 3 ? { ...event, data: { delta: 'other' } } : event)), false);
  assert.ok(model.continues([...events, ...menuReview('next')]), 'then another turn');
});
