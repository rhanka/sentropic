import { existsSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { join } from 'node:path';
import * as control from '../../../src/workstation/local/h2a/runtime/remote-agent/terminal-input.js';
import { shared, until } from './broker.js';
import { type FakeClaude, temporaryFolder, user } from './fixtures.js';
import { checkRegistration, host } from './plugin-host.js';

const examples = JSON.parse(readFileSync(new URL('../../fixtures/ANSWER-EXAMPLES.json', import.meta.url), 'utf8'));
const source = readFileSync(new URL('../../../assets/claude-live-text/hooks/register.js', import.meta.url), 'utf8');
const enabled = source.replace('const SEND_ANSWERS = false', 'const SEND_ANSWERS = true');
checkRegistration(enabled);
const plugin = await import(/* @vite-ignore */ 'data:text/javascript;base64,' + Buffer.from(enabled).toString('base64'));
vi.mock('../../../src/workstation/conversation/approval.js', async original => ({
  ...await original<typeof import('../../../src/workstation/conversation/approval.js')>(),
  SEND_ANSWERS: true,
}));

async function trial(card = 'bash', why = '', earlier = {}, claude?: FakeClaude) {
  const h = host(-1, false, claude && join(claude.env.HOME, '.config'), plugin.register);
  if (!claude) h.ask(true);
  const root = why === 'session' ? h.dir : temporaryFolder();
  const directories = why === 'added' ? [{ path: h.dir + '/..' }] : [];
  const run = vi.fn(async () => {
    if (why === 'silent') throw new Error('sandbox unavailable');
    return { exitCode: 0, stdout: why === 'writable' ? 'yes' : 'no', stderr: '' };
  });
  Object.assign(h.engine.session, {
    cwd: async () => root, surfaces: async () => why === 'print' ? [] : ['terminal'],
    info: async () => ({ promptId: 'prompt-1', state: { status: 'waiting', waitingFor: 'permission prompt' } }),
  });
  Object.assign(h.engine, {
    state: { get: async () => ({ value: { directories } }) },
    settings: { read: async () => ({ enabled: why !== 'off' }) },
    process: { hookEnv: async () => ({ CLAUDE_PID: String(claude?.pid ?? 41234), CLAUDE_PROJECT_DIR: root }), run },
  });
  const { tool, input } = examples.cards[card].ask.asks[0];
  h.start(root, why !== 'print');
  await h.advance(0);
  const ask = () => h.permission({ tool_name: tool, tool_input: input, cwd: root,
    ...(why === 'agent' ? { agent_id: 'child' } : {}) }, Promise.resolve(earlier));
  ask();
  if (why === 'two') ask();
  const result = h.reply();
  claude?.setSession({ status: 'waiting', statusUpdatedAt: h.now(), waitingFor: 'input needed' });
  h.state();
  await vi.waitFor(() => expect(existsSync(h.file('ask'))).toBe(true), { interval: 5 });
  const advance = async () => { for (let i = 0; i < 8; i++) await h.advance(125); };
  if (!claude) await advance();
  const answer = (file: object, id: string) => writeFileSync(h.file(id + '.answer'),
    JSON.stringify({ ...file, id }), { mode: 0o600 });
  return { h, result, advance, answer, run, ask };
}

it('each answer of the examples gives Claude its decision', async () => {
  for (const { card, file, claude } of examples.answers) {
    const { h, result, advance, answer, run } = await trial(card);
    const { pid, asks: [{ id }] } = h.read('ask');
    expect(pid).toBe(41234);
    expect(id).toMatch(/^[a-f0-9-]{36}$/);
    expect(run).toHaveBeenCalledWith(expect.any(Array), expect.objectContaining({ sandbox: true }));
    answer(file.content, id);
    await advance();
    expect(existsSync(h.file(id + '.taken'))).toBe(true);
    expect(await result).toEqual({ decision: claude });
    expect(h.early).toEqual([]);
  }
});

it('no id for a sub-agent, two requests, claude -p, a folder of the session, a sandbox that can write or does not say', async () => {
  for (const why of ['agent', 'two', 'print', 'session', 'added', 'writable', 'silent']) {
    const { h } = await trial('bash', why);
    expect(h.read('ask').pid, why).toBe(41234);
    for (const ask of h.read('ask').asks) expect(ask.id, why).toBeUndefined();
    h.state('idle');
  }
});

it('an answer to A leaves B asked', async () => {
  const { h, advance, answer, ask } = await trial('bash', 'off');
  const a = h.read('ask').asks[0].id;
  h.state('busy');
  await advance();
  h.state();
  ask();
  await vi.waitFor(() => expect(existsSync(h.file('ask'))).toBe(true), { interval: 5 });
  await advance();
  const b = h.read('ask').asks[0].id;
  expect(b).not.toBe(a);
  answer(examples.answers[0].file.content, a);
  await advance();
  expect(h.read('ask').asks[0].id).toBe(b);
  answer({ ...examples.answers[0].file.content, digest: 'a'.repeat(64) }, b);
  await advance();
  expect(await h.reply()).toEqual({});
  expect(existsSync(h.file(a + '.answer')) && existsSync(h.file(b + '.answer'))).toBe(true);
  h.state('busy');
});

it("the person's own hook comes first", async () => {
  const prior = { decision: { behavior: 'deny', message: 'no' } };
  const { h, result } = await trial('bash', '', prior);
  expect(await result).toEqual(prior);
  expect(h.read('ask').pid).toBe(41234);
  expect(h.read('ask').asks[0].id).toBeUndefined();
});

it('a second file finds nobody', async () => {
  const { h, advance, answer } = await trial();
  const { id } = h.read('ask').asks[0];
  answer(examples.answers[0].file.content, id);
  await advance();
  expect(h.read(id + '.taken').decision).toBe('allow');
  answer(examples.answers[1].file.content, id);
  await advance();
  expect(h.read(id + '.answer').decision).toBe('deny');
});
