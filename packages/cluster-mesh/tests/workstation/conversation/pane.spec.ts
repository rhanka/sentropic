import { HISTORY_CONSENT } from '../../../src/workstation/conversation/consent.js';
import { findClaudeSession } from '../../../src/workstation/conversation/claude-session.js';
import { FinishedRows } from '../../../src/workstation/local/h2a/runtime/remote-agent/finished-rows.js';
import { expect, it, onTestFinished, vi } from 'vitest';
import { appendFileSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { clearShareOptIn, resolveShareAllowlistFilePath, setShareOptIn } from '../../../src/workstation/local/h2a/runtime/remote-agent/share-allowlist.js';
import { SummaryPublisher } from '../../../src/workstation/conversation/summary.js';
import { pane } from '../../../src/workstation/conversation/pane.js';
import { readLoops } from '../../../src/workstation/conversation/pane-loops.js';
import { shared, until } from './broker.js';
import { aiTitle, fakeClaude, SESSION, temporaryFolder, turnEnd, user } from './fixtures.js';

it.each([
  ['busy', 'working'], ['waiting', 'waiting_human'], ['idle', 'idle'],
  ['shell', 'unknown'], ['private', 'unknown'],
])('projects %s without guessing a loop', (status, activity) => {
  expect(pane({ status })).toEqual({ activity });
});

it('accepts only the last main turn, prefers a human and rounds progress down', async () => {
  // The first watch can read session metadata before shared() returns.
  const { broker, claude } = await shared(true, { name: 'demo', status: 'busy' });
  const last = () => broker.of('x-sx-summary').at(-1);
  const at = '2026-01-01T00:00:59.123Z';
  const end = { ...JSON.parse(turnEnd('end')), pendingBackgroundAgentCount: 1, timestamp: at };
  claude.append(JSON.stringify(end) + '\n');
  await until(() => last()?.activity === 'waiting_background');
  expect(last()).toMatchObject({ state: 'busy', lastProgressAt: Date.parse(at) - 59123 });
  claude.append(user('completion', '<task-notification>SECRET</task-notification>', { isMeta: true }));
  await until(() => last()?.activity === 'working');
  expect(JSON.stringify(last())).not.toContain('SECRET');
  claude.setSession({ status: 'waiting' });
  await until(() => last()?.activity === 'waiting_human');
  claude.append(user('next', 'next'), JSON.stringify({ ...end, sessionId: 'other' }) + '\n');
  claude.setSession({ status: 'busy' });
  await until(() => last()?.activity === 'working' && last()?.lastLine === 'next');
  claude.append(JSON.stringify({ ...end, pendingBackgroundAgentCount: 0, pendingWorkflowCount: 2 }) + '\n');
  await until(() => last()?.activity === 'waiting_background');
});

it('keeps a pinned finished summary behind consent, never opens it, drops it on withdrawal', async () => {
  const { broker, catalogue, readNativeInventory, sid, where, revision } =
    await shared(true, { name: 'demo', status: 'idle', pinnedAnonymous: true });
  const last = () => broker.of('x-sx-summary').at(-1);
  await until(() => last()?.activity === 'idle');
  readNativeInventory.mockResolvedValue({ complete: true, sessions: [] });
  await until(() => last()?.activity === 'finished');
  expect(last()).toMatchObject({ state: 'unknown', name: 'demo', lastLine: 'answer', shareRevision: revision });
  expect(catalogue.getProjection()?.rows).toMatchObject([{ sessionId: sid, operable: false, workStatus: 'done',
    generation: 'g1', incarnation: 'i1', shareRevision: revision }]);
  expect((await catalogue.resolveOpen(sid)).ok).toBe(false);
  expect(await catalogue.conversationAllowed(sid, revision, 'g1', 'i1')).toBe(false);
  const store = resolveShareAllowlistFilePath(where);
  const original = readFileSync(store);
  const changed = JSON.parse(original.toString());
  changed.entries[0].claudeProof = 'a'.repeat(64);
  writeFileSync(store, JSON.stringify(changed));
  const count = broker.of('x-sx-summary').length;
  broker.say({ t: 'watch.stop', ch: 1 });
  readNativeInventory.mockClear();
  broker.say({ t: 'watch.start', ch: 1 });
  await until(() => readNativeInventory.mock.calls.length >= 3);
  expect(broker.of('x-sx-summary')).toHaveLength(count);
  writeFileSync(store, original);
  await until(() => broker.of('x-sx-summary').length > count);
  expect(last()).toMatchObject({ activity: 'finished', lastLine: 'answer' });
  const before = broker.of('x-sx-summary').length;
  writeFileSync(store, '{');
  await until(() => catalogue.getProjection()?.rows.length === 0);
  writeFileSync(store, original);
  await until(() => broker.of('x-sx-summary').length > before);
  expect(last()).toMatchObject({ activity: 'finished', lastLine: 'answer' });
  clearShareOptIn(sid, where);
  await until(() => catalogue.getProjection()?.rows.length === 0);
});

it('distinguishes lost metadata from process exit inside a live terminal', async () => {
  const { broker, catalogue, claude } = await shared(true);
  const last = () => broker.of('x-sx-summary').at(-1);
  await until(() => last()?.activity === 'idle');
  const pid = String(claude.pid);
  writeFileSync(join(claude.proc, pid, 'task', pid, 'children'), '');
  unlinkSync(join(claude.env.HOME, '.claude', 'sessions', claude.pid + '.json'));
  await until(() => last()?.activity === 'unknown');
  const stat = join(claude.proc, pid, 'stat');
  const original = readFileSync(stat);
  unlinkSync(stat);
  await until(() => last()?.activity === 'finished');
  expect(catalogue.getProjection()?.rows[0]?.operable).toBe(true);
  writeFileSync(stat, original);
  await until(() => last()?.activity === 'unknown');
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
  add('slow', 'blocked');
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
  expect(kept.candidates(101, () => 'hide')).toEqual([]);
  expect(kept.candidates(101, () => false)).toHaveLength(16);
  const live = Array.from({ length: 511 }, (_, i) => ({ ...rows[0]!, sessionId: 'z-' + i }));
  const projected = kept.bound([...kept.candidates(101, () => false), ...live]);
  expect(projected.rows.filter(r => r.operable)).toHaveLength(511);
  expect(projected.truncatedRows).toBe(15);
  expect(kept.candidates(102, sid => sid === 'n-1')).toHaveLength(15);
  expect(kept.candidates(1800099, () => false)).toHaveLength(15);
  expect(kept.candidates(1800100, () => false)).toEqual([]);
});

it('keeps the latest genuine main assistant model across a prompt and API error', async () => {
  const { broker, claude } = await shared(true);
  const last = () => broker.of('x-sx-summary').at(-1);
  const line = (model: string, more = {}) => JSON.stringify({
    ...JSON.parse(user('a', '')), type: 'assistant', message: { role: 'assistant', model, content: [] }, ...more,
  }) + '\n';
  claude.append(line('claude-sonnet-4-6[1m]'), user('next', 'hello'), line('private', { agentId: 'a' }),
    line('wrong', { isApiErrorMessage: true }));
  await until(() => last()?.model === 'claude-sonnet-4-6');
  claude.append(line('owner@example.org'), user('another', 'new'));
  await until(() => last()?.lastLine === 'new');
  expect(last()).not.toHaveProperty('model');
});

it('accepts Fable and removes the context window', () => {
  expect(pane({ model: 'claude-fable-5-2[1m]' }).model).toBe('claude-fable-5-2');
});

it.each(['claude-fable-5-2[private]', 'user@host', 'id[127.0.0.1]', 'vendor/model', 'claude-secret', '/home/private', '../key', 'a@b.com', 'a b', 'a'.repeat(65), '', 'x\n'])('drops unsafe model %j', model => {
  expect(pane({ model })).not.toHaveProperty('model');
});

it('uses a refused window only until a successful response or its reset', async () => {
  const { broker, claude } = await shared(true);
  const last = () => broker.of('x-sx-summary').at(-1);
  const reset = Math.floor(Date.now() / 60000) * 60000 + 600000;
  const line = { ...JSON.parse(user('x', '')), type: 'assistant', message: { role: 'assistant', content: [] } };
  claude.append(JSON.stringify({ ...line, error: 'rate_limit', isApiErrorMessage: true,
    quotaLimits: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: reset / 1000 } }) + '\n');
  await until(() => !!last()?.quota);
  expect(last()?.quota).toEqual([{ kind: 'five_hour', used: 100, reset }]);
  claude.append(JSON.stringify({ ...line, message: { ...line.message, stop_reason: 'end_turn' } }) + '\n');
  await until(() => !last()?.quota);
});

