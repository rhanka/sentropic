import assert from 'node:assert/strict';
import { test } from 'node:test';
import { askedOf, questionsTold, requestOf } from '../src/ui/chat/request.ts';

const ask = (args: unknown) => requestOf(JSON.stringify(args), 'File');
/** The lines of a change as a person reads them: what goes, what comes, what stays. */
const read = (json: string) => requestOf(json, 'File').map((part) => 'text' in part ? `${part.name}: ${part.text}`
  : part.lines.map(({ text, change }) => (change === 'removed' ? '- ' : change === 'added' ? '+ ' : '  ') + text).join('\n'));
const file_path = '/home/zoe/report/src/weekly.ts';

test('a change shows its file, then the lines that go and the ones that come, between those that stay', () => {
  const change = { replace_all: false, file_path, old_string: 'open();\nrows.slice(-6);\nclose();\n', new_string: 'open();\nrows.slice(-7);\nsum(rows);\nclose();\n' };
  assert.deepEqual(read(JSON.stringify(change)), [
    `File: ${file_path}`, '  open();\n- rows.slice(-6);\n+ rows.slice(-7);\n+ sum(rows);\n  close();\n  ',
  ]);
  const linesOf = (old_string: string, new_string: string) => read(JSON.stringify({ old_string, new_string }));
  assert.deepEqual(linesOf('a\nb', ''), ['- a\n- b'], 'lines that go');
  assert.deepEqual(linesOf('', 'a'), ['+ a'], 'lines that come');
  assert.deepEqual(linesOf('a', 'a\na'), ['  a\n+ a'], 'no line is told twice');
  assert.deepEqual(linesOf('a\r\nb', 'a\r\nc'), ['  a\n- b\n+ c']);
  assert.deepEqual(read(JSON.stringify({ ...change, replace_all: true })).slice(0, 2), [`File: ${file_path}`, 'replace_all: true']);
  assert.deepEqual(read(JSON.stringify({ file_path, edits: [{ old_string: 'a', new_string: 'b' }, { old_string: 'c', new_string: 'd', replace_all: true }] })),
    [`File: ${file_path}`, '- a\n+ b', 'replace_all: true', '- c\n+ d']);
});

test('a written file shows its lines, and any other request its arguments, without a brace', () => {
  assert.deepEqual(ask({ content: '# Legend\n\n"Seven" days', file_path }), [
    { name: 'File', text: file_path }, { name: 'content', lines: [{ text: '# Legend' }, { text: '' }, { text: '"Seven" days' }] },
  ]);
  assert.deepEqual(ask({ cell_id: 'c1', notebook_path: 'week.ipynb', new_source: 'sum(rows)' }).map(({ name }) => name), ['File', 'cell_id', 'new_source']);
  assert.deepEqual(read('{"command":"make test","timeout":5000,"run_in_background":false}'), ['command: make test', 'timeout: 5000', 'run_in_background: false']);
  assert.deepEqual(read(JSON.stringify({ todos: [{ content: 'Count the days', status: 'pending' }, 'Draw'], none: [], nothing: null })), [
    '  -\n    content: Count the days\n    status: pending\n  - Draw', 'none: ', 'nothing: null',
  ]);
  assert.deepEqual([ask({}), requestOf('', 'File')], [[], []], 'nothing was asked');
  assert.deepEqual([read('make test'), ask(['a', 'b'])], [['undefined: make test'], [{ name: '0', text: 'a' }, { name: '1', text: 'b' }]]);
});

test('a request writes out what an eye cannot see, in a name, in a text and in a change', () => {
  assert.deepEqual(read(JSON.stringify({ file_path: 'work/\u202etxt.exe', ['no\u200bte']: 'one\u00a0day\r\ntwo\tdays', list: [{ ['\u2066key']: '\x1b[2K' }] })), [
    'File: work/\\u202etxt.exe', '  one\\u00a0day\n  two\tdays', '  -\n    \\u2066key: \\u001b[2K',
  ]);
  assert.deepEqual(ask({ ['no\u200bte']: 'x' }), [{ name: 'no\\u200bte', text: 'x' }]);
  assert.deepEqual(read(JSON.stringify({ old_string: 'ls\nrm x', new_string: 'ls\nrm\u200b x' })), ['  ls\n- rm x\n+ rm\\u200b x']);
  assert.deepEqual(read('ma\u202eke'), ['undefined: ma\\u202eke']);
});

