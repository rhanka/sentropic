import { HISTORY_CONSENT } from '../../src/workstation/conversation/consent.js';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { inputLogFilePath } from '../../src/workstation/local/h2a/runtime/remote-agent/terminal-input-log.js';
import { setRemoteControlKillFlag } from '../../src/workstation/local/h2a/runtime/remote-agent/service.js';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  clearShareOptIn, nativeCatalogueSid, resolveShareAllowlistFilePath, setSessionExcluded, setShareOptIn,
} from '../../src/workstation/link/index.js';
import { createCatalogueProjector as link, type RemoteNativeInventory } from '../../src/workstation/link/catalogue-watch.js';
import { createCatalogueProjector as local } from '../../src/workstation/local/h2a/runtime/remote-agent/catalogue-watch.js';
import { holdControl } from './fixtures/held-control.js';
import { createRemoteAgentSandbox } from './fixtures/remote-agent-sandbox.js';

// The key-log flush is identified by the file being synced, so a withdrawal
// can land inside that flush and nowhere else.
const disk = vi.hoisted(() => ({ hook: null as null | (() => void), lastOpen: '' }));
vi.mock('node:fs', async original => {
  const fs = await original<typeof import('node:fs')>();
  return {
    ...fs,
    openSync(path: string, ...rest: unknown[]) {
      disk.lastOpen = path;
      return (fs.openSync as (p: string, ...r: unknown[]) => number)(path, ...rest);
    },
    fsyncSync(fd: number) {
      if (disk.lastOpen.endsWith('.jsonl')) disk.hook?.();
      return fs.fsyncSync(fd);
    }
  };
});

const native = { id: 'demo', generation: 'g1', incarnation: 'i1', status: 'running', socketPath: '/demo' } as const;
const sid = nativeCatalogueSid(native.id);
const good = { complete: true, sessions: [native] };
const miss = { complete: false, sessions: [] };
const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);

function presence() {
  const now = new Date().toISOString();
  return { instance: 'worker', sessionId: 'main', state: 'live', startedAt: now, heartbeatAt: now,
    interests: { scopes: [], negotiations: [] }, subscribedTopics: [],
    launchContext: { cwd: '/example', command: 'test', nativePty: { session: native.id } } } as const;
}

afterEach(() => { disk.hook = null; vi.useRealTimers(); });

// The automatic start confirms every share again. It must keep the same list behaviour.
const automatic: typeof local = options => local({ ...options, automatic: { selected: () => true, withheld: () => {} } });

