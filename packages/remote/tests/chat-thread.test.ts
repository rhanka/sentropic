import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { above, joined, projection, turnsOf } from '../src/ui/chat/model.ts';
import type { Message, Permission } from '../src/ui/chat/model.ts';
import { subjectOf, threadView } from '../src/ui/chat/thread.ts';
import type { Reading } from '../src/ui/chat/thread.ts';
import { defineElements } from '../src/ui/ds/elements.ts';
import { browserFixture, button } from './fixtures/ui/browser.ts';
import { same } from './fixtures/ui/same.ts';
import { saveMenuTest, tape, menuReview } from './fixtures/ui/tape.ts';

function mounted(t: TestContext, older = () => {}, answer = () => {}) {
  const { root, window } = browserFixture();
  t.after(() => window.happyDOM.close());
  defineElements(root.ownerDocument.defaultView!);
  root.ownerDocument.documentElement.lang = 'en';
  const view = threadView(root, older, answer);
  const element = root.querySelector('st-chat-thread') as any;
  const render = (messages: readonly Message[], more: Partial<Reading> = {}) => view.render({ messages, agent: 'Claude', working: false, older: 'none', requests: [], ...more });
  return { root, view, element, render, line: (name: string) => button(root, name) };
}

test('a tool is one line, opens under the finger and keeps its focus while it runs', (t) => {
  const { root, render, line } = mounted(t);
  const model = projection();
  const all = menuReview();
  const read = (from: number, to: number) => { for (const event of all.slice(from, to)) model.apply(event); render(model.messages, { working: true }); };
  const started = all.findIndex(({ type, data }) => type === 'tool_call_start' && data.tool_call_id === 'test');
  read(0, started + 2);
  const command = 'make test-ui SCOPE=menu';
  const tool = line(`Bash · ${command} · running`);
  assert.doesNotMatch(root.textContent!, /"command"/, 'its arguments are not shown first');
  tool.click();
  tool.focus();
  assert.equal(root.querySelector('.st-chatArgument')!.textContent, 'Command' + command);
  assert.doesNotMatch(root.textContent!, /"command"/, 'nor once it is open');
  read(started + 2, all.length - 1);
  same(line(`Bash · ${command} · failed`), tool, 'the same button');
  same(root.ownerDocument.activeElement, tool);
  assert.equal(tool.getAttribute('aria-expanded'), 'true');
  assert.match(root.textContent!, /Expected the trigger to have focus.*One test still expects focus on the first item/s);
  tool.click();
  assert.doesNotMatch(root.textContent!, /Expected the trigger to have focus/);
});

test('a call whose start is not there shows what came back, and its request once it is whole', (t) => {
  const { root, render, line } = mounted(t);
  const turn = tape('t');
  turn.emit('tool_call_start', { tool_call_id: 'w', name: 'Write', args: '{"file_path":"tests/menu.keys","con' });
  turn.emit('tool_call_delta', { tool_call_id: 'w', delta: 'tent":"escape\\ntab"}' });
  turn.emit('tool_call_result', { tool_call_id: 'w', result: { status: 'completed', output: 'File created.' } });
  const [head, tail] = [turnsOf(turn.events.slice(0, 1)), turnsOf(turn.events.slice(1))];
  render(tail);
  line('Tool · completed').click();
  const body = () => root.querySelector('.st-chatToolCall__body')!.textContent;
  assert.equal(body(), 'ResultFile created.', 'the end of a request says nothing to a person');
  render(joined([head, tail]));
  assert.equal(body(), 'RequestFiletests/menu.keysContentescapetabResultFile created.');
});

test('only the request of an open call is read', (t) => {
  const { element, render, line } = mounted(t);
  const messages = turnsOf(menuReview());
  const asked = () => element.props.messages[1].blocks.filter(({ type }: any) => type === 'tool-call').map(({ args }: any) => args.length);
  render(messages);
  assert.deepEqual(asked(), [0, 0, 0, 0]);
  line('Edit · menu.ts · completed').click();
  assert.deepEqual(asked(), [0, 2, 0, 0]);
  line('Edit · menu.ts · completed').click();
  assert.deepEqual(asked(), [0, 0, 0, 0]);
});