it('drops a kept row when its native owner restarts, even across watches', async () => {
  const { broker, readNativeInventory, native, catalogue } = await shared(true);
  const summaries = () => broker.of('x-sx-summary');
  await until(() => summaries().length === 1);
  readNativeInventory.mockResolvedValue({ complete: true, sessions: [{ ...native, status: 'exited' }] });
  await until(() => summaries().at(-1)?.activity === 'finished');
  const before = summaries().length;
  broker.say({ t: 'watch.stop', ch: 1 });
  broker.say({ t: 'watch.start', ch: 1 });
  await until(() => summaries().length > before);
  expect(summaries().at(-1)?.lastLine).toBe('answer');
  readNativeInventory.mockResolvedValue({ complete: true, sessions: [{ ...native, incarnation: 'new' }] });
  await until(() => catalogue.getProjection()?.rows.length === 0);
});

it('waits for a complete list before replaying a finished summary on a new watch', async () => {
  const { broker, catalogue, readNativeInventory } = await shared(true);
  const summaries = () => broker.of('x-sx-summary');
  await until(() => summaries().length === 1);
  readNativeInventory.mockResolvedValue({ complete: true, sessions: [] });
  await until(() => summaries().at(-1)?.activity === 'finished');
  const before = summaries().length;
  broker.say({ t: 'watch.stop', ch: 1 });
  readNativeInventory.mockClear().mockResolvedValue({ complete: false, sessions: [] });
  broker.say({ t: 'watch.start', ch: 1 });
  await until(() => readNativeInventory.mock.calls.length >= 3);
  expect(catalogue.catalogueStale?.()).toBe(true);
  expect(catalogue.getProjection()?.rows[0]?.workStatus).toBe('done');
  expect(summaries()).toHaveLength(before);
  readNativeInventory.mockResolvedValue({ complete: true, sessions: [] });
  await until(() => summaries().length > before);
  expect(summaries().at(-1)).toMatchObject({ activity: 'finished', lastLine: 'answer' });
});

