import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { findClaudeSession } from '../../../src/workstation/conversation/claude-session.js';
import { clearShareOptIn } from '../../../src/workstation/local/h2a/runtime/remote-agent/share-allowlist.js';
import { shared, until } from './broker.js';
import { answer, turnEnd, user } from './fixtures.js';
import { wait } from './reader.js';

it('refuses a fresh Claude watch on a held terminal when the pinned owner misses a poll', async () => {
  const { broker, catalogue, claude, native, readNativeInventory, revision, sid, watch } =
    await shared(true, { name: 'Synthetic terminal', status: 'idle', pinnedAnonymous: true });
  const allowed = () => catalogue.conversationAllowed(sid, revision, native.generation, native.incarnation);
  expect(await allowed()).toBe(true);
  expect(broker.of('term.opened')).toHaveLength(1);
  readNativeInventory.mockClear().mockResolvedValue({ complete: false, sessions: [] });
  await until(() => readNativeInventory.mock.calls.length >= 2);
  const sessionId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  writeFileSync(join(dirname(claude.path), `${sessionId}.jsonl`),
    user('u2', 'private second transcript', { sessionId }), { mode: 0o600 });
  claude.setSession({ sessionId });
  expect(await findClaudeSession(claude.pid, claude)).toMatchObject({ sessionId });
  expect(catalogue.getProjection()?.rows[0]).toMatchObject({ operable: true, host: 'claude', shareRevision: revision });
  const gate = vi.spyOn(catalogue, 'conversationAllowed');
  watch();
  await until(() => gate.mock.calls.length > 0);
  expect(await gate.mock.results[0]?.value).toBe(false);
  expect(broker.of('sx.event')).toEqual([]);
  expect(broker.of('term.closed')).toEqual([]);
});

async function watched() {
  const link = await shared(true, 'Session', undefined, 'Studio');
  const { broker, catalogue, contract } = link;
  const summaries = () => broker.of('x-sx-summary');
  await until(() => summaries().length === 1);
  const starts = vi.spyOn(catalogue, 'startWatch');
  broker.say({ t: 'watch.stop', ch: 1 });
  broker.say({ t: 'watch.start', ch: 1 });
  await until(() => summaries().length === 2 && broker.of('cat.snapshot.end').length === 2);
  const [emit] = starts.mock.calls[0]!;
  const original = catalogue.getProjection()!;
  function fail() {
    vi.spyOn(contract, 'planCatalogueSnapshot').mockReturnValueOnce({ partCount: 1000, totalEncodedBytes: 500_000 });
    const tooLarge = { ...original, truncatedRows: 1 };
    emit(tooLarge);
    emit(tooLarge);
    expect(broker.of('err')).toMatchObject([{ ch: 1, code: 'catalogue-too-large' }]);
    expect(starts).toHaveBeenCalledTimes(1);
  }
  return { ...link, summaries, starts, fail, recover: (truncatedRows = 0) => emit({ ...original, truncatedRows }) };
}

it('retries a stable refusal after a minute and reads grants again', async () => {
  const { broker, sid, where, starts, fail, contract } = await watched();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    fail();
    expect(clearShareOptIn(sid, where).ok).toBe(true);
    vi.advanceTimersByTime(59_999);
    expect(starts).toHaveBeenCalledTimes(1);
    vi.mocked(contract.planCatalogueSnapshot).mockImplementationOnce(() => { throw new Error('busy'); });
    vi.advanceTimersByTime(1);
    expect(broker.of('err')).toHaveLength(1);
    expect(starts).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(60_000);
    expect(starts).toHaveBeenCalledTimes(2);
  } finally { vi.useRealTimers(); }
  await until(() => broker.of('cat.snapshot.end').length === 3);
  expect(broker.of('cat.snapshot.end')[2]!.totalRows).toBe(0);
});

