import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { ask, waiting } from './poll.js';

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const month = 30 * 24 * 60 * 60 * 1000;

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
  ['ExitPlanMode', { plan: 'Go' }, '{"plan":"Go"}', 'ExitPlanMode'],
  ['Bash', { command: 'ls\npwd\u200b\u202e\u0000', description: 'A\tB\ufeff' },
    'ls\\u000apwd\\u200b\\u202e\\u0000', 'A\\u0009B\\ufeff'],
] as const)('projects the actual %s arguments', async (tool, input, target, detail) => {
  const { put, poll, last, kinds } = await waiting();
  put({}, { tool, input });
  await poll();
  expect(kinds()).toEqual(['approval_required']);
  expect(last()).toMatchObject({ toolName: tool, target, detail, argsDigest: digest(JSON.stringify(input)) });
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
    if (why === 'late' || why === 'expired') {
      // This wait already predates the first poll by more than 500 ms.
      expect(kinds()).toEqual([]);
      now.mockReturnValue(now() + 1250);
      await poll();
    }
    expect(kinds()).toEqual(['approval_required']);
    expect(last()).toMatchObject({ toolName: 'unknown', target: 'terminal', detail: 'input needed',
      argsDigest: digest('') });
    expect(JSON.stringify(sent)).not.toContain('PRIVATE');
  });