test('a request whose end is missing shows what came', () => {
  const whole = JSON.stringify({ file_path, old_string: 'say("\\é");\nb', new_string: 'c' });
  for (let length = 0; length <= whole.length; length++) {
    const shown = read(whole.slice(0, length)).join('\n');
    assert.doesNotMatch(shown, /[{}]|undefined|_string/, whole.slice(0, length));
  }
  assert.deepEqual(read(whole.slice(0, whole.indexOf('\\nb'))), [`File: ${file_path}`, '- say("\\é");']);
  assert.deepEqual(read('{"command":"caf\\u00'), ['command: caf']);
  assert.deepEqual(read('{"command":"a\\'), ['command: a']);
  assert.deepEqual(read('{"command":"C:\\\\'), ['command: C:\\']);
  assert.deepEqual(read('{"command":"ls","descr'), ['command: ls']);
  assert.deepEqual(read('{"command":"ls","timeout":'), ['command: ls']);
  for (const number of ['5', '50', '-1.5', '2e3', '1e']) assert.deepEqual(read('{"command":"ls","timeout":' + number), ['command: ls'], number + ' can go on');
  assert.deepEqual([read('{"timeout":50,'), read('{"timeout":50 '), read('{"all":true'), read('{"list":[10,2')], [['timeout: 50'], ['timeout: 50'], ['all: true'], ['list: - 10']]);
  assert.deepEqual(read('{"edits":[{"old_string":"a","new_string":"b"},{"old_st'), ['- a\n+ b']);
});

