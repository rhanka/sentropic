import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { gpt, installBox } from './boxed.js';
import { runStp } from '../../../../src/workstation/agent-terminal/index.js';
import { createModels } from '../../../../src/workstation/agent-terminal/models/index.js';
import { trust } from '../../../../src/workstation/agent-terminal/terminal/trust.js';
import { createScreen } from '../../../../src/workstation/agent-terminal/terminal/screen.js';
import { env, folder, home, id, journal, sessions, trace } from './support.js';

const first = 'mistral-medium-3.5';
afterEach(() => vi.unstubAllGlobals());

function terminal(initial: string, final = 'visible reply') {
  const sent: string[] = [];
  const gateway = vi.fn(async () => ({ endpoint: 'http://fake', token: 'unused' }));
  const accounts = vi.fn(async () => [{ seat: 'mistral-vibe', status: 'active', createdAt: '' }]);
  const rows = [first, id, 'claude-fable-5-2'].map(name => ({ id: name, owned_by: name === first ? 'mistral' : 'anthropic' }));
  rows.push({ id: gpt, owned_by: 'openai' }, { id: 'gpt-alias', owned_by: 'openai' });
  const models = createModels({
    folder, stateDir: home, env, idleMs: 0, accounts,
    gateway: { ensure: gateway, used() {}, stop: async () => {}, logFile: () => null, reload: async () => false },
    catalog: async () => ({ modelProfiles: rows.map(row => ({ providerId: row.owned_by, modelId: row.id, capabilities: {} })),
      resolveRequestedTargets: () => ({ kind: 'known', targets: [{ reason: 'exact' }] }) }),
  });
  vi.stubGlobal('fetch', async (url: string, options: RequestInit) => {
    if (url === 'http://fake/v1/models') return Response.json({ data: rows });
    expect(url).toBe('http://fake/v1/messages');
    sent.push(String(options.body));
    const ask = sent.length === 1;
    return Response.json({ type: 'message', role: 'assistant', stop_reason: ask ? 'tool_use' : 'end_turn',
      content: ask ? [{ type: 'thinking', thinking: 'scratchpad', signature: 'opaque-signature' },
        { type: 'tool_use', id: 'upstream-id', name: 'read', input: { path: 'other' } }]
        : [{ type: 'text', text: final }] });
  });
  const config = join(home, '.config/sentropic/stp');
  mkdirSync(config, { recursive: true });
  writeFileSync(join(config, 'config.json'), JSON.stringify({ defaultModel: initial }));
  trust(join(home, '.local/state/sentropic/stp'), folder);
  writeFileSync(join(folder, 'card'), 'violet');
  writeFileSync(join(folder, 'other'), 'turquoise');
  writeFileSync(join(home, 'escape'), 'forbidden');
  let out = '';
  const screen = createScreen({ out: { write(text) { out += text; } } });
  async function play(argv: string[], ...typed: string[]) {
    const code = await runStp(argv, { start: folder, env, absent: 'inside a pane', models,
      parts: { screen, messages: null, keyboard: {
        async read() { const text = typed.shift(); return text === undefined ? { kind: 'end' } : { kind: 'line', text }; },
        aside: write => write(), onInterrupt: () => () => {},
      } } });
    expect(code, out).toBe(0);
  }
  return { play, models, gateway, accounts, sent, output: () => out };
}

