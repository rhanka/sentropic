import { expect, it } from 'vitest';
import { ClaudeTurns } from '../../../src/workstation/conversation/claude-turns.js';
import { details, SEND_ANSWERS } from '../../../src/workstation/conversation/approval.js';
import { findClaudeSession } from '../../../src/workstation/conversation/claude-session.js';
import { SummaryPublisher } from '../../../src/workstation/conversation/summary.js';
import { aiTitle, answer, fakeClaude, sample, SESSION, toolResult, toolUse, user } from './fixtures.js';
import { ask, waiting } from './poll.js';

const fake = 'plum-orchid';
const rows = (...lines: string[]) => {
  const turns = new ClaudeTurns(SESSION);
  return lines.flatMap(text => turns.read({ text, bytes: Buffer.byteLength(text), start: 0, oversized: false }));
};

it('masks nested arguments before JSON encoding, splitting, sizing and pairing the result', () => {
  const input = { heading: 'h'.repeat(6950), fields: [
    { password: fake + ' "rose"\nnext', token: 42, keep: true },
    { apiKey: { part: fake }, data: JSON.stringify({ auth_token: fake }) },
    { command: 'curl https://u:' + fake + '@host.invalid' },
  ] };
  const result = '{ "to\\u006ben": "' + fake + '", "safe": 1 }';
  const events = rows(user('u', 'go'), toolUse('t', 'call', input), toolResult('r', 'call', result));
  expect(JSON.stringify(events).includes(fake)).toBe(false);
  const args = events.map(e => e.kind === 'tool_call_start' ? e.data.argumentsText :
    e.kind === 'tool_call_delta' ? e.data.delta : '').join('');
  expect(JSON.parse(args).fields).toEqual([
    { password: '[masked]', token: '[masked]', keep: true },
    { apiKey: '[masked]', data: '{"auth_token":"[masked]"}' },
    { command: 'curl https://u:[masked]@host.invalid' },
  ]);
  const last = events.at(-1)!;
  expect(last.kind === 'tool_call_result' && JSON.parse(last.data.output)).toEqual({ token: '[masked]', safe: 1 });
});

it('never emits an escaped JSON value in a cumulative preview', () => {
  const raw = '{"p\\u0061ssword":"plum orchid","keep":1}';
  const turns = new ClaudeTurns(SESSION);
  const prompt = user('u', 'go', { promptId: 'prompt-1' });
  turns.read({ text: prompt, bytes: prompt.length, oversized: false, start: 0 });
  for (let i = 1; i <= raw.length; i++) expect(turns.preview(sample(raw.slice(0, i))).length).toBe(0);
  const [event] = turns.preview(sample(raw, { end: true }));
  expect(event?.kind === 'content_delta' && event.data.delta === '{"password":"[masked]","keep":1}').toBe(true);
});

it('never restores overwritten JSON fields or escaped credentials from the original spelling', () => {
  const dup = '{"note":"password=' + fake + '","note":"ok"}';
  const lines = rows(user('u', dup), answer('a', '"p\\u0061ssword: ' + fake + '"'));
  expect(JSON.stringify(lines).includes(fake)).toBe(false);
});

it('counts the screened bytes for truncated questions, arguments and results', () => {
  const long = 'token=' + fake + ' ' + 'y'.repeat(20000);
  const safe = long.replace(fake, '[masked]');
  const events = rows(user('u', long), toolUse('t', 'call', { text: long }), toolResult('r', 'call', long));
  expect(JSON.stringify(events).includes(fake)).toBe(false);
  expect(events[0]?.data).toMatchObject({ metadata: { originalBytes: safe.length, truncated: true } });
  expect(events.at(-2)?.data).toMatchObject({ originalBytes: JSON.stringify({ text: safe }).length, truncated: true });
  expect(events.at(-1)?.data).toMatchObject({ originalBytes: safe.length, truncated: true });
});

