import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runHookProgram } from '../../../src/memory-host/hook/program.js';
import { createWorkstation, withBlock, type Workstation } from './support.js';

let station: Workstation;
beforeEach(() => { station = createWorkstation(); });
afterEach(() => station.remove());

const run = async (args: string[], stdin: AsyncIterable<string>, elapsedMs = 0): Promise<{ out: string[]; ms: number }> => {
  const out: string[] = [];
  const from = performance.now();
  expect(await runHookProgram(args, { stateDir: station.stateDir, call: async () => withBlock('Data recalled.'), env: {}, stdin, write: (text) => { out.push(text); }, elapsedMs })).toBe(0);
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
});
