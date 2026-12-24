import { existsSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { ConversationStream } from '../../../src/workstation/conversation/stream.js';
import { answer, sample, toolResult, toolUse, turnEnd, user } from './fixtures.js';
import { ask, waiting } from './poll.js';
import { host, piece } from './plugin-host.js';
import { until } from './reader.js';

const required = 'approval_required';
const resolved = 'approval_resolved';

it('carries the plugin files through the real reader and the journal while the terminal decides', async () => {
  const { claude, poll, status, now, kinds, last, path } = await waiting();
  const h = host(-1, false, join(claude.env.HOME, '.config'));
  now.mockReturnValue(h.now());
  status({ statusUpdatedAt: h.now() });
  await h.run([piece('Check files'), { kind: 'tool', index: 1 }], undefined, 'end');
  h.permission();
  h.state();
  await h.advance(0);
  await poll();
  expect(kinds()).toEqual(['Check files', required]);
  expect(last()).toMatchObject({ toolName: 'Bash', target: 'ls' });
  h.state('busy');
  claude.setSession({ status: 'busy' });
  await h.advance(0);
  await poll();
  expect(existsSync(path('ask'))).toBe(false);
  expect(kinds().at(-1)).toBe(resolved);
});

it('does not adopt a previous wait’s late file when the first reading had no content', async () => {
  const { at, put, status, poll, now, kinds, last } = await waiting();
  await poll();
  now.mockReturnValue(at + 250);
  status({ statusUpdatedAt: at + 250 });
  put({ since: at + 10, at: at + 20 });
  await poll(3);
  expect(kinds()).toEqual([required]);
  expect(last().toolName).toBe('unknown');
});

it('does not promote a lone main request after observing an agent during that wait', async () => {
  const { put, poll, kinds, last } = await waiting();
  put({}, { agent: 'sub' });
  await poll();
  put();
  await poll(3);
  expect(kinds()).toEqual([required]);
  expect(last().toolName).toBe('unknown');
});

it('matches the prompt once the file catches up with a new wait', async () => {
  const { put, poll, claude, kinds, last } = await waiting();
  put({}, { prompt: 'prompt-2' });
  claude.append(user('v', 'next', { promptId: 'prompt-2' }));
  await poll(3);
  expect(kinds()).toEqual(['done', 'user_message', required]);
  expect(last().toolName).toBe('Bash');
});

it.each(['busy', 'unreadable', 'exit', 'withdrawal', 'changed'])('retires the request immediately on %s', async why => {
  const { poll, put, claude, closed, allowed, lookup, last, kinds, dir, sent } = await waiting();
  put();
  await poll();
  expect(kinds()).toEqual([required]);
  const displayId = last().displayId;
  if (why === 'unreadable') lookup.mockResolvedValueOnce(null);
  if (why === 'busy') claude.setSession({ status: 'busy' });
  if (why === 'exit') claude.setSession({ status: 'exited' });
  if (why === 'changed') claude.setSession({ sessionId: 'another-session' });
  if (why === 'withdrawal') allowed.mockReturnValue(false);
  await poll();
  if (why === 'unreadable' || why === 'busy') {
    expect(kinds()).toEqual([required, resolved]);
    expect(last()).toEqual({ displayId, outcome: 'cancelled' });
    expect(closed).not.toHaveBeenCalled();
  } else {
    expect(sent).toHaveLength(3);
    expect(closed).toHaveBeenCalledExactlyOnceWith(
      why === 'exit' ? 'session-ended' : why === 'changed' ? 'identity-changed' : 'access-refused');
    await until(() => readdirSync(dir).length === 0);
  }
});

it('publishes consecutive waits together but never borrows a recent file from the previous one', async () => {
  const { at, now, put, status, last, poll, kinds, sent } = await waiting();
  put();
  await poll();
  const first = last().displayId;
  now.mockReturnValue(at + 200);
  status({ statusUpdatedAt: at + 200 });
  put({ since: at + 200, at: at + 200 }, { input: { command: 'second' } });
  await poll();
  expect(kinds()).toEqual([required, resolved, required]);
  expect(sent[3]!.payload.data.metadata.displayId).toBe(first);
  expect(last().target).toBe('second');
  now.mockReturnValue(at + 300);
  status({ statusUpdatedAt: at + 300 });
  await poll(3);
  expect(kinds()).toEqual([required, resolved, required, resolved, required]);
  expect(last().toolName).toBe('unknown');
});

it.each(['second', 'subagent', 'different', 'expired', 'missing'])('withdraws the content at once on %s', async why => {
  const { at, now, put, path, last, poll, kinds } = await waiting();
  put();
  await poll();
  expect(kinds()).toEqual([required]);
  const first = last().displayId;
  if (why === 'second') put({ asks: [ask, ask] });
  if (why === 'subagent') put({ asks: [ask, { ...ask, agent: 'child' }] });
  if (why === 'different') put({}, { input: { command: 'other' } });
  if (why === 'expired') now.mockReturnValue(at + 3000);
  if (why === 'missing') renameSync(path('ask'), path('old'));
  await poll();
  expect(kinds()[1]).toBe(resolved);
  await poll(2);
  expect(last()).toMatchObject({ toolName: 'unknown', target: 'terminal' });
  expect(last().displayId).not.toBe(first);
  if (['second', 'subagent', 'different'].includes(why)) {
    put(); // even a racing old rename cannot restore certainty
    await poll();
    expect(kinds()).toEqual([required, resolved, required]);
  }
});

