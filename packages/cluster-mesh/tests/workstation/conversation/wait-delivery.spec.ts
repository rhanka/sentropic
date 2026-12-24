import { existsSync, renameSync, writeFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { ShareUpdateInProgress } from '../../../src/workstation/conversation/read-gate.js';
import { Follower } from '../../../src/workstation/conversation/follower.js';
import { answer, sample, turnEnd, user } from './fixtures.js';
import { waiting } from './poll.js';
import { until } from './reader.js';

const required = 'approval_required';
const resolved = 'approval_resolved';

it('never queues a question behind credit and never replays a delivered one, even after its end', async () => {
  const { stream, watch, poll, claude, put, status, kinds, channel, producer } = await waiting(2);
  put();
  await poll(3);
  expect(kinds()).toEqual([]);
  claude.setSession({});
  stream.grant({ ...watch, s: 2, sendLimitSeq: 8 });
  await poll();
  expect(kinds()).toEqual([]);
  status({ statusUpdatedAt: Date.now() + 5000 });
  await poll(3);
  expect(kinds()).toEqual([required]);
  claude.setSession({});
  await poll();
  expect(kinds()).toEqual([required, resolved]);
  stream.detach();
  expect(stream.attach(channel, { ...watch, producer, afterCliSeq: 2 }, true)).toBe(false);
});

it.each(['pin', 'update', 'refusal'])('requires a fresh handoff for the wait on %s', async why => {
  const { poll, put, kinds, handoff, closed, claude, status, at, last } = await waiting();
  put();
  if (why === 'refusal') handoff.mockReturnValueOnce(false);
  else handoff.mockImplementationOnce(() => {
    throw why === 'pin' ? new Error('pin') : new ShareUpdateInProgress('writing');
  });
  await poll();
  expect(kinds()).toEqual([]);
  if (why === 'refusal') {
    expect(closed).toHaveBeenCalledExactlyOnceWith('access-refused');
    return;
  }
  claude.setSession({});
  await poll();
  expect(kinds()).toEqual([]);
  status({ statusUpdatedAt: at - 5000 });
  await poll(3);
  expect(kinds()).toEqual([required]);
  expect(last().toolName).toBe('unknown');
  expect(closed).not.toHaveBeenCalled();
});

