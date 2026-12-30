// A person at the terminal of the fake Claude, and a request that waits for them.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, vi } from 'vitest';
import { type FakeClaude, temporaryFolder } from './fixtures.js';
import { host } from './plugin-host.js';

export const examples = JSON.parse(readFileSync(new URL('../../fixtures/ANSWER-EXAMPLES-PHONE-V2.json', import.meta.url), 'utf8'));

export async function terminalHost(card = 'bash', why = '', earlier = {}, claude?: FakeClaude, args?: object) {
  const h = host(-1, false, claude && join(claude.env.HOME, '.config'));
  if (!claude) h.ask(true);
  if (why === 'paused') writeFileSync(join(h.dir, 'answers.off'), '');
  const root = why === 'session' ? h.dir : temporaryFolder();
  const directories = why === 'added' ? [{ path: h.dir + '/..' }] : [];
  const probe = h.engine.process.run;
  const run = vi.fn(async (_argv: string[], _options: object) => {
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
    process: { spawn: h.engine.process.spawn,
      hookEnv: async () => ({ CLAUDE_PID: String(claude?.pid ?? 41234), CLAUDE_PROJECT_DIR: root }),
      run: (argv: string[], options: object) => argv[0] === '/usr/bin/env' ? probe(argv) : run(argv, options) },
  });
  const { tool, input } = examples.cards[card].ask.asks[0];
  h.start(root, why !== 'print');
  await h.advance(0);
  const terminal = new AbortController();
  const ask = () => h.permission({ tool_name: tool, tool_input: args ?? input, cwd: root,
    ...(why === 'agent' ? { agent_id: 'child' } : {}), ...(why === 'mcp' ? { mcp_server: 'demo' } : {}) },
    Promise.resolve(earlier), terminal.signal);
  const advance = async () => { for (let i = 0; i < 8; i++) await h.advance(125); };
  const answer = (file: object, id: string) => writeFileSync(h.file(id + '.answer'),
    JSON.stringify({ ...file, id, expiresAtMs: h.now() + 60_000 }), { mode: 0o600 });
  return { h, advance, answer, run, ask, root, terminal };
}

export async function trial(card = 'bash', why = '', earlier = {}, claude?: FakeClaude, args?: object) {
  const context = await terminalHost(card, why, earlier, claude, args);
  const { h, ask, advance } = context;
  ask();
  if (why === 'two') ask();
  const result = h.reply();
  claude?.setSession({ status: 'waiting', statusUpdatedAt: h.now(), waitingFor: 'input needed' });
  h.state();
  await vi.waitFor(() => expect(existsSync(h.file('ask'))).toBe(true), { interval: 5 });
  if (!claude) await advance();
  return { ...context, result };
}

export const digestOf = (input: object) => createHash('sha256').update(JSON.stringify(input)).digest('hex');
