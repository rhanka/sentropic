import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Given } from '../src/ui/chat/answers.ts';
import type { Permission, Tool } from '../src/ui/chat/model.ts';
import { threadView, type Reading, type RequestBlock } from '../src/ui/chat/thread.ts';
import type { ThreadProperties } from '../src/ui/ds/contract.ts';

function permission(tool = 'Bash', input: unknown = { command: 'pwd' }): Permission {
  const request = JSON.stringify(input);
  return {
    type: 'permission', key: 'private-key', tool, detail: 'Review', target: request,
    scope: 'once', expiresAt: Date.now() + 60_000, cut: false,
    card: { approvalId: 'private-id', argsDigest: 'a'.repeat(64), request },
  };
}

// Drive the same surface the Svelte conversation registers with the session.
function surface() {
  let state: ThreadProperties;
  const answers: string[] = [];
  const parent = {
    ownerDocument: { documentElement: { lang: 'en' }, createElement: () => ({ setAttribute() {} }) },
    append() {},
  } as unknown as HTMLElement;
  const events = Object.assign(new EventTarget(), {
    assign(next: ThreadProperties) { state = next; },
    hidden: false, atBottom: true, captureAnchor: () => null, restoreAnchor: () => false, scrollToLatest() {},
  });
  const view = threadView(parent, () => {}, (_, value) => answers.push(value), events);
  function render(offer: Permission, overrides: Partial<Reading> = {}) {
    view.render({
      messages: [{ key: 'private-turn', role: 'assistant', blocks: [offer], version: '1' }],
      working: true, agent: '', older: 'none', requests: [offer], answerable: [offer], revision: 4, ...overrides,
    });
    assert.doesNotMatch(JSON.stringify(state), /private-|a{64}/);
    return state.messages[0].blocks[0] as RequestBlock;
  }
  function choose({ id }: RequestBlock, value: string) {
    events.dispatchEvent(new CustomEvent('st-permission-choice', { detail: { toolCallId: id, value } }));
  }
  return { answers, render, choose };
}

test('the projected card refuses stale gestures, unavailable handles and lifetime grants', () => {
  const { answers, render, choose } = surface();
  const offer = permission();
  const first = render(offer);
  assert.deepEqual(first.choices.map(choice => choice.value), ['allow-once', 'deny']);
  assert.equal(first.chosen, undefined);
  const next = render(offer, { revision: 5 });
  assert.notEqual(next.id, first.id);
  choose(first, 'deny');
  choose(next, 'always');
  assert.deepEqual(answers, []);
  choose(next, 'allow-once');
  const offline = render(offer, { revision: 5, answerable: [] });
  assert.equal(offline.disabled, true);
  assert.equal(offline.choices.length, 0);
  choose(next, 'deny');
  assert.deepEqual(answers, ['allow-once']);
});

test('a pending answer blocks repeat taps and carries no final receipt until applied', () => {
  const { answers, render, choose } = surface();
  const offer = permission();
  const sent: Given = { open: false, lost: false, value: 'deny', said: ['chat.answer.sent'] };
  const pending = render(offer, { given: () => sent });
  choose(pending, 'allow-once');
  assert.deepEqual(answers, []);
  assert.equal(pending.delivery, 'chat.answer.sent');
  const confirmed = render(offer, { given: () => ({ ...sent, said: ['chat.answer.applied'] }) });
  assert.equal(confirmed.delivery, 'chat.answer.applied');
  assert.equal(confirmed.chosen, 'deny');
});

test('one complete question preserves option order and cannot grant outside that list', () => {
  const { answers, render, choose } = surface();
  const question = { header: 'System', question: 'Where?', multiSelect: false,
    options: [{ label: 'Zulu', description: 'First' }, { label: 'Alpha', description: 'Second' }] };
  const card = render(permission('AskUserQuestion', { questions: [question] }));
  assert.deepEqual(card.questions?.map(({ options }) => options.map(({ label, value }) => [label, value])), [[['Zulu', '0'], ['Alpha', '1']]]);
  for (const value of ['allow-once', '1', 'free', '[]', '[{"options":[2]}]', '[{"options":[0,1]}]', '[{"options":[1]},{"options":[0]}]', '[{"options":[1]}]']) choose(card, value);
  assert.deepEqual(answers, ['[{"options":[1]}]']);
  for (const questions of [[{ ...question, options: [] }], [question, question], [question, { ...question, question: 'Why?', more: 'x' }]]) {
    const unsupported = surface().render(permission('AskUserQuestion', { questions }));
    assert.equal(unsupported.disabled, true);
    assert.deepEqual(unsupported.choices, []);
  }
});

