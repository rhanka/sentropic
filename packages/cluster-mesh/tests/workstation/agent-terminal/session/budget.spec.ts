import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { loopBudget, loopLimits } from '../../../../src/workstation/agent-terminal/repeat/budget.js';
import { userConfigFile } from '../../../../src/workstation/agent-terminal/models/config.js';

const clock = vi.hoisted(() => ({ seconds: 100 }));
vi.mock('node:os', async original => ({ ...await original<typeof import('node:os')>(), uptime: () => clock.seconds }));
let dir: string;
const create = (changes: Partial<ReturnType<typeof loopLimits>> = {}) =>
  loopBudget(dir, { ...loopLimits({ HOME: dir }), allowPaid: true, ...changes });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'stp-usage-'));
  clock.seconds = 100;
  vi.useFakeTimers({ toFake: ['Date'] });
});
afterEach(() => { vi.useRealTimers(); rmSync(dir, { recursive: true, force: true }); });

it('takes limits only from the owner and refuses ambiguous billing by default', async () => {
  const env = { HOME: dir };
  expect(loopLimits(env)).toEqual({ turnsPerHour: 30, turnsPerDay: 300, tokensPerHour: 600_000, tokensPerDay: 6_000_000, allowPaid: false });
  const budget = loopBudget(dir, loopLimits(env));
  expect(await budget.begin(false)).toBe(false);
  expect(budget.reason).toBe('paid');
  await expect(budget.reserve(20)).rejects.toThrow();
  expect(await budget.begin(true)).toBe(true);
  const file = userConfigFile(env);
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, JSON.stringify({ loop: { turnsPerHour: 1, tokensPerHour: 9, tokensPerDay: 75, allowPaid: 'true' } }));
  expect(loopLimits(env)).toEqual({ turnsPerHour: 1, turnsPerDay: 10, tokensPerHour: 9, tokensPerDay: 75, allowPaid: false });
});

it('counts the last allowed turn once, across concurrent conversations, restarts and wall clock changes', async () => {
  const open = () => create({ turnsPerHour: 1, turnsPerDay: 2 });
  const a = open(), b = open();
  expect((await Promise.all([a.begin(true), b.begin(true)])).sort()).toEqual([false, true]);
  expect(a.reason).toBe('turnsPerHour');
  vi.setSystemTime(new Date('2050-01-01'));
  expect(await open().begin(true)).toBe(false);
  clock.seconds += 3600;
  expect(await open().begin(true)).toBe(true);
  vi.setSystemTime(new Date('2000-01-01'));
  clock.seconds += 3600;
  const again = open();
  expect(await again.begin(true)).toBe(false);
  expect(again.reason).toBe('turnsPerDay');
  expect(again.daily).toEqual({ turns: 2, tokens: 0 });
  clock.seconds = 100 + 86400;
  await again.check(true);
  expect(again.daily.turns).toBe(1);
  expect(again.reason).toBeUndefined();
  expect(await open().begin(true)).toBe(true);
});

it('reserves each call before dispatch, settles actual use and holds an unsettled charge across a crash', async () => {
  const open = () => create({ tokensPerHour: 100, tokensPerDay: 120 });
  const first = open();
  expect(await first.begin(false)).toBe(true);
  const settle = await first.reserve(100);
  expect(await open().begin(false)).toBe(false);
  await settle(70);
  expect(first.daily.tokens).toBe(70);
  await expect(first.reserve(31)).rejects.toThrow();
  expect(first.reason).toBe('tokensPerHour');
  await open().reserve(30);
  vi.setSystemTime(new Date('2100-12-01'));
  expect(await open().begin(false)).toBe(false);
  clock.seconds += 3600;
  const again = open();
  expect(await again.begin(false)).toBe(true);
  await expect(again.reserve(21)).rejects.toThrow();
  expect(again.reason).toBe('tokensPerDay');
  await (await open().reserve(20))(20);
  const full = open();
  expect(await full.begin(false)).toBe(false);
  expect(full.reason).toBe('tokensPerDay');
  clock.seconds += 86400;
  expect(await open().begin(false)).toBe(true);
});

it('keeps the reservation on missing usage and fails closed on a torn log', async () => {
  const budget = create();
  await budget.begin(false);
  await expect((await budget.reserve(90))(null)).rejects.toThrow();
  expect(budget.reason).toBe('usage');
  const next = create();
  await next.begin(false);
  expect(next.daily.tokens).toBe(90);
  appendFileSync(join(dir, 'loop.usage'), '{"time"');
  expect(await next.begin(true)).toBe(false);
  expect(next.reason).toBe('storage');
});

it('keeps recent charges from an earlier boot without reviving older ones', async () => {
  const rows = [10, 90_000].map(time => JSON.stringify({ id: String(time), boot: 'earlier', time, turns: 1, tokens: 0 }));
  writeFileSync(join(dir, 'loop.usage'), rows.join('\n') + '\n', { mode: 0o600 });
  const budget = create({ turnsPerDay: 2 });
  expect(await budget.begin(true)).toBe(true);
  expect(budget.reason).toBe('turnsPerDay');
  expect(budget.daily.turns).toBe(2);
  clock.seconds = 86400;
  expect(await budget.begin(true)).toBe(true);
});

it('charges the full report and pauses on usage beyond the reservation', async () => {
  const budget = create();
  await budget.begin(false);
  await expect((await budget.reserve(20))(25)).rejects.toThrow();
  expect(budget.reason).toBe('overrun');
  expect(await create({ tokensPerDay: 25 }).begin(false)).toBe(false);
});
