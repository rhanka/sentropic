import { createConversationModule } from '../../../src/workstation/conversation/index.js';
import { findClaudeSession } from '../../../src/workstation/conversation/claude-session.js';
import * as profile from '../../../src/workstation/conversation/claude-profile.js';
import { observer, tick } from '../fixtures/terminal-observer.js';
import { isSxWatch } from '../../../src/trunk/sx.js';
import type { ClaudeOrder } from "../../../src/trunk/claude-change.js";
import { createLeaseDeadlineClock } from "../../../src/workstation/local/h2a/runtime/remote-agent/lease-deadline.js";
import { createTerminalInput, type TerminalControlPort } from "../../../src/workstation/local/h2a/runtime/remote-agent/terminal-input.js";
import { captured } from "./fixtures/claude-picker.js";
import { HISTORY_CONSENT } from '../../../src/workstation/conversation/consent.js';
import { mkdirSync, readFileSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { withHandoff } from '../../../src/workstation/conversation/handoff.js';
import { checkStores, ShareUpdateInProgress } from '../../../src/workstation/conversation/read-gate.js';
import * as link from '../../../src/workstation/link/index.js';
import { isConversationAllowed } from '../../../src/workstation/local/h2a/runtime/remote-agent/conversation-consent.js';
import * as local from '../../../src/workstation/local/h2a/runtime/remote-agent/share-allowlist.js';
import { clearSessionExcluded, resolveExclusionsFilePath, resolveExclusionsLockPath, setSessionExcluded } from '../../../src/workstation/local/h2a/runtime/remote-agent/exclusions.js';
import { resolveShareServingStatePath } from '../../../src/workstation/local/h2a/runtime/remote-agent/serving-state.js';
import { createRemoteAgentSandbox } from '../fixtures/remote-agent-sandbox.js';
import { answer, fakeClaude, turnEnd, user } from './fixtures.js';
import { opened } from './poll.js';

vi.mock('node:fs/promises', async load => {
  const fs = await load<typeof import('node:fs/promises')>();
  return { ...fs, open: vi.fn(fs.open) };
});

function shared() {
  const box = createRemoteAgentSandbox();
  onTestFinished(() => box.dispose());
  const { root, configDir, env } = box;
  const sid = link.nativeCatalogueSid('demo');
  const grant = { root, configDir, env, sid, incarnation: 'i', hostGeneration: 'g' };
  const share = local.setShareOptIn({ ...grant, liveChat: true, historyConsent: HISTORY_CONSENT });
  if (!share.ok) throw new Error(share.message);
  const input = { ...grant, shareRevision: share.entry.shareRevision };
  const files = {
    share: link.resolveShareAllowlistFilePath(input), exclusion: resolveExclusionsFilePath(input),
    serving: resolveShareServingStatePath(root), kill: join(root, 'remote-control', 'kill'),
    lock: resolveExclusionsLockPath(input),
  };
  // Hold the exact owner document a terminal publishes across an asynchronous poll.
  function reader(gate = link.withShareGateDecision) {
    let owner = '';
    const result = gate(input, () => { owner = readFileSync(files.lock, 'utf8'); });
    expect(result.allowed).toBe(true);
    writeFileSync(files.lock, owner, { mode: 0o600, flag: 'wx' });
  }
  return { files, input, reader, allowed: () => isConversationAllowed(input) };
}

it.each(['local', 'public'])('delivers the queued text in one poll under the %s terminal lock', async source => {
  const { input, files, allowed, reader } = shared();
  const { stream, channel, sent, claude, closed } = await opened();
  onTestFinished(() => stream.close());
  channel.allowed = allowed;
  channel.handoff = dispatch => withHandoff(dirname(files.share), input.root, async current => {
    if (await allowed() && current()) dispatch(current);
  });
  claude.append(user('next', 'due now'));
  reader(source === 'public' ? link.withShareGateDecision : local.withShareGateDecision);
  await stream.tick();
  expect(JSON.stringify(sent.slice(2))).toContain('due now');
  expect(closed).not.toHaveBeenCalled();
  unlinkSync(files.lock);
  expect(link.clearShareOptIn(input.sid, input).ok).toBe(true);
  claude.append(user('later', 'never sent'));
  await stream.tick();
  expect(closed).toHaveBeenCalledWith('access-refused');
  expect(JSON.stringify(sent)).not.toContain('never sent');
});

it('permits a complete terminal lock cycle between the store read and validation', async () => {
  const { files, input } = shared();
  const result = await checkStores(files, () => link.withShareGateDecision(input, () => {}).allowed);
  expect(result).toBe(true);
});

it.each(['share', 'exclusion'] as const)('retries an atomic, same-size %s replacement during a read', async key => {
  const { files, allowed, reader } = shared();
  writeFileSync(files.exclusion, JSON.stringify({ version: 2, entries: [] }));
  const path = files[key];
  reader();
  await expect(checkStores(files, () => {
    writeFileSync(path + '.new', readFileSync(path));
    renameSync(path + '.new', path);
    return true;
  })).rejects.toBeInstanceOf(ShareUpdateInProgress);
  expect(await allowed()).toBe(true);
});

it.each(['legacy', 'writer', 'unknown', 'truncated', 'marker only', 'wrong pid', 'symlink', 'directory'])(
  'defers for a lock (%s) and resumes under the next verified reader', async kind => {
    const { files, reader, allowed } = shared();
    reader();
    const real = JSON.parse(readFileSync(files.lock, 'utf8'));
    unlinkSync(files.lock);
    if (kind === 'directory') mkdirSync(files.lock);
    else if (kind === 'symlink') symlinkSync(files.share, files.lock);
    else {
      const legacy = { pid: process.pid, startedAt: new Date().toISOString(), hostname: 'local' };
      const owner = kind === 'legacy' ? legacy : kind === 'writer' ? { ...real, protocol: undefined }
        : kind === 'wrong pid' ? { ...real, pid: process.pid + 1 }
        : kind === 'marker only' ? { protocol: real.protocol } : { ...real, protocol: 'unknown' };
      writeFileSync(files.lock, kind === 'truncated' ? '{' : JSON.stringify(owner));
    }
    await expect(allowed()).rejects.toBeInstanceOf(ShareUpdateInProgress);
    renameSync(files.lock, files.lock + '.old');
    reader();
    expect(await allowed()).toBe(true);
  });

it('cannot turn an unrecognized lock into a reader halfway through a check', async () => {
  const { files, reader, allowed } = shared();
  writeFileSync(files.lock, '{}');
  await expect(checkStores(files, () => {
    unlinkSync(files.lock);
    reader();
    return true;
  })).rejects.toBeInstanceOf(ShareUpdateInProgress);
  expect(await allowed()).toBe(true);
});

it('cannot combine the old share with the lifted exclusion or deliver from a cancelled pin', async () => {
  const { files, input, allowed, reader } = shared();
  await withHandoff(dirname(files.share), input.root, async current => {
    reader();
    expect(await allowed()).toBe(true);
    unlinkSync(files.lock);
    expect(setSessionExcluded(input.sid, input).ok).toBe(true);
    expect(await allowed()).toBe(false);
    // Pin the old share descriptor, then lift the exclusion only after withdrawing.
    // This pair would grant access even though the stores never allowed it.
    const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    let resume!: () => void;
    const changed = new Promise<void>(resolve => { resume = resolve; });
    await vi.mocked(open).withImplementation(async (...args) => {
      if (args[0] === files.exclusion) await changed;
      const fd = await fs.open(...args);
      if (args[0] === files.share) {
        expect(link.clearShareOptIn(input.sid, input).ok).toBe(true);
        expect(clearSessionExcluded(input.sid, input).ok).toBe(true);
        resume();
      }
      return fd;
    }, async () => {
      await expect(allowed()).rejects.toBeInstanceOf(ShareUpdateInProgress);
    });
    expect(current()).toBe(false);
    expect(await allowed()).toBe(false);
  });
});

async function stationControl(guard = true) {
  const setup = shared();
  const { root, env, sid, hostGeneration: generation, incarnation, shareRevision } = setup.input;
  const now = Date.now();
  const leaseExpiresAtMs = now + 60_000;
  const deadlineClock = createLeaseDeadlineClock({ bootNow: Date.now, wallNow: Date.now, monoNow: Date.now,
    readyServerTimeMs: now, bootWhenAuthWasSentMs: now, monoWhenAuthWasSentMs: now,
    qualifiedClock: { bootTimeMs: now, utcMs: now, utcErrorBoundMs: 1 } });
  const state = { id: sid, generation, incarnation, latestSeq: 41, status: 'running', controlled: true,
    holderKind: 'remote' as const, controllerEpoch: 1, stopSignal: null, exit: null,
    writeIfSeq: guard ? 1 as const : undefined, lastHumanActivityAt: null };
  const release = vi.fn(async () => ({ ...state, controllerEpoch: 2 }));
  const plain = vi.fn();
  const conditional = vi.fn<NonNullable<TerminalControlPort["writeIfSeq"]>>(async () => 'written' as const);
  const resize = vi.fn();
  const port: TerminalControlPort = {
    state: async () => state, snapshot: async () => ({ ...state, state, frame: { ...captured('after-reply'), seq: 41 } }),
    writeIfSeq: conditional, validateRemoteOperation: async () => true,
    async acquire(id, controllerId) {
      return { granted: true, lease: { id, controllerId, role: 'controller', generation, incarnation, epoch: 1 } };
    },
    release, close: vi.fn(), write: plain, resize, stopIfIncarnation: vi.fn(),
  };
  const input = createTerminalInput({
    root, env, scope: 'test', deadlineClock, connectControlPort: async () => port,
    runnerAuthority: () => ({ allowed: true }),
    withShareAllowed: (_sid, dispatch) => { dispatch(); return { allowed: true }; },
    withLiveChatAllowed: (_sid, _revision, dispatch) => { dispatch(); return { allowed: true }; },
  });
  onTestFinished(() => input.dispose());
  const frames: Record<string, unknown>[] = [];
  input.attachChannel({
    ch: 2, sid, generation, incarnation, shareRevision, nativeId: sid, socketPath: 'synthetic',
    outputBoundary: () => 41, ctx: {
      ch: 2, linkGeneration: 1, authorized: async () => true, sendMeasured: () => 0,
      availableOutput: vi.fn(), trySendOutput: vi.fn(), close: vi.fn(),
      sendControl: record => { frames.push(record); return true; },
    },
  });
  const base = { v: 1, s: 1, ch: 2, sid, generation, incarnation, shareRevision } as const;
  input.onRecord(2, { ...base, t: 'term.ctl', action: 'acquire', leaseExpiresAtMs });
  await new Promise(resolve => setImmediate(resolve));
  expect(input.heldLeaseCount()).toBe(1);
  const order: ClaudeOrder = {
    v: 1, t: 'x-sx-claude', s: 2, ch: 2, sid, kind: 'order',
    orderId: '1:00000000-0000-4000-8000-000000000001', epoch: 1,
    capRevision: 1, grantExpiresAtMs: leaseExpiresAtMs, action: { inspect: true },
  };
  return { input, base, order, frames, release, resize, conditional, plain, port, state };
}

it('reserves the native lease before waiting and excludes competing effects until verified unwind', async () => {
  const { input, base, order, frames, release, resize, conditional, plain } = await stationControl();
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const walk: Parameters<typeof input.beginChange>[4] = vi.fn(async (port, valid) => {
    expect(await port.writeIfSeq(41, '\x1b[A')).toBe('written');
    entered.resolve();
    await finish.promise;
    expect(valid(false)).toBe('stale');
    expect(valid(true)).toBeNull();
    expect(await port.writeIfSeq(41, '\x1b')).toBe('written');
    return { orderId: order.orderId, disposition: 'refused', reason: 'stale' };
  });
  const first = input.beginChange(2, order, 'binding', () => true, walk);
  await Promise.race([entered.promise, first.then(receipt => { throw new Error(JSON.stringify(receipt)); })]);
  expect(input.changeBusy(order.sid)).toBe(true);
  expect(await input.beginChange(2, order, 'binding', () => true, walk)).toBeNull();
  expect(await input.beginChange(2, { ...order, orderId: '1:00000000-0000-4000-8000-000000000002' },
    'binding', () => true, walk)).toMatchObject({ disposition: 'refused', reason: 'busy' });
  input.onRecord(2, { ...base, t: 'term.in', epoch: 1, inSeq: 1, ackThrough: 0, dataB64: 'YQ==', origin: 'user' });
  input.onRecord(2, { ...base, t: 'term.resize', cols: 100, rows: 30 });
  input.onRecord(2, { ...base, t: 'term.in.sync', epoch: 1, lastAckedInSeq: 0 });
  expect(frames).toEqual(expect.arrayContaining([
    expect.objectContaining({ t: 'term.in.ack', reason: 'channel-not-ready' }),
    expect.objectContaining({ t: 'err', code: 'change-busy' }),
    expect.objectContaining({ t: 'err', code: 'not-controller' }),
  ]));
  expect(await input.withChatLease(2, { sid: order.sid, epoch: 1, grantExpiresAtMs: order.grantExpiresAtMs,
    operation: 'sx.permission', decision: 'allow-once' }, vi.fn())).toBe(false);
  input.onRecord(2, { ...base, t: 'term.ctl', action: 'release', epoch: 1 });
  expect(release).not.toHaveBeenCalled();
  finish.resolve();
  expect(await first).toMatchObject({ disposition: 'refused' });
  await new Promise(resolve => setImmediate(resolve));
  expect(conditional.mock.calls.map(call => call[2])).toEqual(['\x1b[A', '\x1b']);
  expect(release).toHaveBeenCalledOnce();
  expect(plain).not.toHaveBeenCalled();
  expect(resize).not.toHaveBeenCalled();
});

it('refuses inspect, model and effort before any native write on an old host', async () => {
  const { input, order, conditional, plain } = await stationControl(false);
  const run = vi.fn();
  const id = 'AAAAAAAAAAAAAAAAAAAAAA';
  for (const [index, action] of ([{ inspect: true }, { revision: id, model: id }, { revision: id, level: 'high' }] as const).entries()) {
    const orderId = '1:00000000-0000-4000-8000-00000000000' + (index + 1);
    expect(await input.beginChange(2, { ...order, orderId, action }, 'binding', () => true, run))
      .toEqual({ orderId, disposition: 'refused', reason: 'no-guard' });
  }
  expect(run).not.toHaveBeenCalled();
  expect(conditional).not.toHaveBeenCalled();
  expect(plain).not.toHaveBeenCalled();
});

it('refuses a short grant and binds an exact order to one effect on its lease', async () => {
  const { input, order, conditional } = await stationControl();
  const run: Parameters<typeof input.beginChange>[4] = vi.fn(async port => {
    expect(await port.writeIfSeq(41, '/model')).toBe('written');
    return { orderId: order.orderId, disposition: 'refused', reason: 'stale' };
  });
  expect(await input.beginChange(2, { ...order, grantExpiresAtMs: Date.now() + 14_999 },
    'binding', () => true, run)).toMatchObject({ disposition: 'refused', reason: 'deadline' });
  const receipt = await input.beginChange(2, order, 'binding', () => true, run);
  expect(await input.beginChange(2, order, 'binding', () => true, run)).toEqual(receipt);
  expect(await input.beginChange(2, { ...order, grantExpiresAtMs: Date.now() + 10_000 },
    'binding', () => true, run)).toEqual(receipt);
  expect(await input.beginChange(2, { ...order, action: { revision: 'AAAAAAAAAAAAAAAAAAAAAA', level: 'high' } },
    'binding', () => true, run)).toMatchObject({ disposition: 'refused', reason: 'conflict' });
  expect(run).toHaveBeenCalledOnce();
  expect(conditional).toHaveBeenCalledOnce();
});


it('binds the Claude root through terminal.open and the station query', async () => {
  const fake = fakeClaude([user('u', 'prompt') + answer('a', 'reply') + turnEnd('end')]);
  const lookup = vi.fn(() => findClaudeSession(fake.pid, fake));
  const onClose = vi.fn();
  const conversation = createConversationModule({ env: fake.env, findSession: lookup, onClose, intervalMs: 20 });
  const qualify = vi.spyOn(profile, 'qualify').mockResolvedValue({ stamp: 'fixture', allowed: ['Sonnet 5.6'] });
  onTestFinished(() => qualify.mockRestore());
  const watch = vi.spyOn(conversation, 'watch');
  const { input } = await stationControl();
  const native = observer(input, 0, {
    conversation,
    catalogue: {
      resolveOpen: async sid => ({ ok: true, sid, nativeId: 'demo', socketPath: 'fake',
        generation: 'g', incarnation: 'i', cliHost: 'claude', pid: process.pid, startedAt: 123 }),
      conversationAllowed: async () => true,
      conversationHandoff: () => async send => { send(() => true); },
    },
  });
  native.state.pid = process.pid;
  Object.assign(native.client, { writeIfSeq: vi.fn() });
  Object.assign(native.shot.state, { pid: process.pid, writeIfSeq: 1, lastHumanActivityAt: null });
  const page = await native.page(2, 8, 8);
  await page.result;
  await vi.waitFor(() => expect(page.types()).toContain('term.opened'));
  const sent: Record<string, unknown>[] = [];
  Object.assign(page.ctx, { authorized: async () => true,
    sendMeasured: (record: Record<string, unknown>) => { sent.push(record); return Buffer.byteLength(JSON.stringify(record)); } });
  const query = { v: 1, s: 2, t: 'x-sx-claude', ch: 2, sid: 'session', kind: 'query' } as const;
  native.bridge.onConversationWatch(2, query);
  expect(watch).toHaveBeenCalledWith(expect.objectContaining({ cliHost: 'claude',
    root: { sid: 'session', identity: '["session","g","i","rev"]', pid: process.pid, start: expect.stringMatching(/^\d+$/),
      uid: process.getuid?.() } }), query, undefined);
  const station = watch.mock.calls[0]?.[0].claudeChange;
  expect(station).toBeDefined();
  expect(await station!.observe()).toMatchObject({ latestSeq: 8 });
  native.client.snapshot.mockResolvedValueOnce({ ...native.shot, state: { ...native.shot.state, latestSeq: 9 } });
  expect(await station!.observe()).toBeNull();
  native.client.snapshot.mockRejectedValueOnce(new Error('synthetic snapshot timeout'));
  expect(await station!.observe()).toBeNull();
  native.client.snapshot.mockResolvedValueOnce({ ...native.shot, state: { ...native.shot.state, writeIfSeq: undefined } });
  expect(await station!.observe()).toBe('no-guard');

  const frame = captured('after-reply');
  native.shot.frame = { ...frame, seq: 8 };
  Object.assign(native.shot.state, { cols: frame.cols, rows: frame.rows });
  const attach = {
    v: 1, s: 3, ch: 2, sid: 'session', t: 'x-sx-watch', producer: null, afterCliSeq: 0,
    receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 8, sendLimitBytes: 131072,
  } as const;
  expect(isSxWatch(attach)).toBe(true);
  native.bridge.onConversationWatch(2, attach);
  await vi.waitFor(() => expect(lookup).toHaveBeenCalled());
  await vi.waitFor(() => expect(sent.map(record => [record.t, record.kind]),
    JSON.stringify(onClose.mock.calls)).toContainEqual(['sx.event', 'done']));
  native.bridge.onConversationWatch(2, { ...query, s: 3 });
  await vi.waitFor(() => expect(sent).toContainEqual(expect.objectContaining({
    t: 'x-sx-claude', kind: 'state', value: expect.objectContaining({ availability: 'inspect' }),
  })), { timeout: 1500 });
  expect(qualify).toHaveBeenCalledWith(process.pid, expect.stringMatching(/^\d+$/), expect.any(Object),
    expect.any(Object), undefined);
});

it('uses one snapshot before entering the walk and classifies seq skew as stale', async () => {
  const { input, order, port, state } = await stationControl();
  const snapshot = vi.spyOn(port, 'snapshot');
  const run = vi.fn(async () => ({ orderId: order.orderId, disposition: 'refused', reason: 'stale' } as const));
  await input.beginChange(2, order, 'binding', () => true, run);
  expect.soft(snapshot).toHaveBeenCalledTimes(1);
  snapshot.mockResolvedValue({ ...state, latestSeq: 42, state, frame: { ...captured('after-reply'), seq: 41 } });
  const skewed = { ...order, orderId: '1:00000000-0000-4000-8000-000000000002' };
  expect(await input.beginChange(2, skewed, 'binding', () => true, run)).toMatchObject({ reason: 'stale' });
  expect(run).toHaveBeenCalledOnce();
});

it('closes a timed-out change epoch and drops a late native validation', async () => {
  const { input, order, port, conditional } = await stationControl();
  const entered = Promise.withResolvers<void>();
  const validation = Promise.withResolvers<boolean>();
  port.validateRemoteOperation = async () => { entered.resolve(); return validation.promise; };
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  onTestFinished(() => vi.useRealTimers());
  const work = input.beginChange(2, order, 'binding', () => true, async guarded => {
    await guarded.writeIfSeq(41, '/model');
    return { orderId: order.orderId, disposition: 'refused', reason: 'stale' };
  });
  await entered.promise;
  await vi.advanceTimersByTimeAsync(10_000);
  expect(await work).toMatchObject({ disposition: 'uncertain', reason: 'timeout' });
  expect(input.changeBusy(order.sid)).toBe(false);
  validation.resolve(true);
  await tick();
  expect(port.close).toHaveBeenCalledOnce();
  expect(conditional).not.toHaveBeenCalled();
});