test('the line of a tool says what it is about, without the rest of its path', () => {
  for (const [args, subject] of [
    ['{"command":"npm run build\\nnpm run lint"}', 'npm run build'], ['{"file_path":"/home/someone/work/src/menu.ts","content":"x"}', 'menu.ts'],
    ['{"file_path":"C:\\\\work\\\\menu.ts"}', 'menu.ts'], ['{"pattern":"TODO","path":"src"}', 'TODO'],
    ['{"command":"npm ru', 'npm ru'], ['{"command":"caf\\u00', 'caf'], ['{"command":"a\\', 'a'],
    ['{"command":"ls\\r\\nrm x"}', 'ls'], ['{"file_path":"/work/\\u202etxt.exe"}', '\\u202etxt.exe'],
    ['{"other":1}', undefined], ['', undefined], ['{"command":""}', undefined],
  ] as const) assert.equal(subjectOf(args), subject, args);
  assert.equal(subjectOf(JSON.stringify({ command: '👋'.repeat(300) })), '👋'.repeat(120));
});

test('nothing of the workstation names a message, and only what changes is drawn again', (t) => {
  const { root, element, render } = mounted(t);
  const model = projection();
  for (const event of menuReview('0f8fad5b-d9cb-469f-a165-70867728950e')) model.apply(event);
  render(model.messages);
  assert.doesNotMatch(root.innerHTML, /0f8fad5b|user:|assistant:/);
  assert.deepEqual([...root.querySelectorAll('article')].map((item) => item.getAttribute('aria-label')), ['You', 'Claude']);
  const before = element.props.messages;
  const next = tape('next');
  next.user('And now?');
  for (const event of next.events) model.apply(event);
  render(model.messages, { working: true });
  const now = element.props.messages;
  assert.deepEqual([now.length, now[0] === before[0], now[1] === before[1]], [4, true, true]);
  assert.deepEqual(now.map(({ status }: any) => status), ['completed', 'completed', 'completed', 'processing'], 'the answer has its place before its first word');
  render(model.messages, { working: true, agent: '' });
  assert.equal(element.props.messages[1].authorLabel, 'Assistant', 'a tool without a name');
});

test('the pulse stands only before the first word, never under a text', (t) => {
  const { root, render } = mounted(t);
  const quiet = tape('quiet');
  quiet.user('And now?');
  render(turnsOf(quiet.events), { working: true });
  assert.equal(root.querySelectorAll('.st-chatMessage__pulse').length, 1, 'the answer has not begun');
  const speaking = tape('speaking');
  speaking.user('And now?');
  speaking.words('The menu test is ready.');
  render(turnsOf(speaking.events), { working: true });
  assert.equal(root.querySelectorAll('.st-chatMessage__pulse').length, 0, 'no lone dot stays under the text');
  render(turnsOf(speaking.events));
  assert.equal(root.querySelectorAll('.st-chatMessage__pulse').length, 0, 'nor at rest');
});

test('the end of a turn is said when it needs a word, and a silent turn is nothing to read', (t) => {
  const { root, render } = mounted(t);
  const ended = (reason: string) => { const turn = tape('t'); turn.words('Partial'); turn.done(reason); render(turnsOf(turn.events)); return root.textContent!; };
  assert.equal(ended('stop'), 'Partial');
  assert.equal(ended('cancelled'), 'PartialAnswer stopped.');
  assert.match(ended('error'), /interrupted by an error/);
  assert.match(ended('content_filter'), /refused by the model/);
  const silent = tape('silent');
  silent.done();
  render(turnsOf(silent.events));
  same(root.querySelector('article'), null);
  const cut = tape('cut');
  cut.tool('x', 'Read', {});
  render(turnsOf(cut.events));
  assert.ok(button(root, 'Read · completed'), 'a turn that is over runs nothing');
});

const requestsIn = (messages: readonly Message[]) =>
  messages.flatMap(({ blocks }) => blocks).filter((block): block is Permission => block.type === 'permission');

test('a detached refusal names Claude only while the session identifies Claude', (t) => {
  const { root, render } = mounted(t);
  const detached = requestsIn(turnsOf(saveMenuTest()));
  for (const agent of ['Claude', '']) {
    render([], { agent, detached, given: () => ({ value: 'deny', step: 'refused', said: ['chat.answer.refused'] }) });
    assert.equal(root.querySelector('.st-chatPermission__status')?.textContent, `This answer didn’t reach ${agent || 'the agent'}.`);
  }
});

