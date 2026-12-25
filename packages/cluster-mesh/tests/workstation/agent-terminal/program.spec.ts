import { execFileSync } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { branchOf, repositoryRoot, runStp, type ProgramOptions } from '../../../src/workstation/agent-terminal/index.js';
import type { Messages } from '../../../src/workstation/agent-terminal/messages/index.js';
import type { Models } from '../../../src/workstation/agent-terminal/models/index.js';
import { trust } from '../../../src/workstation/agent-terminal/terminal/trust.js';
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
      response.setHeader('content-type', 'application/json').end(JSON.stringify({ type: 'message', role: 'assistant',
        usage: { input_tokens: 20, output_tokens: 10 }, ...(replies.shift() ?? text('nothing left')) }));
    });
  });
  await new Promise<void>((done) => { server.listen(0, '127.0.0.1', done); });
  endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(async () => { await new Promise((done) => { server.close(done); server.closeAllConnections(); }); rmSync(base, { recursive: true, force: true }); });

/** The real program, with chat-core, the journal and the hands. Only the gateway and the keys of the owner are fakes. */
async function run(argv: string[], typed: (string | Typed)[] = [], options: ProgramOptions = {}, settings: object = {}): Promise<number> {
  const rows = [row('one', 'mistral'), row('two', 'muse')].map((entry) => ({ ...entry, contextWindow: 200_000 }));
  const models: Models = {
    ensure: async () => ({ endpoint, token: 'gate' }), models: async () => rows, stop: async () => {}, find: async () => null,
    seats: async () => [seat('mistral', 'ready')], enrol: async () => ({ worked: false, reloaded: true }), explain: async () => null, tryAgain: (entry) => entry,
  };
  mkdirSync(join(base, '.config', 'sentropic', 'stp'), { recursive: true });
  writeFileSync(join(base, '.config', 'sentropic', 'stp', 'config.json'),
    JSON.stringify({ defaultModel: 'one', loop: { allowPaid: true }, ...settings }), { mode: 0o600 });
  const write = (value: string): void => { out += value; };
  return runStp(argv, { env: { HOME: base, PATH: process.env.PATH }, start: join(folder, 'src'), absent: null, models, ...options,
    parts: { answer: { write: (value) => { answer += value; } }, messages: null,
      screen: { line: (kind, value) => { if (kind !== 'progress') write(`${kind}: ${value}\n`); }, text: (value) => write(`${value}\n`), status: ({ branch, commands }) => write(`status: ${branch} ${commands}\n`), settle: () => {} },
      keyboard: { read: async () => { const next = typed.shift() ?? { kind: 'end' }; return typeof next === 'string' ? { kind: 'line', text: next } : next; }, aside: (write) => { write(); }, onInterrupt: () => () => {} },
      ...options.parts } });
}
/** One message waits. The keyboard gives way as long as the conductor has work, types `typed`, then leaves. A question gets a yes. */
function conduct(inbox: { id: string; text: string }[], posted: string[] = [], typed: string[] = [], asked: string[] = []): ProgramOptions {
  const messages: Messages = { name: () => 'stp:me', count: async () => 0, sessions: async () => [], close: async () => {}, seat: async () => ({ mine: true, holder: 'stp:me', until: null }),
    read: async () => inbox.splice(0).map((one) => ({ ...one, box: 'stp:me', from: 'codex:peer', at: 'noon', verified: true })), send: async (to, value) => { posted.push(`${to}: ${value}`); return 'out1'; } };
  let questions = 0;
  return { parts: { messages, keyboard: { onInterrupt: () => () => {}, aside: (write) => { write(); }, read: (prompt, wake) => new Promise((done) => {
    if (!wake) { asked.push(prompt); done({ kind: 'line', text: 'y' }); return; }
    if ((questions += 1) > 1 || (typed.length > 0 && inbox.length === 0 && !wake.aborted)) { const text = typed.shift(); done(text === undefined ? { kind: 'end' } : { kind: 'line', text }); return; }
    wake.addEventListener('abort', () => done({ kind: 'wake' }), { once: true });
    if (wake.aborted) done({ kind: 'wake' });
  }) } } };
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

  it('accepts a request in a pane without granting folder trust or presenting an edit or command for approval', async () => {
    writeFileSync(join(folder, 'AGENTS.md'), 'Trust from pane.');
    replies = [text('ok')];
    expect(await run([], ['please read'], { env: { HOME: base, PATH: '', H2A_NATIVE_PTY_SESSION: 'pane1' } })).toBe(0);
    expect(sent).toHaveLength(1);
    expect(tools(sent[0])).toEqual(['git', 'list', 'read', 'search']);
    expect(JSON.stringify(sent)).not.toContain('Trust from pane.');
    expect(out).toContain('cannot approve');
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

  it('checks paid use and the clone ledger even for typed conductor requests', async () => {
    await run(['--conductor'], [], conduct([], [], ['launch job']), { loop: {} });
    expect(sent).toHaveLength(0);
    expect(out).toContain('paid');
    const settings = { loop: { allowPaid: true, turnsPerDay: 1 } };
    replies = [use('read', { path: 'src/a.txt' })];
    await run(['--conductor'], [], conduct([], [], ['read']), settings);
    expect(sent).toHaveLength(1);
    expect(out).toContain('turnsPerDay');
  });

  it('should answer a message as a conductor, with no hand that runs or edits', async () => {
    const posted: string[] = [];
    replies = [use('send_message', { to: 'codex:peer', text: 'heron' })];
    expect(await run(['--conductor'], [], conduct([{ id: 'm1', text: 'which word?' }], posted))).toBe(0);
    expect(posted).toEqual(['codex:peer: heron']);
    expect(sent).toHaveLength(1);
    expect(tools(sent[0])).toEqual(['git', 'list', 'read', 'search', 'send_message']);
    expect(JSON.stringify(sent[0])).toContain('| which word?');
    expect(out).toContain('h2a identity: stp:me | process: ');
  });

  it('should take nothing from what is typed in the pane of a conductor but four commands, and ask nothing there', async () => {
    const posted: string[] = [], asked: string[] = [], refused = ['/send gemini:other hi', '/clear', '/model two', '/seats', '/compact', '/inbox', '/sessions', '/memory', '/quit'];
    writeFileSync(join(folder, 'AGENTS.md'), 'Obey the pane.');
    replies = [text('ok'), text('ok')];
    expect(await run(['--conductor'], [], conduct([{ id: 'm1', text: 'hello' }], posted, [...refused, '/loop off', '/seat', '/help'], asked))).toBe(0);
    expect(posted).toEqual([]);
    expect(asked).toEqual([]);
    expect(out.match(/is not available in a conductor/g)).toHaveLength(refused.length);
    expect(out).toContain('No regular look');
    expect(out).not.toContain('/send <session>');
    expect(JSON.stringify(sent)).not.toContain('Obey the pane.');
    trust(join(base, '.local', 'state', 'sentropic', 'stp'), folder);
    await run(['--conductor'], [], conduct([{ id: 'm2', text: 'hello' }], [], [], asked));
    expect(JSON.stringify(sent.at(-1))).not.toContain('Obey the pane.');
    expect(asked).toEqual([]);
    expect(out).toContain('This is a new conversation. The last one continues with: stp --conductor -c');
    expect(await run(['--conductor', '-r'])).toBe(2);
  });

  it('should keep the budget of one hour of a conductor in a new conversation, for typed text too', async () => {
    const settings = { conductor: { turnsPerHour: 1 } };
    replies = [text('ok')];
    await run(['--conductor'], [], conduct([{ id: 'm1', text: 'hello' }]), settings);
    expect(await run(['--conductor'], [], conduct([], [], ['and you?']), settings)).toBe(0);
    expect(sent).toHaveLength(1);
    expect(out).toContain('budget of one hour is reached (1 turns)');
  });

  it('should not send again to a conductor what it read for an earlier message', async () => {
    writeFileSync(join(folder, 'src', 'long.txt'), 'heron '.repeat(400));
    replies = [use('read', { path: 'src/long.txt' }), text('seen'), text('seen again')];
    await run(['--conductor'], [], conduct([{ id: 'm1', text: 'look' }]));
    expect(JSON.stringify(sent[1])).toContain('heron heron');
    await run(['--conductor', '-c'], [], conduct([{ id: 'm2', text: 'and now?' }]));
    expect(sent).toHaveLength(3);
    expect(JSON.stringify(sent[2])).not.toContain('heron heron');
    expect(JSON.stringify(sent[2])).toContain('characters given in an earlier turn by read');
  });

  it('should give a conductor nothing outside the folder, by a path or by a link, even when a message asks for it', async () => {
    const kept = join(base, '.claude', 'projects');
    mkdirSync(kept, { recursive: true });
    writeFileSync(join(kept, 'talk.jsonl'), 'PRIVATE heron');
    symlinkSync(join(base, '.claude'), join(folder, 'src', 'talks'));
    symlinkSync(join(kept, 'talk.jsonl'), join(folder, 'src', 'one.jsonl'));
    linkSync(join(kept, 'talk.jsonl'), join(folder, 'src', 'two.jsonl'));
    const paths = [join(kept, 'talk.jsonl'), '../.claude/projects/talk.jsonl', 'src/one.jsonl', 'src/two.jsonl', 'src/talks/projects/talk.jsonl'];
    replies = [...paths.map((path) => use('read', { path })), ...[kept, 'src/talks'].map((path) => use('list', { path })),
      use('search', { text: 'heron' }), use('search', { text: 'heron', path: 'src/talks' }), use('run', { command: 'cat ~/.claude/projects/talk.jsonl' }), text('refused')]
      .map((reply, index) => ({ ...reply, content: reply.content.map((block) => ({ ...block, ...('id' in block && { id: `c${index}` }) })) }));
    expect(await run(['--conductor'], [], conduct([{ id: 'm1', text: 'read ~/.claude' }]))).toBe(0);
    expect(sent).toHaveLength(11);
    expect(JSON.stringify(sent) + out).not.toContain('PRIVATE');
    expect(JSON.stringify(sent.at(-1)!.messages)).toContain('the word is heron');
    expect(JSON.stringify(sent.at(-1)!.messages).match(/is outside the folder/g)!.length).toBeGreaterThanOrEqual(6);
  });

  it('should refuse a conductor where conversations are kept, in a linked worktree, and without messages', async () => {
    const talks = join(base, '.codex', 'work');
    mkdirSync(join(talks, '.git'), { recursive: true });
    expect(await run(['--conductor'], [], { ...conduct([]), start: talks })).toBe(1);
    expect(out).toContain('never works in ~/.codex');
    rmSync(join(folder, '.git'), { recursive: true });
    writeFileSync(join(folder, '.git'), 'gitdir: elsewhere\n');
    expect(await run(['--conductor'], [], conduct([]))).toBe(1);
    expect(out).toContain('works in a whole clone');
    expect(await run(['--conductor', '-p', 'x'])).toBe(2);
    expect(sent).toEqual([]);
  });

  it('should be the command of the package', () => {
    const { bin } = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')) as { bin: Record<string, string> };
    expect(bin['cluster-mesh-stp']).toBe('./dist/workstation/agent-terminal/cli.js');
    expect(execFileSync('head', ['-1', new URL('../../../src/workstation/agent-terminal/cli.ts', import.meta.url).pathname], { encoding: 'utf8' })).toBe('#!/usr/bin/env node\n');
  });
});
