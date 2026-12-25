import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { agentProgress, minuteUpdate, QuietPolls } from '../../../src/workstation/conversation/pane-progress.js';
import { temporaryFolder } from './fixtures.js';

it('counts consecutive quiet polls, never elapsed wall time, and logs each threshold once', () => {
  const log = vi.fn();
  const polls = new QuietPolls(log);
  let now = 1000;
  const poll = (token = 'a', working = true, open = false, plugin = true) =>
    polls.observe(now += 2000, token, working, open, plugin);
  for (let i = 0; i < 400; i++) poll('a', true, false, false);
  for (let i = 0; i < 400; i++) poll('a', true, true);
  for (let i = 0; i < 400; i++) poll('a', false);
  for (let i = 0; i < 149; i++) poll();
  now += 40 * 60_000;
  for (let i = 0; i < 149; i++) poll();
  now -= 60_000;
  for (let i = 0; i < 149; i++) poll();
  for (let i = 0; i < 149; i++) poll('b');
  expect(log).not.toHaveBeenCalled();
  poll('b');
  expect(log.mock.calls).toEqual([['stalled']]);
  for (let i = 0; i < 180; i++) poll('b');
  expect(log.mock.calls).toEqual([['stalled'], ['stuck']]);
});

it('reads agent progress only in the matching session directory', async () => {
  const root = temporaryFolder();
  const base = join(root, 'session');
  const folder = join(base, 'subagents');
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'agent-a.jsonl'), 'a\n');
  const polls = new QuietPolls();
  const sample = polls.sampleAgents(base + '.jsonl', 0);
  expect(polls.sampleAgents(base + '.jsonl', 59999)).toBe(sample);
  const first = await sample;
  const next = polls.sampleAgents(base + '.jsonl', 60000);
  expect(next).not.toBe(sample);
  expect(await next).toBe(first);
  expect(first).toBeGreaterThan(0);
  expect(await agentProgress(join(root, 'other.jsonl'))).toBe(0);
});


it('groups moving figures while immediately clearing missing context and publishing status', () => {
  const previous = { activity: 'idle', contextUsed: 12, lastProgressAt: 60000 };
  const next = { activity: 'working', contextUsed: 13, lastProgressAt: 120000 };
  expect(minuteUpdate(previous, next, 59000)).toEqual({ ...previous, activity: 'working' });
  expect(minuteUpdate(previous, next, 60000)).toEqual(next);
  expect(minuteUpdate(previous, { activity: 'idle' }, 1)).toEqual({ activity: 'idle' });
});

it('publishes first and returning figures immediately, including a single weekly window', () => {
  const weekly = { kind: 'seven_day', used: 57, reset: 600000 };
  const first = { contextUsed: 38, quota: [weekly] };
  expect(minuteUpdate({}, first, 10)).toEqual(first);
  const absent = minuteUpdate(first, {}, 10);
  expect(minuteUpdate(absent, first, 10)).toEqual(first);
  const added = { kind: 'five_hour', used: 2, reset: 120000 };
  expect(minuteUpdate(first, { quota: [{ ...weekly, used: 58 }, added] }, 10))
    .toEqual({ quota: [weekly, added] });
});