test('a request says what the agent waits for, and leads to the terminal', (t) => {
  let answers = 0;
  const { root, element, render, line } = mounted(t, undefined, () => { answers++; });
  const said = (toolName: string, detail: string, target: string, agent = 'Claude') => {
    const messages = turnsOf(saveMenuTest({ toolName, detail, target }));
    render(messages, { working: true, requests: requestsIn(messages), agent });
    return [...root.querySelector('.st-chatPermission')!.children].map(({ textContent }) => textContent);
  };
  const long = 'make focus && '.repeat(214) + 'end…';
  const [terminal, away, rest] = ['Answer in the terminal', 'The detail is in the terminal.', 'The rest is in the terminal.'];
  assert.deepEqual(said('Bash', 'Run the menu tests', long), ['Claude asks for your permission', 'Run the menu tests', long, rest, terminal]);
  assert.deepEqual(said('AskUserQuestion', 'Which browser?', 'Chromium\nFirefox'), ['Claude has a question for you', 'Which browser?', 'Chromium\nFirefox', terminal]);
  assert.deepEqual(said('ExitPlanMode', 'ExitPlanMode', '1. Check'), ['Claude suggests a plan', '1. Check', terminal], 'the name of a tool says nothing more');
  assert.deepEqual(said('ExitPlanMode', 'Verify focus on the trigger', '1. Check'), ['Claude suggests a plan', 'Verify focus on the trigger', '1. Check', terminal]);
  assert.deepEqual(said('Bash', 'Bash', 'ls'), ['Claude asks for your permission', 'Bash', 'ls', terminal], 'here it does');
  assert.deepEqual(said('unknown', 'permission prompt', 'terminal'), ['Claude asks for your permission', away, 'Open terminal']);
  assert.deepEqual(said('unknown', 'input needed', 'terminal'), ['Claude is waiting for your answer', away, 'Open terminal']);
  assert.deepEqual(said('Bash', 'input needed', 'ls', ''), ['The agent asks for your permission', 'input needed', 'ls', terminal]);
  const { choices, controlled, cancelValue, disabled } = element.props.messages[1].blocks.at(-1);
  assert.deepEqual([choices, controlled, cancelValue, disabled], [[], true, null, true], 'it is not answered here');
  line(terminal).click();
  assert.equal(answers, 1);
});

/** What a workstation sends of a text: up to 3,000 bytes, as they are written in its record. */
function sentOf(text: string) {
  const fits = (words: string) => new TextEncoder().encode(JSON.stringify(words)).length <= 3_000;
  if (fits(text)) return text;
  const letters = [...text].slice(0, 3_000);
  while (!fits(letters.join('') + '…')) letters.pop();
  return letters.join('') + '…';
}

test('a request that the workstation cut says where its rest is', (t) => {
  const { root, render } = mounted(t);
  const said = (detail: string, target: string, toolName = 'ExitPlanMode') => {
    const messages = turnsOf(saveMenuTest({ toolName, detail, target }));
    render(messages, { working: true, requests: requestsIn(messages) });
    return [...root.querySelector('.st-chatPermission')!.children].map(({ textContent }) => textContent).slice(-2);
  };
  const [rest, terminal] = ['The rest is in the terminal.', 'Answer in the terminal'];
  for (const line of ['1. Check focus after closing the menu.\n', '1. Dessine l’été, puis « l’hiver ».\n', 'メニューをテストする\n', '\t"a\\b"\n', '👋 ']) {
    const cut = sentOf(line.repeat(600));
    assert.ok(cut.endsWith('…'), line);
    assert.deepEqual(said('ExitPlanMode', cut), [rest, terminal], line);
    assert.deepEqual(said(cut, 'ls', 'Bash'), [rest, terminal], 'a reason is cut in the same way');
  }
  const whole = 'x'.repeat(2_998);
  assert.equal(sentOf(whole), whole);
  for (const target of [whole, '1. Check, and so on…', '…']) assert.deepEqual(said('ExitPlanMode', target), [target, terminal]);
});

/** The order of the letters turned round, a letter without a width or without ink, a key of the terminal, half a letter. */
const HIDDEN = [
  ['\u202e', '\\u202e'], ['\u2066', '\\u2066'], ['\u200f', '\\u200f'], ['\u200b', '\\u200b'], ['\ufeff', '\\ufeff'], ['\u00ad', '\\u00ad'],
  ['\u3164', '\\u3164'], ['\ufe0f', '\\ufe0f'], ['\u00a0', '\\u00a0'], ['\u2800', '\\u2800'], ['\u2028', '\\u2028'], ['\0', '\\u0000'],
  ['\b', '\\u0008'], ['\x1b', '\\u001b'], ['\r', '\\u000d'], ['\x7f', '\\u007f'], ['\x85', '\\u0085'], ['\ue000', '\\ue000'],
  ['\u{e0041}', '\\udb40\\udc41'], ['\ud800', '\\ud800'],
];

