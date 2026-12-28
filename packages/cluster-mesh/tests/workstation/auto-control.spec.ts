import { expect, it, onTestFinished, vi } from 'vitest';
import {
  createCatalogueProjector, type CatalogueEmitMessage, type CatalogueUnavailableEvent, type RemoteNativeInventory,
} from '../../src/workstation/local/h2a/runtime/remote-agent/catalogue-watch.js';
import { clearShareOptIn } from '../../src/workstation/local/h2a/runtime/remote-agent/share-allowlist.js';
import { session } from './fixtures/auto-resume.js';
import { holdControl } from './fixtures/held-control.js';

const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);

/** A confirmed share under control with an open terminal. */
async function connected() {
  const { box, sid, first, before, source } = await session();
  const { automatic } = await box.prepare();
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  onTestFinished(() => { vi.useRealTimers(); });
  const list = { complete: true, sessions: [first] };
  const read = vi.fn(async (): Promise<RemoteNativeInventory> => list);
  const find = vi.fn(async (pid: number) => source(pid));
  const withheld = vi.fn<(count: number) => void>();
  const watch = createCatalogueProjector({ ...box, readPresences: () => [], readNativeInventory: read, findConversation: find,
    automatic: { selected: automatic.selected, withheld } });
  onTestFinished(() => watch.stopWatch());
  /** Each watch sends its first list after its first check. */
  function start() {
    const firstList = Promise.withResolvers<CatalogueEmitMessage>();
    watch.startWatch(firstList.resolve);
    return firstList.promise.then(message => message.rows);
  }
  const shared = [{ sessionId: sid, operable: true, shareRevision: before.shareRevision }];
  expect(await start()).toMatchObject(shared);
  const control = await holdControl(box, watch, first, before.shareRevision);
  return { box, sid, first, source, automatic, list, read, find, watch, start, shared, withheld, ...control };
}

async function suspended() {
  const control = await connected();
  control.drop();
  await advance(5_000);
  expect(control.held()).toBe(1);
  return control;
}

it.each(['lookup error', 'partial second list'])(
  'control waits behind a check that a restart could not finish (%s), then resumes', async cause => {
    const { sid, list, read, find, watch, start, shared, withheld, held, bridge, frame, key, open, port } = await suspended();
    if (cause === 'lookup error') find.mockRejectedValueOnce(new Error('unreadable process'));
    else read.mockResolvedValueOnce(list).mockResolvedValueOnce({ ...list, complete: false });
    expect(await start()).toEqual([]);
    await advance(1_000);
    const act = vi.fn();
    expect(watch.withShareAllowed(sid, act, frame)).toEqual({ allowed: false, reason: 'catalogue-stale', awaitingList: true });
    expect(await watch.resolveOpen(sid)).toEqual({ ok: false, sid, reason: 'catalogue-stale' });
    expect(act).not.toHaveBeenCalled();
    expect(held()).toBe(1);

    const recovered = Promise.withResolvers<number>();
    withheld.mockImplementationOnce(recovered.resolve);
    await advance(1_000);
    expect(await recovered.promise).toBe(0);
    expect(watch.getProjection()?.rows).toMatchObject(shared);
    await open();
    bridge.onRecord!(2, key);
    await advance(0);
    expect(port.write).not.toHaveBeenCalled();
    bridge.onRecord!(2, { ...frame, t: 'term.in.sync', epoch: 1, lastAckedInSeq: 0 });
    await advance(0);
    bridge.onRecord!(2, key);
    await advance(0);
    expect(port.write).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ epoch: 1 }), 'a');
    expect(held()).toBe(1);
  });

