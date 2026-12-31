import { expect, it, onTestFinished, vi } from 'vitest';
import { createCatalogueProjector } from '../../src/workstation/local/h2a/runtime/remote-agent/catalogue-watch.js';
import { acquireRunnerLock } from '../../src/workstation/local/h2a/runtime/remote-agent/runner-lock.js';
import { createRemoteUpNativeEffects } from '../../src/workstation/local/h2a/runtime/remote-agent/up-native-effects.js';
import { clearShareOptIn, nativeCatalogueSid, setShareOptIn, withShareGateDecision } from '../../src/workstation/link/index.js';
import { createStaticTrunkContractProvider } from '../../src/workstation/local/h2a/runtime/remote-agent/trunk-contract.js';
import { createRemoteAgentSandbox } from './fixtures/remote-agent-sandbox.js';
import { disableRemoteControlServing } from '../../src/workstation/local/h2a/runtime/remote-agent/serving-state.js';
import { epoch, rollingLink } from './fixtures/rolling-link.js';
import { observer, open, tick } from './fixtures/terminal-observer.js';

const disk = vi.hoisted(() => ({ fsyncs: 0 }));
vi.mock('node:fs', async original => {
  const fs = await original<typeof import('node:fs')>();
  return {
    ...fs,
    fsyncSync(fd: number) {
      disk.fsyncs++;
      return fs.fsyncSync(fd);
    }
  };
});

const credit = { ch: 2, receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 8, sendLimitBytes: 131_072 };

it('checks catalogue age separately from the native identity and the runner deadline', async () => {
  const box = createRemoteAgentSandbox();
  const lock = acquireRunnerLock(box);
  if (!lock.ok) throw new Error(lock.reason);
  const { store, client } = await rollingLink({ runnerIncarnation: lock.handle.owner.token }, 120_000, box);
  const native = { id: 'demo', generation: 'g', incarnation: 'i', socketPath: '/demo', status: 'running' as const };
  const sid = nativeCatalogueSid(native.id);
  const share = setShareOptIn({ ...box, sid, hostGeneration: 'g', incarnation: 'i' });
  if (!share.ok) throw new Error(share.message);
  let now = Date.now();
  const catalogue = createCatalogueProjector({ ...box, readPresences: () => [],
    clock: { now: () => now, setTimeout: () => ({}), clearTimeout() {} },
    readNativeInventory: async () => ({ complete: true, sessions: [native] }) });
  catalogue.startWatch(() => {});
  const effects = createRemoteUpNativeEffects({ ...store, root: box.root, scope: box.root, catalogue });
  onTestFinished(() => { effects.dispose(); catalogue.stopWatch(); client.stop('test'); lock.handle.release(); });
  await tick();
  const request = { sid, generation: 'g', incarnation: 'i', shareRevision: share.entry.shareRevision, operation: 'term.in' as const };
  expect(effects.runnerAuthority(request)).toEqual({ allowed: true });
  now += 10_000;
  expect(effects.runnerAuthority(request)).toEqual({ allowed: false, reason: 'catalogue-stale' });
  expect(effects.runnerAuthority({ ...request, incarnation: 'other' })).toEqual({ allowed: false, reason: 'stale-incarnation' });
  expect(clearShareOptIn(sid, box).ok).toBe(true);
  expect(effects.runnerAuthority(request)).toEqual({ allowed: false, reason: 'excluded' });
});

it.each(['off', 'off/on'])('requires the original share revision under the store lock after %s', async action => {
  const { client, bridge, catalogue, shot } = observer();
  const box = createRemoteAgentSandbox();
  const { send, sent } = await rollingLink({ terminalConsumer: bridge }, 120_000, box);
  const sid = nativeCatalogueSid('demo');
  const grant = { configDir: box.configDir, env: box.env, sid, hostGeneration: 'g', incarnation: 'i' };
  const share = setShareOptIn(grant);
  if (!share.ok) throw new Error(share.message);
  catalogue.withShareAllowed = (_, enqueue, frame) => withShareGateDecision({ ...grant, ...frame }, enqueue);
  let revoked = false;
  client.snapshot.mockImplementation(async () => {
    revoked = clearShareOptIn(sid, grant).ok;
    if (action === 'off/on') revoked &&= setShareOptIn(grant).ok;
    return shot;
  });
  send('term.open', { ch: 2, sid, mode: 'observe', afterSeq: null, receivedSegBytes: 0, shareRevision: share.entry.shareRevision });
  send('credit', credit);
  await tick();
  expect(revoked).toBe(true);
  expect(sent).toEqual(['err']);
  expect(bridge.activeChannelCount()).toBe(0);
});

