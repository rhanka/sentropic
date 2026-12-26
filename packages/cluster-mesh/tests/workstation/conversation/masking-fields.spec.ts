import { expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { screenedSummary } from '../../../src/workstation/conversation/wire-screen.js';
import { readHeading } from '../../../src/workstation/conversation/pane-title.js';
import { wireId } from '../../../src/workstation/conversation/wire-text.js';
import { ClaudeTurns } from '../../../src/workstation/conversation/claude-turns.js';
import { details } from '../../../src/workstation/conversation/approval.js';
import { findClaudeSession } from '../../../src/workstation/conversation/claude-session.js';
import { SummaryPublisher } from '../../../src/workstation/conversation/summary.js';
import { aiTitle, answer, fakeClaude, sample, SESSION, toolResult, toolUse, user } from './fixtures.js';
import { ask, waiting } from './poll.js';
import { host, piece } from './plugin-host.js';

const fake = 'plum-orchid';

it('screens raw summary fields even without the title reader', () => {
  const value = 'token=' + fake;
  expect(screenedSummary({ name: value, lastLine: value, model: value, served: value }))
    .toEqual({ name: 'token=[masked]', lastLine: 'token=[masked]' });
});

it('screens the retained title before the publisher sees it', async () => {
  const row = aiTitle('password=' + fake);
  const claude = fakeClaude([row]);
  const session = (await findClaudeSession(claude.pid, claude))!;
  const heading = await readHeading(session.transcript!, SESSION, session.cwd, Buffer.byteLength(row), undefined, Infinity);
  expect(heading?.title?.name).toBe('password=[masked]');
});

it('keeps random replacements local to one session and never sends a digest of an unsafe id', () => {
  const id = 'token=' + fake;
  const safe = wireId(id, SESSION);
  expect(safe).not.toBe(createHash('sha256').update(id).digest('hex').slice(0, 32));
  expect(safe).toMatch(/^local:[a-f0-9-]{36}$/);
  expect(wireId(id, SESSION)).toBe(safe);
  expect(wireId(id, 'another-session')).not.toBe(safe);
  expect(wireId(safe, SESSION)).not.toBe(safe);
});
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
  const long = 'token=' + fake + '\n' + 'y'.repeat(20000);
  const safe = long.replace(fake, '[masked]');
  const events = rows(user('u', long), toolUse('t', 'call', { text: long }), toolResult('r', 'call', long));
  expect(JSON.stringify(events).includes(fake)).toBe(false);
  expect(events[0]?.data).toMatchObject({ metadata: { originalBytes: safe.length, truncated: true } });
  expect(events.at(-2)?.data).toMatchObject({ originalBytes: JSON.stringify({ text: safe }).length, truncated: true });
  expect(events.at(-1)?.data).toMatchObject({ originalBytes: safe.length, truncated: true });
});

