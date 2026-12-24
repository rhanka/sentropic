import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { joined, projection, turnsOf } from '../src/ui/chat/model.ts';
import type { Message } from '../src/ui/chat/model.ts';
import type { ChatEvent } from '../src/ui/chat/reader.ts';
import { subjectOf, threadView } from '../src/ui/chat/thread.ts';
import type { Reading } from '../src/ui/chat/thread.ts';
import { defineElements } from '../src/ui/ds/elements.ts';
import { browserFixture, button } from './fixtures/ui/browser.ts';
import { same } from './fixtures/ui/same.ts';
import { saveReport, tape, weeklyReport } from './fixtures/ui/tape.ts';

function mounted(t: TestContext, older = () => {}) {
  const { root, window } = browserFixture();
  t.after(() => window.happyDOM.close());
  defineElements(root.ownerDocument.defaultView!);
  root.ownerDocument.documentElement.lang = 'en';
  const view = threadView(root, older);
  const element = root.querySelector('st-chat-thread') as any;
  const render = (messages: readonly Message[], more: Partial<Reading> = {}) => view.render({ messages, agent: 'Claude', working: false, older: 'none', ...more });
  return { root, view, element, render, line: (name: string) => button(root, name) };
}

test('a tool is one line, opens under the finger and keeps its focus while it runs', (t) => {
  const { root, render, line } = mounted(t);
  const model = projection();
  const all = weeklyReport();
  const read = (from: number, to: number) => { for (const event of all.slice(from, to)) model.apply(event); render(model.messages, { working: true }); };
  const started = all.findIndex(({ type, data }) => type === 'tool_call_start' && data.tool_call_id === 'test');
  read(0, started + 2);
  const command = 'make test-export REPORT=weekly';
  const tool = line(`Bash · ${command} · running`);
  assert.doesNotMatch(root.textContent!, /"command"/, 'its arguments are not shown first');
  tool.click();
  tool.focus();
  assert.equal(root.querySelector('.st-chatArgument')!.textContent, 'command' + command);
  assert.doesNotMatch(root.textContent!, /"command"/, 'nor once it is open');
  read(started + 2, all.length - 1);
  same(line(`Bash · ${command} · failed`), tool, 'the same button');
  same(root.ownerDocument.activeElement, tool);
  assert.equal(tool.getAttribute('aria-expanded'), 'true');
  assert.match(root.textContent!, /Expected 6 points, received 7.*One test still expects six points/s);
  tool.click();
  assert.doesNotMatch(root.textContent!, /Expected 6 points/);
});

test('a call whose start is not there shows what came back, and its request once it is whole', (t) => {
  const { root, render, line } = mounted(t);
  const turn = tape('t');
  turn.emit('tool_call_start', { tool_call_id: 'w', name: 'Write', args: '{"file_path":"data/day.csv","con' });
  turn.emit('tool_call_delta', { tool_call_id: 'w', delta: 'tent":"monday\\ntuesday"}' });
  turn.emit('tool_call_result', { tool_call_id: 'w', result: { status: 'completed', output: 'File created.' } });
  const [head, tail] = [turnsOf(turn.events.slice(0, 1)), turnsOf(turn.events.slice(1))];
  render(tail);
  line('Tool · completed').click();
  const body = () => root.querySelector('.st-chatToolCall__body')!.textContent;
  assert.equal(body(), 'ResultFile created.', 'the end of a request says nothing to a person');
  render(joined([head, tail]));
  assert.equal(body(), 'RequestFiledata/day.csvcontentmondaytuesdayResultFile created.');
});

test('only the request of an open call is read', (t) => {
  const { element, render, line } = mounted(t);
  const messages = turnsOf(weeklyReport());
  const asked = () => element.props.messages[1].blocks.filter(({ type }: any) => type === 'tool-call').map(({ args }: any) => args.length);
  render(messages);
  assert.deepEqual(asked(), [0, 0, 0, 0]);
  line('Edit · weekly.ts · completed').click();
  assert.deepEqual(asked(), [0, 2, 0, 0]);
  line('Edit · weekly.ts · completed').click();
  assert.deepEqual(asked(), [0, 0, 0, 0]);
});