test('the answers to several questions leave together, and none of them alone', () => {
  const { answers, render, choose } = surface();
  const ask = (header: string, multiSelect: boolean) => ({ header, question: header + '?', multiSelect, options: ['A', 'B', 'C'].map(label => ({ label, description: '' })) });
  const card = render(permission('AskUserQuestion', { questions: [ask('One', false), ask('Several', true), ask('Words', false)] }));
  assert.deepEqual(card.questions?.map(({ header, multiSelect }) => [header, multiSelect]), [['One', false], ['Several', true], ['Words', false]]);
  assert.deepEqual(card.choices.map(({ value }) => value), ['deny']);
  const good = [{ options: [2] }, { options: [0, 2] }, { options: [], words: 'Later, in 2027' }];
  for (const value of [good.slice(0, 2), [good[1], good[0], good[2]], good]) choose(card, JSON.stringify(value));
  assert.deepEqual(answers, [JSON.stringify(good)]);
});

test('a question that is not answered here is read whole, from its request or else from the call that still waits', () => {
  const options = [{ label: 'Zulu', description: 'First', preview: '<b>' }, { label: 'Alpha', description: '' }];
  const input = { questions: [{ header: 'System', question: 'Where?', multiSelect: true, options }, { header: 'Why', question: 'Why there?', options: [] }] };
  const call = (more: Partial<Tool> = {}): Tool => ({ type: 'tool-call', key: 'tool:' + JSON.stringify(more), name: 'AskUserQuestion', args: JSON.stringify(input), status: 'running', cut: false, ...more });
  const read = (offer: Partial<Permission>, ...calls: Tool[]) => {
    const request = { ...permission('AskUserQuestion', input), card: undefined, ...offer };
    const blocks = [request, ...calls];
    const { args = [], choices, disabled, toolName, detail, target, notice, labels } = surface().render(request, { answerable: [], messages: [{ key: 'private-turn', role: 'assistant', blocks, version: '1' }] });
    assert.deepEqual([choices, disabled, labels.fallbackAction], [[], true, 'Answer in the session, on your workstation.']);
    return { toolName, title: labels.title, said: args.map((arg) => [arg.name, ...'lines' in arg ? arg.lines.map(({ text }) => text) : []]), detail, target, notice };
  };
  const whole = { toolName: 'AskUserQuestion', title: 'The agent is asking you a question', said: [['System', 'Where?', '• Zulu — First', '• Alpha'], ['Why', 'Why there?']], detail: '', target: '', notice: undefined };
  const unknown = { tool: 'unknown', detail: 'input needed', target: 'terminal' };
  const labels = { detail: 'Where? Why there?', target: 'Zulu, Alpha' };
  assert.deepEqual(read({}), whole, 'the request has them, and nobody takes an answer');
  assert.deepEqual(read(labels, call()), whole, 'the request has their options alone');
  assert.deepEqual(read(unknown, call({ args: '{"questions":[{"question":"Before?"}]}', status: 'completed' }), call()), whole, 'nobody says that it is a question');
  assert.deepEqual(read(unknown, call({ cut: true })).notice, 'The rest is on your workstation.');
  assert.deepEqual(read(labels, call({ status: 'completed' })), { ...whole, said: [], ...labels }, 'that call has its answer');
  assert.deepEqual(read({ ...unknown, detail: 'permission prompt' }, call()).title, 'The agent is waiting for your permission', 'another call waits');
  assert.deepEqual(read(unknown, call({ name: 'Bash' })).title, 'The agent is waiting for your answer');
});
