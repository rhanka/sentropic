import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import * as headings from '../../../src/workstation/conversation/pane-title.js';
import { CATALOGUE_MAX_ROWS } from '../../../src/workstation/local/h2a/runtime/remote-agent/types.js';
import { findClaudeSession } from '../../../src/workstation/conversation/claude-session.js';
import { SummaryPublisher, type SummaryBindings } from '../../../src/workstation/conversation/summary.js';
import { shared, until } from './broker.js';
import { aiTitle, answer, fakeClaude, SESSION, toolResult, toolUse, user } from './fixtures.js';

function rename(customTitle: string, sessionId = SESSION) {
  return JSON.stringify({ type: 'custom-title', customTitle, sessionId }) + '\n' +
    JSON.stringify({ type: 'agent-name', agentName: customTitle, sessionId }) + '\n';
}

function watch(rows: string[]) {
  const fake = fakeClaude(rows);
  const sessions: SummaryBindings = new Map();
  const target = { pid: fake.pid, sid: 'terminal', shareRevision: 'revision-1', env: fake.env,
    allowed: async () => true, handoff: async (send: (ok: () => boolean) => void) => send(() => true) };
  const create = () => new SummaryPublisher(pid => findClaudeSession(pid, fake), () => true,
    async () => true, new Map(), sessions);
  const publisher = create();
  const poll = async (extra = {}) => {
    await publisher.refresh([{ ...target, ...extra }]);
    return publisher.cache.get(target.sid);
  };
  return { fake, sessions, target, publisher, create, poll };
}

it('retains the verified title when the next heading times out, only for its own transcript', async () => {
  const { fake, poll } = watch([aiTitle('Launch'), user('q', 'Start')]);
  expect(await poll()).toMatchObject({ name: 'Launch' });
  const miss = vi.spyOn(headings, 'readHeading').mockResolvedValue(undefined);
  try {
    fake.append(answer('a', 'Updated'));
    expect(await poll()).toMatchObject({ name: 'Launch', lastLine: 'Updated' });
    const sessionId = 'next-session';
    fake.setSession({ sessionId });
    writeFileSync(join(fake.path, '..', sessionId + '.jsonl'), user('next', 'Fresh', { sessionId }));
    expect(await poll()).toMatchObject({ name: 'Claude Code', lastLine: 'Fresh' });
  } finally { miss.mockRestore(); }
});

it('evicts the least recently used title beyond two full catalogues', async () => {
  const { sessions, poll } = watch([aiTitle('Known'), user('q', 'Go')]);
  await poll();
  const bound = sessions.get('terminal')!;
  for (let i = 1; i < 2 * CATALOGUE_MAX_ROWS; i++) sessions.set('row' + i, bound);
  await poll();
  await poll({ sid: 'extra' });
  expect(sessions.size).toBe(2 * CATALOGUE_MAX_ROWS);
  expect(sessions.get('terminal')?.title?.name).toBe('Known');
  expect(sessions.has('row1')).toBe(false);
  expect(sessions.has('extra')).toBe(true);
});

it.each([[56, 10], [7, 80000]])('keeps the current screened line through %i silent tools', async (count, length) => {
  const { fake, poll, target } = watch([user('q', 'First'), answer('a', 'password: lilac', null)]);
  expect(await poll()).toMatchObject({ lastLine: 'password: [masked]' });
  const tools = Array.from({ length: count }, (_, i) =>
    toolUse('c' + i, 'read' + i, {}) + toolResult('r' + i, 'read' + i, 'x'.repeat(length))).join('');
  fake.setSession({ status: 'busy' });
  fake.append(tools);
  expect(await poll()).toMatchObject({ lastLine: 'password: [masked]', state: 'busy' });
  const restart = new SummaryPublisher(pid => findClaudeSession(pid, fake), () => true, async () => true);
  await restart.refresh([target]);
  // The seven long reads still leave the answer within the 48-record scan.
  expect(restart.cache.get('terminal')?.lastLine).toBe(count === 7 ? 'password: [masked]' : '');
  fake.append(user('next', 'Second'), ...Array(7).fill(toolUse('c', 'read', {}) + toolResult('r', 'read', 'y'.repeat(8000))));
  expect(await poll()).toMatchObject({ lastLine: 'Second' });
  fake.append(...Array(48).fill(toolUse('c', 'read', {})));
  expect(await poll({ shareRevision: 'different' })).toMatchObject({ lastLine: '' });
});

it.each(['user', 'auto', undefined])('uses only an explicit user name on restart and resume (%s)', async nameSource => {
  const { fake, poll, sessions } = watch([aiTitle('Automatic'), user('q', 'First'), '{}\n'.repeat(20000),
    rename('Not in either window'), '{}\n'.repeat(3000), user('second', 'Second')]);
  const name = nameSource === 'user' ? 'Launch password=[masked]' : 'Automatic';
  fake.setSession({ name: 'Launch password=lilac', nameSource });
  expect(await poll()).toMatchObject({ name, lastLine: 'Second' });
  expect(sessions.get('terminal')?.session.name).toBe('Launch password=[masked]');
  fake.setSession({ sessionId: 'new-session' });
  expect(await poll()).toMatchObject({ name: 'Claude Code', lastLine: '' });
  fake.setSession({ name: 'Launch password=lilac', nameSource });
  expect(await poll()).toMatchObject({ name });
});