it('checks list expiry again as a finished summary leaves, before a delayed timer runs', async () => {
  const { broker, catalogue, catalogueNow, readNativeInventory } = await shared(true);
  const summaries = () => broker.of('x-sx-summary');
  await until(() => summaries().length === 1);
  const now = Date.now();
  catalogueNow.mockReturnValue(now);
  let attempts = 0;
  broker.beforeSend = record => {
    if (record.t !== 'x-sx-summary' || record.activity !== 'finished') return;
    attempts++;
    readNativeInventory.mockResolvedValue({ complete: false, sessions: [] });
    catalogueNow.mockReturnValue(now + 10_000);
  };
  readNativeInventory.mockResolvedValue({ complete: true, sessions: [] });
  await until(() => attempts > 0);
  expect(catalogue.catalogueStale?.()).toBe(true);
  expect(summaries()).toHaveLength(1);
  broker.beforeSend = undefined;
  readNativeInventory.mockResolvedValue({ complete: true, sessions: [] });
  await until(() => summaries().length === 2);
  expect(summaries()[1]).toMatchObject({ activity: 'finished', name: 'demo', lastLine: 'answer' });
});

it('sends no summary of a kept row without history consent', async () => {
  const { broker, readNativeInventory, catalogue } = await shared(false);
  readNativeInventory.mockResolvedValue({ complete: true, sessions: [] });
  await until(() => catalogue.getProjection()?.rows[0]?.workStatus === 'done');
  await until(() => broker.of('cat.delta').length > 0);
  expect(broker.of('x-sx-summary')).toHaveLength(0);
});

it('resumes after a bounded batch even when earlier targets refuse access', async () => {
  const seen: number[] = [];
  const publisher = new SummaryPublisher(async () => null, () => true, async () => true);
  const targets = Array.from({ length: 65 }, (_, pid) => ({
    pid, sid: String(pid), shareRevision: 'r', handoff: async () => {},
    allowed: async () => { seen.push(pid); return false; },
  }));
  await publisher.refresh(targets);
  expect(seen.length).toBeLessThan(targets.length);
  await publisher.refresh(targets);
  await publisher.refresh(targets);
  expect(seen.slice(0, 65)).toEqual(targets.map(t => t.pid));
});