test('a request shows what an eye cannot see, and no command passes for another one', (t) => {
  const { root, render } = mounted(t);
  const said = (toolName: unknown, detail: unknown, target: unknown) => {
    const messages = turnsOf(saveMenuTest({ toolName, detail, target }));
    render(messages, { working: true, requests: requestsIn(messages) });
    const [, reason, code] = [...root.querySelector('.st-chatPermission')!.children];
    return [code.getAttribute('aria-label'), reason.textContent, code.textContent];
  };
  for (const [hidden, shown] of HIDDEN) {
    assert.deepEqual(said(`Ba${hidden}sh`, `Read${hidden} it`, `rm ${hidden}x # ls`), [`Ba${shown}sh`, `Read${shown} it`, `rm ${shown}x # ls`], shown);
  }
  // The lines and the tabs of a plan stay, and so do the letters of every language.
  const plan = '1. Dessine l’été en « bleu »\n\t- 図表 και Привет 👋\n2. Fini';
  assert.deepEqual(said('ExitPlanMode', plan, plan.replaceAll('\n', '\r\n')), ['ExitPlanMode', plan, plan]);
  const [name] = said('\u202e'.repeat(60_000), 'Read it', 'ls');
  assert.ok(name!.startsWith('\\u202e') && name!.length < 500, 'a name is short, whatever it holds');
});

test('the line of a call shows what an eye cannot see too, and so does what it asks for', (t) => {
  const { root, render, line } = mounted(t);
  const calls = tape('t');
  HIDDEN.forEach(([hidden], at) => calls.tool('call-' + at, `Ba${hidden}sh`, { command: `${hidden}rm ${hidden}x # ls`, [`no${hidden}te`]: [`Read${hidden} it`] }));
  render(turnsOf(calls.events));
  for (const [, shown] of HIDDEN) {
    const call = line(`Ba${shown}sh · ${shown}rm ${shown}x # ls · completed`);
    call.click();
    assert.equal(root.querySelector('.st-chatToolCall__body')!.textContent, `RequestCommand${shown}rm ${shown}x # lsno${shown}te- Read${shown} it`);
    call.click();
  }
  const long = tape('long');
  long.tool('long', '\u202e'.repeat(60_000), { command: 'ls' });
  render(turnsOf(long.events));
  const name = root.querySelector('.st-chatToolCall__name')!.textContent!;
  assert.ok(name.startsWith('\\u202e') && name.length < 500, 'a name is short, whatever it holds');
  // What is cut is cut between two letters.
  for (const [command, shown] of [['c'.repeat(118) + '\u202e and more', 'c'.repeat(118)], ['c'.repeat(114) + '\u202e and more', 'c'.repeat(114) + '\\u202e']]) {
    const cut = tape('cut');
    cut.tool('cut', 'n'.repeat(63) + '👋👋', { command });
    render(turnsOf(cut.events));
    assert.ok(line(`${'n'.repeat(63)}👋… · ${shown} · completed`));
  }
});

test('a request that lacks its tool, its reason or its content leads to the terminal, where the detail is', (t) => {
  const { root, render } = mounted(t);
  const whole = { toolName: 'Bash', detail: 'Remove the old menu tests', target: 'rm -r tests/old-menu' };
  for (const lack of Object.keys(whole)) for (const nothing of [undefined, null, '', 7]) {
    const messages = turnsOf(saveMenuTest({ ...whole, [lack]: nothing }));
    render(messages, { working: true, requests: requestsIn(messages) });
    assert.deepEqual([...root.querySelector('.st-chatPermission')!.children].map(({ textContent }) => textContent),
      ['Claude asks for your permission', 'The detail is in the terminal.', 'Open terminal'], `${lack}: ${nothing}`);
  }
});