it('does not publish a stale user name if the session changes during lookup', async () => {
  const { fake, poll } = watch([aiTitle('Old'), user('q', 'First')]);
  fake.setSession({ name: 'Old user name', nameSource: 'user' });
  const sessionId = 'next-session';
  writeFileSync(join(fake.path, '..', sessionId + '.jsonl'), user('u', 'Other', { sessionId }));
  expect(await poll({ waiting: async () => { fake.setSession({ sessionId }); } })).toBeUndefined();
  expect(await poll()).toMatchObject({ name: 'Other', lastLine: 'Other' });
});

it('keeps the real answer in the list across a synthetic resume message', async () => {
  const message = { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: 'No response requested.' }] };
  const { poll } = watch([user('q', 'First'), answer('a', 'Visible'), answer('b', '', null, { message })]);
  expect(await poll()).toMatchObject({ lastLine: 'Visible' });
});

it.each([false, true])('shows a copied /rename before the first message (/rename X and /clear between polls=%s)', async between => {
  const { broker, claude } = await shared(true);
  const last = () => broker.of('x-sx-summary').at(-1);
  await until(() => last()?.name === 'demo');
  claude.append(rename('X'));
  claude.setSession({ name: 'X' });
  if (!between) await until(() => last()?.name === 'X');
  const sessionId = 'new-session';
  const path = join(claude.path, '..', sessionId + '.jsonl');
  writeFileSync(path, rename('X', sessionId));
  claude.setSession({ sessionId, name: 'X' });
  await until(() => last()?.lastLine === '');
  const empty = last();
  writeFileSync(path, rename('X', sessionId) + user('first', 'New subject', { sessionId }));
  await until(() => last()?.lastLine === 'New subject');
  expect([empty?.name, last()?.name]).toEqual(['X', 'X']);
});

it('requires title evidence in this transcript and keeps the first real question across watches', async () => {
  const { broker, claude } = await shared(true);
  const last = () => broker.of('x-sx-summary').at(-1);
  await until(() => last()?.name === 'demo');
  broker.say({ t: 'watch.stop', ch: 1 });
  const sessionId = 'new-session';
  const path = join(claude.path, '..', sessionId + '.jsonl');
  const questions = rename('Foreign title') + user('meta', 'Hidden', { isMeta: true, sessionId }) +
    user('command', '<command-name>/clear</command-name>', { sessionId }) +
    user('side', 'Private', { isSidechain: true, sessionId }) + user('a', 'First question', { sessionId }) +
    user('b', 'Latest question', { sessionId });
  writeFileSync(path, questions);
  claude.setSession({ sessionId, name: 'Unseen old title' });
  broker.say({ t: 'watch.start', ch: 1 });
  await until(() => last()?.lastLine === 'Latest question');
  expect.soft(last()?.name).toBe('First question');
  writeFileSync(path, questions + aiTitle('demo', sessionId) + user('c', 'Another question', { sessionId }));
  claude.setSession({ sessionId });
  await until(() => last()?.lastLine === 'Another question');
  expect(last()?.name).toBe('demo');
});

it.each(['bytes', 'records'])('uses the generic name when the transcript head exceeds the budget in %s', async limit => {
  const prefix = limit === 'bytes' ? ' '.repeat(48 * 1024) + aiTitle('Old name') : '{}\n'.repeat(48);
  const fake = fakeClaude([prefix, user('later', 'Latest question')]);
  fake.setSession({ name: 'Old name' });
  const publisher = new SummaryPublisher(pid => findClaudeSession(pid, fake), () => true, async () => true);
  await publisher.refresh([{ pid: fake.pid, sid: 'terminal', shareRevision: 'revision-1', env: fake.env,
    allowed: async () => true, handoff: async send => send(() => true) }]);
  expect(publisher.cache.get('terminal')).toMatchObject({ name: 'Claude Code', lastLine: 'Latest question' });
  publisher.stop();
});

it('remembers a later rename after it leaves the read window and the page reopens', async () => {
  const { broker, claude } = await shared(true);
  const last = () => broker.of('x-sx-summary').at(-1);
  await until(() => last()?.name === 'demo');
  const padding = JSON.stringify({ type: 'progress', data: 'x'.repeat(1024) }) + '\n';
  claude.append(padding.repeat(64), rename('Launch'), user('u2', 'Continue'));
  await until(() => last()?.lastLine === 'Continue');
  expect(last()?.name).toBe('Launch');
  broker.say({ t: 'watch.stop', ch: 1 });
  claude.append(padding.repeat(8), user('u3', 'Next'));
  broker.say({ t: 'watch.start', ch: 1 });
  await until(() => last()?.lastLine === 'Next');
  expect(last()?.name).toBe('Launch');
});