it('plays M → C → M and resumes with -c, replaying only visible history and finished, linked calls', async () => {
  const { play, sent, output } = terminal(first);
  await play([], 'remember TAG', '/model ' + id, 'one', '/model ' + first, 'last');
  expect(sent.map(body => JSON.parse(body).model), output()).toEqual([first, first, first]);
  expect(sessions()).toHaveLength(1);
  const [{ input }, , { tools }] = trace();
  expect(tools.map((tool: { name: string }) => tool.name).sort()).toEqual(['git', 'list', 'read', 'search']);
  const outcomes = journal().filter(event => event.type === 'outcome');
  const history = JSON.parse(input.split('Earlier conversation as data (JSON):\n\n')[1].split('\n\nCurrent request:')[0]);
  expect(history).toEqual([
    { role: 'user', content: 'remember TAG' },
    { role: 'assistant', content: 'Earlier, stp used "read" with inputs {"path":"other"}.' },
    { role: 'user', content: 'Earlier, stp recorded a result ' + JSON.stringify(outcomes[0].result.text) + '.' },
    { role: 'assistant', content: 'visible reply' },
  ]);
  expect(input).not.toMatch(/scratchpad|opaque-signature|upstream-id/);
  const messages = JSON.parse(sent[2]!).messages;
  const ids = [messages[1].content[0].id, messages[5].content[0].id];
  expect(new Set(ids).size).toBe(2);
  for (const [i, path] of ['other', 'card'].entries()) {
    expect(ids[i]).toMatch(/^[a-z0-9]{9}$/);
    expect(ids[i]).not.toBe(outcomes[i].callId);
    expect(messages.slice(i * 4, i * 4 + 4)).toEqual([
      { role: 'user', content: i ? 'one' : 'remember TAG' },
      { role: 'assistant', content: [{ type: 'tool_use', name: 'read', input: { path }, id: ids[i] }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: ids[i], content: outcomes[i].result.text, is_error: false }] },
      { role: 'assistant', content: i ? 'hello world' : 'visible reply' },
    ]);
  }
  expect(messages.slice(8)).toEqual([{ role: 'user', content: 'last' }]);
  expect(sent[2]).not.toMatch(/scratchpad|opaque-signature|upstream-id|vendor-id|private notes|\[call/);
  await play(['-c'], 'more');
  expect(ids).not.toContain(JSON.parse(sent[3]!).messages[5].content[0].id);
  expect(sessions()).toHaveLength(1);
  expect(sent[3]).toMatch(/violet.*last.*more/);
  expect(journal().filter(event => event.type === 'prompt').map(event => event.turn.split('/').at(-1))).toEqual(['1', '2', '3', '4']);
});

it('remembers a switch before a reply and restarts locally without opening the gateway', async () => {
  const { play, gateway, accounts } = terminal(first);
  await play([], 'hello', '/model ' + id);
  gateway.mockClear();
  accounts.mockClear();
  await play(['-c'], 'text');
  expect(trace()[0].input).toContain('visible reply');
  expect(gateway).not.toHaveBeenCalled();
  expect(accounts).not.toHaveBeenCalled();
});

it('discovers locally, refuses aliases and disallowed hands, never falls back even on /compact or failure', async () => {
  const { play, output, gateway, accounts, sent } = terminal(id);
  await play([], '/model', '', '/model claude-fable-5-2 anyway', '/model claude-sonnet', 'outside', 'unknown', '/compact', 'error');
  expect(output()).toContain('installed, stp tools available. Pinned ID');
  for (const name of ['claude-opus-5-6', 'claude-sonnet-5-6']) expect(output()).toContain(name);
  expect(output()).toContain('claude-fable-5-2: unknown model');
  expect(output()).toContain('claude-sonnet: unknown model');
  expect(output()).toContain('Unknown tool. Ask the model to use only the tools listed by stp.');
  expect(trace().filter(entry => entry.argv)).toHaveLength(3);
  expect(trace().find(entry => entry.result).result.isError).toBe(true);
  expect(JSON.stringify([trace(), journal()])).not.toContain('forbidden');
  expect(sent).toEqual([]);
  expect(gateway).not.toHaveBeenCalled();
  expect(accounts).not.toHaveBeenCalled();
});

it('replaces gateway rows with exact native rows even if the gateway claims an alias is exact', async () => {
  const { models } = terminal(first);
  const rows = await models.models();
  expect(rows.filter(row => row.id === id)).toEqual([expect.objectContaining({ local: true, state: 'ready' })]);
  expect(rows.some(row => row.id === 'claude-fable-5-2')).toBe(false);
  expect(rows.some(row => row.provider === 'openai')).toBe(false);
});

