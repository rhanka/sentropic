// The privacy rules, seen from outside the process: what is opened, read and sent.
import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { answerHook, findHookAdapter, type HookHost } from '../../../src/memory-host/hook/index.js';
import { compileCageSocketArgs } from '../../../src/workstation/lane-pilot/cage-sockets.js';
import { DEFAULT_WORKSTATION_POLICY } from '../../../src/workstation/lane-pilot/policy.js';
import { callLocalSocket } from '../../../src/workstation/local/client.js';
import { encodeLocalRefusal, encodeLocalResult } from '../../../src/workstation/local/frame.js';
import { localServicePaths } from '../../../src/workstation/local/paths.js';
import { createWorkstation, makeRepository, NOT_EMPTY, NOTHING, putPrivate, withBlock, type Workstation } from './support.js';

let station: Workstation;
let server: Server;
let connections = 0;
let received = '';
let reply: Buffer;
const socketOf = (): string => join(station.home, 'run', 'memory.sock');
beforeEach(async () => {
  station = createWorkstation();
  [connections, received, reply] = [0, '', encodeLocalResult(NOTHING)];
  mkdirSync(join(station.home, 'run'), { mode: 0o700 });
  server = createServer((socket) => {
    connections += 1;
    socket.on('error', () => undefined).on('data', (data) => { received += data.toString(); socket.end(reply); });
  });
  await new Promise<void>((done) => server.listen(socketOf(), done));
  chmodSync(socketOf(), 0o600);
});
afterEach(async () => { await new Promise((done) => server.close(done)); station.remove(); });