it.each(['withdrawn', 'expired', 'stopped', 'closed'])('withholds the screen when %s after snapshot', async event => {
  const { bridge, client, shot, withdraw } = observer();
  const { send, sent, advance } = await rollingLink({ terminalConsumer: bridge });
  client.snapshot.mockImplementation(async () => {
    if (event === 'withdrawn') withdraw();
    if (event === 'expired') advance(5801, false);
    if (event === 'stopped') send('bye');
    if (event === 'closed') send('term.close', { ch: 2, sid: 'session' });
    return shot;
  });
  const { ch, sid, mode, afterSeq, receivedSegBytes, shareRevision } = open(2);
  send('term.open', { ch, sid, mode, afterSeq, receivedSegBytes, shareRevision });
  send('credit', credit);
  await tick();
  expect(sent.filter(t => t === 'term.opened' || t === 'term.out')).toEqual([]);
  expect(client.snapshot).toHaveBeenCalledOnce();
  expect(bridge.activeChannelCount()).toBe(0);
});

it.each([
  { kind: 'term.opened', before: [] },
  { kind: 'term.out', before: ['term.opened'] },
  { kind: 'err', before: [] },
  { kind: 'term.close', before: ['term.opened', 'term.out', 'err'] },
  { kind: 'term.exit', before: ['term.opened', 'term.out'] },
])('checks authority after encoding $kind at the actual socket handoff', async ({ kind, before }) => {
  const { bridge, shot, withdraw } = observer();
  if (kind === 'err') withdraw();
  if (kind === 'term.exit') shot.state = { ...shot.state, status: 'exited', exit: { exitCode: 0 } };
  const contract = createStaticTrunkContractProvider();
  let expired = false;
  const { send, sent, advance } = await rollingLink({
    terminalConsumer: bridge, contract: { ...contract, encodeFrame(record) {
      const frame = contract.encodeFrame(record);
      if (record.t === kind) {
        expired = true;
        advance(5801, false);
      }
      return frame;
    } },
  });
  send('term.open', { ch: 2, sid: 'session', mode: 'observe', afterSeq: null, receivedSegBytes: 0, shareRevision: 'rev' });
  send('credit', credit);
  await tick();
  if (kind === 'term.close') bridge.revokeLocal('session');
  expect(expired).toBe(true);
  expect(sent).toEqual(before);
  expect(bridge.activeChannelCount()).toBe(0);
});

it('does not send the old close on a channel reallocated during encoding', async () => {
  const { bridge } = observer();
  const contract = createStaticTrunkContractProvider();
  const address = { ch: 2, sid: 'session', mode: 'observe', afterSeq: null, receivedSegBytes: 0, shareRevision: 'rev' };
  let remapped = false;
  const { send, sent, client } = await rollingLink({
    terminalConsumer: bridge, contract: { ...contract, encodeFrame(record) {
      const frame = contract.encodeFrame(record);
      if (record.t === 'term.close') {
        send('term.close', { ch: 2, sid: 'session' });
        send('term.open', address);
        remapped = true;
      }
      return frame;
    } },
  });
  send('term.open', address);
  await tick();
  bridge.revokeLocal('session');
  await tick();
  expect(remapped).toBe(true);
  expect(sent).toEqual(['term.opened', 'err', 'term.opened']);
  expect(bridge.openChannels('session')).toEqual([2]);
  expect(client.getState()).toBe('ready');
});

it.each(['term.gap', 'term.opened'])('never sends output if the link refuses %s', async kind => {
  const { bridge } = observer();
  const { client, send, sent } = await rollingLink({ terminalConsumer: bridge });
  const control = client.sendControl.bind(client);
  let refused = false;
  client.sendControl = (ch, record) => {
    if (record.t !== kind) return control(ch, record);
    refused = true;
    return false;
  };
  send('term.open', { ch: 2, sid: 'session', mode: 'observe', afterSeq: 7, receivedSegBytes: 16384, shareRevision: 'rev' });
  send('credit', credit);
  await tick();
  expect(refused).toBe(true);
  expect(sent.filter(t => t.startsWith('term.'))).toEqual(kind === 'term.opened' ? ['term.gap'] : []);
  expect(bridge.activeChannelCount()).toBe(0);
});

