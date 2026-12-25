import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { findClaudeSession } from '../../../src/workstation/conversation/claude-session.js';
import { SummaryPublisher } from '../../../src/workstation/conversation/summary.js';
import { shared, until } from './broker.js';
import { aiTitle, fakeClaude, SESSION, user } from './fixtures.js';

function rename(customTitle: string, sessionId = SESSION) {
  return JSON.stringify({ type: 'custom-title', customTitle, sessionId }) + '\n' +
    JSON.stringify({ type: 'agent-name', agentName: customTitle, sessionId }) + '\n';
}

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