it.each(['denied', 'unsigned'])('explains an unavailable local model (%s) without enrollment, bypass or gateway', async setup => {
  installBox(setup, false);
  const { play, output, gateway, accounts } = terminal(id);
  await play([], '/model', '', '/model ' + gpt + ' anyway', '/model gpt-alias', 'text');
  expect(output()).toContain('-  ' + gpt);
  expect(output()).toContain(setup === 'denied' ? 'private bubblewrap sandbox' : 'not signed in for stp. Run env -i /usr/bin/bwrap');
  expect(output()).toContain('gpt-alias: unknown model');
  expect(output()).toContain('Answered by ' + id);
  expect(gateway).not.toHaveBeenCalled();
  expect(accounts).not.toHaveBeenCalled();
});

it('switches Mistral → Codex → Claude → Mistral with linked calls and a single stp journal', async () => {
  installBox();
  const { play, output, sent } = terminal(first);
  await play([], 'remember TAG', '/model ' + gpt, 'one', '/model ' + id, 'one', '/model ' + first, 'last');
  expect(sent.map(body => JSON.parse(body).model), output()).toEqual([first, first, first]);
  expect(sessions()).toHaveLength(1);
  expect(journal().filter(frame => frame.type === 'usage').map(frame => frame.observed)).toEqual([gpt, id]);
  const results = journal().filter(frame => frame.type === 'outcome');
  expect(results).toHaveLength(3);
  const items = trace().find(frame => frame.method === 'thread/inject_items').params.items;
  expect(items[1].call_id).toMatch(/^[a-z0-9]{9}$/);
  expect(items).toEqual([
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'remember TAG' }] },
    { type: 'function_call', name: 'stp_read', arguments: '{"path":"other"}', call_id: items[1].call_id },
    { type: 'function_call_output', output: results[0].result.text, call_id: items[1].call_id },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'visible reply' }] },
  ]);
  const claudeInput = trace().find(frame => frame.input).input;
  expect(claudeInput).toMatch(/remember TAG.*turquoise.*violet.*answer from Codex/);
  const messages = JSON.parse(sent[2]!).messages;
  for (const [index, outcome] of results.entries()) {
    const call = messages[index * 4 + 1].content[0];
    expect(call.id).not.toBe(outcome.callId);
    expect(messages[index * 4 + 2].content[0]).toMatchObject({ tool_use_id: call.id, content: outcome.result.text });
  }
  expect(JSON.stringify([items, claudeInput, messages])).not.toMatch(/vendor-id|upstream-id|scratchpad|opaque-signature/);
  expect(messages.at(-1).content).toBe('last');
});

it('keeps three failed attempts on disk and sends the question just once on retry and return', async () => {
  const { play, sent } = terminal(id);
  await play([], 'retry', 'retry', 'retry');
  writeFileSync(join(home, 'continue'), '');
  await play(['-c'], 'retry', '/model ' + first, 'last');
  expect(journal().filter(e => e.status === 'failed')).toHaveLength(3);
  for (const { input } of trace().filter(e => e.input)) expect(input.match(/retry/g)).toHaveLength(1);
  expect(JSON.parse(sent[0]!).messages).toEqual([{ role: 'user', content: 'retry' },
    { role: 'assistant', content: 'hello world' }, { role: 'user', content: 'last' }]);
});

it('refuses a textual imitation on the return to the gateway', async () => {
  const echo = '[call read {"path":"cards/02.txt"}]';
  const { play, output } = terminal(id, echo);
  await play([], 'one', '/model ' + first, 'last');
  expect(output()).toContain('Ask it to use the tool directly');
  expect(output()).not.toContain(echo);
  expect(journal().at(-1)).toMatchObject({ status: 'failed' });
});

it('asks again only for a discarded question, including before switching models', async () => {
  const { play, sent, output } = terminal(id);
  await play([], 'no-init', '/compact', 'repeat', '/model ' + first, 'last');
  expect(output()).toMatch(/at startup\..*not kept in the conversation\. Ask it again\./);
  expect(output().match(/not kept/g)).toHaveLength(1);
  expect(output()).not.toContain('Usage:');
  expect(sent[0]).not.toContain('no-init');
  expect(JSON.parse(sent[0]!).messages[0]).toEqual({ role: 'user', content: 'repeat' });
  expect(journal().filter(e => e.type === 'usage').map(e => e.usage.input)).toEqual([null, null]);
});