it('screens paragraphs in the same assistant message together', () => {
  for (const [start, expected] of [['password:', 'password:[masked]'], ['-----BEGIN PRIVATE KEY-----', '[hidden]']]) {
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

it('screens user and tool result blocks joined inside a name and its value', () => {
  const blocks = ['pa', 'ssword: vio', 'let moon'].map(text => ({ type: 'text', text }));
  const message = { role: 'user', content: blocks };
  const events = rows(user('q', '', { message }), toolUse('c', 't', {}), toolResult('r', 't', blocks));
  expect(events[0]?.data).toMatchObject({ metadata: { text: 'password: [masked]' } });
  expect(events.at(-1)?.data).toMatchObject({ output: 'password: [masked]' });
});

it('keeps paragraph boundaries when joining would hide the start of a standalone token', () => {
  const content = ['Intro', 'glpat-' + 'z'.repeat(16), 'Done'].map(text => ({ type: 'text', text }));
  const events = rows(user('q', '', { message: { role: 'user', content } }),
    toolUse('c', 't', {}), toolResult('r', 't', content));
  const text = 'Intro\n[masked]\nDone';
  expect(events[0]?.data).toMatchObject({ metadata: { text } });
  expect(events.at(-1)?.data).toMatchObject({ output: text });
  const mixed = [...content, { type: 'text', text: '\ntoken=mist' }];
  const all = rows(user('q', '', { message: { role: 'user', content: mixed } }),
    toolUse('c', 't', {}), toolResult('r', 't', mixed), answer('a', '', null, { message: { role: 'assistant', content: mixed } }));
  for (const item of [all[0], all.at(-2), all.at(-1)]) {
    const safe = JSON.stringify(item?.data);
    expect(safe).not.toMatch(/zzzz|mist/);
    expect(safe.match(/\[masked\]/g)).toHaveLength(2);
  }
});

it('never publishes a later live block in place of an earlier held credential', () => {
  const turns = new ClaudeTurns(SESSION);
  const read = (text: string) => turns.read({ text, bytes: text.length, start: 0, oversized: false });
  read(user('q', 'go', { promptId: 'prompt-1' }));
  expect(turns.preview(sample('password: vio'))).toEqual([]);
  expect(turns.preview(sample('let moon ', { block: 1, end: true }))).toEqual([]);
  const content = ['password: vio', 'let moon '].map(text => ({ type: 'text', text }));
  const [event] = read(answer('a', '', null, { message: { role: 'assistant', content } }));
  expect(event?.data).toEqual({ delta: 'password: [masked]' });
});

it('never offers an isolated suffix to a poll that missed the first text block', async () => {
  const plugin = host();
  plugin.ask();
  const blocks: number[] = [];
  plugin.afterRename(() => { blocks.push(plugin.read().block); });
  plugin.beforePiece(async i => { if (i) await plugin.advance(200); });
  await plugin.run([piece('password: vio'), piece('let moon ', 1), { kind: 'tool', index: 2 }]);
  await plugin.advance(200);
  expect(blocks).toContain(0);
  expect(blocks).not.toContain(1);
  expect(plugin.early).toEqual([]);
});

it('screens short client flags in permission labels and never offers exact approval for edited commands', () => {
  const command = 'curl -u admin:violet https://api.invalid';
  const request = details({ ...ask, id: SESSION, input: { command } }, '/work');
  expect(request?.content.target).toBe('curl -u [masked] https://api.invalid');
  expect(request?.exact).toBeUndefined();
});

it('screens permission arguments before labels, scope and escaped cuts', async () => {
  const { put, poll, sent, last, claude } = await waiting();
  const id = '11111111-2222-4333-8444-555555555555';
  const input = { command: 'token=' + fake + ' run', description: 'password: ' + fake + ' again',
    extra: [{ secret: fake }] };
  put({ pid: claude.pid }, { id, input });
  await poll();
  expect(JSON.stringify(sent).includes(fake)).toBe(false);
  expect(last()).toMatchObject({ target: 'token=[masked]', scope: 'token=[masked]' });
  expect(last().detail).toContain('password: [masked]');
  expect(last()).not.toHaveProperty('requestId');
  const fresh = await waiting();
  fresh.put({ pid: fresh.claude.pid }, { id, input: { command: input.command } });
  await fresh.poll();
  expect(fresh.last()).toMatchObject({ toolName: 'Bash', target: 'token=[masked]' });
  expect(fresh.last()).not.toHaveProperty('requestId');
  const request = details({ ...ask, id, input: { command: input.command } }, '/work');
  expect(request?.exact).toBeUndefined();
});

it('preserves an open tool pairing across random id eviction', () => {
  const turns = new ClaudeTurns(SESSION);
  const read = (text: string) => turns.read({ text, bytes: text.length, start: 0, oversized: false });
  read(user('q', 'go'));
  const id = 'token=violet';
  const [call] = read(toolUse('c', id, {}));
  for (let i = 0; i < 8200; i++) wireId('local:' + i, SESSION);
  const [result] = read(toolResult('r', id, 'visible'));
  expect(call?.kind === 'tool_call_start' && call.data.toolCallId).not.toBe(wireId(id, SESSION));
  expect(result?.data).toMatchObject({ toolCallId: call?.kind === 'tool_call_start' && call.data.toolCallId, output: 'visible' });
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