it('reports each changed refusal once and cancels its retry on watch stop', async () => {
  const { broker, fail, recover, contract, starts, onAudit } = await watched();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const schedule = vi.spyOn(globalThis, 'setTimeout');
  const cancel = vi.spyOn(globalThis, 'clearTimeout');
  try {
    fail();
    const plan = vi.mocked(contract.planCatalogueSnapshot).mockReturnValue({ partCount: 1000, totalEncodedBytes: 500_000 });
    vi.advanceTimersByTime(120_000);
    expect(plan).toHaveBeenCalledTimes(3);
    expect(broker.of('err')).toHaveLength(1);
    recover(2);
    recover(2);
    vi.advanceTimersByTime(60_000);
    expect(broker.of('err')).toHaveLength(2);
    expect(onAudit.mock.calls.filter(([event]) => event.kind === 'catalogue-too-large')).toHaveLength(2);
    const retry = schedule.mock.calls.map(([, delay]) => delay).lastIndexOf(60_000);
    expect(retry).toBeGreaterThanOrEqual(0);
    broker.say({ t: 'watch.stop', ch: 1 });
    expect(cancel).toHaveBeenCalledWith(schedule.mock.results[retry]!.value);
    vi.advanceTimersByTime(60_000);
    expect(plan).toHaveBeenCalledTimes(5);
    expect(starts).toHaveBeenCalledTimes(1);
  } finally {
    schedule.mockRestore();
    cancel.mockRestore();
    vi.useRealTimers();
  }
});

it.each([false, true])('restores the whole list and fresh notices once after refusal (withdrawn=%s)', async withdrawn => {
  const { broker, client, sid, where, summaries, starts, fail, recover } = await watched();
  fail();
  if (withdrawn) expect(clearShareOptIn(sid, where).ok).toBe(true);
  recover(withdrawn ? 2 : 0);
  expect(starts).toHaveBeenCalledTimes(2);
  await until(() => broker.of('cat.snapshot.end').length === 3);
  expect(broker.of('cat.snapshot.end')[2]).toMatchObject({ totalRows: withdrawn ? 0 : 1 });
  await until(() => broker.of('x-workstation-name').length === 3 && (withdrawn || summaries().length === 3));
  await wait(80);
  expect(starts).toHaveBeenCalledTimes(2);
  expect(broker.of('cat.snapshot.end')).toHaveLength(3);
  expect(broker.of('x-workstation-name').map(r => r.name)).toEqual(['Studio', 'Studio', 'Studio']);
  expect(summaries().map(r => r.lastLine)).toEqual(Array(withdrawn ? 2 : 3).fill('answer'));
  expect(client.getState()).toBe('ready');
});

it('keeps the history cursor across credit but starts a fresh reader after the site discarded its list', async () => {
  const { broker, sid, claude, watch, client, fail, recover } = await watched();
  for (let i = 1; i < 40; i++) claude.append(user('q' + i, 'hello'), answer('a' + i, 'reply'), turnEnd('e' + i));
  const events = () => broker.of('sx.event');
  watch();
  await until(() => events().length === 8);
  const producer = events()[0]!.producer;
  const older = (requestId: string, before: string | null) =>
    broker.say({ t: 'x-sx-history', ch: 2, sid, producer, requestId, before });
  const pages = () => broker.of('x-sx-page');
  older('one', null);
  await until(() => pages().at(-1)?.last);
  const cursor = pages().at(-1)!.before;
  expect(cursor).toMatch(/^[a-f0-9]{16}$/);
  function grant() {
    const seq = events().length;
    const bytes = broker.heard.filter(f => f.record.t === 'sx.event').reduce((sum, f) => sum + f.body.length, 0);
    broker.say({ t: 'x-sx-watch', ch: 2, sid, producer: null, afterCliSeq: 0, receivedThroughSeq: seq,
      receivedThroughBytes: bytes, sendLimitSeq: seq + 8, sendLimitBytes: bytes + 131_072 });
  }
  grant();
  await until(() => events().length === 16);
  watch(); // A stale zero ACK on a live watch cannot reset either credit or history.
  older('stale', null);
  older('two', cursor);
  await until(() => pages().at(-1)?.requestId === 'two' && pages().at(-1)?.last);
  expect(pages().at(-1)!.before).toBeNull();
  expect(pages().some(r => r.requestId === 'stale')).toBe(false);
  expect(events()).toHaveLength(16);

  grant(); // The old receiver leaves room for a delta, then closes on the catalogue error.
  fail();
  watch();
  recover(2); // A changed list fits even without the unchanged-list fix.
  await until(() => broker.of('cat.snapshot.end').length === 3);
  await wait(30);
  expect(events()).toHaveLength(16);
  watch(); // The new receiver has no checkpoint, so its first frame must be capabilities.
  await until(() => events().length > 16);
  expect(events()[16]).toMatchObject({
    cliSeq: 1, kind: 'status', payload: { data: { status: 'capabilities' } },
  });
  expect(events()[16]!.producer).not.toBe(producer);
  expect(broker.of('term.opened')).toHaveLength(1);
  expect(client.getState()).toBe('ready');
});
