// SPDX-License-Identifier: Apache-2.0
import { createAgentSession } from '../../../../chat-core/src/agent.js';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as closedSpace from '../../../src/workstation/agent-terminal/hands/closed-space.js';
import * as bashPort from '../../../src/workstation/agent-terminal/hands/bash-port.js';
import { branchOf, repositoryRoot, runStp, type ProgramOptions } from '../../../src/workstation/agent-terminal/index.js';
import * as peers from '../../../src/workstation/agent-terminal/peers.js';
import type { Messages } from '../../../src/workstation/agent-terminal/messages/index.js';
import type { Models } from '../../../src/workstation/agent-terminal/models/index.js';
import { createSessionStore, sessionDirectory } from '../../../src/workstation/agent-terminal/session/store.js';
import { isTrusted, trust } from '../../../src/workstation/agent-terminal/terminal/trust.js';
import type { Typed } from '../../../src/workstation/agent-terminal/terminal/keyboard.js';
import { row } from './terminal/support.js';
import { fakeBwrap } from './hands/scratch.js';

type Sent = { model: string; system?: string; stream: boolean; tools?: { name: string; input_schema: object }[]; messages: { role: string; content: unknown }[] };
const CODEX = 'gpt-6.2-sol';
const text = (value: string) => ({ content: [{ type: 'text', text: value }], stop_reason: 'end_turn' });
const use = (name: string, input: object) => ({ content: [{ type: 'tool_use', id: name, name, input }], stop_reason: 'tool_use' });

let base: string, folder: string, server: Server, endpoint: string, sent: Sent[], replies: (object | Response)[], out: string, answer: string;
beforeEach(async () => {
  vi.spyOn(bashPort, 'loadBash').mockResolvedValue({
    Bash: class { async exec() { return { stdout: '', stderr: 'synthetic error', exitCode: 7, env: {} }; } },
    OverlayFs: class {} as unknown as bashPort.BashPackage['OverlayFs'], decodeBytesToUtf8: text => text,
  });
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
      const wire = JSON.parse(body) as Sent;
      sent.push(wire);
      const reply = replies.shift() ?? text('nothing left');
      if (reply instanceof Response) {
        response.writeHead(reply.status, Object.fromEntries(reply.headers));
        void reply.text().then(value => response.end(value));
        return;
      }
      response.setHeader('content-type', 'application/json').end(JSON.stringify({ type: 'message', role: 'assistant',
        model: wire.model, usage: { input_tokens: 20, output_tokens: 10 }, ...reply }));
    });
  });
  await new Promise<void>((done) => { server.listen(0, '127.0.0.1', done); });
  endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(async () => { vi.restoreAllMocks(); await new Promise((done) => { server.close(done); server.closeAllConnections(); }); rmSync(base, { recursive: true, force: true }); });

