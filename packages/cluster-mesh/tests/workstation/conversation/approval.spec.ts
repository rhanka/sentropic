import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { details } from '../../../src/workstation/conversation/approval.js';
import { ask, waiting } from './poll.js';

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const show = (tool: string, input: object) => details({ ...ask, tool, input }, '/work')?.content;
const month = 30 * 24 * 60 * 60 * 1000;

it.each([
  ['\\u202e', '\u202e'], ['\\u200b', '\u200b'], ['\\u00a0', '\u00a0'], ['\\udb40\\udd00', '\u{e0100}'],
])('escapes %s in the full answerable target and hashes the original arguments', (escape, sign) => {
  const prefix = 'echo ' + 'x'.repeat(3000);
  const input = { command: prefix + sign + '!' };
  const id = crypto.randomUUID();
  const card = details({ ...ask, id, input }, '/work')!.exact!;
  expect(card.requestId).toBe(id);
  expect(card.target).toBe('{"command":"' + prefix + escape + '!"}');
  expect(JSON.parse(card.target)).toEqual(input);
  expect(card.argsDigest).toBe(digest(JSON.stringify(input)));
});

it('keeps indistinguishable option labels in the terminal', () => {
  const options = ['SQLite', ' SQLite '].map(label => ({ label, description: '' }));
  const input = { questions: [{ question: 'Which database?', header: 'Database', multiSelect: false, options }] };
  const request = { ...ask, id: crypto.randomUUID(), tool: 'AskUserQuestion', input };
  expect(details(request, '/work')?.exact).toBeUndefined();
  options[1]!.label = 'PostgreSQL';
  expect(details(request, '/work')?.exact?.requestId).toBe(request.id);
});