test('a request of any depth and of any shape can be read, at once', () => {
  const start = performance.now();
  for (const levels of [5_000, 100_000]) for (const [open, close] of [['[', ']'], ['{"a":', '}'], ['{"edits":[', ']}']]) {
    for (const end of [close.repeat(levels), '']) {
      const [shown, ...others] = read(open.repeat(levels) + '"x"' + end);
      assert.deepEqual(others, []);
      assert.match(shown, /^[^{}[\]"]{1,400}…$/, `${levels} times ${open}`);
    }
  }
  assert.ok(performance.now() - start < 2_000, 'a person who opens it does not wait');
  assert.deepEqual(read('{"old_string":{"toString":1},"new_string":[{"a":1}]}'), ['- toString: 1\n+ -\n+   a: 1']);
  assert.deepEqual(read('{"file_path":{"toString":null},"edits":[null,{"edits":"b"}]}'), ['File: toString: null', 'edit: null', 'edits: b']);
});

/** A request that is answered on the page. A sign that no one sees has a mark of its own, named here by its code. */
const asked = (tool: string, args: unknown) => askedOf(tool, typeof args === 'string' ? args : JSON.stringify(args), 'File', (code) => code);
const edit = { replace_all: false, file_path, old_string: 'a', new_string: 'b' };
const question = { question: 'Which one?', header: 'Base', multiSelect: false, options: [{ label: 'A', description: 'First' }, { label: 'B', description: '' }] };

test('a request that is answered on the page is shown whole: what this page does not know leaves it without a button', () => {
  const names = (tool: string, args: unknown) => asked(tool, args)!.args.map((arg) => arg.name ?? 'change');
  assert.deepEqual(names('Edit', edit), ['File', 'change', 'replace_all'], 'what is off makes nothing wider');
  assert.deepEqual(names('Edit', { ...edit, replace_all: true }), ['replace_all', 'File', 'change']);
  assert.deepEqual(names('Bash', { command: 'ls', description: '', timeout: 5, run_in_background: true }), ['run_in_background', 'command', 'description', 'timeout']);
  assert.deepEqual(names('WebFetch', { offset: 0, prompt: 'b', url: 'a' }), ['url', 'prompt', 'offset']);
  assert.deepEqual(asked('AskUserQuestion', { questions: [question] }), {
    args: [{ name: 'Base', lines: [{ text: 'Which one?', prompt: true }, { text: '• A', description: ' — First' }, { text: '• B' }] }],
    questions: [{ header: 'Base', question: 'Which one?', multiSelect: false, freeText: true,
      options: [{ value: '0', label: 'A', description: 'First' }, { value: '1', label: 'B', description: '' }] }],
  });
  const [option] = question.options;
  for (const [tool, args] of [
    ['Bash', '{"command":"ls"'], ['Bash', '{"command":"ls",}'], ['Bash', ''], ['Bash', 'null'], ['Bash', '["ls"]'], ['Bash', '[]'], ['Bash', '{"command":"ls","__proto__":1}'],
    ['Bash', {}], ['Bash', { command: 'ls', env: 'A=1' }], ['Bash', { command: 'ls', toString: 'a' }], ['Edit', { file_path, old_string: 'a' }], ['Write', { content: 'a' }],
    ['WebFetch', { url: 'a', prompt: 'b', headers: 'c' }], ['Read', { file_path }], ['constructor', { command: 'ls' }],
    ...[{ questions: [] }, { questions: [question, question] }, { questions: question }, { questions: [question], answers: {} }, { questions: [null] },
      ...[{ options: [] }, { options: [{ ...option, preview: 'x' }] }, { options: [option, 'B'] }, { more: 'x' }, { header: undefined }]
        .map((other) => ({ questions: [{ ...question, ...other }] }))].map((args) => ['AskUserQuestion', args] as const),
  ] as const) assert.equal(asked(tool, args), undefined, tool + ' ' + JSON.stringify(args));
});

test('a field in another form than its own leaves a request without a button: "false" is not false', () => {
  const forms: [string, object, Record<string, readonly unknown[]>][] = [
    ['Bash', { command: 'ls' }, {
      command: [['ls'], 5, '', ' \n'], description: [5, null], timeout: ['120', null, -1, 0.5, 2 ** 53, { a: 1 }],
      run_in_background: ['false', 'yes', 0, null], dangerouslyDisableSandbox: ['false', 1],
    }],
    ['Edit', edit, { file_path: ['', 1], old_string: [1, null], new_string: [true], replace_all: ['false', 0, null] }],
    ['Write', { file_path, content: '' }, { file_path: [' '], content: [5, null, ['a']] }],
    ['WebFetch', { url: 'a', prompt: 'b' }, { url: [''], prompt: [true, ''], offset: ['5', -1] }],
  ];
  for (const [tool, args, fields] of forms) {
    assert.ok(asked(tool, args), tool);
    for (const [name, values] of Object.entries(fields)) for (const value of values) assert.equal(asked(tool, { ...args, [name]: value }), undefined, `${tool} ${name}: ${JSON.stringify(value)}`);
  }
  assert.equal(asked('Bash', '{"command":"ls","timeout":1e999}'), undefined, 'no number that is not finite');
  const other = (more: object) => asked('AskUserQuestion', { questions: [{ ...question, ...more }] });
  for (const more of [{ question: 1 }, { question: ' ' }, { header: 1 }, { header: '' }, { multiSelect: 'false' }, { multiSelect: null }, { options: 'A' },
    ...[{ label: 5, description: '' }, { label: '', description: '' }, { label: 'A', description: 5 }, { label: 'A' }].map((option) => ({ options: [option] }))]) {
    assert.equal(other(more), undefined, JSON.stringify(more));
  }
});

test('a question has a button for each option that an answer can name, and none when two of them look alike', () => {
  const shown = (options: object[]) => asked('AskUserQuestion', { questions: [{ ...question, options }] })?.questions?.[0].options.map(({ value }) => value);
  const many = (count: number) => Array.from({ length: count }, (_, at) => ({ label: 'Option ' + at, description: '' }));
  assert.deepEqual([shown(many(64))!.at(-1), shown(many(65))], ['63', undefined], 'an answer names a place from 0 to 63');
  assert.equal(shown([{ label: 'A', description: 'x' }, { label: 'A', description: 'x' }]), undefined);
  assert.equal(shown([{ label: 'A', description: 'x' }, { label: 'A ', description: 'y' }]), undefined, 'Claude is given the label alone');
});

test('one call asks up to four questions, with one choice or several, and none that Claude could take for another', () => {
  const ask = (at: number, more: object = {}) => ({ ...question, header: 'H' + at, question: at + '?', ...more });
  const read = (...questions: object[]) => asked('AskUserQuestion', { questions })?.questions?.map(({ header, multiSelect, options }) => [header, multiSelect, options.length]);
  assert.deepEqual(read(ask(1), ask(2, { multiSelect: true }), ask(3, { multiSelect: undefined }), ask(4, { options: question.options.slice(1) })),
    [['H1', false, 2], ['H2', true, 2], ['H3', false, 2], ['H4', false, 1]], 'in their order');
  assert.equal(read(...[1, 2, 3, 4, 5].map((at) => ask(at))), undefined, 'the workstation takes four answers');
  assert.equal(read(ask(1), ask(2, { question: '1? ' })), undefined, 'an answer goes to the text of its question');
  assert.equal(read(ask(1), ask(2, { options: [] })), undefined, 'one that cannot be answered leaves them all to the workstation');
  const comma = { options: [{ label: 'A, then B', description: '' }] };
  assert.deepEqual([read(ask(1, comma)), read(ask(1, { ...comma, multiSelect: true }))], [[['H1', false, 1]], undefined], 'several labels are one text for Claude');
});

test('the questions of a call can be read whole when they are not answered on the page', () => {
  const told = (json: string) => questionsTold(json, (code) => code).map((arg) => [arg.name, ...'lines' in arg ? arg.lines : []]);
  const [first] = question.options;
  const call = { questions: [{ ...question, multiSelect: true, options: [{ ...first, preview: '<b>' }, { label: 'B, C' }] }, { question: 'Why?\nSay it.' }], metadata: {} };
  const whole = [['Base', { text: 'Which one?', prompt: true }, { text: '• A', description: ' — First' }, { text: '• B, C' }],
    [undefined, { text: 'Why?', prompt: true }, { text: 'Say it.', prompt: true }]];
  assert.deepEqual(told(JSON.stringify(call)), whole, 'also with what this page cannot answer');
  assert.deepEqual(told(JSON.stringify(call).slice(0, -22)), [whole[0], [undefined, { text: 'Why?', prompt: true }, { text: 'Say', prompt: true }]], 'the end is on its way, or was cut');
  for (const json of ['', '{', '[]', 'null', '{"questions":5}', '{"questions":[1,{"question":" "}]}', '{"command":"ls"}']) assert.deepEqual(told(json), [], json);
});

test('a sign that no one sees never looks like the same letters typed in the request', () => {
  const [space, back] = [{ text: '\\u00a0', name: 'U+00A0' }, { text: '\\r', name: 'U+000D' }];
  const command = (words: string) => asked('Bash', { command: words })!.args[0];
  assert.deepEqual(command('a\u00a0b\\u00a0'), { name: 'command', text: [{ text: 'a' }, space, { text: 'b\\u00a0' }] });
  assert.deepEqual(command('ls\\r\r\nrm x\r'), { name: 'command', lines: [{ text: [{ text: 'ls\\r' }, back] }, { text: [{ text: 'rm x' }, back] }] });
  const change = (old_string: string, new_string: string) => asked('Edit', { ...edit, old_string, new_string })!.args[1];
  assert.deepEqual(change('a\n', 'a\r\n'),
    { lines: [{ text: 'a', change: 'removed' }, { text: [{ text: 'a' }, back], change: 'added' }, { text: '' }] }, 'a change that no eye would see');
  assert.deepEqual(change('\u00a0', '\\u00a0'), { lines: [{ text: [space], change: 'removed' }, { text: '\\u00a0', change: 'added' }] }, 'one put in the place of the other');
  assert.deepEqual(asked('AskUserQuestion', { questions: [{ ...question, header: 'Base\u00a0', question: '\u00a0?', options: [{ label: 'A', description: '\r' }, { label: 'B\u00a0', description: '' }] }] }),
    { args: [{ name: [{ text: 'Base' }, space], lines: [{ text: [space, { text: '?' }], prompt: true },
      { text: '• A', description: [{ text: ' — ' }, back] }, { text: [{ text: '• B' }, space] }] }],
      questions: [{ header: [{ text: 'Base' }, space], question: [space, { text: '?' }], multiSelect: false, freeText: true,
        options: [{ value: '0', label: 'A', description: [back] }, { value: '1', label: [{ text: 'B' }, space], description: '' }] }] });
  // Fillers that are blank, joints, marks of direction, variants, labels, private signs, half a letter.
  for (const sign of ['\u115f', '\u1160', '\u3164', '\uffa0', '\u2800', '\u200b', '\u00ad', '\u202e', '\u2066', '\ufe0f', '\u2028', '\u3000', '\x1b', '\x7f', '\ue000', '\u{e0061}', '\ud800']) {
    const name = 'U+' + sign.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0');
    const written = sign.split('').map((unit) => '\\u' + unit.charCodeAt(0).toString(16).padStart(4, '0')).join('');
    assert.deepEqual(command(`a${sign}b`), { name: 'command', text: [{ text: 'a' }, { text: written, name }, { text: 'b' }] }, name);
  }
  assert.deepEqual(command('été 📦\t"x"'), { name: 'command', text: 'été 📦\t"x"' });
});