/** The answer at a start without a block. */
const off = (reason: string): object => ({ systemMessage: `Memory off: ${reason}`, hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: NOT_EMPTY } });
/** The real client of the local service, on a real socket. */
const call: HookHost['call'] = (_socket, message, options) => callLocalSocket(socketOf(), process.getuid!(), message, options);
const ALL = { claude: 'SessionStart', codex: 'SessionStart', muse: 'SessionStart', vibe: 'session_start', agy: 'SessionStart' } as const;
/** Every event of every CLI, in one folder. The transcript is a trap: a folder, so that reading it is an error that shows. */
const everyEvent = (folder: string): { cli: string; payload: Record<string, unknown>; env: Record<string, string> }[] => {
  const claude = { session_id: 's', cwd: folder, source: 'startup', prompt: 'Go.', last_assistant_message: 'Done.', tool_name: 'AskUserQuestion', tool_input: {}, tool_response: { answers: { q: 'a' } } };
  const env = { CLAUDE_PROJECT_DIR: folder };
  const shared = ['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'Stop', 'SessionEnd'];
  return [
    ...['claude', 'codex', 'muse'].flatMap((cli) => shared.map((event) => ({ cli, env, payload: { ...claude, hook_event_name: event } }))),
    ...['session_start', 'pre_agent', 'post_tool', 'post_agent', 'session_end'].map((event) => ({ cli: 'vibe', env, payload: { ...claude, parent_session_id: null, input_kind: 'user', response_text: 'Done.', hook_event_name: event } })),
    ...['SessionStart', 'PreInvocation', 'Stop'].map((event) => ({ cli: 'agy', env, payload: { conversationId: 's', cwd: folder, lastUserInput: 'Go.', invocationNum: 0, terminationReason: 'NO_TOOL_CALL', transcriptPath: '/proc/self/mem', hookEventName: event } })),
    ...['start', 'owner-text', 'final-answer', 'end'].map((moment) => ({ cli: 'opencode', env, payload: { sessionId: 's', startFolder: folder, moment, text: 'Go.' } })),
  ];
};
const runAll = async (folder: string, only?: string): Promise<string[]> => {
  const out: string[] = [];
  for (const { cli, payload, env } of everyEvent(folder)) if (only === undefined || cli === only) out.push(await answerHook({ cli, input: JSON.stringify(payload), env }, { stateDir: station.stateDir, call }));
  return out;
};

describe('a folder that is not enrolled', () => {
  it('opens no connection, writes nothing and shows nothing, for every event of every CLI', async () => {
    const lane = makeRepository(join(station.enrolled, 'tmp', 'lane'));
    const link = join(station.home, 'link-to-client');
    symlinkSync(station.other, link);
    const bare = join(station.home, 'no-repository');
    mkdirSync(bare);
    for (const folder of [station.other, lane, link, bare, join(station.home, 'absent')]) {
      expect([...new Set(await runAll(folder))].sort()).toEqual(['', '{}']);
    }
    expect(connections).toBe(0);
    expect(existsSync(join(station.stateDir, 'hook-sessions'))).toBe(false);
  });

  it.each([...Object.keys(ALL), 'opencode'])('is the only thing that stops %s: the same events do connect in the enrolled folder', async (cli) => {
    mkdirSync(join(station.enrolled, 'packages', 'one'), { recursive: true });
    await runAll(join(station.enrolled, 'packages', 'one'), cli);
    expect(connections).toBeGreaterThanOrEqual(2);
    expect(received).toContain(`"token":"token-of-${cli}"`);
  });

  it('is found without any enrolment, or with one that is not private or not valid', async () => {
    const file = join(station.stateDir, 'enrolment.json');
    for (const change of [() => writeFileSync(file, '{'), () => { rmSync(file); symlinkSync('/etc/hostname', file); }, () => rmSync(station.stateDir, { recursive: true })]) {
      change();
      expect([...new Set(await runAll(station.enrolled))].sort()).toEqual(['', '{}']);
    }
    expect(connections).toBe(0);
    expect(existsSync(station.stateDir)).toBe(false);
  });

  it('gets no transcript read: the text of a final answer is asked for only after the enrolment', async () => {
    const adapter = findHookAdapter('agy')!;
    const [, , stop] = everyEvent(station.other).filter(({ cli }) => cli === 'agy');
    const reading = adapter.read({ payload: stop!.payload, env: {} })!;
    expect(typeof reading.steps[0]!.text).toBe('function');
  });
});

describe('an enrolled folder', () => {
  it('opens no connection for a CLI without a token, and says so once at the start', async () => {
    rmSync(join(station.stateDir, 'workspaces', 'ws-test', 'tokens', 'codex'));
    const run = (event: string): Promise<string> => station.run('codex', { session_id: 's', cwd: station.enrolled, hook_event_name: event, source: 'startup', prompt: 'Go.' });
    expect(JSON.parse(await run('SessionStart'))).toEqual(off('memory-authority-absent'));
    expect(await run('UserPromptSubmit')).toBe('{}');
    expect(station.sent).toEqual([]);
  });

  it('sends nothing for a turn that holds a private key, or when the list of names cannot be trusted', async () => {
    const env = { CLAUDE_PROJECT_DIR: station.enrolled };
    const run = (prompt: string): Promise<string> => station.run('claude', { session_id: 's', cwd: station.enrolled, hook_event_name: 'UserPromptSubmit', prompt }, env);
    expect(await run('-----BEGIN PRIVATE KEY-----\nMIIE\n-----END PRIVATE KEY-----')).toContain('Not recorded');
    expect(station.moments()).toEqual(['start']); // the recall, without a word of the turn
    station.sent.length = 0;
    mkdirSync(join(station.stateDir, 'masked-names.txt'));
    expect(JSON.parse(await run('Go.'))).toEqual({ systemMessage: 'Memory off: memory-masked-names-unsafe' });
    expect(station.sent).toEqual([]);
  });

  it('says at the start that the list of names cannot be trusted, and sends nothing', async () => {
    putPrivate(join(station.stateDir, 'masked-names.txt'), 'Acme');
    chmodSync(join(station.stateDir, 'masked-names.txt'), 0o644);
    const out = await station.run('claude', { session_id: 's', hook_event_name: 'SessionStart' }, { CLAUDE_PROJECT_DIR: station.enrolled });
    expect(JSON.parse(out)).toEqual(off('memory-masked-names-unsafe'));
    expect(station.sent).toEqual([]);
  });

  it('records nothing for a CLI that another agent started, whose prompts the owner did not type', async () => {
    for (const [cli, marker] of [['codex', 'CLAUDECODE'], ['vibe', 'CLAUDECODE'], ['agy', 'CODEX_THREAD_ID'], ['claude', 'CODEX_THREAD_ID']] as const) {
      for (const { payload, env } of everyEvent(station.enrolled).filter((event) => event.cli === cli)) await station.run(cli, payload, { ...env, [marker]: '1' });
    }
    expect(station.sent).toEqual([]);
  });

  it('sends the listed names masked, whatever the moment', async () => {
    putPrivate(join(station.stateDir, 'masked-names.txt'), 'Acme');
    const env = { CLAUDE_PROJECT_DIR: station.enrolled };
    const payload = { session_id: 's', cwd: station.enrolled, prompt: 'Acme asks.', last_assistant_message: 'Acme agrees.', tool_name: 'AskUserQuestion', tool_input: {}, tool_response: { answers: { 'Tell Acme?': 'acme first' } } };
    for (const event of ['UserPromptSubmit', 'PostToolUse', 'Stop']) await station.run('claude', { ...payload, hook_event_name: event }, env);
    expect(JSON.stringify(station.sent)).not.toMatch(/acme/i);
    expect(station.sent.filter(({ message }) => message.text !== undefined).map(({ message }) => message.masked)).toEqual([1, 2, 1]);
  });

  it('says why the service refused, and hides a name of a wrong shape', async () => {
    const start = { cli: 'claude', input: JSON.stringify({ session_id: 's', hook_event_name: 'SessionStart' }), env: { CLAUDE_PROJECT_DIR: station.enrolled } };
    for (const [code, shown] of [['memory-authority-refused', 'memory-authority-refused'], ['Not:A.reason', 'memory-service-unavailable']] as const) {
      reply = encodeLocalRefusal(code);
      expect(JSON.parse(await answerHook(start, { stateDir: station.stateDir, call }))).toEqual(off(shown));
    }
  });

  it('never puts the token in the message, nor in what it prints', async () => {
    const out = await station.run('claude', { session_id: 's', cwd: station.enrolled, hook_event_name: 'SessionStart', source: 'startup' }, { CLAUDE_PROJECT_DIR: station.enrolled });
    expect(station.sent[0]!.token).toBe('token-of-claude');
    expect(JSON.stringify(station.sent[0]!.message) + out).not.toContain('token-of-claude');
  });
});

describe('the time limit', () => {
  const start = { session_id: 's', cwd: '', hook_event_name: 'SessionStart', source: 'startup' };
  const timed = async (host: Parameters<Workstation['run']>[3], event = 'SessionStart'): Promise<{ out: string; ms: number }> => {
    const from = performance.now();
    const out = await station.run('claude', { ...start, hook_event_name: event, prompt: 'Go.', reason: 'other' }, { CLAUDE_PROJECT_DIR: station.enrolled }, host);
    return { out, ms: performance.now() - from };
  };

  it('ends within 2 s when the service never answers', async () => {
    const { out, ms } = await timed({ call: () => new Promise(() => undefined) });
    expect(JSON.parse(out)).toEqual(off('local-call-timeout'));
    expect(ms).toBeLessThan(1_900);
    expect((await timed({ call: () => new Promise(() => undefined) }, 'SessionEnd')).ms).toBeLessThan(900);
  });

  it('tries again for 500 ms when the socket is missing or refuses, then gives up', async () => {
    const refused = (): Promise<unknown> => Promise.reject(Object.assign(new Error('x'), { code: 'local-socket-refused' }));
    const lost = await timed({ call: refused });
    expect(JSON.parse(lost.out)).toEqual(off('local-socket-refused'));
    expect(lost.ms).toBeGreaterThan(400);
    expect(lost.ms).toBeLessThan(1_000);
    let tries = 0;
    const back = await timed({ call: () => { tries += 1; return tries < 3 ? refused() : Promise.resolve(withBlock('Data recalled.')); } });
    expect(back.out).toContain('Data recalled.');
  });

  it('does not send a message twice when the connection breaks after it', async () => {
    let tries = 0;
    await timed({ call: (_socket, { message }) => { tries += message?.moment === 'owner-text' ? 1 : 0; return Promise.reject(Object.assign(new Error('x'), { code: 'local-call-failed' })); } }, 'UserPromptSubmit');
    expect(tries).toBe(1);
  });

  it.each([null, 'text', { state: 'recorded' }, { ...NOTHING, block: 'x'.repeat(7_501) }, { ...NOTHING, state: 'other' }])('does not break the CLI on a wrong reply', async (reply) => {
    const { out } = await timed({ call: async () => reply });
    expect(JSON.parse(out)).toEqual(off('memory-reply-invalid'));
  });

  it.each(['', 'not json', '[]', 'null', '{"hook_event_name":3}', '{}'])('ignores an input it cannot read: %s', async (input) => {
    for (const cli of [...Object.keys(ALL), 'opencode']) expect(['', '{}']).toContain(await station.run(cli, input, { CLAUDE_PROJECT_DIR: station.enrolled }));
    expect(await station.run('unknown', input)).toBe('{}');
    expect(station.sent).toEqual([]);
  });
});

describe('a lane in a cage', () => {
  it('finds no socket, even with the fallback to /run/user/<uid>', async () => {
    const cage = compileCageSocketArgs({ policy: DEFAULT_WORKSTATION_POLICY, authorizedRepoRoot: station.enrolled,
      hostEnv: { HOME: station.home, XDG_RUNTIME_DIR: '/run/user/1000', PATH: '/bin' }, facts: { exists: (path) => path === '/run/systemd/resolve', isSymlink: () => true } });
    if (!cage.ok) throw new Error('the cage is refused');
    // The cage removes the variable, so the client falls back to the folder of the user...
    const { memorySocket } = localServicePaths(cage.env, 1000);
    expect(memorySocket).toBe('/run/user/1000/sentropic/mesh/memory.sock');
    // ...but the whole /run is an empty folder there, and only the DNS folder comes back.
    const args = cage.bwrapArgs;
    expect(args[args.indexOf('--tmpfs') + 1]).toBe('/run');
    const back = args.filter((arg, at) => /^--(ro-)?bind(-try)?$/.test(args[at - 1] ?? ''));
    expect(back).toEqual(['/run/systemd/resolve']);
    // So the call fails as on a missing socket: nothing is recorded and the lane goes on.
    const missing: HookHost['call'] = (_socket, message, options) => callLocalSocket(join(station.home, 'cage', memorySocket), process.getuid!(), message, options);
    const lane = makeRepository(join(station.enrolled, 'tmp', 'lane'));
    const input = JSON.stringify({ session_id: 's', cwd: lane, hook_event_name: 'UserPromptSubmit', prompt: 'Go.' });
    expect(await answerHook({ cli: 'claude', input, env: { ...cage.env, CLAUDE_PROJECT_DIR: lane } }, { stateDir: station.stateDir, call })).toBe('');
    expect(readdirSync(station.stateDir)).not.toContain('hook-sessions');
    expect(await answerHook({ cli: 'claude', input, env: { ...cage.env, CLAUDE_PROJECT_DIR: station.enrolled } }, { stateDir: station.stateDir, call: missing })).toBe('');
    expect(connections).toBe(0);
  });
});
