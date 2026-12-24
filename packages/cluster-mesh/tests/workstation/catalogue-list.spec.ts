import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { clearShareOptIn, nativeCatalogueSid, setSessionExcluded, setShareOptIn } from '../../src/workstation/link/index.js';
import { createCatalogueProjector as link, type RemoteNativeInventory } from '../../src/workstation/link/catalogue-watch.js';
import { createCatalogueProjector as local } from '../../src/workstation/local/h2a/runtime/remote-agent/catalogue-watch.js';
import { createRemoteAgentSandbox } from './fixtures/remote-agent-sandbox.js';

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

afterEach(() => { vi.useRealTimers(); });

describe.each([['link', link], ['local', local]] as const)('%s session list', (_, create) => {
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
        liveChat: true, historyConsent: 'unmasked-history-v1' });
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
    expect(watch.withLiveChatAllowed(sid, revision, vi.fn()).allowed).toBe(false);
    expect(unavailable).not.toHaveBeenCalled();
    reply(good);
    await advance(0);
    expect(row()?.operable).toBe(true);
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
    if (create === local && reason !== 'replacement') {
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

  it('loses the old grant on withdrawal and cannot activate a new one on a missed poll', async () => {
    const { box, watch, row, revision, grant, read } = await watching();
    await advance(2_000);
    expect(row()?.operable).toBe(true);
    expect(clearShareOptIn(sid, box).ok).toBe(true);
    await advance(2_000);
    expect(row()?.operable).not.toBe(true);
    const next = grant();
    await advance(2_000);
    expect(row()?.operable).not.toBe(true);
    expect(row()?.shareRevision).not.toBe(next);
    const send = vi.fn();
    for (const shareRevision of [revision, next]) {
      expect(watch.withLiveChatAllowed(sid, shareRevision, send).allowed).toBe(false);
      expect(watch.withShareAllowed(sid, send, { shareRevision }).allowed).toBe(false);
    }
    expect(send).not.toHaveBeenCalled();
    read.mockResolvedValue(good);
    await advance(2_000);
    expect(row()).toMatchObject({ operable: true, shareRevision: next });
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
    expect(watch.withShareAllowed(sid, vi.fn(), { shareRevision: revision }).allowed).toBe(false);
    expect(unavailable).not.toHaveBeenCalled();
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
