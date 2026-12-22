import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { HookHost } from '../../../src/memory-host/hook/index.js';
import { runHookProgram } from '../../../src/memory-host/hook/program.js';
import { createWorkstation, NOT_EMPTY, type Workstation } from './support.js';

let station: Workstation;
beforeEach(() => { station = createWorkstation(); });
afterEach(() => station.remove());

const run = async (args: string[], stdin: AsyncIterable<string>, elapsedMs = 0, call?: HookHost['call']): Promise<{ out: string[]; ms: number }> => {
  const out: string[] = [];
  const from = performance.now();
  expect(await runHookProgram(args, { stateDir: station.stateDir, call: call ?? station.call, env: {}, stdin, write: (text) => { out.push(text); }, elapsedMs })).toBe(0);
  return { out, ms: performance.now() - from };
};
async function* pieces(...parts: string[]): AsyncIterable<string> { yield* parts; }
async function* never(): AsyncIterable<string> { yield await new Promise<string>(() => undefined); }

describe('the hook process', () => {
  it('reads the event in pieces and writes one answer', async () => {
    const input = JSON.stringify({ session_id: 's', hook_event_name: 'SessionStart', source: 'startup', cwd: station.enrolled });
    const { out } = await run(['--cli', 'codex'], pieces(input.slice(0, 20), input.slice(20)));
    expect(out.map((text) => JSON.parse(text))).toEqual([{ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: 'Data recalled.' } }]);
  });

  it('counts the time already spent and does not wait for an input that never ends', async () => {
    const { out, ms } = await run(['--cli', 'claude'], never(), 1_600);
    expect(out).toEqual(['']);
    expect(ms).toBeLessThan(500);
  });

  it('answers something harmless to wrong arguments', async () => {
    for (const args of [[], ['--cli'], ['--cli', '../x'], ['--other', 'codex']]) expect((await run(args, pieces('{}'))).out).toEqual(['{}']);
  });

  const event = (name: string): AsyncIterable<string> => pieces(JSON.stringify({ session_id: 's', hook_event_name: name, source: 'startup', prompt: 'Go.', cwd: station.enrolled }));
  const said = (output: string[]): unknown => JSON.parse(output.join(''));
  const missing = (notice: string): object => ({ systemMessage: notice, hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: NOT_EMPTY } });

  it('lets the text of the owner leave even when the time is used up', async () => {
    await run(['--cli', 'codex'], event('SessionStart'));
    const { ms } = await run(['--cli', 'codex'], event('UserPromptSubmit'), 5_000);
    expect(station.sent.at(-1)!.message).toMatchObject({ moment: 'owner-text', text: 'Go.' });
    expect(ms).toBeLessThan(500);
  });

  it('still shows its line when the time is used up, or ends while it waits', async () => {
    expect(said((await run(['--cli', 'codex'], event('SessionStart'), 5_000)).out)).toEqual(missing('Memory off: local-call-timeout'));
    const { out, ms } = await run(['--cli', 'codex'], event('SessionStart'), 1_000, () => new Promise(() => undefined));
    expect(said(out)).toEqual(missing('Memory off: local-call-timeout'));
    expect(ms).toBeLessThan(1_000);
  });

  it('counts the 1.8 s from the start of the process, waits included', async () => {
    const { ms } = await run(['--cli', 'codex'], event('SessionStart'), 0, () => new Promise(() => undefined));
    expect(ms).toBeLessThan(1_800);
  });

  it('ends at the limit even if the hook itself never does', async () => {
    const from = performance.now();
    const out: string[] = [];
    await runHookProgram(['--cli', 'codex'], { stateDir: station.stateDir, call: station.call, env: {}, stdin: pieces('{}'), write: (text) => out.push(text), elapsedMs: 1_000, answer: () => new Promise(() => undefined) });
    expect(out).toEqual(['{}']);
    expect(performance.now() - from).toBeLessThan(1_000);
  });

  it.each(['starting', 'restarting'])('says that the memory is opening while its module is %s', async (state) => {
    station.state = state;
    const call: HookHost['call'] = (socket, ...rest) => (socket === 'control' ? station.call(socket, ...rest) : Promise.reject(Object.assign(new Error('x'), { code: 'local-socket-missing' })));
    expect(said((await run(['--cli', 'codex'], event('SessionStart'), 0, call)).out)).toEqual(missing('Memory is opening. The recall comes with your next message.'));
  });

  it('gives the state of a module that is off, and the reason of one that is on', async () => {
    station.answer = async () => ({ schemaVersion: 'sentropic.memory-hook-reply/v1', state: 'off', reason: 'memory-mandate-expired' });
    for (const [state, shown] of [['stopped', 'stopped'], ['off', 'off'], ['paused', 'paused'], ['running', 'memory-mandate-expired'], ['serving', 'memory-mandate-expired'], ['Odd state', 'memory-mandate-expired']] as const) {
      station.state = state;
      expect(said((await run(['--cli', 'codex'], event('SessionStart'))).out)).toEqual(missing(`Memory off: ${shown}`));
    }
    station.state = 'stopped';
    station.cause = 'exit-2';
    expect(said((await run(['--cli', 'codex'], event('SessionStart'))).out)).toEqual(missing('Memory off: exit-2'));
    expect(station.controls).toHaveLength(7);
  });

  it.each([['serving', false], ['serving', true], ['running', false]])('says that the memory is slow when its module is %s (degraded: %s) and only the recall is late', async (state, degraded) => {
    Object.assign(station, { state, degraded });
    const late: HookHost['call'] = (socket, ...rest) => (socket === 'control' ? station.call(socket, ...rest) : new Promise(() => undefined));
    expect(said((await run(['--cli', 'codex'], event('SessionStart'), 600, late)).out)).toEqual(missing('Memory is slow. The recall comes with your next message.'));
  });

  it('says slow, not off, when the service has too many calls, after it tried again', async () => {
    let tries = 0;
    const busy: HookHost['call'] = () => { tries += 1; return Promise.reject(Object.assign(new Error('x'), { code: 'local-busy' })); };
    expect(said((await run(['--cli', 'codex'], event('SessionStart'), 0, busy)).out)).toEqual(missing('Memory is slow. The recall comes with your next message.'));
    expect(tries).toBeGreaterThan(2);
  });

  it('believes a service that says itself that the memory is opening', async () => {
    const call: HookHost['call'] = (socket) => Promise.reject(Object.assign(new Error('x'), { code: socket === 'memory' ? 'memory-opening' : 'local-call-timeout' }));
    expect(said((await run(['--cli', 'codex'], event('SessionStart'), 0, call)).out)).toEqual(missing('Memory is opening. The recall comes with your next message.'));
  });
});
