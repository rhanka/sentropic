import { afterEach, expect, it, vi } from 'vitest';
import { installBox, row } from './boxed.js';
import { bwrap } from '../../../../src/workstation/agent-terminal/engines/codex-box.js';
import { repeat } from '../../../../src/workstation/agent-terminal/repeat/index.js';
import { env, journal, start, trace } from './support.js';

afterEach(() => vi.useRealTimers());

async function trial(codex: boolean, request: string) {
  if (codex) {
    expect(bwrap).toBe(env.HOME + '/bwrap');
    installBox(request === 'key' ? 'key' : '');
  }
  const { session, loop, run, ensure } = await start(codex ? { model: row() } : {}, request === 'unknown' ? 'run' : 'read');
  const shown: string[] = [];
  vi.useFakeTimers({ toFake: ['Date'] });
  const timer = repeat(session, loop.model, { line(_kind, line) { shown.push(line); }, status() {} }, env);
  await timer.command('5m ' + request);
  vi.setSystemTime(Date.now() + 300_000);
  await timer.tick(async () => {}, text => loop.turn(text, { from: 'schedule' }));
  expect(ensure).not.toHaveBeenCalled();
  expect(session.loopBudget.daily).toEqual({ turns: 1, tokens: 0 });
  expect(shown[0]).toContain('turns only');
  expect(journal().filter(r => r.type === 'prompt')).toMatchObject([{ origin: { from: 'schedule' }, text: request }]);
  return { run, status: session.schedule?.last };
}

it('requires an explicit key source from Claude before admitting a scheduled tool', async () => {
  expect((await trial(false, 'unreported-key')).status).toBe('failed');
  expect(journal().at(-1).cause).toContain('did not report its API key source');
});

for (const name of ['Claude', 'Codex']) {
  const codex = name === 'Codex';
  it(name + ' uses the read tool and counts one scheduled turn', async () => {
    const { run, status } = await trial(codex, 'one');
    expect(status, JSON.stringify(journal().at(-1))).toBe('done');
    expect(run).toHaveBeenCalledTimes(1);
  });

  it(name + ' cannot invoke the shell from a tick, even in a session with a run tool', async () => {
    const { run } = await trial(codex, 'unknown');
    const tools = codex ? trace().find(e => e.method === 'thread/start').params.dynamicTools : trace().find(e => e.tools).tools;
    expect(tools).toEqual([]);
    expect(run).not.toHaveBeenCalled();
  });

  it(name + ' refuses key authentication without a fallback', async () => {
    const { run, status } = await trial(codex, 'key');
    expect(status).toBe('failed');
    expect(run).not.toHaveBeenCalled();
    if (codex) {
      expect(trace().some(e => e.method === 'getAuthStatus')).toBe(true);
      expect(trace().some(e => e.method === 'turn/start')).toBe(false);
    }
    expect(journal().at(-1).cause).toMatch(codex ? /ChatGPT/ : /key source/);
  });
}