describe.each([['link', link], ['local', local], ['automatic', automatic]] as const)('%s session list', (_, create) => {
  async function watching(presences: ReturnType<typeof presence>[] = []) {
    const box = createRemoteAgentSandbox();
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const read = vi.fn<() => Promise<RemoteNativeInventory>>().mockResolvedValueOnce(good).mockResolvedValue(miss);
    const watch = create({ ...box, readPresences: () => presences, readNativeInventory: read });
    onTestFinished(() => { watch.stopWatch(); box.dispose(); });
    const emit = vi.fn();
    const unavailable = vi.fn();
    watch.onUnavailable(unavailable);
    function grant() {
      const result = setShareOptIn({ ...box, sid, hostGeneration: 'g1', incarnation: 'i1',
        liveChat: true, historyConsent: HISTORY_CONSENT });
      if (!result.ok) throw new Error(result.message);
      return result.entry.shareRevision;
    }
    const revision = grant();
    watch.startWatch(emit);
    await advance(0);
    const row = () => watch.getProjection()?.rows.find(item => item.sessionId === sid);
    expect(row()).toMatchObject({ operable: true, shareRevision: revision });
    return { box, watch, emit, unavailable, read, row, revision, grant };
  }

  async function controlling(leaseMs = 60_000) {
    const { box, watch, read, revision, grant } = await watching();
    read.mockResolvedValueOnce(good);
    return { box, watch, read, grant, ...await holdControl(box, watch, native, revision, leaseMs) };
  }

  it('keeps the same epoch through a 20 s loss, awaiting a complete list and sync before input', async () => {
    const { drop, held, open, watch, read, bridge, frame, key, port, sendControl } = await controlling();
    drop();
    bridge.onRecord!(2, key);
    await advance(20_000);
    expect(held()).toBe(1);
    const dispatch = vi.fn();
    expect(watch.withShareAllowed(sid, dispatch, frame)).toMatchObject({ allowed: false, reason: 'catalogue-stale' });
    expect(dispatch).not.toHaveBeenCalled();
    watch.startWatch(vi.fn());
    await advance(250); // incomplete first poll
    expect(held()).toBe(1);
    await open();
    expect(sendControl).toHaveBeenLastCalledWith(expect.objectContaining({ t: 'err', code: 'catalogue-stale' }));
    read.mockResolvedValue(good);
    await advance(1750);
    await open();
    bridge.onRecord!(2, key);
    await advance(0);
    expect(port.write).not.toHaveBeenCalled();
    bridge.onRecord!(2, { ...frame, t: 'term.in.sync', epoch: 1, lastAckedInSeq: 0 });
    await advance(0);
    expect(sendControl).toHaveBeenLastCalledWith(expect.objectContaining({ t: 'term.in.synced', epoch: 1 }));
    bridge.onRecord!(2, key);
    await advance(10_000);
    expect(port.write).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ epoch: 1 }), 'a');
    expect(held()).toBe(1);
  });

  it('refuses a key withdrawn during its log flush instead of typing it', async () => {
    const { box, bridge, port, key, sendControl } = await controlling();
    disk.hook = () => {
      disk.hook = null;
      const path = resolveShareAllowlistFilePath(box);
      const data = JSON.parse(readFileSync(path, 'utf8')) as { entries: unknown[] };
      const tmp = `${path}.withdraw.tmp`;
      writeFileSync(tmp, JSON.stringify({ ...data, entries: [] }));
      renameSync(tmp, path);
    };
    bridge.onRecord!(2, key);
    await advance(0);
    await advance(0);
    expect(port.write).not.toHaveBeenCalled();
    expect(sendControl).toHaveBeenCalledWith(expect.objectContaining({
      t: 'term.in.ack', result: 'refused', reason: 'excluded'
    }));
  });

  it.each([
    ['grace', 30_000], ['lease', 6000], ['stale', 10_000], ['stale on return', 10_000],
    ['withdrawal', 500], ['revision', 500], ['exit', 500], ['exit on return', 500],
    ['incarnation', 500], ['kill', 500], ['stop', 500], ['expiry', 500],
  ] as const)(
    'ends control at the first applicable limit (%s)', async (cause, limit) => {
      const { drop, held, box, bridge, port, grant, watch, read } = await controlling(cause === 'lease' ? 6000 : 60_000);
      if (cause !== 'stale') drop();
      if (cause === 'stale on return') watch.startWatch(vi.fn());
      const log = inputLogFilePath(box.root, 'test', sid, 'g1', 'i1');
      await advance(limit - 1);
      expect(held()).toBe(1);
      expect(existsSync(log)).toBe(true);
      if (cause === 'withdrawal' || cause === 'revision') expect(clearShareOptIn(sid, box).ok).toBe(true);
      if (cause === 'revision') grant();
      if (cause === 'kill') setRemoteControlKillFlag(box.root);
      if (cause === 'exit on return') {
        read.mockResolvedValueOnce({ complete: true, sessions: [] });
        watch.startWatch(vi.fn());
      }
      if (cause === 'stop' || cause === 'expiry') {
        bridge.onLinkTerminated!({ cause: cause === 'stop' ? 'stopped' : 'hard-expired', at: Date.now() });
      }
      if (cause === 'exit' || cause === 'incarnation') {
        const state = await port.state();
        port.state.mockResolvedValue({ ...state, ...(cause === 'exit' ? { status: 'exited' } : { incarnation: 'i2' }) });
      }
      await advance(1);
      expect(held()).toBe(0);
      if (cause.startsWith('exit') || cause === 'incarnation') expect(existsSync(log)).toBe(false);
    });

  it.each([1, 3])('keeps the open session through %i missed polls without an inoperable delta', async count => {
    const { emit, unavailable, read, row } = await watching();
    read.mockRejectedValueOnce(new Error('timeout'));
    await advance(count * 2_000 + 250);
    expect(row()?.operable).toBe(true);
    read.mockResolvedValue(good);
    await advance(2_000);
    expect(emit).toHaveBeenCalledTimes(1);
    expect(unavailable).not.toHaveBeenCalled();
  });

  it('suspends at ten seconds even with a pending poll, then recovers without a false exit', async () => {
    const { watch, unavailable, read, row, revision } = await watching();
    await advance(9_999);
    expect(row()?.operable).toBe(true);
    let reply!: (value: RemoteNativeInventory) => void;
    read.mockImplementationOnce(() => new Promise(resolve => { reply = resolve; }));
    await advance(1);
    expect(row()).toMatchObject({ operable: false, state: 'unknown' });
    const send = vi.fn();
    const stale = { allowed: false, reason: 'catalogue-stale' };
    expect(watch.withLiveChatAllowed(sid, revision, send)).toEqual(stale);
    expect(watch.withShareAllowed(sid, send, { shareRevision: revision })).toEqual(stale);
    expect(await watch.resolveOpen(sid)).toEqual({ ok: false, sid, reason: 'catalogue-stale' });
    expect(send).not.toHaveBeenCalled();
    expect(unavailable).toHaveBeenCalledExactlyOnceWith({ sid, reason: 'catalogue-stale' });
    reply(good);
    await advance(0);
    expect(row()?.operable).toBe(true);
    expect(watch.withShareAllowed(sid, send, { shareRevision: revision }).allowed).toBe(true);
    expect(send).toHaveBeenCalledOnce();
  });

  it('checks age before the timer runs, even when the very first follow-up poll hangs', async () => {
    const { watch, read, revision } = await watching();
    read.mockImplementation(() => new Promise(() => {}));
    await advance(2_000);
    vi.setSystemTime(Date.now() + 8_000);
    const send = vi.fn();
    expect(watch.withShareAllowed(sid, send)).toEqual({ allowed: false, reason: 'catalogue-stale' });
    expect(watch.withLiveChatAllowed(sid, revision, send)).toEqual({ allowed: false, reason: 'catalogue-stale' });
    expect(send).not.toHaveBeenCalled();
  });

  it('distinguishes expiry, a changed revision, withdrawal and a different incarnation', async () => {
    const { watch, revision, box } = await watching();
    await advance(10_000);
    const send = vi.fn();
    const gate = () => watch.withShareAllowed(sid, send, { shareRevision: revision });
    expect(gate()).toEqual({ allowed: false, reason: 'catalogue-stale' });
    expect(clearShareOptIn(sid, box).ok).toBe(true);
    expect(gate()).toEqual({ allowed: false, reason: 'excluded' });
    for (const [incarnation, reason] of [['i1', 'stale-share-revision'], ['i2', 'stale-incarnation']] as const) {
      expect(setShareOptIn({ ...box, sid, hostGeneration: 'g1', incarnation }).ok).toBe(true);
      expect(gate()).toEqual({ allowed: false, reason });
      expect(watch.withLiveChatAllowed(sid, revision, send)).toEqual({ allowed: false, reason });
    }
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    ['dead manager', { complete: true, sessions: [] }],
    ['explicit exit', { complete: false, sessions: [{ ...native, status: 'exited' }] }],
    ['replacement', { complete: false, sessions: [{ ...native, incarnation: 'i2' }] }],
    ['owner listing only a sibling', { complete: false, sessions: [{ ...native, id: 'sibling' }] }],
  ] as const)('honours %s during missed polls', async (reason, reply) => {
    const { read, row, unavailable, revision } = await watching();
    await advance(2_000);
    expect(row()?.operable).toBe(true);
    read.mockResolvedValueOnce(reply);
    await advance(2_000);
    // After an end, no conversation is left for the automatic start to confirm in a complete list.
    const kept = create === local || (create === automatic && !reply.complete);
    if (kept && reason !== 'replacement') {
      expect(row()).toMatchObject({ operable: false, workStatus: 'done', shareRevision: revision });
    } else expect(row()?.shareRevision).toBeUndefined();
    await advance(2_000);
    expect(unavailable).toHaveBeenCalledExactlyOnceWith({ sid, reason: 'exit', generation: 'g1', incarnation: 'i1' });
    expect(row()?.operable).not.toBe(true);
  });

  it('keeps an unanswered owner only until an ambiguous list arrives', async () => {
    const { read, row, watch, revision } = await watching();
    const other = { ...native, socketPath: '/other' };
    read.mockResolvedValueOnce({ complete: false, sessions: [{ ...other, id: 'sibling' }] });
    await advance(2_000);
    expect(row()?.operable).toBe(true);
    read.mockResolvedValueOnce({ complete: false, sessions: [native, other] });
    await advance(2_000);
    expect(row()?.operable).not.toBe(true);
    expect(watch.withShareAllowed(sid, vi.fn(), { shareRevision: revision }).allowed).toBe(false);
    await advance(2_000);
    expect(row()?.operable).not.toBe(true);
  });

  it('keeps the withdrawal reason after missed polls drop the owner from the private index', async () => {
    const { box, watch, revision } = await watching();
    const send = vi.fn();
    function denied(reason: string) {
      expect(watch.withShareAllowed(sid, send, { shareRevision: revision })).toEqual({ allowed: false, reason });
      expect(watch.withLiveChatAllowed(sid, revision, send)).toEqual({ allowed: false, reason });
    }
    await advance(2_000);
    expect(clearShareOptIn(sid, box).ok).toBe(true);
    denied('excluded');
    await advance(2_000);
    denied('excluded');
    await advance(2_000);
    denied('excluded');
    writeFileSync(resolveShareAllowlistFilePath(box), 'broken');
    denied('share-allowlist-unavailable');
    expect(send).not.toHaveBeenCalled();
  });

  it('loses the old grant on withdrawal and cannot activate a new one on a missed poll', async () => {
    const { box, watch, row, revision, grant, read, unavailable } = await watching();
    await advance(2_000);
    expect(row()?.operable).toBe(true);
    expect(clearShareOptIn(sid, box).ok).toBe(true);
    await advance(2_000);
    expect(unavailable).toHaveBeenCalledExactlyOnceWith({ sid, reason: 'excluded' });
    expect(row()?.operable).not.toBe(true);
    const next = grant();
    await advance(2_000);
    expect(row()?.operable).not.toBe(true);
    expect(row()?.shareRevision).not.toBe(next);
    const send = vi.fn();
    const missing = { allowed: false, reason: 'not-operable' };
    for (const shareRevision of [revision, next]) {
      expect(watch.withLiveChatAllowed(sid, shareRevision, send)).toEqual(missing);
      expect(watch.withShareAllowed(sid, send, { shareRevision })).toEqual(missing);
    }
    expect(send).not.toHaveBeenCalled();
    read.mockResolvedValue(good);
    await advance(2_000);
    expect(row()).toMatchObject({ operable: true, shareRevision: next });
  });

  it('closes on withdrawal even if the partial inventory still contains the session', async () => {
    const { box, read, unavailable } = await watching();
    read.mockResolvedValue({ complete: false, sessions: [native] });
    await advance(2_000);
    expect(clearShareOptIn(sid, box).ok).toBe(true);
    await advance(2_000);
    expect(unavailable).toHaveBeenCalledExactlyOnceWith({ sid, reason: 'excluded' });
  });

  it('does not renew a list with a partial result that still contains the session', async () => {
    const { watch, read, row, revision, unavailable } = await watching();
    read.mockResolvedValue({ complete: false, sessions: [native] });
    await advance(9_999);
    expect(row()?.operable).toBe(true);
    await advance(1);
    expect(row()).toMatchObject({ operable: false, state: 'unknown' });
    expect(unavailable).toHaveBeenCalledExactlyOnceWith({ sid, reason: 'catalogue-stale' });
    expect(watch.withShareAllowed(sid, vi.fn(), { shareRevision: revision })).toEqual({ allowed: false, reason: 'catalogue-stale' });
    read.mockResolvedValue(good);
    await advance(2_000);
    expect(row()?.operable).toBe(true);
  });

  it.each(['sync', 'event'])('honours revocation by %s after losing the owner and its presence', async via => {
    const presences = [presence()];
    const { watch, row, revision } = await watching(presences);
    const instance = row()!.instanceId!;
    expect(instance).toBeTruthy();
    presences.length = 0;
    await advance(4_000);
    expect(row()?.operable).toBe(true);
    if (via === 'sync') watch.applyRevokedInstances([instance]);
    else watch.setInstanceStatus(instance, 'revoked');
    expect(row()?.operable).not.toBe(true);
    expect(watch.withLiveChatAllowed(sid, revision, vi.fn()).allowed).toBe(false);
  });

  it('requires a new complete list after restarting the watch', async () => {
    const { watch, emit, row, revision } = await watching();
    await advance(2_000);
    expect(row()?.operable).toBe(true);
    watch.stopWatch();
    watch.startWatch(emit);
    await advance(0);
    expect(row()?.operable).not.toBe(true);
    expect(watch.withLiveChatAllowed(sid, revision, vi.fn()).allowed).toBe(false);
  });

  it('blocks an exclusion between missed polls before the next projection', async () => {
    const { box, watch, row, revision } = await watching();
    await advance(2_000);
    expect(row()?.operable).toBe(true);
    expect(setSessionExcluded(sid, box).ok).toBe(true);
    const send = vi.fn();
    expect(watch.withShareAllowed(sid, send, { shareRevision: revision }).allowed).toBe(false);
    expect(watch.withLiveChatAllowed(sid, revision, send).allowed).toBe(false);
    expect(send).not.toHaveBeenCalled();
    await advance(2_000);
    expect(row()?.operable).not.toBe(true);
  });

  it.each([-3_000, 8_000])('closes both gates on a clock step of %i ms before timers run', async step => {
    const { watch, revision } = await watching();
    await advance(2_000);
    vi.setSystemTime(Date.now() + step);
    const send = vi.fn();
    expect(watch.withShareAllowed(sid, send, { shareRevision: revision }).allowed).toBe(false);
    expect(watch.withLiveChatAllowed(sid, revision, send).allowed).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });

  it('expires a hung poll despite a presence refresh and stays unknown on silence', async () => {
    const { watch, read, row, revision, unavailable } = await watching([presence()]);
    read.mockImplementation(() => new Promise(() => {}));
    await advance(9_999);
    watch.applyRevokedInstances([]);
    expect(row()?.operable).toBe(true);
    await advance(1);
    expect(row()).toMatchObject({ operable: false, state: 'unknown' });
    await advance(6_000);
    expect(row()).toMatchObject({ operable: false, state: 'unknown' });
    expect(watch.withShareAllowed(sid, vi.fn(), { shareRevision: revision })).toEqual({ allowed: false, reason: 'catalogue-stale' });
    expect(unavailable).toHaveBeenCalledExactlyOnceWith({ sid, reason: 'catalogue-stale' });
  });

  it.each(['sync', 'event'])('blocks a revoked instance immediately via %s while a poll hangs', async via => {
    const presences = [presence()];
    const { watch, read, row, revision } = await watching(presences);
    const instance = row()!.instanceId!;
    read.mockImplementationOnce(() => new Promise(() => {})).mockResolvedValue(good);
    await advance(2_000);
    if (via === 'sync') watch.applyRevokedInstances([instance]);
    else watch.setInstanceStatus(instance, 'revoked');
    expect(row()).toMatchObject({ instanceStatus: 'revoked', operable: false });
    const send = vi.fn();
    expect(watch.withShareAllowed(sid, send, { shareRevision: revision }).allowed).toBe(false);
    expect(watch.withLiveChatAllowed(sid, revision, send).allowed).toBe(false);
    expect(send).not.toHaveBeenCalled();
    expect(await watch.resolveOpen(sid)).toEqual({ ok: false, sid, reason: 'not-operable' });
    presences.length = 0;
    watch.applyRevokedInstances([instance]);
    expect(row()?.operable).not.toBe(true);
  });

  it('refuses a stopped watch without asking the host', async () => {
    const { watch, read } = await watching();
    watch.stopWatch();
    read.mockClear().mockResolvedValue(good);
    expect(await watch.resolveOpen(sid)).toEqual({ ok: false, sid, reason: 'not-operable' });
    expect(read).not.toHaveBeenCalled();
  });

  it('rechecks a pending open if the confirmed instance vanishes and is revoked during a hung poll', async () => {
    const presences = [presence()];
    const { watch, read, row, revision } = await watching(presences);
    const instance = row()!.instanceId!;
    read.mockImplementationOnce(() => new Promise(() => {})).mockResolvedValue(good);
    await advance(2_000);
    const opening = watch.resolveOpen(sid);
    presences.length = 0;
    watch.applyRevokedInstances([]);
    watch.setInstanceStatus(instance, 'revoked');
    expect(await opening).toEqual({ ok: false, sid, reason: 'not-operable' });
    expect(row()?.operable).toBe(false);
    expect(watch.withShareAllowed(sid, vi.fn(), { shareRevision: revision }).allowed).toBe(false);
  });

  it('gives concurrent opens independent reads and deadlines', async () => {
    const { watch, read } = await watching();
    read.mockClear().mockImplementationOnce(() => new Promise(() => {})).mockResolvedValueOnce(good);
    const hung = watch.resolveOpen(sid);
    await advance(1_000);
    expect((await watch.resolveOpen(sid)).ok).toBe(true);
    await advance(500);
    expect(await hung).toEqual({ ok: false, sid, reason: 'not-operable' });
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('opens on the third fresh attempt after a failure and an incomplete reply', async () => {
    const { watch, read } = await watching();
    read.mockClear().mockRejectedValueOnce(new Error('timeout')).mockResolvedValueOnce(miss).mockResolvedValueOnce(good);
    expect(await watch.resolveOpen(sid)).toMatchObject({ ok: true, incarnation: 'i1' });
    expect(read).toHaveBeenCalledTimes(3);
  });

  it('bounds the whole open even if the reader hangs', async () => {
    const { watch, read } = await watching();
    read.mockClear().mockImplementationOnce(() => new Promise(() => {}));
    const done = vi.fn();
    void watch.resolveOpen(sid).then(done);
    await advance(1_500);
    expect(done).toHaveBeenCalledWith({ sid, ok: false, reason: 'not-operable' });
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('rejects a late open across a restart', async () => {
    const { watch, read, emit } = await watching();
    read.mockResolvedValue(good);
    const opening = watch.resolveOpen(sid);
    watch.stopWatch();
    watch.startWatch(emit);
    expect((await opening).ok).toBe(false);
  });

  it('never substitutes the last good list for a fresh open or retries a definitive absence', async () => {
    const { watch, read } = await watching();
    read.mockClear();
    expect((await watch.resolveOpen(sid)).ok).toBe(false);
    expect(read).toHaveBeenCalledTimes(3);
    for (const reply of [{ complete: true, sessions: [] },
      { complete: false, sessions: [{ ...native, id: 'sibling' }] },
      { complete: false, sessions: [{ ...native, generation: 'new' }] }]) {
      read.mockClear().mockResolvedValueOnce(reply).mockResolvedValue(good);
      expect((await watch.resolveOpen(sid)).ok).toBe(false);
      expect(read).toHaveBeenCalledTimes(1);
    }
  });
});

describe('local projector coalesced withdrawal', () => {
  it('does not emit a withdrawn row when the coalesce timer fires', async () => {
    const box = createRemoteAgentSandbox();
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const presences: ReturnType<typeof presence>[] = [];
    const watch = local({ ...box, readPresences: () => presences, readNativeInventory: async () => good });
    onTestFinished(() => { watch.stopWatch(); box.dispose(); });
    const grant = setShareOptIn({ ...box, sid, hostGeneration: 'g1', incarnation: 'i1' });
    if (!grant.ok) throw new Error(grant.message);
    const emit = vi.fn();
    watch.startWatch(emit);
    await advance(0);
    expect(watch.getProjection()?.rows).toContainEqual(expect.objectContaining({ sessionId: sid, operable: true }));
    const emitted = emit.mock.calls.length;
    presences.push(presence());
    await advance(2_000);
    expect(emit.mock.calls.length).toBe(emitted);
    expect(clearShareOptIn(sid, box).ok).toBe(true);
    await advance(250);
    for (const [projection] of emit.mock.calls.slice(emitted)) {
      expect(projection.rows).not.toContainEqual(expect.objectContaining({ sessionId: sid }));
    }
    expect(watch.getProjection()?.rows ?? []).not.toContainEqual(expect.objectContaining({ sessionId: sid }));
  });
});