/** The real program, with chat-core, the journal and the hands. Only the gateway and the keys of the owner are fakes. */
async function run(argv: string[], typed: (string | Typed)[] = [], options: ProgramOptions = {}, settings: object = {}): Promise<number> {
  const rows = [row('one', 'mistral'), row('two', 'muse'), row(CODEX, 'openai'), row('mistral-5-flash', 'mistral'),
    row('mistral-5-nano', 'mistral')].map((entry) => ({ ...entry, contextWindow: 200_000 }));
  const models: Models = {
    ensure: async () => ({ endpoint, token: 'gate' }), models: async () => rows, stop: async () => {}, find: async () => null,
    importKey: async () => {},
    removeKey: async () => {},
  };
  mkdirSync(join(base, '.config', 'sentropic', 'stp'), { recursive: true });
  writeFileSync(join(base, '.config', 'sentropic', 'stp', 'config.json'),
    JSON.stringify({ defaultModel: 'one', loop: { allowPaid: true }, ...settings }), { mode: 0o600 });
  const write = (value: string): void => { out += value; };
  return runStp(argv, { env: { HOME: base, PATH: process.env.PATH }, start: join(folder, 'src'), absent: null, models, createAgent: createAgentSession, ...options,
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
  it('names every missing package in one message before it does anything else', async () => {
    const lack = (name: string, optional: boolean) => ({ name, version: '1.2.3', found: null, optional });
    const check = vi.spyOn(peers, 'lackingPeers').mockReturnValue([lack('one', false), lack('two', true)]);
    for (const argv of [['models'], ['-p', 'hello'], []]) {
      out = '';
      expect(await run(argv, [], { models: undefined })).toBe(1);
      expect(out).toContain('npm install one@1.2.3 two@1.2.3');
      expect(out.match(/stp needs/g)).toHaveLength(1);
    }
    expect(bashPort.loadBash).not.toHaveBeenCalled();
    check.mockClear();
    expect(await run(['--help'], [], { models: undefined })).toBe(0);
    expect(check).not.toHaveBeenCalled();
  });

  it('probes an unloadable Bash once and offers no Bash tool in subsequent rounds', async () => {
    vi.mocked(bashPort.loadBash).mockRejectedValue(new Error('optional peer unavailable'));
    replies = [use('list', { path: 'src' }), text('ok'), text('again')];
    await run([], ['', 'first', 'second']);
    expect(bashPort.loadBash).toHaveBeenCalledTimes(1);
    expect(out.match(/Offline bash is unavailable/g)).toHaveLength(1);
    expect(sent).toHaveLength(3);
    expect(sent.every(request => !tools(request).includes('bash'))).toBe(true);
  });

  it.each([['exit 7', 7, 'synthetic error'], [' ', 1, 'A bash script of 1 to 65536 bytes is required']] as const)(
    'preserves the message and status of Bash call %j', async (command, exitCode, message) => {
      const result = vi.fn();
      replies = [use('bash', { command }), text('done')];
      await run(['-p', 'check bash'], [], { createAgent: options => {
        const shell = options.shell!;
        return createAgentSession({ ...options, shell: { async execute(...args) {
          const end = await shell.execute(...args);
          result(end);
          return end;
        } } });
      } });
      expect(result).toHaveBeenCalledWith(expect.objectContaining({ exitCode, stderr: expect.stringContaining(message) }));
      expect(sent[1].messages.at(-1)?.content).toEqual([expect.objectContaining({ is_error: true, content: expect.stringContaining(message) })]);
    },
  );
  it('keeps two tool calls linked through three Codex gateway rounds and journals the usage', async () => {
    replies = [use('list', { path: 'src' }), use('read', { path: 'src/a.txt' }), text('heron')];
    expect(await run(['-p', 'find the word'], [], {}, { defaultModel: CODEX })).toBe(0);
    expect(answer).toBe('heron\n');
    expect(sent.map(({ model, stream }) => [model, stream])).toEqual(Array(3).fill([CODEX, false]));
    expect(sent[0].tools).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'list', input_schema: expect.any(Object) }),
      expect.objectContaining({ name: 'read', input_schema: expect.any(Object) }),
    ]));
    for (const [index, name, expected] of [[1, 'list', 'a.txt'], [2, 'read', 'the word is heron']] as const) {
      expect(sent[index].messages.slice(-2)).toEqual([
        { role: 'assistant', content: [expect.objectContaining({ type: 'tool_use', id: name, name })] },
        { role: 'user', content: [expect.objectContaining({ type: 'tool_result', tool_use_id: name,
          is_error: false, content: expect.stringContaining(expected) })] },
      ]);
    }
    expect(sent.every(wire => !('temperature' in wire) && !('top_p' in wire))).toBe(true);
    const store = createSessionStore({ folder, env: { HOME: base } });
    const [{ id }] = await store.list();
    const journal = readFileSync(join(sessionDirectory(folder, { HOME: base }), id + '.jsonl'), 'utf8');
    const usage = journal.trim().split('\n').map(line => JSON.parse(line)).filter(entry => entry.type === 'usage');
    expect(usage).toHaveLength(3);
    expect(usage).toMatchObject(Array(3).fill({ requested: CODEX, observed: CODEX, usage: { input: 20, output: 10 } }));
  });

  it('switches from Mistral to Codex and back with both earlier exchanges on the wire', async () => {
    replies = [text('first reply'), text('second reply'), text('third reply')];
    expect(await run([], ['', 'first request', `/model ${CODEX}`, 'second request', '/model one', 'third request'])).toBe(0);
    expect(sent.map(({ model }) => model)).toEqual(['one', CODEX, 'one']);
    expect(sent[2].messages.map(({ content }) => content)).toEqual([
      'first request', 'first reply', 'second request', 'second reply', 'third request',
    ]);
  });

  it('opens a journal written by a removed engine and sends its history to the selected gateway model', async () => {
    const legacy = 'claude-sonnet-5';
    const store = createSessionStore({ folder, env: { HOME: base } });
    const session = await store.open();
    await session.append({ type: 'prompt', turn: 'legacy/1', text: 'earlier question' });
    await session.append({ type: 'reply', model: legacy, content: [{ type: 'text', text: 'earlier reply' }] });
    const oldUsage = { type: 'usage' as const, requested: legacy, observed: legacy, ignoredEvents: 3,
      usage: { input: 12, output: 4, cacheRead: null, cacheWrite: null, costUsd: null, rounds: 1 } };
    await session.append(oldUsage);
    await session.append({ type: 'end', status: 'done' });
    await session.close();
    replies = [text('continued')];
    expect(await run(['-c'], ['', '3', 'continue the thread'])).toBe(0);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ model: CODEX, messages: [
      { role: 'user', content: 'earlier question' }, { role: 'assistant', content: 'earlier reply' },
      { role: 'user', content: 'continue the thread' },
    ] });
  });

  it.each([
    [Response.json({ error: { message: 'expired' } }, { status: 401 }), /HTTP 401.*expired/],
    [Response.json({ error: { message: 'weekly limit' } }, { status: 429, headers: { 'retry-after': '27' } }), /HTTP 429.*weekly limit.*27 seconds/],
    [Response.json({ content: [], stop_reason: 'refusal' }), /stop reason refusal/],
  ] as const)('reports a Codex gateway failure without retrying %#', async (reply, expected) => {
    replies = [reply];
    expect(await run(['-p', 'find the word'], [], {}, { defaultModel: CODEX })).toBe(1);
    expect(out).toMatch(expected);
    expect(sent).toHaveLength(1);
    expect(answer).toBe('');
  });

  it('answers a script on one output with the read-only tools and bash', async () => {
    replies = [use('read', { path: 'src/a.txt' }), text('heron')];
    expect(await run(['-p', 'which word?'])).toBe(0);
    expect(answer).toBe('heron\n');
    expect(tools(sent[0])).toEqual(['bash', 'git', 'list', 'read', 'search']);
    expect(JSON.stringify(sent[1]!.messages.at(-1))).toContain('the word is heron');
    expect(out).toMatch(/tool: read +src\/a\.txt/);
  });

  it('writes an edit in the repository by default', async () => {
    replies = [use('read', { path: 'src/a.txt' }), use('edit', { path: 'src/a.txt', old_text: 'heron', new_text: 'crane' }), text('done')];
    expect(await run([], ['', 'change it'])).toBe(0);
    expect(tools(sent[0])).toEqual(['bash', 'create', 'edit', 'git', 'list', 'read', 'run', 'search']);
    expect(readFileSync(join(folder, 'src', 'a.txt'), 'utf8')).toBe('the word is crane\n');
    expect(out).toContain('status: feat/one');
    expect(out).toContain('including those of offline bash');
  });

  it('writes an OXO program, using Flash and the trusted project instructions', async () => {
    mkdirSync(join(folder, 'rules'));
    writeFileSync(join(folder, 'rules', 'MASTER.md'), 'Use Make for project commands.');
    writeFileSync(join(folder, 'AGENTS.md'), 'Keep programs small.');
    writeFileSync(join(folder, 'CLAUDE.md'), 'Use short functions.');
    const prompt = "fais un petit programme d'oxo en mode terminal";
    const content = "console.log('OXO');\n";
    replies = [use('create', { path: 'oxo.mjs', content }), text('Le fichier est créé.'), text('Nano répond.')];
    expect(await run([], ['y', prompt, '/model mistral-5-nano', 'bonjour'], {}, { defaultModel: undefined })).toBe(0);
    expect(sent[0]).toMatchObject({ model: 'mistral-5-flash', messages: [{ role: 'user', content: prompt }] });
    expect(sent[0]!.system).toContain('must write files with a tool');
    expect(sent[0]!.system).toContain('AGENTS.md, CLAUDE.md, rules/MASTER.md');
    expect(sent[0]!.system).not.toMatch(/Use Make for project commands|Keep programs small|Use short functions/);
    expect(sent[0]!.system!.trim().split(/\s+/).length).toBeLessThanOrEqual(200);
    expect(sent[2]!.model).toBe('mistral-5-nano');
    expect(readFileSync(join(folder, 'oxo.mjs'), 'utf8')).toBe(content);
  });

  it('lists sessions, reads verified mail and sends through an injected h2a client', async () => {
    const posted: string[] = [], mail = { id: 'one', box: 'stp:me', from: 'peer', at: 'noon' };
    const messages: Messages = { name: () => 'stp:me', count: async () => 0, close: async () => {},
      seat: async () => ({ mine: false, holder: null, until: null }),
      sessions: async () => [{ name: 'peer', cli: 'test', folder: null }],
      read: async () => [{ ...mail, text: 'verified reply', verified: true }, { ...mail, id: 'two', text: 'forged reply', verified: false }],
      send: async (to, value) => { posted.push(`${to}: ${value}`); return 'receipt'; } };
    replies = [use('list_sessions', {}), use('read_inbox', {}), use('send_message', { to: 'peer', text: 'hello' }), text('done')];
    expect(await run(['--yolo'], ['', 'read my inbox and tell peer hello'], { parts: { messages } })).toBe(0);
    expect(tools(sent[0])).toEqual(expect.arrayContaining(['list_sessions', 'read_inbox', 'send_message']));
    expect(JSON.stringify(sent[2]!.messages)).toContain('verified reply');
    expect(JSON.stringify(sent[2]!.messages)).not.toContain('forged reply');
    expect(posted).toEqual(['peer: hello']);
  });

  it('offers read-only tools and offline bash inside another agent', async () => {
    replies = [text('ok')];
    await run([], ['', 'hello'], { absent: 'started inside another agent (CLAUDECODE is set)' });
    expect(tools(sent[0])).toEqual(['bash', 'git', 'list', 'read', 'search']);
    expect(out).toContain('warning: Offline bash and read-only tools: started inside another agent (CLAUDECODE is set)');
    expect(out).toContain('status: feat/one offline bash');
  });

  it('creates and edits an OXO program in a native pane, and runs only the closed-space command', async () => {
    const stateDir = join(base, '.local', 'state', 'sentropic', 'stp');
    writeFileSync(join(folder, 'AGENTS.md'), 'Keep programs small.');
    const { bwrap, argsFile } = fakeBwrap(base);
    const createClosedSpace = closedSpace.createClosedSpace;
    vi.spyOn(closedSpace, 'createClosedSpace').mockImplementation((folder, options) => createClosedSpace(folder, { ...options, bwrap }));
    const prompt = "fais un petit programme d'oxo en mode terminal";
    const hostFile = join(base, 'outside');
    const host = use('run', { command: `touch '${hostFile}'`, outside: true });
    host.content[0].id = 'host';
    replies = [use('create', { path: 'oxo.mjs', content: "console.log('OXO');\n" }),
      use('read', { path: 'oxo.mjs' }), use('edit', { path: 'oxo.mjs', old_text: 'OXO', new_text: 'oxo' }),
      use('run', { command: 'printf pane-command-ok' }), host, text('Le fichier est créé.')];
    expect(await run([], [prompt], { env: { HOME: base, PATH: '/usr/bin:/bin', H2A_NATIVE_PTY_SESSION: 'pane1' } })).toBe(0);
    expect(tools(sent[0])).toEqual(['bash', 'create', 'edit', 'git', 'list', 'read', 'run', 'search']);
    expect(readFileSync(join(folder, 'oxo.mjs'), 'utf8')).toBe("console.log('oxo');\n");
    expect(readFileSync(argsFile, 'utf8')).toContain('--unshare-net');
    expect(sent[4].messages.at(-1)?.content).toEqual([expect.objectContaining({ is_error: false, content: 'pane-command-ok' })]);
    expect(sent[5].messages.at(-1)?.content).toEqual([expect.objectContaining({ is_error: true, tool_use_id: 'host' })]);
    expect(existsSync(hostFile)).toBe(false);
    expect(isTrusted(stateDir, folder)).toBe(false);
    expect(sent[0]!.system).not.toContain('AGENTS.md');
    expect(out).toContain('Approvals are disabled');
  });

  it.each([
    [['--ask'], null], [['--yolo'], null], [[], 'started inside another agent'], [[], 'no terminal'],
  ] as const)('keeps native pane tools read-only with %j and presence %j', async (argv, absent) => {
    expect(await run([...argv], ['please read'], { absent, env: { HOME: base, PATH: '', H2A_NATIVE_PTY_SESSION: 'pane1' } })).toBe(0);
    expect(tools(sent[0])).toEqual(['bash', 'git', 'list', 'read', 'search']);
  });

  it('should keep the conversation after /model and in the next process, and forget it after /clear', async () => {
    replies = [text('A1'), text('A2'), text('A3'), text('A4')];
    await run([], ['', 'Q1', '/model two', 'Q2']);
    expect(sent.map(({ model, messages }) => [model, messages.length])).toEqual([['one', 1], ['two', 3]]);
    await run(['-c'], ['', 'Q3', '/clear', 'Q4']);
    expect(sent.slice(2).map(({ model, messages }) => [model, messages.length])).toEqual([['two', 5], ['two', 1]]);
  });

  it('resumes with -c the last conversation with an owner message, showing and sending failed turns too', async () => {
    replies = [Response.json({ content: [], stop_reason: 'refusal' }), text('continued')];
    await run([], ['', 'first question']);
    // Open and leave an empty conversation after it (model switch only, no owner prompt).
    await new Promise((resolve) => setTimeout(resolve, 20));
    await run([], ['', '']);
    out = '';
    sent = [];
    expect(await run(['-c'], ['', 'follow up'])).toBe(0);
    expect(out).toContain('first question');
    expect(out).toContain('This turn stopped before its answer');
    expect(sent).toHaveLength(1);
    expect(sent[0]!.messages).toEqual([
      { role: 'user', content: 'first question' },
      { role: 'assistant', content: expect.stringContaining('This turn stopped before its answer') },
      { role: 'user', content: 'follow up' },
    ]);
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

  it('answers a message as a conductor with read-only tools and offline bash', async () => {
    const posted: string[] = [];
    replies = [use('send_message', { to: 'codex:peer', text: 'heron' })];
    expect(await run(['--conductor'], [], conduct([{ id: 'm1', text: 'which word?' }], posted))).toBe(0);
    expect(posted).toEqual(['codex:peer: heron']);
    expect(sent).toHaveLength(1);
    expect(tools(sent[0])).toEqual(['bash', 'git', 'list', 'read', 'search', 'send_message']);
    expect(sent[0]!.system).toContain('As conductor');
    expect(sent[0]!.system!.trim().split(/\s+/).length).toBeLessThanOrEqual(200);
    expect(JSON.stringify(sent[0])).toContain('| which word?');
    expect(out).toContain('h2a identity: stp:me | process: ');
  });

  it('should take nothing from what is typed in the pane of a conductor but four commands, and ask nothing there', async () => {
    const posted: string[] = [], asked: string[] = [], refused = ['/send gemini:other hi', '/clear', '/model two', '/key', '/compact', '/inbox', '/sessions', '/memory', '/quit'];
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

});