test('a request that no longer waits leaves nothing in its place', (t) => {
  const { root, render } = mounted(t);
  const ask = saveMenuTest().at(-1)!.data;
  const turn = tape('t');
  turn.words('Before.');
  turn.emit('status', ask);
  turn.words('After.');
  const messages = turnsOf(turn.events);
  render(messages, { working: true, requests: requestsIn(messages) });
  assert.match(root.textContent!, /^Before\..*Create the menu focus test.*After\.$/s);
  render(messages, { working: true });
  assert.deepEqual([...root.querySelectorAll('article p')].map(({ textContent }) => textContent), ['Before.', 'After.'], 'two sentences stay two');
  const alone = tape('alone');
  alone.emit('status', ask);
  alone.done();
  render(turnsOf(alone.events));
  same(root.querySelector('article'), null, 'a turn that only asked is nothing to read');
});

test('the top of the conversation offers what comes before, or says that it cannot be read', (t) => {
  let asked = 0;
  const { root, render, line } = mounted(t, () => { asked++; });
  const past = () => root.querySelector('.st-chatThread__past')!.textContent;
  const messages = turnsOf(menuReview());
  render(messages, { older: 'offered' });
  line('Earlier messages').click();
  render(messages, { older: 'loading' });
  line('Loading earlier messages…').click();
  assert.equal(line('Loading earlier messages…').getAttribute('aria-disabled'), 'true', 'it keeps the focus while it waits');
  render(messages, { older: 'failed' });
  line('Earlier messages did not load. Try again').click();
  assert.equal(asked, 2);
  render(messages, { older: 'unknown' });
  assert.equal(past(), '', 'nothing is offered before the site says that something came before');
  render(messages, { older: 'refused' });
  assert.equal(past(), 'If there are messages before this one, they cannot be read here.');
  same(root.querySelector('button:not([aria-expanded])'), null);
  render([{ ...messages[0], gap: true }, messages[1]]);
  assert.match(root.querySelector('article')!.textContent!, /^Messages are missing here/);
});

test('the place above the first message goes with the last older page, and no line moves for it before', (t) => {
  const { root, render } = mounted(t);
  const kept = () => root.querySelector('.st-chatThread__past') !== null;
  const turn = (id: string) => { const one = tape(id); one.user('Check keyboard focus in ' + id + '.'); one.done(); return turnsOf(one.events); };
  const [monday, friday, now] = ['monday', 'friday', 'today'].map(turn);
  render(now, { older: 'unknown' });
  render(now);
  assert.equal(kept(), true, 'nothing came before: the line that the person reads stays where it is');
  render([...friday, ...now], { older: 'offered' });
  assert.equal(kept(), true);
  render([...friday, ...now], { older: 'loading' });
  render([...monday, ...friday, ...now]);
  assert.equal(kept(), false);
});

test('a reader above the end keeps the same line, also when the beginning of its text arrives', (t) => {
  const { view, element, render } = mounted(t);
  const end = tape('t');
  end.words('second half');
  render(turnsOf(end.events));
  const [{ id, blocks: [{ id: blockId }] }] = element.props.messages;
  // There is no layout here: the test says where the person reads.
  const anchor = { messageId: id, blockId, offset: -40, character: 7 };
  const restored: object[] = [];
  let atBottom = true;
  Object.defineProperties(element, {
    atBottom: { get: () => atBottom },
    captureAnchor: { value: () => anchor }, restoreAnchor: { value: (place: object) => restored.push(place) },
  });
  view.keep(undefined, () => render(turnsOf(end.events)));
  assert.deepEqual([restored, view.place], [[], undefined], 'at the end, the thread follows by itself');
  atBottom = false;
  assert.equal(view.place, anchor);
  const whole = tape('t');
  whole.words('first half, second half');
  view.keep(undefined, () => render(turnsOf(whole.events)));
  assert.deepEqual(restored, [{ ...anchor, character: 7 + 'first half, '.length }]);
  view.keep(undefined, () => render([...turnsOf(menuReview()), ...turnsOf(whole.events)]));
  assert.deepEqual(restored[1], anchor, 'also when older messages come above it');
});

/** A reader whose place the test gives, as there is no layout here, and the places that the thread gets back. */
function reader(element: any) {
  const place = { now: undefined as object | undefined, restored: [] as object[] };
  Object.defineProperties(element, {
    atBottom: { get: () => false }, captureAnchor: { value: () => place.now }, restoreAnchor: { value: (anchor: object) => { place.restored.push(anchor); return true; } },
  });
  return place;
}
const LOOK = 'I look at the next one of these files, and at the event handler that runs when the menu closes.';
const FIX = 'Then restore focus to the menu trigger, with one check for Escape and another for keyboard navigation.';
const told = (streamId: string, tell: (turn: ReturnType<typeof tape>) => void) => { const turn = tape(streamId); tell(turn); return turnsOf(turn.events); };
/** What the page shows once a newer reading has come. */
const after = (shown: readonly Message[], newer: readonly Message[]) => joined([above(shown, newer).messages, newer], true);

