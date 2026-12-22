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
import { createWorkstation, makeRepository, NOTHING, putPrivate, type Workstation } from './support.js';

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
    expect(JSON.parse(await run('SessionStart'))).toEqual({ systemMessage: 'Memory off: memory-authority-absent' });
    expect(await run('UserPromptSubmit')).toBe('{}');
    expect(station.sent).toEqual([]);
  });

  it('sends nothing for a turn that holds a private key, or when the list of names cannot be trusted', async () => {
    const env = { CLAUDE_PROJECT_DIR: station.enrolled };
    const run = (prompt: string): Promise<string> => station.run('claude', { session_id: 's', cwd: station.enrolled, hook_event_name: 'UserPromptSubmit', prompt }, env);
    expect(await run('-----BEGIN PRIVATE KEY-----\nMIIE\n-----END PRIVATE KEY-----')).toBe('');
    mkdirSync(join(station.stateDir, 'masked-names.txt'));
    expect(await run('Go.')).toBe('');
    expect(station.sent).toEqual([]);
  });

  it('sends the listed names masked, whatever the moment', async () => {
    putPrivate(join(station.stateDir, 'masked-names.txt'), 'Acme');
    const env = { CLAUDE_PROJECT_DIR: station.enrolled };
    const payload = { session_id: 's', cwd: station.enrolled, prompt: 'Acme asks.', last_assistant_message: 'Acme agrees.', tool_name: 'AskUserQuestion', tool_input: {}, tool_response: { answers: { 'Tell Acme?': 'acme first' } } };
    for (const event of ['UserPromptSubmit', 'PostToolUse', 'Stop']) await station.run('claude', { ...payload, hook_event_name: event }, env);
    expect(JSON.stringify(station.sent)).not.toMatch(/acme/i);
    expect(station.sent.map(({ message }) => message.masked)).toEqual([1, 2, 1]);
  });

  it('says why the service refused, and hides a name of a wrong shape', async () => {
    const start = { cli: 'claude', input: JSON.stringify({ session_id: 's', hook_event_name: 'SessionStart' }), env: { CLAUDE_PROJECT_DIR: station.enrolled } };
    for (const [code, shown] of [['memory-authority-refused', 'memory-authority-refused'], ['Not:A.reason', 'memory-service-unavailable']] as const) {
      reply = encodeLocalRefusal(code);
      expect(JSON.parse(await answerHook(start, { stateDir: station.stateDir, call }))).toEqual({ systemMessage: `Memory off: ${shown}` });
    }
  });

  it('never puts the token in the message, nor in what it prints', async () => {
    const out = await station.run('claude', { session_id: 's', cwd: station.enrolled, hook_event_name: 'SessionStart', source: 'startup' }, { CLAUDE_PROJECT_DIR: station.enrolled });
    expect(station.sent[0]!.token).toBe('token-of-claude');
    expect(JSON.stringify(station.sent[0]!.message) + out).not.toContain('token-of-claude');
  });
});