test('the line of a tool says what it is about, without the rest of its path', () => {
  for (const [args, subject] of [
    ['{"command":"npm run build\\nnpm run lint"}', 'npm run build'], ['{"file_path":"/home/someone/work/src/weekly.ts","content":"x"}', 'weekly.ts'],
    ['{"file_path":"C:\\\\work\\\\weekly.ts"}', 'weekly.ts'], ['{"pattern":"TODO","path":"src"}', 'TODO'],
    ['{"command":"npm ru', 'npm ru'], ['{"command":"caf\\u00', 'caf'], ['{"command":"a\\', 'a'],
    ['{"other":1}', undefined], ['', undefined], ['{"command":""}', undefined],
  ] as const) assert.equal(subjectOf(args), subject, args);
  assert.equal(subjectOf(JSON.stringify({ command: '👋'.repeat(300) })), '👋'.repeat(120));
});

test('nothing of the workstation names a message, and only what changes is drawn again', (t) => {
  const { root, element, render } = mounted(t);
  const model = projection();
  for (const event of weeklyReport('0f8fad5b-d9cb-469f-a165-70867728950e')) model.apply(event);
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

test('a permission is read here and answered elsewhere', (t) => {
  const { root, element, render } = mounted(t);
  const card = () => element.props.messages[1].blocks.at(-1);
  render(turnsOf(saveReport()), { working: true });
  assert.deepEqual([card().choices, card().controlled, card().cancelValue, card().disabled, card().value], [[], true, null, true, undefined]);
  assert.match(root.textContent!, /Permission requested.*Write.*reports\/weekly\.svg.*Its choices do not reach this page.*Answer in the terminal or on the workstation/s);
  const resolved = (outcome: string) => {
    const event = { type: 'status', streamId: 'report', sequence: 99, data: { state: 'approval_resolved', displayId: 'save', outcome } } as ChatEvent;
    render(turnsOf([...saveReport(), event]), { working: true });
    return card().value;
  };
  assert.equal(resolved('allow-once'), 'made on the workstation', 'a choice is not said without its words');
  assert.equal(resolved('cancelled'), 'cancelled');
  render(turnsOf(saveReport('late', Date.now() - 1)), { working: true });
  assert.match(card().value, /expired/);
  render(turnsOf(saveReport('over')));
  assert.match(card().value, /expired/, 'nor after the end of its turn');
});

test('the top of the conversation offers what comes before, or says that it cannot be read', (t) => {
  let asked = 0;
  const { root, render, line } = mounted(t, () => { asked++; });
  const messages = turnsOf(weeklyReport());
  render(messages, { older: 'offered' });
  line('Earlier messages').click();
  render(messages, { older: 'loading' });
  line('Loading earlier messages…').click();
  assert.equal(line('Loading earlier messages…').getAttribute('aria-disabled'), 'true', 'it keeps the focus while it waits');
  render(messages, { older: 'failed' });
  line('Earlier messages did not load. Try again').click();
  assert.equal(asked, 2);
  render(messages, { older: 'unknown' });
  same(root.querySelector('button:not([aria-expanded])'), null, 'nothing is offered before the site says that something came before');
  render(messages, { older: 'refused' });
  assert.match(root.querySelector('article')!.textContent!, /^If there are messages before this one, they cannot be read here/);
  same(root.querySelector('button:not([aria-expanded])'), null);
  render([{ ...messages[0], gap: true }, messages[1]]);
  assert.match(root.querySelector('article')!.textContent!, /^Messages are missing here/);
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
  let atTop = false;
  Object.defineProperties(element, {
    atBottom: { get: () => atBottom }, atTop: { get: () => atTop },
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
  // At the very top, a word on what came before shows above the first line, unless older messages take that place.
  atTop = true;
  view.keep(undefined, () => render(turnsOf(whole.events), { older: 'failed' }));
  assert.equal(restored.length, 1);
  view.keep(undefined, () => render([...turnsOf(weeklyReport()), ...turnsOf(whole.events)]));
  assert.deepEqual(restored[1], anchor);
});
