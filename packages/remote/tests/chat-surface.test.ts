import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Given } from '../src/ui/chat/answers.ts';
import { retireMissingEchoes, type Delivery } from '../src/ui/chat/delivery.ts';
import { turnsOf, type Permission, type Tool } from '../src/ui/chat/model.ts';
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
    return state.messages.flatMap(({ blocks }) => blocks).find(({ type }) => type === 'permission') as RequestBlock;
  }
  function choose({ id }: RequestBlock, value: string) {
    events.dispatchEvent(new CustomEvent('st-permission-choice', { detail: { toolCallId: id, value } }));
  }
  return { answers, render, choose, approval: () => view.approval, blocks: () => state.messages.flatMap(({ blocks }) => blocks) };
}

test('the projected card refuses stale gestures, unavailable handles and lifetime grants', () => {
  const { answers, render, choose, approval } = surface();
  const offer = permission();
  const first = render(offer);
  assert.equal(approval(), 'chat.approval');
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

test('a matched delivery leaves with its evicted turn, while an unresolved send stays', () => {
  const { render, blocks } = surface();
  const offer = permission();
  const deliveries: Delivery[] = [
    { id: 1, content: 'Typed send', status: 'applied', echo: 'user:first', after: 'assistant:old' },
    { id: 2, content: 'Direct send', status: 'applied', inputId: 'input', after: 'assistant:old' },
    { id: 3, content: 'Still uncertain', status: 'unconfirmed', after: 'assistant:old' },
  ];
  const read = deliveries.slice(0, 2).map(({ content, inputId }, index) => ({
    key: index ? 'user:second' : 'user:first', role: 'user' as const, version: '1', inputId,
    blocks: [{ type: 'text' as const, key: 'text', text: content, cut: false }],
  }));
  const openTurn = { key: 'live', role: 'assistant' as const, blocks: [offer], version: '1' };
  const words = () => blocks().flatMap(block => block.type === 'text' ? [block.text] : []);
  retireMissingEchoes(deliveries, read);
  render(offer, { deliveries, messages: [...read, openTurn] });
  assert.deepEqual(words(), ['Typed send', 'Direct send', 'Still uncertain']);
  render(offer, { deliveries, messages: [openTurn] });
  assert.deepEqual(words(), ['Still uncertain']);
  retireMissingEchoes(deliveries, [openTurn]);
  assert.deepEqual(deliveries.map(({ id }) => id), [3]);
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

test('an applied answer leaves only its receipt after the question expires or a newer turn arrives', (t) => {
  const input = { questions: [{ header: 'Build', question: 'Which one?', options: [{ label: 'A', description: '' }] }] };
  const request = permission('AskUserQuestion', input);
  const { render } = surface();
  const given = (): Given => ({ value: 'deny', open: false, lost: false, said: ['chat.answer.applied'], submitted: { request: request.target } });
  const options = { requests: [], answerable: [], given };
  const asked = { key: 'private-turn', role: 'assistant' as const, blocks: [request], version: '1' };
  const next = { key: 'newer', role: 'assistant' as const, blocks: [], version: '2' };
  assert.equal(render(request, options).questions?.length, 1, 'a current question stays visible after the offer is withdrawn');
  const older = render(request, { ...options, messages: [asked, next] });
  assert.deepEqual([older.questions, older.labels.title, older.delivery], [undefined, '', 'chat.answer.applied']);
  assert.equal(render(request, options).questions?.length, 1);
  t.mock.method(Date, 'now', () => request.expiresAt);
  const expired = render(request, options);
  assert.deepEqual([expired.questions, expired.labels.title, expired.delivery], [undefined, '', 'chat.answer.applied']);
});

test('one complete question preserves option order and cannot grant outside that list', () => {
  const { answers, render, choose, approval } = surface();
  const question = { header: 'System', question: 'Where?', multiSelect: false,
    options: [{ label: 'Zulu', description: 'First' }, { label: 'Alpha', description: 'Second' }] };
  const card = render(permission('AskUserQuestion', { questions: [question] }));
  assert.equal(approval(), 'chat.question');
  assert.deepEqual(card.questions?.map(({ options }) => options.map(({ label, value }) => [label, value])), [[['Zulu', '0'], ['Alpha', '1']]]);
  for (const value of ['allow-once', '1', 'free', '[]', '[{"options":[2]}]', '[{"options":[0,1]}]', '[{"options":[1]},{"options":[0]}]', '[{"options":[1]}]']) choose(card, value);
  assert.deepEqual(answers, ['[{"options":[1]}]']);
  for (const questions of [[{ ...question, options: [] }], [question, question], [question, { ...question, question: 'Why?', more: 'x' }]]) {
    const unsupported = surface().render(permission('AskUserQuestion', { questions }));
    assert.equal(unsupported.disabled, true);
    assert.deepEqual(unsupported.choices, []);
  }
});

test('only the question call without a card says to answer on the workstation', () => {
  const input = { questions: [{ header: 'Build', question: 'Which one?', options: [{ label: 'A', description: '' }] }] };
  const offered = permission('AskUserQuestion', input);
  const messages = turnsOf([
    ...['first', 'second'].map(id => ({ type: 'tool_call_start', streamId: 'private-turn',
      data: { tool_call_id: id, name: offered.tool, args: offered.target } })),
    { type: 'status', streamId: 'private-turn', data: { state: 'approval_required', displayId: 'private-id',
      toolCallId: 'first', toolName: offered.tool, target: offered.target, detail: offered.detail, expiresAt: offered.expiresAt,
      approvalId: offered.card!.approvalId, argsDigest: offered.card!.argsDigest } },
  ]);
  const request = messages[0].blocks.find((block): block is Permission => block.type === 'permission')!;
  const { render, blocks } = surface();
  for (const submitted of [false, true]) {
    const card = render(request, { messages, answerable: submitted ? [] : [request], given: submitted
      ? () => ({ value: 'deny', open: false, lost: false, said: ['chat.answer.sent'], submitted: { request: offered.target } })
      : undefined });
    assert.equal(card.disabled, submitted);
    assert.deepEqual(blocks().flatMap(block => block.type === 'tool-call' ? [block.question?.instruction] : []),
      [undefined, 'Answer on your workstation.']);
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
  const turn = (key: string, blocks: (Permission | Tool)[], end?: string) => ({ key: 'private-' + key, role: 'assistant' as const, blocks, end, version: '1' });
  const read = (offer: Partial<Permission>, calls: Tool[] = [], end?: string) => {
    const request = { ...permission('AskUserQuestion', input), card: undefined, ...offer };
    const [shown, apart] = [[turn('turn', [...calls, request], end)], [turn('turn', calls, end), turn('ask', [request])]].map((messages) => {
      const { args = [], choices, disabled, toolName, detail, target, notice, labels } = surface().render(request, { answerable: [], messages });
      assert.deepEqual([choices, disabled, labels.fallbackAction], [[], true, 'Answer on your workstation.']);
      const said = args.map(arg => [arg.name, ...'lines' in arg ? arg.lines.map(({ text, description }) => String(text) + (description ?? '')) : []]);
      return { toolName, title: labels.title, said, detail, target, notice };
    });
    assert.deepEqual(apart, shown, 'the same when the request has a turn of its own');
    return shown;
  };
  const whole = { toolName: 'AskUserQuestion', title: 'The agent is asking you a question', said: [['System', 'Where?', '• Zulu — First', '• Alpha'], ['Why', 'Why there?']], detail: '', target: '', notice: undefined };
  const labels = { detail: 'Where? Why there?', target: 'Zulu, Alpha' };
  assert.deepEqual(read({}), whole, 'the request has them, and nobody takes an answer');
  assert.deepEqual(read(labels, [call()]), whole, 'the request has their options alone');
  for (const [calls, end] of [[[call({ status: 'completed' })]], [[call()], 'stop'], [[]]] as const) assert.deepEqual(read(labels, [...calls], end), { ...whole, said: [], ...labels }, 'no call waits');
  const [unknown, prompt] = ['input needed', 'permission prompt'].map((detail) => ({ tool: 'unknown', target: 'terminal', detail }));
  const before = call({ args: '{"questions":[{"question":"Before?"}]}', status: 'completed' });
  for (const wait of [unknown, prompt]) assert.deepEqual(read(wait, [before, call()]), whole, 'nobody says that it is a question');
  assert.equal(read(unknown, [call({ cut: true })]).notice, 'The rest is on your workstation.');
  const bash = call({ name: 'Bash' });
  assert.deepEqual(read(unknown, [call(), bash]), whole);
  assert.equal(read(prompt, [call(), bash]).title, 'The agent is waiting for your permission', 'the other call can be the one that waits');
  assert.equal(read(unknown, [bash]).title, 'The agent is waiting for your answer');
  const { render } = surface();
  const request = { ...permission('AskUserQuestion', input), card: undefined, ...unknown };
  const cards = [[bash], [bash, call()]].map((calls, at) =>
    render(request, { answerable: [], messages: [{ ...turn('turn', calls), version: String(at) }, turn('ask', [request])] }));
  assert.deepEqual([cards.map(({ args }) => args?.length), cards[0].id === cards[1].id], [[undefined, 2], true], 'the call can be told after its request');

  const workstation = surface();
  const oneCall = [turn('turn', [call()]), turn('ask', [request])];
  const isCovered = () => workstation.blocks().some(block => block.type === 'tool-call' && block.coveredByQuestion);
  workstation.render(request, { answerable: [], messages: oneCall });
  assert.deepEqual([workstation.approval(), isCovered()], ['chat.ask.terminal', true]);
  workstation.render(request, { requests: [], answerable: [], messages: oneCall });
  assert.deepEqual([workstation.approval(), isCovered()], ['chat.approval', false]);

  const mixed = surface();
  const unclear = { ...request, ...prompt };
  const another = call({ key: 'tool:another', args: JSON.stringify({ questions: [{ question: 'Which week?' }] }) });
  const questions = () => mixed.blocks().flatMap(block => block.type === 'tool-call' && block.question ? [block.question] : []);
  const messages = [turn('turn', [bash, call(), another]), turn('ask', [unclear])];
  const generic = mixed.render(unclear, { answerable: [], messages: [turn('turn', [bash, call()]), messages[1]] });
  assert.deepEqual([generic.labels.title, generic.choices, questions().length], ['The agent is waiting for your permission', [], 1]);
  mixed.render(unclear, { answerable: [], messages: [{ ...messages[0], version: '2' }, messages[1]] });
  assert.equal(questions().length, 2);
  assert.match(JSON.stringify(questions()[0].args), /Where\?.*Zulu/);
  assert.match(JSON.stringify(questions()[1].args), /Which week\?/);
  assert.deepEqual(questions().map(({ instruction }) => instruction), Array(2).fill('Answer on your workstation.'));
  mixed.render(unclear, { requests: [], answerable: [], messages });
  assert.deepEqual(questions(), []);
});
