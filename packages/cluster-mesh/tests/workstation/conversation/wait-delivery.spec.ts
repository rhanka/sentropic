import { renameSync, writeFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { ShareUpdateInProgress } from '../../../src/workstation/conversation/read-gate.js';
import { Follower } from '../../../src/workstation/conversation/follower.js';
import { agreementWritten, answer, sample, turnEnd, user } from './fixtures.js';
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
  const { poll, put, kinds, handoff, closed, claude, status, at, now, last } = await waiting();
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
  expect(kinds()).toEqual([]);
  now.mockReturnValue(at + 1250);
  await poll();
  expect(kinds()).toEqual([required]);
  expect(last().toolName).toBe('unknown');
  expect(closed).not.toHaveBeenCalled();
});

it('withdraws under renewed consent after a failed handoff, even if the record then vanishes', async () => {
  const { poll, put, kinds, handoff, closed, claude, lookup } = await waiting();
  put();
  await poll();
  expect(kinds()).toEqual([required]);
  claude.setSession({});
  handoff.mockImplementationOnce(() => { throw new Error('pin'); });
  await poll();
  expect(kinds()).toEqual([required]);
  lookup.mockResolvedValueOnce(null);
  await poll();
  expect(kinds()).toEqual([required, resolved]);
  expect(closed).not.toHaveBeenCalled();
});

it('never lets a request overtake the remaining encoded pieces or survive a conflict', async () => {
  const { poll, put, path, kinds, claude, stream, producer, sent, watch } = await waiting();
  put();
  const sentence = 'a'.repeat(7500);
  writeFileSync(path('live'), JSON.stringify(sample(sentence, { end: true }, claude)), { mode: 0o600 });
  await poll();
  expect(kinds().map(k => k.length)).toEqual([7000]);
  await poll();
  expect(kinds().slice(0, 2).join('')).toBe(sentence);
  expect(kinds().at(-1)).toBe(required);
  claude.append(answer('a', 'different', null));
  await poll();
  expect(kinds().slice(-2)).toEqual([resolved, 'gap']);
  await poll();
  expect(stream.producer).not.toBe(producer);
  expect(sent).toHaveLength(8);
  expect(kinds().at(-1)).toBe('capabilities');
  const bytes = sent.reduce((sum, record) => sum + Buffer.byteLength(JSON.stringify(record)), 0);
  stream.grant({ ...watch, s: 2, receivedThroughSeq: 8, receivedThroughBytes: bytes,
    sendLimitSeq: 16, sendLimitBytes: bytes + 131072 });
  await until(() => sent.length === 10);
  expect(kinds().at(-1)).toBe('different');
});

it('rechecks the wait after a slow file read and before advertising it', async () => {
  const { poll, put, kinds, claude, status } = await waiting();
  const original = Follower.prototype.poll;
  const slow = vi.spyOn(Follower.prototype, 'poll').mockImplementationOnce(async function (this: Follower) {
    const result = await original.call(this);
    claude.setSession({ status: 'busy' });
    return result;
  });
  try {
    put();
    await poll();
    expect(kinds()).toEqual([]);
    status();
    await poll(3);
    expect(kinds()).toEqual([required]);
  } finally { slow.mockRestore(); }
});

it('does not deliver content that expired while the handoff was pending', async () => {
  const { put, poll, handoff, now, at, kinds, last, closed } = await waiting();
  put();
  handoff.mockImplementationOnce(() => { now.mockReturnValue(at + 3000); return true; });
  await poll(3);
  expect(kinds()).toEqual([required]);
  expect(last().toolName).toBe('unknown');
  expect(closed).not.toHaveBeenCalled();
});

it('respects an active prefix while the final live rename is late', async () => {
  const { put, poll, path, kinds, claude } = await waiting();
  put();
  writeFileSync(path('live'), JSON.stringify(sample('I will check', {}, claude)), { mode: 0o600 });
  await poll();
  expect(kinds()).toEqual(['I will ']);
  writeFileSync(path('live'), JSON.stringify(sample('I will check', { end: true }, claude)));
  await poll();
  expect(kinds()).toEqual(['I will ', 'check', required]);
});

it('samples the next live block even when the file just finished a previous block', async () => {
  const { put, poll, path, kinds, claude } = await waiting();
  claude.append(answer('a', 'First', null));
  put();
  writeFileSync(path('live'), JSON.stringify(sample('Second', { block: 1, end: true }, claude)), { mode: 0o600 });
  await poll(2);
  expect(kinds()).toEqual(['First', '\n\nSecond', required]);
});

it('keeps historical events out of the waiting turn and recovers a partial record', async () => {
  const first = user('old', 'old') + answer('a', 'answer') + turnEnd('end') +
    Array.from({ length: 20 }, (_, i) => user('u' + i, 'recent')).join('');
  const { poll, put, kinds, pages, stream, watch, sent, older, claude, path } = await waiting(2, true, first);
  put();
  older();
  await until(() => pages.length === 3);
  expect(pages.map(p => p.event.turnId)).toEqual(['old', 'old', 'old']);
  expect(kinds()).toEqual([]);
  // A new file supersedes the unsent snapshot, still under this hop's credit.
  renameSync(claude.path, claude.path + '.old');
  claude.append(user('u', 'fresh'));
  await poll();
  const bytes = sent.reduce((sum, record) => sum + Buffer.byteLength(JSON.stringify(record)), 0);
  stream.grant({ ...watch, s: 2, receivedThroughSeq: 2, receivedThroughBytes: bytes,
    sendLimitSeq: 10, sendLimitBytes: bytes + 131072 });
  await until(() => sent.length === 4);
  await until(() => agreementWritten(path('want')));
  put();
  await poll(3);
  expect(kinds()).toEqual(['capabilities', 'user_message', required]);
  claude.setSession({});
  const line = answer('a', 'back');
  claude.append(line.slice(0, -10));
  await poll();
  expect(kinds().at(-1)).toBe(resolved);
  claude.append(line.slice(-10));
  await poll();
  expect(kinds().at(-1)).toBe('back');
});
