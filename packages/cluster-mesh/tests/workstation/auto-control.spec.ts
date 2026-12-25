import { expect, it, onTestFinished, vi } from 'vitest';
import {
  createCatalogueProjector, type CatalogueEmitMessage, type RemoteNativeInventory,
} from '../../src/workstation/local/h2a/runtime/remote-agent/catalogue-watch.js';
import { clearShareOptIn } from '../../src/workstation/local/h2a/runtime/remote-agent/share-allowlist.js';
import { session } from './fixtures/auto-resume.js';
import { holdControl } from './fixtures/held-control.js';

const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);

/** The proofs are read from real files, outside the fake clock. */
async function until(ready: () => boolean) {
  for (let left = 500; left > 0 && !ready(); left--) await new Promise(resolve => { setImmediate(resolve); });
  expect(ready()).toBe(true);
}

/** A confirmed share under control with an open terminal. */
async function connected() {
  const { box, sid, first, before, source } = await session();
  const { automatic } = await box.prepare();
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  onTestFinished(() => { vi.useRealTimers(); });
  const list = { complete: true, sessions: [first] };
  const read = vi.fn(async (): Promise<RemoteNativeInventory> => list);
  const find = vi.fn(async (pid: number) => source(pid));
  const watch = createCatalogueProjector({ ...box, readPresences: () => [], readNativeInventory: read, findConversation: find,
    automatic: { selected: automatic.selected, withheld() {} } });
  onTestFinished(() => watch.stopWatch());
  /** Each watch sends its first list after its first check. */
  async function start() {
    const lists: CatalogueEmitMessage[] = [];
    watch.startWatch(message => { lists.push(message); });
    await until(() => lists.length > 0);
    return lists[0]!.rows;
  }
  const shared = [{ sessionId: sid, operable: true, shareRevision: before.shareRevision }];
  expect(await start()).toMatchObject(shared);
  const control = await holdControl(box, watch, first, before.shareRevision);
  return { box, sid, first, source, automatic, list, read, find, watch, start, shared, ...control };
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
    const { sid, list, read, find, watch, start, shared, held, bridge, frame, key, open, port } = await suspended();
    if (cause === 'lookup error') find.mockRejectedValueOnce(new Error('unreadable process'));
    else read.mockResolvedValueOnce(list).mockResolvedValueOnce({ ...list, complete: false });
    expect(await start()).toEqual([]);
    await advance(1_000);
    const act = vi.fn();
    expect(watch.withShareAllowed(sid, act, frame)).toEqual({ allowed: false, reason: 'catalogue-stale', awaitingList: true });
    expect(await watch.resolveOpen(sid)).toEqual({ ok: false, sid, reason: 'catalogue-stale' });
    expect(act).not.toHaveBeenCalled();
    expect(held()).toBe(1);

    await advance(1_000);
    await until(() => watch.getProjection()?.rows.length === 1);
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
  await advance(2_000);
  await until(() => watch.getProjection()?.rows.length === 0);
  expect(sendControl).toHaveBeenCalledWith(expect.objectContaining({ t: 'err', code: 'excluded' }));
  expect(sendControl).toHaveBeenCalledWith({ t: 'term.close', sid });
});

it('complete lists with unfinished checks neither close nor renew the terminal before 10 s', async () => {
  const { find, sendControl, sid, held } = await connected();
  find.mockClear().mockRejectedValue(new Error('unreadable process'));
  for (let poll = 1; poll <= 4; poll++) {
    await advance(2_000);
    await until(() => find.mock.calls.length >= poll);
  }
  await advance(1_999);
  expect(held()).toBe(1);
  expect(sendControl).not.toHaveBeenCalledWith({ t: 'term.close', sid });
  await advance(1);
  expect(sendControl).toHaveBeenCalledWith(expect.objectContaining({ t: 'err', code: 'catalogue-stale' }));
  expect(sendControl).toHaveBeenCalledWith({ t: 'term.close', sid });
});