it.each([
  ['text', 'idle', 'idle'],
  ['armed loop', 'idle', 'idle'],
  ['permission', 'idle', 'idle'],
  ['background command', 'shell', 'waiting_background'],
  ['background agent', 'busy', 'working'],
])('follows the session after Escape during %s', (scenario, status, activity) => {
  const plugin = { mtimeMs: 20, stop: 10, tasks: 1, interrupt: 20, crons: scenario === 'armed loop' ? 1 : 0 };
  const latest = { type: 'system', subtype: 'turn_duration', pendingBackgroundAgentCount: 1 };
  expect(pane({ status, plugin, latest })).toEqual({ activity, ...(plugin.crons && { loop: 'armed' }) });
});

it('clears the previous name and text before the new transcript exists', async () => {
  const { broker, claude } = await shared(true);
  const last = () => broker.of('x-sx-summary').at(-1);
  await until(() => last()?.name === 'demo');
  claude.setSession({ sessionId: 'new-session', name: '' });
  await until(() => last()?.name === 'Claude Code' && last()?.lastLine === '' && last()?.activity === 'idle');
  claude.setSession({ sessionId: 'new-session', name: '', status: 'busy' });
  await until(() => last()?.name === 'Claude Code' && last()?.activity === 'working');
});

it.each(['page reopened', 'link lost', 'one incomplete inventory', 'clear with no page'])(
  'keeps the old name off the empty pane and the first new question after %s', async scenario => {
    const { broker, claude, readNativeInventory, attach } =
      await shared(true, 'demo', undefined, undefined, scenario === 'link lost');
    const summaries = () => broker.of('x-sx-summary');
    const last = () => summaries().at(-1);
    await until(() => last()?.name === 'demo');
    const initial = summaries().length;
    if (scenario === 'clear with no page') broker.say({ t: 'watch.stop', ch: 1 });
    const sessionId = 'new-session';
    const path = join(claude.path, '..', sessionId + '.jsonl');
    const header = turnEnd('empty').replace(SESSION, sessionId);
    writeFileSync(path, header);
    claude.setSession({ sessionId });
    if (scenario !== 'clear with no page') await until(() => last()?.name === 'Claude Code');
    const before = summaries().length;
    if (scenario === 'link lost') {
      broker.cut();
      await until(() => broker.of('link.query').length === 2);
      broker.clear();
      await attach();
    } else if (scenario === 'one incomplete inventory') {
      readNativeInventory.mockResolvedValueOnce({ complete: false, sessions: [] });
    } else {
      if (scenario === 'page reopened') broker.say({ t: 'watch.stop', ch: 1 });
      broker.say({ t: 'watch.start', ch: 1 });
    }
    await until(() => summaries().length > before);
    const empty = last();
    writeFileSync(path, header + user('first', 'New subject', { sessionId }));
    await until(() => last()?.lastLine === 'New subject');
    expect.soft(empty).toMatchObject({ name: 'Claude Code', lastLine: '' });
    expect(last()).toMatchObject({ name: 'New subject', lastLine: 'New subject' });
    expect(JSON.stringify(summaries().slice(initial))).not.toContain('"demo"');
    expect(JSON.stringify(summaries())).not.toContain(SESSION);
    expect(JSON.stringify(summaries())).not.toContain(sessionId);
  });

