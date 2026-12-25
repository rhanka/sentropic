import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, vi } from 'vitest';
import { createAgentSession } from '../../../../../chat-core/src/agent.js';
import { createLoop, type LoopOptions } from '../../../../src/workstation/agent-terminal/session/loop.js';
import { createSessionStore } from '../../../../src/workstation/agent-terminal/session/store.js';
import { statOf } from '../../../../src/workstation/agent-terminal/hands/process.js';
import { localRows } from '../../../../src/workstation/agent-terminal/engines/index.js';
import type { Hand, Session, Verdict } from '../../../../src/workstation/agent-terminal/types.js';

export const id = 'claude-sonnet-5';
export let home: string, folder: string, env: NodeJS.ProcessEnv;
export const trace = () => existsSync(join(home, 'trace')) ? records('trace') : [];
function records(file: string) {
  return readFileSync(join(home, file), 'utf8').trim().split('\n').map(line => JSON.parse(line));
}
export const sessions = () => readdirSync(home, { recursive: true }).map(String).filter(path => path.endsWith('.jsonl'));
export const journal = () => records(sessions()[0]!);
let session: Session | undefined, active: ReturnType<typeof createLoop> | undefined;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'stp-fixture-'));
  env = { HOME: home, PATH: home, ANTHROPIC_API_KEY: 'never', CLAUDECODE: '1', NODE_OPTIONS: 'never' };
  folder = join(home, 'cards');
  mkdirSync(folder);
  mkdirSync(join(folder, '.git'));
  writeFileSync(join(home, 'claude'), '#!' + process.execPath + '\nimport ' + JSON.stringify(new URL('./fake.mjs', import.meta.url)) + ';', { mode: 0o700 });
});
afterEach(async () => {
  await active?.close();
  await session?.close();
  session = active = undefined;
  const log = trace();
  for (const { path, pid, cwd, relay, child } of log) {
    if (path) expect(existsSync(path) || existsSync(cwd)).toBe(false);
    for (const n of [pid, relay, child]) if (n) expect(statOf(n)?.dead ?? true).toBe(true);
  }
  rmSync(home, { recursive: true, force: true });
});

export async function start(extra: Partial<LoopOptions> = {}, name = 'read') {
  const lines: string[] = [];
  const verdict: Verdict = { allow: true, network: false, gitWrite: false, space: 'closed' };
  const ask = vi.fn(async () => verdict);
  const run = vi.fn<Hand['run']>(async () => ({ status: 'ok', text: 'ghp_' + 'a1B2'.repeat(8) + ' ' + 'a'.repeat(300), truncated: false }));
  const hand: Hand = { name, description: name, schema: { type: 'object' }, resultBytes: 100, run,
    preview: async () => ({ hand: name, verb: name, target: 'card', asks: name === 'edit' ? 'edit' : 'nothing', ...verdict }) };
  session = await createSessionStore({ folder, env }).open();
  const ensure = vi.fn(async () => { throw new Error('No gateway'); });
  const loop = createLoop({
    session, env, model: localRows(env, folder).find(row => row.id === id)!, hands: [hand], approver: { ask },
    createAgent: createAgentSession, access: { models: async () => [], ensure, stop: async () => {} },
    screen: { line: (kind, text) => lines.push(kind + ' ' + text), status: () => {} },
    limits: { callTimeoutMs: 3000 }, ...extra,
  });
  active = loop;
  return { run, ask, ensure, lines, loop, session };
}

export function checkLaunch() {
  const [{ argv, files, mode, dir, input, env }] = trace();
  expect({ files, mode, dir }).toEqual({ files: [], mode: 0o600, dir: 0o700 });
  expect(trace()[0].socket.startsWith(join(home, '.local/state/sentropic/stp/stp-'))).toBe(true);
  expect(trace()[2].discovery).toEqual({ jsonrpc: '2.0', id: 'discover', error: { code: -32601, message: 'Method not found' } });
  expect(trace()[2].init.result.protocolVersion).toBe('2025-11-25');
  expect(JSON.parse(argv[argv.indexOf('--settings') + 1])).toEqual({ disableAllHooks: true, autoMemoryEnabled: false });
  expect(input).toMatch(/Current request:\n\nstream$/);
  expect(argv).toEqual(expect.arrayContaining(['-p', '--restricted', '--verbose', '--strict-mcp-config',
    '--include-partial-messages', '--include-hook-events', '--no-session-persistence']));
  for (const [flag, value] of Object.entries({ '--tools': '', '--permission-prompts': 'none', '--allowedTools': 'mcp__stp__read',
    '--model': id, '--output-format': 'stream-json' })) expect(argv[argv.indexOf(flag) + 1]).toBe(value);
  expect(argv).not.toContain('stream');
  expect(argv.join(' ')).not.toContain('Current request:');
  expect(argv.join(' ')).not.toMatch(/--bare|--fallback-model|--resume|--continue|--dangerously/);
  expect(env.join(' ')).not.toMatch(/CLAUDECODE|ANTHROPIC_API_KEY|NODE_OPTIONS/);
}