it.each(['another conversation', 'a second owner', 'switch off', 'withdrawal'])(
  'control ends at once when the automatic start refuses its share (%s)', async cause => {
    const { box, sid, first, source, automatic, list, read, find, start, held, port } = await suspended();
    if (cause === 'switch off') automatic.onDefinitiveStop();
    if (cause === 'withdrawal') expect(clearShareOptIn(sid, box).ok).toBe(true);
    if (cause === 'another conversation') find.mockImplementation(async pid => ({ ...source(pid), sessionId: 'other' }));
    if (cause === 'a second owner') read.mockResolvedValue({ ...list, sessions: [first, { ...first, id: 'second', pid: 872 }] });
    if (cause.startsWith('a')) expect(await start()).toEqual([]);
    await advance(250);
    expect(held()).toBe(0);
    expect(port.write).not.toHaveBeenCalled();
  });

it('refuses a share when a second owner appears during the automatic recheck', async () => {
  const { sid, first, list, read, watch, start, held, withheld, port } = await suspended();
  const rechecking = Promise.withResolvers<void>();
  const rechecked = Promise.withResolvers<RemoteNativeInventory>();
  read.mockResolvedValueOnce(list).mockImplementationOnce(() => {
    rechecking.resolve();
    return rechecked.promise;
  });
  const unavailable = vi.fn();
  onTestFinished(watch.onUnavailable(unavailable));
  withheld.mockClear();
  const started = start();
  await rechecking.promise;
  expect(watch.getProjection()).toBeNull();
  expect(held()).toBe(1);
  expect(withheld).not.toHaveBeenCalled();
  expect(unavailable).not.toHaveBeenCalled();

  rechecked.resolve({ ...list, sessions: [first, { ...first, id: 'second', pid: 872 }] });
  expect(await started).toEqual([]);
  expect(withheld).toHaveBeenCalledExactlyOnceWith(1);
  expect(unavailable).toHaveBeenCalledExactlyOnceWith({ sid, reason: 'excluded' });
  await advance(250);
  expect(held()).toBe(0);
  expect(port.release).toHaveBeenCalledOnce();
});

it.each(['idle', 'out of credit'])('closes a terminal on conclusive refusal (%s)', async state => {
  const { find, source, watch, sendControl, sid, port, availableOutput, bridge } = await connected();
  if (state === 'idle') {
    port.readOutput.mockReturnValue(new Promise(() => {}));
    availableOutput.mockReturnValue({ records: 1, bytes: 8192 });
    bridge.onCredit!(2, availableOutput());
    await advance(0);
    expect(port.readOutput).toHaveBeenCalledOnce();
  }
  find.mockImplementation(async pid => ({ ...source(pid), sessionId: 'other' }));
  const unavailable = Promise.withResolvers<CatalogueUnavailableEvent>();
  onTestFinished(watch.onUnavailable(unavailable.resolve));
  await advance(2_000);
  expect(await unavailable.promise).toEqual({ sid, reason: 'excluded' });
  expect(watch.getProjection()?.rows).toEqual([]);
  expect(sendControl).toHaveBeenCalledWith(expect.objectContaining({ t: 'err', code: 'excluded' }));
  expect(sendControl).toHaveBeenCalledWith({ t: 'term.close', sid });
});

it('complete lists with unfinished checks neither close nor renew the terminal before 10 s', async () => {
  const { find, sendControl, sid, held } = await connected();
  find.mockClear().mockRejectedValue(new Error('unreadable process'));
  for (let poll = 1; poll <= 4; poll++) {
    const attempted = Promise.withResolvers<void>();
    find.mockImplementationOnce(async () => {
      attempted.resolve();
      throw new Error('unreadable process');
    });
    await advance(2_000);
    await attempted.promise;
  }
  await advance(1_999);
  expect(held()).toBe(1);
  expect(sendControl).not.toHaveBeenCalledWith({ t: 'term.close', sid });
  await advance(1);
  expect(sendControl).toHaveBeenCalledWith(expect.objectContaining({ t: 'err', code: 'catalogue-stale' }));
  expect(sendControl).toHaveBeenCalledWith({ t: 'term.close', sid });
});