it('sends the withdrawal notice without a disk flush', async () => {
  const { bridge, catalogue } = observer();
  const box = createRemoteAgentSandbox();
  const { send, sent } = await rollingLink({ terminalConsumer: bridge }, 120_000, box);
  const sid = nativeCatalogueSid('demo');
  const grant = { configDir: box.configDir, env: box.env, sid, hostGeneration: 'g', incarnation: 'i' };
  const share = setShareOptIn(grant);
  if (!share.ok) throw new Error(share.message);
  catalogue.withShareAllowed = (_, enqueue, frame) => withShareGateDecision({ ...grant, ...frame }, enqueue);
  send('term.open', { ch: 2, sid, mode: 'observe', afterSeq: null, receivedSegBytes: 0, shareRevision: share.entry.shareRevision });
  send('credit', credit);
  for (let i = 0; i < 50 && !sent.includes('term.opened'); i++) await tick();
  expect(sent).toContain('term.opened');
  expect(clearShareOptIn(sid, grant).ok).toBe(true);
  disk.fsyncs = 0;
  for (let i = 0; i < 200 && !sent.includes('term.close'); i++) await new Promise(r => setTimeout(r, 10));
  const afterOpened = sent.slice(sent.indexOf('term.opened') + 1);
  expect(afterOpened.indexOf('err')).toBeGreaterThanOrEqual(0);
  expect(afterOpened.indexOf('term.close')).toBeGreaterThan(afterOpened.indexOf('err'));
  expect(disk.fsyncs).toBe(0);
  expect(bridge.activeChannelCount()).toBe(0);
});

it('closes withdrawn channels with their notice on recheck', async () => {
  const { bridge, page, withdraw } = observer();
  const { heard, types } = await page(2);
  withdraw();
  bridge.closeWithdrawnChannels();
  expect(types().slice(-2)).toEqual(['err', 'term.close']);
  expect(heard.find(r => r.t === 'err')).toMatchObject({ code: 'excluded' });
  expect(bridge.activeChannelCount()).toBe(0);
});

it('rechecks channels before the link cuts itself when serving stops', async () => {
  const { bridge, withdraw } = observer();
  const box = createRemoteAgentSandbox();
  vi.stubGlobal('fetch', () => Promise.reject(new Error('offline')));
  try {
    const { client, send, sent, renew } = await rollingLink({ terminalConsumer: bridge }, 120_000, box);
    send('term.open', { ch: 2, sid: 'session', mode: 'observe', afterSeq: null, receivedSegBytes: 0, shareRevision: 'rev' });
    send('credit', credit);
    for (let i = 0; i < 50 && !sent.includes('term.opened'); i++) await tick();
    expect(sent).toContain('term.opened');
    withdraw();
    disableRemoteControlServing(box.root, epoch);
    // The fixture endpoint is legacy /trunk, so no PairingRenewal retry exists
    // (trunk-client only creates one for /trunk/v1); the site's next
    // authority.renew is the running-link path that rechecks serving
    // (#qualifyClock -> #renewalEnabled -> disabled cut).
    renew(9800);
    await tick();
    expect(sent.slice(-2)).toEqual(['err', 'term.close']);
    expect(client.getState()).toBe('disabled');
  } finally {
    vi.unstubAllGlobals();
  }
});

it('sends the withdrawal notice after an automatic agent loses its permission', async () => {
  const { bridge, withdraw } = observer();
  let selected = true;
  const { client, send, sent, advance, renew } = await rollingLink({
    terminalConsumer: bridge,
    automatic: { selected: () => selected, bootDeadline: 1_000_000 },
    clockSampler: { sample: async () => ({ ok: true, sample: { utcMs: epoch, bootTimeMs: 100_000, utcErrorBoundMs: 10 } }) },
  });
  renew(7800);
  await tick();
  send('term.open', { ch: 2, sid: 'session', mode: 'observe', afterSeq: null, receivedSegBytes: 0, shareRevision: 'rev' });
  send('credit', credit);
  for (let i = 0; i < 50 && !sent.includes('term.opened'); i++) await tick();
  expect(sent).toContain('term.opened');
  withdraw();
  selected = false;
  // The kill watchdog is the next cut: it must close the channel with its
  // notice before tearing the link down, even without permission to serve.
  advance(500);
  expect(sent.slice(-2)).toEqual(['err', 'term.close']);
  expect(client.getState()).toBe('disabled');
});