it('names the extra permissions before a plan and marks any cut in either field', () => {
  const plan = '# Ship\n' + 'x'.repeat(4000);
  const allowedPrompts = [{ tool: 'Bash', prompt: 'run tests' }, { tool: 'Bash', prompt: 'deploy\nnow' }];
  const card = show('ExitPlanMode', { plan, allowedPrompts })!;
  expect(card.detail).toContain('Bash');
  expect(card.detail).toContain('Bash "run tests"');
  expect(card.detail).toContain('deploy\\nnow');
  expect(card.target).toMatch(/^# Ship\nx+…$/);
  const many = show('ExitPlanMode', { plan, allowedPrompts: Array(500).fill(allowedPrompts[0]) })!;
  expect(many.detail).toMatch(/^Allowed prompts.*…$/);
  expect(Buffer.byteLength(JSON.stringify(many.detail)) - 2).toBeLessThanOrEqual(3000);
});

it('puts the scope of commands and edits ahead of long descriptions', () => {
  const command = { command: 'ls', description: 'x'.repeat(4000), run_in_background: true,
    dangerouslyDisableSandbox: true, timeout: 90000 };
  expect(show('Bash', command)?.detail).toMatch(/^Outside sandbox.*background.*90000.*…$/);
  expect(show('Edit', { file_path: 'file', replace_all: true })?.detail).toContain('Replace all');
  expect(show('Edit', { file_path: 'file', replace_all: false })?.detail).toBe('Edit');
  expect(show('Bash', { command: 'ls', sandbox_policy: 'none' })?.detail).toContain('sandbox_policy');
  expect(show('mcp__demo', { command: 'ls', recursive: true })?.target).toContain('recursive');
  expect(show('Grep', { pattern: 'x', path: 'here', glob: '*' })?.target).toContain('glob');
  expect(show('AskUserQuestion', { questions: [{ question: 'Q', options: [{ label: 'A', grants: ['write'] }] }] })
    ?.detail).toContain('grants');
  expect(show('ExitPlanMode', { plan: 'Try', allowedPrompts: [{ tool: 'Bash', prompt: 'read', all: true }] })
    ?.detail).toContain('"all":true');
});

it('requires an active, dated permission or input wait, and only sends a display record when enabled', async () => {
  for (const enabled of [false, true]) {
    const { status, at, put, kinds, last, poll, sent } = await waiting(8, enabled);
    put();
    for (const invalid of [{ status: 'busy' }, { status: 'idle' }, { waitingFor: 'dialog open' },
      { statusUpdatedAt: null }, { statusUpdatedAt: -1 }, { statusUpdatedAt: String(at) }]) {
      status(invalid);
      await poll(3);
    }
    expect(kinds()).toEqual([]);
    status();
    await poll(3);
    expect(kinds()).toEqual(enabled ? ['approval_required'] : []);
    if (!enabled) continue;
    const displayId = last().displayId;
    expect(displayId).toMatch(new RegExp('^ask:' + at + ':[0-9]+$'));
    expect(last()).toEqual({ displayId, toolCallId: displayId, toolName: 'Bash', target: 'ls -l',
      scope: 'ls', detail: 'List files', expiresAt: at + month, argsDigest: digest(JSON.stringify(ask.input)) });
    expect(sent[2]!.payload).toMatchObject({ turnId: 'u', sequence: 2 });
  }
});

it.each([
  ['Edit', { file_path: '/work/sub/a.txt' }, 'sub/a.txt', 'Edit'],
  ['Write', { file_path: '/work-elsewhere/a.txt' }, '/work-elsewhere/a.txt', 'Write'],
  ['WebFetch', { url: 'https://example.org/' }, 'https://example.org/', 'WebFetch'],
  ['AskUserQuestion', { questions: [{ question: 'Where?', options: [{ label: 'Here' }, { label: 'There' }] }] },
    'Here, There', 'Where?'],
  ['ExitPlanMode', { plan: 'Go' }, 'Go', 'ExitPlanMode'],
  ['ExitPlanMode', { plan: '# Steps\n\n  1. Look\n  2. Try\tit\r\u2028\u200b\u202e', allowedPrompts: [] },
    '# Steps\n\n  1. Look\n  2. Try\\u0009it\\u000d\\u2028\\u200b\\u202e', 'ExitPlanMode'],
  ['Bash', { command: 'ls\npwd\u200b\u202e\u0000', description: 'A\tB\ufeff' },
    'ls\\u000apwd\\u200b\\u202e\\u0000', 'A\\u0009B\\ufeff'],
] as const)('projects the actual %s arguments', async (tool, input, target, detail) => {
  const { put, poll, last, kinds } = await waiting();
  put({}, { tool, input });
  await poll();
  expect(kinds()).toEqual(['approval_required']);
  expect(last()).toMatchObject({ toolName: tool, target, detail, argsDigest: digest(JSON.stringify(input)) });
});

it('counts plan line breaks in the encoded cut and screens even arguments outside the plan', () => {
  const prefix = '# A\n' + 'x'.repeat(2986);
  const input = { plan: prefix + '\u001b[31mnext', description: 'A\nB' };
  expect(show('ExitPlanMode', { ...input, extra: { type: 'thinking', text: 'PRIVATE' } })).toBeUndefined();
  expect(show('ExitPlanMode', { plan: '   ' })?.target).toBe('{"plan":"   "}');
  expect(show('Bash', { plan: 'Go', command: 'ls\npwd' })?.target).toBe('ls\\u000apwd');
  expect(show('ExitPlanMode', input)).toMatchObject({
    target: prefix + '…', detail: 'A\\u000aB', argsDigest: digest(JSON.stringify(input)),
  });
});

it.each([
  ['WebSearch', { query: 'blue sky' }, 'blue sky'], ['ToolSearch', { query: 'select:Read' }, 'select:Read'],
  ['Glob', { pattern: '**/*.ts' }, '**/*.ts'], ['Grep', { pattern: 'one\ntwo' }, 'one\\u000atwo'],
  ['Skill', { skill: 'review' }, 'review'], ['NotebookEdit', { notebook_path: '/work/a.ipynb' }, 'a.ipynb'],
  ['TaskGet', { taskId: '7' }, '7'], ['TaskStop', { task_id: 'run-2' }, 'run-2'],
  ['CronDelete', { id: 'job-2' }, 'job-2'], ['EnterWorktree', { name: 'experiment' }, 'experiment'],
] as const)('uses the single %s argument without hiding additional fields', (tool, input, target) => {
  const more = { ...input, other: 'keep me' };
  expect(show(tool, more)?.target).toBe(JSON.stringify(more));
  expect(show('mcp__demo', input)?.target).toBe(JSON.stringify(input));
  expect(show(tool, input)).toMatchObject({ target, argsDigest: digest(JSON.stringify(input)) });
});

it('spells out ESC inside the target and never leaves a partial escape at the cut', async () => {
  const { put, poll, last } = await waiting();
  // The first ESC costs seven JSON bytes. Only six remain for the second before the ellipsis.
  const padding = 'x'.repeat(2981);
  put({}, { input: { command: 'ls \u001b' + padding + '\u001b[31m' } });
  await poll();
  expect(last().target).toBe('ls \\u001b' + padding + '…');
});

it('limits each marked field to 3000 encoded bytes and the event to 8 KiB', async () => {
  const { put, poll, last, sent, kinds } = await waiting();
  const input = { command: '🌱'.repeat(1600), description: '"\\\u001b'.repeat(1200) };
  put({}, { input });
  await poll();
  expect(kinds()).toEqual(['approval_required']);
  expect(last()).toMatchObject({ scope: 'once', argsDigest: digest(JSON.stringify(input)) });
  for (const field of [last().target, last().detail]) {
    expect(field.endsWith('…')).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(field)) - 2).toBeLessThanOrEqual(3000);
    expect(field.length).toBeGreaterThan(1000);
  }
  expect(Buffer.byteLength(JSON.stringify(sent[2]))).toBeLessThan(8192);
});

