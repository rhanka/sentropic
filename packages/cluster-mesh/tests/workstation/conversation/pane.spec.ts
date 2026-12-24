import { FinishedRows } from '../../../src/workstation/local/h2a/runtime/remote-agent/finished-rows.js';
import { expect, it } from 'vitest';
import { mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { clearShareOptIn } from '../../../src/workstation/local/h2a/runtime/remote-agent/share-allowlist.js';
import { pane } from '../../../src/workstation/conversation/pane.js';
import { readLoops } from '../../../src/workstation/conversation/pane-loops.js';
import { shared, until } from './broker.js';
import { temporaryFolder, turnEnd, user } from './fixtures.js';

it.each([
  ['busy', 'working'], ['waiting', 'waiting_human'], ['idle', 'idle'],
  ['shell', 'unknown'], ['private', 'unknown'],
])('projects %s without guessing a loop', (status, activity) => {
  expect(pane({ status })).toEqual({ activity });
});

it('accepts only the last main turn, prefers a human and rounds progress down', async () => {
  const { broker, claude } = await shared(true);
  const last = () => broker.of('x-sx-summary').at(-1);
  claude.setSession({ status: 'busy' });
  const at = '2026-01-01T00:00:59.123Z';
  const end = { ...JSON.parse(turnEnd('end')), pendingBackgroundAgentCount: 1, timestamp: at };
  claude.append(JSON.stringify(end) + '\n');
  await until(() => last()?.activity === 'waiting_background');
  expect(last()).toMatchObject({ state: 'busy', lastProgressAt: Date.parse(at) - 59123 });
  claude.setSession({ status: 'waiting' });
  await until(() => last()?.activity === 'waiting_human');
  claude.append(user('next', 'next'), JSON.stringify({ ...end, sessionId: 'other' }) + '\n');
  claude.setSession({ status: 'busy' });
  await until(() => last()?.activity === 'working' && last()?.lastLine === 'next');
  claude.append(JSON.stringify({ ...end, pendingBackgroundAgentCount: 0, pendingWorkflowCount: 2 }) + '\n');
  await until(() => last()?.activity === 'waiting_background');
});

it('keeps a confirmed exit behind consent, never opens it, drops it on withdrawal', async () => {
  const { broker, catalogue, readNativeInventory, sid, where, revision } = await shared(true);
  const last = () => broker.of('x-sx-summary').at(-1);
  await until(() => last()?.activity === 'idle');
  readNativeInventory.mockResolvedValue({ complete: true, sessions: [] });
  await until(() => last()?.activity === 'finished');
  expect(last()).toMatchObject({ state: 'unknown', name: 'demo', lastLine: 'answer', shareRevision: revision });
  expect(catalogue.getProjection()?.rows).toMatchObject([{ sessionId: sid, operable: false, workStatus: 'done',
    generation: 'g1', incarnation: 'i1', shareRevision: revision }]);
  expect((await catalogue.resolveOpen(sid)).ok).toBe(false);
  expect(await catalogue.conversationAllowed(sid, revision, 'g1', 'i1')).toBe(false);
  clearShareOptIn(sid, where);
  await until(() => catalogue.getProjection()?.rows.length === 0);
});

it('distinguishes lost metadata from process exit inside a live terminal', async () => {
  const { broker, catalogue, claude } = await shared(true);
  const last = () => broker.of('x-sx-summary').at(-1);
  await until(() => last()?.activity === 'idle');
  unlinkSync(join(claude.env.HOME, '.claude', 'sessions', claude.pid + '.json'));
  await until(() => last()?.activity === 'unknown');
  unlinkSync(join(claude.proc, String(claude.pid), 'stat'));
  await until(() => last()?.activity === 'finished');
  expect(catalogue.getProjection()?.rows[0]?.operable).toBe(true);
});

it('matches only enrolled instances and gives suspension priority', () => {
  const root = temporaryFolder();
  const add = (id: string, status: string, autoTick = false) => {
    const dir = join(root, 'loops', id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'state.json'), JSON.stringify({ id, ownerSystem: 'h2a', status, goal: '', name: '',
      refs: [], repos: [], policy: { autoTick }, agents: [{ h2aInstance: 'one' }], createdAt: '', updatedAt: '' }));
  };
  add('end', 'done');
  add('run', 'running', true);
  expect(readLoops(root, {}, 0)('two')).toBe('none');
  expect(readLoops(root, {}, 0)('one')).toBe('suspended');
  expect(readLoops(root, { H2A_LOOP_AUTOTICK_OFF: '1' }, 0)('one')).toBe('none');
  writeFileSync(join(root, 'loops', 'run', 'executor.heartbeat'), JSON.stringify({
    at: new Date(0).toISOString(), holder: 'test', fencingToken: 1,
  }));
  expect(readLoops(root, {}, 0)('one')).toBe('armed');
  add('slow', 'degraded');
  expect(readLoops(root, {}, 0)('one')).toBe('suspended');
  mkdirSync(join(root, 'loops', 'bad'));
  expect(readLoops(root, {}, 0)('two')).toBeUndefined();
});


it('retains only sixteen exits, expires at thirty minutes and never displaces live rows', () => {
  const kept = new FinishedRows();
  const rows = Array.from({ length: 17 }, (_, i) => ({ sessionId: 'n-' + i, operable: true, state: 'running',
    hostKind: 'native' as const, generation: 'g', incarnation: 'i', shareRevision: 'r' }));
  const aliases = new Map<string, string[]>();
  kept.observe(rows, aliases);
  for (const row of rows) kept.exit(row.sessionId, 'g', 'i', 100);
  expect(kept.candidates(101, () => false)).toHaveLength(16);
  const live = Array.from({ length: 511 }, (_, i) => ({ ...rows[0]!, sessionId: 'z-' + i }));
  const projected = kept.bound([...kept.candidates(101, () => false), ...live]);
  expect(projected.rows.filter(r => r.operable)).toHaveLength(511);
  expect(projected.truncatedRows).toBe(15);
  expect(kept.candidates(102, sid => sid === 'n-1')).toHaveLength(15);
  expect(kept.candidates(1800099, () => false)).toHaveLength(15);
  expect(kept.candidates(1800100, () => false)).toEqual([]);
});
