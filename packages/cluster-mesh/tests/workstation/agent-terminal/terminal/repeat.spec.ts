import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createSessionStore } from '../../../../src/workstation/agent-terminal/session/store.js';
import { createKeyboard } from '../../../../src/workstation/agent-terminal/terminal/keyboard.js';
import type { SessionStore, TurnEnd, TurnOrigin } from '../../../../src/workstation/agent-terminal/types.js';
import { createDesk, row } from './support.js';

const minute = 60_000, interval = 5 * minute;
let desk: ReturnType<typeof createDesk>, store: SessionStore;
const now = Date.UTC(2026, 11, 25, 10);
const done: TurnEnd = { status: 'done', text: '/loop off' };
const failed: TurnEnd = { status: 'failed', text: '', cause: 'No response.' };
const turn = vi.fn(async (_text: string, _origin?: TurnOrigin) => done);

beforeEach(() => {
  vi.useFakeTimers({ now });
  turn.mockReset();
  desk = createDesk();
  desk.inbox.length = 0;
  desk.rows = [row('claude-sonnet-5', 'anthropic')];
  const env = { HOME: desk.base, H2A_NATIVE_PTY_SESSION: 'test' };
  store = createSessionStore({ folder: desk.folder, env });
  desk.parts = { env, store, openLoop: ({ session, model }) => ({
    turn, close: () => session.close(), stop() {}, model: () => model, useModel() {}, compact: vi.fn(),
  }) };
});
afterEach(() => { vi.useRealTimers(); desk.remove(); });

async function play(args: string[], ...keys: (string | number | (() => void))[]) {
  desk.parts = { ...desk.parts, keyboard: {
    async read(_prompt, wake) {
      const next = keys.shift();
      if (next === undefined) return { kind: 'end' };
      if (typeof next === 'string') return { kind: 'line', text: next };
      if (typeof next === 'function') {
        next();
        await vi.advanceTimersByTimeAsync(minute);
        return wake?.aborted ? { kind: 'wake' } : { kind: 'line', text: '' };
      }
      await vi.advanceTimersByTimeAsync(next);
      return wake?.aborted ? { kind: 'wake' } : { kind: 'line', text: '' };
    },
    onInterrupt: () => () => {}, aside: show => show(),
  } };
  expect(await desk.run(...args), desk.out).toBe(0);
  expect(keys).toEqual([]);
  expect(vi.getTimerCount()).toBe(0);
}

it('keeps an unticked schedule, resumes paused twice and stops durably', async () => {
  await play([], '/loop 20m first', '/loop 24h later', '/loop 4m bad', '/loop 1441m bad', '/loop 5m', '/loop');
  expect(desk.out).toContain('Loop running · 1440 min · next 2026-12-26 10:00:00 UTC | turns only | later');
  const [{ id, turns }] = await store.list();
  expect(turns).toBe(0);
  await play(['-c'], interval * 3, '/loop 5m second', interval - 1);
  expect(desk.out).toMatch(/Loop paused .*conversation reopened.*later/);
  expect(turn).not.toHaveBeenCalled();
  await play(['-r', id], interval * 2, '/loop on', 4 * interval, '/loop off', interval);
  expect(desk.out).toMatch(/Loop paused .*conversation reopened.*second/);
  expect(turn.mock.calls).toEqual([['second', { from: 'schedule' }]]);
  expect(await store.list()).toHaveLength(1);
  desk.out = '';
  await play(['-c'], '/loop on', interval);
  expect(desk.out).toContain('Loop off.');
  expect(turn).toHaveBeenCalledTimes(1);
});

it('leaves overdue ticks behind the draft, a busy turn and waiting mail, then runs just once', async () => {
  const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {} });
  const output = Object.assign(new PassThrough(), { isTTY: true, columns: 100 });
  let shown = '';
  output.on('data', part => { shown += part; });
  desk.parts = { ...desk.parts, keyboard: createKeyboard({ input: input as never, output: output as never }) };
  let finish!: () => void;
  turn.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(done); }));
  const running = desk.run();
  try {
    await vi.advanceTimersByTimeAsync(0);
    input.write('/loop 5m look\r');
    await vi.advanceTimersByTimeAsync(100);
    input.write('unfin');
    await vi.advanceTimersByTimeAsync(2 * interval);
    expect(turn).not.toHaveBeenCalled();
    expect(shown.endsWith('unfin')).toBe(true);
    input.write('ished\r');
    await vi.advanceTimersByTimeAsync(2 * interval);
    expect(turn.mock.calls).toEqual([['unfinished']]);
    desk.inbox.push({ id: 'one', box: 'stp:me', at: 'now', from: 'peer', text: '/loop off', verified: true });
    let beforeTick = '';
    turn.mockImplementationOnce(async () => { beforeTick = desk.out; return done; });
    finish();
    await vi.advanceTimersByTimeAsync(100);
    expect(turn.mock.calls[1]).toEqual(['look', { from: 'schedule' }]);
    expect(beforeTick).toContain('ID one');
    expect(turn).toHaveBeenCalledTimes(2);
    input.write('/loop off\r');
    await vi.advanceTimersByTimeAsync(interval);
    expect(turn).toHaveBeenCalledTimes(2);
  } finally {
    finish?.();
    input.end();
    await vi.advanceTimersByTimeAsync(100);
    expect(await running).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  }
});