it.each(['missing', 'late', 'early', 'expired', 'future', 'agent', 'multiple', 'foreign prompt',
  'extra', 'image', 'private', 'hidden tool', 'context', 'bad name', 'malformed'])(
  'falls back to the wait alone for %s evidence', async why => {
    const { at, put, status, last, poll, kinds, sent, now } = await waiting();
    status({ waitingFor: 'input needed' });
    const args = { input: { command: 'PRIVATE' } };
    if (why === 'late') { now.mockReturnValue(at + 1001); put({ since: at + 1001, at: at + 1001 }, args); }
    if (why === 'early') put({ since: at - 1001 }, args);
    if (why === 'expired') { now.mockReturnValue(at + 3000); put({}, args); }
    if (why === 'future') put({ at: at + 1 }, args);
    if (why === 'agent') put({}, { ...args, agent: 'sub' });
    if (why === 'multiple') put({ asks: [ask, { ...ask, ...args, agent: 'sub' }] });
    if (why === 'foreign prompt') put({}, { ...args, prompt: 'another' });
    if (why === 'extra') put({}, { ...args, agentId: 'child' });
    if (why === 'image') put({}, { input: { data: 'da\nta:imAge/png,PRIVATE' } });
    if (why === 'private') put({}, { input: { another: [{ type: 'thinking', text: 'PRIVATE' }] } });
    if (why === 'hidden tool') put({}, { ...args, tool: 'Agent' });
    if (why === 'context') put({}, { input: { description: '<system-reminder>PRIVATE' } });
    if (why === 'bad name') put({}, { ...args, tool: 'A B' });
    if (why === 'malformed') put({}, { input: 'PRIVATE' });
    await poll();
    expect(kinds()).toEqual([]);
    await poll(2);
    if (why === 'missing' || why === 'late' || why === 'expired') {
      // A missing file or an older wait gets a full refresh interval.
      expect(kinds()).toEqual([]);
      now.mockReturnValue(now() + 1250);
      await poll();
    }
    expect(kinds()).toEqual(['approval_required']);
    expect(last()).toMatchObject({ toolName: 'unknown', target: 'terminal', detail: 'input needed',
      argsDigest: digest('') });
    expect(JSON.stringify(sent)).not.toContain('PRIVATE');
  });