it('screens paragraphs in the same assistant message together', () => {
  for (const [start, expected] of [['password:', 'password:\n\n[masked]'], ['-----BEGIN PRIVATE KEY-----', '[hidden]']]) {
    const message = { role: 'assistant', content: [{ type: 'text', text: start }, { type: 'text', text: fake }] };
    const events = rows(user('u', 'go'), answer('a', '', null, { message }));
    const text = events.map(e => e.kind === 'content_delta' ? e.data.delta : '').join('');
    expect(text === expected).toBe(true);
  }
});

it('screens tool labels and maps a sensitive identifier consistently across the call', () => {
  const id = 'token=' + fake;
  const events = rows(user(id, 'go'), toolUse('t', id, {}, 'password=' + fake), toolResult('r', id, 'ok'));
  expect(JSON.stringify(events).includes(fake)).toBe(false);
  expect(events[1]?.kind === 'tool_call_start' && events[1].data.toolCallId).toBe(events[0]?.turnId);
  expect(events[2]?.kind === 'tool_call_result' && events[2].data.toolCallId).toBe(events[0]?.turnId);
});

it('screens permission arguments before labels, scope and escaped cuts', async () => {
  const { put, poll, sent, last } = await waiting();
  const input = { command: 'token=' + fake + ' run', description: 'password: ' + fake + ' again',
    extra: [{ secret: fake }] };
  put({}, { input });
  await poll();
  expect(JSON.stringify(sent).includes(fake)).toBe(false);
  expect(last()).toMatchObject({ target: 'token=[masked] run', scope: 'token=[masked]' });
  expect(last().detail).toContain('password: [masked]');
  expect(SEND_ANSWERS).toBe(false);
  const id = '11111111-2222-4333-8444-555555555555';
  const request = details({ ...ask, id, input: { command: input.command } }, '/work');
  expect(request?.exact).toBeUndefined();
});

it('screens composed permission labels before clipping them', () => {
  const questions = [{ question: 'password:', options: [] }, { question: fake, options: [] }];
  const notice = details({ ...ask, tool: 'AskUserQuestion', input: { questions } }, '/work');
  expect(notice?.content.detail === 'password: [masked]').toBe(true);
});

it('withholds the entire input or output containing a private key including text before the header', () => {
  const key = fake + ' -----BEGIN PRIVATE KEY-----\npretend';
  const input = { command: fake, values: [{ key }] };
  const events = rows(user('u', 'ok'), toolUse('t', 'call', input), toolResult('r', 'call', key));
  const notice = details({ ...ask, input }, '/work');
  expect(JSON.stringify([events, notice]).includes(fake)).toBe(false);
  expect(events[1]?.data).toMatchObject({ argumentsText: '[hidden]' });
  expect(events[2]?.data).toMatchObject({ output: '[hidden]' });
  expect(notice?.content.target).toBe('[hidden]');
});

it.each([true, false])('screens the title or first prompt and last line before a summary is cached (title=%s)', async title => {
  const text = 'release token=' + fake;
  const claude = fakeClaude([title ? aiTitle(text) : '', user('q', text), answer('a', 'step\npassword:\n' + fake)]);
  const frames: Record<string, unknown>[] = [];
  const publisher = new SummaryPublisher(pid => findClaudeSession(pid, claude), record => !!frames.push(record), async () => true);
  const target = { sid: 'demo', shareRevision: 'rev-123', pid: claude.pid, env: claude.env,
    allowed: async () => true, handoff: async (send: (ok: () => boolean) => void) => send(() => true) };
  try {
    await publisher.refresh([target]);
    await publisher.refresh([{ ...target, finished: true }]);
    expect(JSON.stringify([frames, ...publisher.cache.values()]).includes(fake)).toBe(false);
    expect(frames.map(r => [r.name, r.lastLine])).toEqual(Array(2).fill(['release token=[masked]', '[masked]']));
    expect(frames.at(-1)?.activity).toBe('finished');
  } finally { publisher.stop(); }
});
