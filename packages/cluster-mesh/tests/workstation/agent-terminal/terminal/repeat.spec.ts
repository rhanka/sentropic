// SPDX-License-Identifier: Apache-2.0
import { mkdirSync, readdirSync, readFileSync, truncateSync, unlinkSync, writeFileSync } from 'node:fs';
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
  desk.rows = [row('gpt-6.2-sol', 'openai')];
  const config = join(desk.base, '.config/sentropic/stp');
  mkdirSync(config, { recursive: true });
  writeFileSync(join(config, 'config.json'), JSON.stringify({ loop: { allowPaid: true } }));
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
  expect(desk.out).toContain('Loop running · 1440 min · next 2026-12-26 10:00:00 UTC | limits per folder | 24 h · 0 turns, 0 tokens | later');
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

it('resets the streak on success and pauses once at three consecutive failures', async () => {
  turn.mockResolvedValue(failed).mockResolvedValueOnce(failed).mockResolvedValueOnce(done);
  await play([], '/loop 5m check', ...Array(7).fill(interval));
  expect(turn).toHaveBeenCalledTimes(5);
  expect(desk.out.match(/Loop paused .*three failed turns in a row/g)).toHaveLength(1);
});

it('keeps the last allowed turn, then pauses even after a clear or restart', async () => {
  const config = join(desk.base, '.config/sentropic/stp');
  mkdirSync(config, { recursive: true });
  writeFileSync(join(config, 'config.json'), JSON.stringify({ loop: { allowPaid: true, turnsPerDay: 1 } }));
  await play([], '/loop 5m first', interval, interval, '/clear', '/loop 5m second', interval);
  await play(['-c'], '/loop on', interval);
  expect(turn).toHaveBeenCalledTimes(1);
  expect(desk.out).toContain('daily turn limit reached');
  expect(desk.out.match(/Loop running/g)).toHaveLength(1);
  expect(desk.out).not.toMatch(/limit reached.*\/loop on/);
});

it.each(['deleted', 'shortened'])('requires consent after usage is %s and retains surviving charges', async damage => {
  await play([], '/loop 5m check', interval, interval, () => {
    const file = join(desk.base, readdirSync(desk.base, { recursive: true }).map(String).find(p => p.endsWith('loop.usage'))!);
    if (damage === 'deleted') unlinkSync(file);
    else truncateSync(file, readFileSync(file).indexOf(10) + 1);
    desk.out = '';
  }, interval);
  expect(desk.out).toContain('Usage history was lost');
  await play(['-c'], '/loop 5m again', interval, '/loop');
  expect(desk.out).toMatch(/Loop paused .*Usage history was lost.*\/loop on/);
  expect(desk.out).not.toContain('Loop running');
  desk.out = '';
  await play(['-c'], '/loop on', interval);
  expect(desk.out).toContain('New count accepted for this folder');
  expect(desk.out).toContain(damage === 'deleted' ? '24 h · 1 turn' : '24 h · 2 turns');
  expect(turn).toHaveBeenCalledTimes(3);
});

it('warns before saving a masked instruction and reports a thrown turn error', async () => {
  const secret = 'ghp_' + 'a1B2'.repeat(8);
  turn.mockRejectedValueOnce(new Error('Gateway offline'));
  await play([], '/help', '/loop 5m read ' + secret, interval, interval);
  expect(desk.out).toMatch(/\/loop 20m .*limits per folder/);
  expect(desk.out).toContain('masked before saving');
  expect(desk.out).not.toContain(secret);
  expect(desk.out).toContain('Gateway offline');
  expect(desk.out).not.toContain('could not save');
  expect(turn).toHaveBeenCalledTimes(1);
});

it('explains the default refusal for a gateway in French without starting a turn', async () => {
  unlinkSync(join(desk.base, '.config/sentropic/stp/config.json'));
  desk.rows = [row('mistral-a', 'mistral')];
  desk.parts = { ...desk.parts, env: { ...desk.parts.env, LANG: 'fr_CA.UTF-8' } };
  await play([], '/loop 5m lire', interval);
  expect(desk.out).toMatch(/Boucle en pause · 5 min .*clé API.*lire/);
  expect(desk.out).not.toContain('/loop on');
  expect(turn).not.toHaveBeenCalled();
});

it('coalesces a wall clock jump, keeps the phase and honors off before the next deadline', async () => {
  await play([], '/loop 20m check', () => vi.setSystemTime(now + 93 * minute), 5 * minute, '/loop off', 30 * minute);
  expect(turn).toHaveBeenCalledTimes(1);
  expect(desk.out).toContain('next 2026-12-25 11:40:00 UTC');
});

it.each(['schedule', 'tick'])('starts no turn if the %s cannot be written', async type => {
  desk.parts = { ...desk.parts, store: { ...store, async open(id, conductor) {
    const session = await store.open(id, conductor);
    const append = session.append;
    session.append = async record => {
      if (record.type === type) throw new Error('full');
      return append(record);
    };
    return session;
  } } };
  await play([], '/loop 5m check', interval, interval);
  expect(turn).not.toHaveBeenCalled();
  expect(desk.out).toContain(type === 'schedule' ? 'full' : 'could not save');
  if (type === 'tick') {
    desk.parts = { ...desk.parts, store };
    await play(['-c'], interval);
    expect(desk.out).toContain('conversation reopened');
    expect(turn).not.toHaveBeenCalled();
  }
});

it('does not replay a durable tick that had no result when stp closed', async () => {
  const session = await store.open();
  await session.append({ type: 'schedule', plan: { minutes: 5, next: now, instruction: 'check' } });
  await session.append({ type: 'tick', next: now + interval });
  await session.close();
  await play(['-r', session.id], 4 * interval, '/loop on', interval - 1);
  expect(desk.out).toMatch(/Loop paused .*last unfinished.*check/);
  expect(turn).not.toHaveBeenCalled();
});
