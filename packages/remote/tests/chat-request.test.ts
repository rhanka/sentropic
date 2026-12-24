import assert from 'node:assert/strict';
import { test } from 'node:test';
import { askedOf, requestOf } from '../src/ui/chat/request.ts';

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

test('a request that is answered on the page is shown whole: what this page does not know leaves it without a button', () => {
  const asked = (tool: string, args: unknown) => askedOf(tool, typeof args === 'string' ? args : JSON.stringify(args), 'File');
  const names = (tool: string, args: unknown) => asked(tool, args)!.args.map((arg) => arg.name ?? 'change');
  const edit = { replace_all: false, file_path, old_string: 'a', new_string: 'b' };
  assert.deepEqual(names('Edit', edit), ['File', 'change', 'replace_all'], 'what is off makes nothing wider');
  assert.deepEqual(names('Edit', { ...edit, replace_all: true }), ['replace_all', 'File', 'change']);
  assert.deepEqual(names('Bash', { command: 'ls', timeout: 5, run_in_background: 'yes' }), ['run_in_background', 'command', 'timeout']);
  assert.deepEqual(asked('Bash', { command: 'ls\r\nrm x\r' })!.args, [{ name: 'command', lines: [{ text: 'ls\\r' }, { text: 'rm x\\r' }] }]);
  assert.deepEqual(asked('Edit', { ...edit, old_string: 'a\n', new_string: 'a\r\n' })!.args[1],
    { lines: [{ text: 'a', change: 'removed' }, { text: 'a\\r', change: 'added' }, { text: '' }] }, 'a change that no eye would see');
  const question = { question: 'Which one?', header: 'Base', multiSelect: false, options: [{ label: 'A\u200b', description: 'First' }, { label: 'B' }] };
  assert.deepEqual(asked('AskUserQuestion', { questions: [question] }), { args: [{ name: 'Base', text: 'Which one?' }],
    options: [{ value: '0', label: 'A\\u200b', description: 'First' }, { value: '1', label: 'B', description: '' }] });
  const [option] = question.options;
  for (const [tool, args] of [
    ['Bash', '{"command":"ls"'], ['Bash', '{"command":"ls",}'], ['Bash', ''], ['Bash', 'null'], ['Bash', '["ls"]'], ['Bash', '{"command":"ls","__proto__":1}'],
    ['Bash', {}], ['Bash', { command: ['ls'] }], ['Bash', { command: 'ls', timeout: null }], ['Bash', { command: 'ls', timeout: { a: 1 } }], ['Bash', { command: 'ls', env: 'A=1' }],
    ['Edit', { file_path, old_string: 'a' }], ['Write', { content: 'a' }], ['WebFetch', { url: 'a', prompt: 'b', headers: 'c' }], ['Read', { file_path }], ['constructor', { command: 'ls' }],
    ...[{ questions: [] }, { questions: [question, question] }, { questions: question }, { questions: [question], answers: {} }, { questions: [null] },
      ...[{ multiSelect: true }, { options: [] }, { options: 'A' }, { options: [{ ...option, preview: 'x' }] }, { options: [option, 'B'] }, { header: 1 }, { more: 'x' }]
        .map((other) => ({ questions: [{ ...question, ...other }] }))].map((args) => ['AskUserQuestion', args] as const),
  ] as const) assert.equal(asked(tool, args), undefined, tool + ' ' + JSON.stringify(args));
});
