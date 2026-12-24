import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { agentProgress, minuteUpdate } from '../../../src/workstation/conversation/pane-progress.js';
import { temporaryFolder } from './fixtures.js';


it('reads agent progress only in the matching session directory', async () => {
  const root = temporaryFolder();
  const base = join(root, 'session');
  const folder = join(base, 'subagents');
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'agent-a.jsonl'), 'a\n');
  const first = await agentProgress(base + '.jsonl');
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