it.each([false, true])('forgets the old name on confirmed exit (lookup pending=%s)', async pending => {
  const { broker, claude, catalogue, readNativeInventory, native, sid, where } = await shared(true);
  const last = () => broker.of('x-sx-summary').at(-1);
  await until(() => last()?.name === 'demo');
  let release: (() => void) | undefined;
  if (pending) {
    const session = await findClaudeSession(claude.pid, claude);
    const lookup = vi.spyOn(await import('../../../src/workstation/conversation/claude-session.js'), 'findClaudeSession')
      .mockImplementationOnce(() => new Promise(resolve => { release = () => resolve(session); }));
    onTestFinished(() => { release?.(); lookup.mockRestore(); });
    await until(() => !!release);
  }
  readNativeInventory.mockResolvedValue({ complete: true, sessions: [] });
  await until(() => catalogue.getProjection()?.rows[0]?.workStatus === 'done');
  release?.();
  await until(() => last()?.activity === 'finished');
  const sessionId = 'new-session';
  claude.setSession({ sessionId });
  const incarnation = 'new';
  expect(setShareOptIn({ ...where, sid, hostGeneration: native.generation, incarnation,
    liveChat: true, historyConsent: HISTORY_CONSENT }).ok).toBe(true);
  const before = broker.of('x-sx-summary').length;
  readNativeInventory.mockClear().mockResolvedValue({ complete: true, sessions: [{ ...native, incarnation }] });
  await until(() => readNativeInventory.mock.calls.length >= 3);
  expect(broker.of('x-sx-summary')).toHaveLength(before);
  writeFileSync(join(claude.path, '..', sessionId + '.jsonl'), aiTitle('demo', sessionId) + user('first', 'New subject', { sessionId }));
  await until(() => last()?.lastLine === 'New subject');
  expect(last()?.name).toBe('demo');
});

it.each(['Salary review', ''])('restores the cleared conversation name on /resume when the empty name is %j', async name => {
  const { broker, claude } = await shared(true, 'Salary review');
  const last = () => broker.of('x-sx-summary').at(-1);
  writeFileSync(claude.path, aiTitle('Salary review') + user('old', 'Previous question'));
  await until(() => last()?.lastLine === 'Previous question');
  claude.setSession({ sessionId: 'new-session', name });
  await until(() => last()?.name === 'Claude Code' && last()?.lastLine === '');
  claude.setSession({ name: 'Salary review' });
  await until(() => last()?.lastLine === 'Previous question');
  const resumed = last();
  claude.append(user('next', 'Go on with it'));
  await until(() => last()?.lastLine === 'Go on with it');
  expect([resumed?.name, last()?.name]).toEqual(['Salary review', 'Salary review']);
});

it('keeps a genuine blank summary across a missed transcript read', async () => {
  const fake = fakeClaude([user('first', '123')]);
  fake.setSession({ name: '' });
  const sent: unknown[] = [];
  const publisher = new SummaryPublisher(pid => findClaudeSession(pid, fake), record => { sent.push(record); return true; }, async () => true);
  const poll = () => publisher.refresh([{ pid: fake.pid, sid: 'terminal', shareRevision: 'rev',
    allowed: async () => true, handoff: async send => send(() => true), jobs: async () => ({ open: 1, attention: 0 }) }]);
  await poll();
  expect(sent[0]).toMatchObject({ name: 'Claude Code', lastLine: '', jobs: { open: 1 } });
  unlinkSync(fake.path);
  await poll();
  expect(sent).toHaveLength(1);
});

it('drops a carried AI name after /clear until Claude supplies a new one', async () => {
  const fake = fakeClaude([aiTitle('demo'), user('old', 'Previous question')]);
  const sent: unknown[] = [];
  const publisher = new SummaryPublisher(pid => findClaudeSession(pid, fake), record => { sent.push(record); return true; }, async () => true);
  const poll = () => publisher.refresh([{ pid: fake.pid, sid: 'terminal', shareRevision: 'revision-1', env: fake.env,
    allowed: async () => true, handoff: async send => send(() => true) }]);
  await poll();
  const sessionId = 'new-session';
  const path = join(fake.path, '..', sessionId + '.jsonl');
  fake.setSession({ sessionId });
  writeFileSync(path, '');
  await poll();
  const header = JSON.stringify({ ...JSON.parse(turnEnd('empty')), sessionId }) + '\n';
  writeFileSync(path, header);
  await poll();
  appendFileSync(path, user('first', 'New question', { sessionId }));
  await poll();
  appendFileSync(path, user('second', 'Second question', { sessionId }));
  await poll();
  appendFileSync(path, aiTitle('New topic', sessionId));
  fake.setSession({ sessionId, name: 'New topic' });
  await poll();
  fake.setSession({});
  await poll();
  expect(sent).toMatchObject([
    { name: 'demo', lastLine: 'Previous question' },
    { name: 'Claude Code', lastLine: '' },
    { name: 'Claude Code', lastLine: '' },
    { name: 'New question', lastLine: 'New question' },
    { name: 'New question', lastLine: 'Second question' },
    { name: 'New topic', lastLine: 'Second question' },
    { name: 'demo', lastLine: 'Previous question' },
  ]);
});