test('who reads after a missing part keeps their line when a newer reading brings this part, and tells all of it as one answer', (t) => {
  const { view, element, render } = mounted(t);
  const place = reader(element);
  const shown = [...told('t', (turn) => turn.words('First the tests. ' + LOOK)), { ...told('end', (turn) => turn.words(FIX + '\n\nDone.'))[0], gap: true }];
  const newer = told('other', (turn) => turn.words(LOOK + ' It is right.\n\n' + FIX + '\n\nDone. Nothing is left.'));
  render(shown);
  const [head, tail] = element.props.messages;
  const whole = `First the tests. ${LOOK} It is right.\n\n${FIX}\n\nDone. Nothing is left.`;
  const from = whole.indexOf(FIX);
  // In the middle of a line, on an empty one, in the last word, then a text that begins in sight.
  for (const at of [
    { offset: -40, character: FIX.indexOf('one check'), line: -8 }, { offset: -80, character: FIX.length + 1, line: 3 },
    { offset: -90, character: (FIX + '\n\nDo').length, line: 0 }, { offset: 25 },
  ]) {
    render(shown);
    place.now = { messageId: tail.id, blockId: tail.blocks[0].id, ...at };
    view.keep(undefined, () => render(after(shown, newer)));
    assert.equal(element.props.messages[0].blocks[0].text, whole);
    assert.deepEqual(place.restored.pop(), { ...at, messageId: head.id, blockId: head.blocks[0].id, character: from + (at.character ?? 0) });
  }
});

test('who reads an answer that is told again from before its beginning keeps their line, whatever the new reading calls it', (t) => {
  for (const name of ['t', 'other']) {
    const { view, element, render } = mounted(t);
    const place = reader(element);
    const shown = [{ ...told('t', (turn) => turn.words(FIX))[0], gap: true }];
    render(shown);
    const [{ id, blocks: [block] }] = element.props.messages;
    place.now = { messageId: id, blockId: block.id, offset: -40, character: 30 };
    view.keep(undefined, () => render(after(shown, told(name, (turn) => turn.words(LOOK + ' ' + FIX + ' Done.')))));
    const [answer] = element.props.messages;
    assert.deepEqual(place.restored, [{ messageId: answer.id, blockId: answer.blocks[0].id, offset: -40, character: LOOK.length + 1 + 30 }], name);
  }
});

test('a call that is told again inside another answer stays open, and in its place', (t) => {
  const { view, element, render, line, root } = mounted(t);
  const place = reader(element);
  const read = (turn: ReturnType<typeof tape>) => { turn.tool('read', 'Read', { file_path: 'menu.ts' }, 'Menu source.'); turn.words(FIX); };
  const shown = [...told('t', (turn) => turn.words(LOOK)), { ...told('end', read)[0], gap: true }];
  render(shown);
  line('Read · menu.ts · completed').click();
  const [head, { id, blocks: [call] }] = element.props.messages;
  place.now = { messageId: id, blockId: call.id, offset: 12 };
  view.keep(undefined, () => render(after(shown, told('other', (turn) => { turn.words(LOOK + ' It is right.'); read(turn); }))));
  assert.equal(element.props.messages.length, 1);
  assert.deepEqual(place.restored, [{ messageId: head.id, blockId: call.id, offset: 12 }]);
  assert.match(root.textContent!, /Menu source\./, 'it is still open');
});

test('a line that nobody tells again leaves the thread where it is', (t) => {
  const { view, element, render } = mounted(t);
  const place = reader(element);
  const shown = told('t', (turn) => turn.words(LOOK));
  render(shown);
  const [{ id, blocks: [{ id: blockId }] }] = element.props.messages;
  place.now = { messageId: id, blockId, offset: -40, character: 7 };
  // The person has asked for the very same words: they are not the answer that was read.
  view.keep(undefined, () => render(told('new', (turn) => { turn.user(LOOK); turn.words(FIX); })));
  assert.deepEqual(place.restored, [place.now]);
});
