import { execFileSync } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { branchOf, repositoryRoot, runStp, type ProgramOptions } from '../../../src/workstation/agent-terminal/index.js';
import type { Models } from '../../../src/workstation/agent-terminal/models/index.js';
import type { Typed } from '../../../src/workstation/agent-terminal/terminal/keyboard.js';
import { row, seat } from './terminal/support.js';

type Sent = { model: string; tools?: { name: string }[]; messages: { role: string; content: unknown }[] };
const text = (value: string) => ({ content: [{ type: 'text', text: value }], stop_reason: 'end_turn' });
const use = (name: string, input: object) => ({ content: [{ type: 'tool_use', id: name, name, input }], stop_reason: 'tool_use' });

let base: string, folder: string, server: Server, endpoint: string, sent: Sent[], replies: object[], out: string, answer: string;
beforeEach(async () => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'stp-program-')));
  folder = join(base, 'work');
  mkdirSync(join(folder, '.git'), { recursive: true });
  mkdirSync(join(folder, 'src'));
  writeFileSync(join(folder, '.git', 'HEAD'), 'ref: refs/heads/feat/one\n');
  writeFileSync(join(folder, 'src', 'a.txt'), 'the word is heron\n');
  [sent, replies, out, answer] = [[], [], '', ''];
  server = createServer((request, response) => {
    let body = '';
    request.on('data', (part) => { body += part; }).on('end', () => {
      sent.push(JSON.parse(body) as Sent);
      response.setHeader('content-type', 'application/json').end(JSON.stringify({ type: 'message', role: 'assistant', ...(replies.shift() ?? text('nothing left')) }));
    });
  });
  await new Promise<void>((done) => { server.listen(0, '127.0.0.1', done); });
  endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(async () => { await new Promise((done) => { server.close(done); server.closeAllConnections(); }); rmSync(base, { recursive: true, force: true }); });

/** The real program, with chat-core, the journal and the hands. Only the gateway and the keys of the owner are fakes. */
async function run(argv: string[], typed: (string | Typed)[] = [], options: ProgramOptions = {}): Promise<number> {
  const rows = [row('one', 'mistral'), row('two', 'muse')].map((entry) => ({ ...entry, contextWindow: 200_000 }));
  const models: Models = {
    ensure: async () => ({ endpoint, token: 'gate' }), models: async () => rows, stop: async () => {}, find: async () => null,
    seats: async () => [seat('mistral', 'ready')], enrol: async () => ({ worked: false, reloaded: true }), explain: async () => null, tryAgain: (entry) => entry,
  };
  mkdirSync(join(base, '.config', 'sentropic', 'stp'), { recursive: true });
  writeFileSync(join(base, '.config', 'sentropic', 'stp', 'config.json'), '{"defaultModel":"one"}');
  const write = (value: string): void => { out += value; };
  return runStp(argv, { env: { HOME: base, PATH: process.env.PATH }, start: join(folder, 'src'), absent: null, models, ...options,
    parts: { answer: { write: (value) => { answer += value; } }, messages: null,
      screen: { line: (kind, value) => { if (kind !== 'progress') write(`${kind}: ${value}\n`); }, text: (value) => write(`${value}\n`), status: ({ branch, commands }) => write(`status: ${branch} ${commands}\n`), settle: () => {} },
      keyboard: { read: async () => { const next = typed.shift() ?? { kind: 'end' }; return typeof next === 'string' ? { kind: 'line', text: next } : next; }, onInterrupt: () => () => {} },
      ...options.parts } });
}
const tools = (body?: Sent) => (body?.tools ?? []).map(({ name }) => name).sort();

describe('the program stp', () => {
  it('should answer a script on one output, with the reading hands only', async () => {
    replies = [use('read', { path: 'src/a.txt' }), text('heron')];
    expect(await run(['-p', 'which word?'])).toBe(0);
    expect(answer).toBe('heron\n');
    expect(tools(sent[0])).toEqual(['git', 'list', 'read', 'search']);
    expect(JSON.stringify(sent[1]!.messages.at(-1))).toContain('the word is heron');
    expect(out).toMatch(/tool: read +src\/a\.txt/);
  });

  it('should offer every hand to the owner, and change nothing when no terminal can carry his answer', async () => {
    replies = [use('read', { path: 'src/a.txt' }), use('edit', { path: 'src/a.txt', old_text: 'heron', new_text: 'crane' }), text('refused')];
    expect(await run([], ['', 'change it'])).toBe(0);
    expect(tools(sent[0])).toEqual(['create', 'edit', 'git', 'list', 'read', 'run', 'search']);
    expect(readFileSync(join(folder, 'src', 'a.txt'), 'utf8')).toBe('the word is heron\n');
    expect(out).toContain('status: feat/one');
  });

  it('should only read inside another agent, and say so in one line', async () => {
    replies = [text('ok')];
    await run([], ['', 'hello'], { absent: 'started inside another agent (CLAUDECODE is set)' });
    expect(tools(sent[0])).toEqual(['git', 'list', 'read', 'search']);
    expect(out).toContain('warning: Read and search only: started inside another agent (CLAUDECODE is set)');
    expect(out).toContain('status: feat/one refused');
  });

  it('should keep the conversation after /model and in the next process, and forget it after /clear', async () => {
    replies = [text('A1'), text('A2'), text('A3'), text('A4')];
    await run([], ['', 'Q1', '/model two', 'Q2']);
    expect(sent.map(({ model, messages }) => [model, messages.length])).toEqual([['one', 1], ['two', 3]]);
    await run(['-c'], ['', 'Q3', '/clear', 'Q4']);
    expect(sent.slice(2).map(({ model, messages }) => [model, messages.length])).toEqual([['two', 5], ['two', 1]]);
  });

  it('should refuse a folder that holds the home, and still list the models there', async () => {
    expect(await run([], [''], { start: base })).toBe(1);
    expect(out).toContain('holds the home folder');
    expect(await run(['models'], [], { start: base })).toBe(0);
    expect(out).toContain('one');
  });

  it('should find the repository and its branch without running git', () => {
    expect(repositoryRoot(join(folder, 'src'))).toBe(folder);
    expect(branchOf(folder)).toBe('feat/one');
    writeFileSync(join(folder, '.git', 'HEAD'), `${'a1'.repeat(20)}\n`);
    expect(branchOf(folder)).toBe('a1a1a1a1a');
    expect(branchOf(base)).toBeNull();
  });

  it('should be the command of the package', () => {
    const { bin } = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')) as { bin: Record<string, string> };
    expect(bin['cluster-mesh-stp']).toBe('./dist/workstation/agent-terminal/cli.js');
    expect(execFileSync('head', ['-1', new URL('../../../src/workstation/agent-terminal/cli.ts', import.meta.url).pathname], { encoding: 'utf8' })).toBe('#!/usr/bin/env node\n');
  });
});
