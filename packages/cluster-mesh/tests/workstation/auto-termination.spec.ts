import { expect, it, vi } from 'vitest';
import * as durable from '../../src/workstation/local/h2a/runtime/identity/durable.js';
import * as shares from '../../src/workstation/local/h2a/runtime/remote-agent/share-allowlist.js';
import { readRemoteControlStatus, remoteControlStatusLine } from '../../src/workstation/local/h2a/runtime/remote-agent/status.js';
import { activeRemoteUpRunner, drainRemoteUpRunnerForCli, productionUpWiring } from '../../src/workstation/local/h2a/runtime/remote-agent/cli-up-runner.js';
import { startRemoteRunnerWorker } from '../../src/workstation/local/h2a/runtime/remote-agent/runner-worker.js';
import { readRemoteControlKillFlag } from '../../src/workstation/local/h2a/runtime/remote-agent/service.js';
import { readRemoteControlServingState } from '../../src/workstation/local/h2a/runtime/remote-agent/serving-state.js';
import { readShareAllowlist, setShareOptIn } from '../../src/workstation/local/h2a/runtime/remote-agent/share-allowlist.js';
import { nativeCatalogueSid } from '../../src/workstation/local/h2a/runtime/remote-agent/wire-ids.js';
import * as settings from '../../src/workstation/local/remote-setting.js';
import { pairedBox } from './fixtures/auto-start.js';
import { querySite } from './fixtures/query-site.js';

const { readRemoteSetting } = settings;

async function worker(interactive = false) {
  const box = pairedBox();
  await box.enable();
  const setting = readRemoteSetting(box.env);
  const prepared = await box.prepare();
  const args = { ...prepared, automatic: interactive ? undefined : prepared.automatic };
  const { env } = args;
  const share = () => setShareOptIn({ ...box, sid: nativeCatalogueSid('chosen'), hostGeneration: 'a', incarnation: 'b' });
  expect(share().ok).toBe(true);
  const grants = () => readShareAllowlist(box);
  const before = grants();
  vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 503 })));
  const site = querySite({ box, bootAt: 20_000, enrolment: { meshId: box.record.meshId,
    tenantId: box.record.tenantId, enrolmentRef: box.record.enrolmentRef, endpoint: env.H2A_REMOTE_ENDPOINT! } });
  site.client.stop();
  const result = await startRemoteRunnerWorker({ ...args, wiring: {
    ...productionUpWiring(args), connector: site.connector, clock: site.clock, readBootMs: site.store.readBootMs,
    qualifiedClockSources: { bootTimeMs: site.store.readBootMs, utcMs: site.clock.now, utcErrorBoundMs: () => 10 },
  } });
  if (!result.ok) throw new Error(result.reason);
  const ended = vi.fn();
  const client = activeRemoteUpRunner()!.client!;
  client.watchWorkerLifetime(vi.fn(), ended);
  return { box, args, site, client, setting, before, grants, share, ended, cleanup: result.cleanup };
}

it.each(['bye', 'superseded', 'H2A_REMOTE_OFF'])('retains the supervised choice through %s and the actual drain', async cause => {
  const { box, args, site, client, setting, before, grants, ended, cleanup } = await worker();
  try {
    const socket = site.sockets.at(-1)!;
    socket.admit();
    expect(client.getState()).toBe('ready');
    if (cause === 'H2A_REMOTE_OFF') {
      box.env.H2A_REMOTE_OFF = '1';
      Object.assign(args.env, { H2A_REMOTE_OFF: '1' });
      site.advance(500);
    } else socket.receive(cause);
    const end = cause === 'bye' ? 'stopped' : cause === 'superseded' ? cause : 'disabled';
    expect(ended).toHaveBeenCalledExactlyOnceWith(end);
    expect(client.getAuthority()).toBeNull();
    expect(readRemoteSetting(box.env)).toEqual(setting);
    await drainRemoteUpRunnerForCli(end);
    expect(readRemoteControlServingState(box.root).serving).toBe(true);
    expect(readRemoteControlKillFlag(box.root).kill).toBe(false);
    expect(grants()).toEqual(before);
    delete box.env.H2A_REMOTE_OFF;
    expect((await box.prepare()).automatic.selected()).toBe(true);
  } finally { cleanup(); }
});

it.each(['SIGINT', 'SIGTERM', 'disconnect', 'stopped'])('an interactive up withdraws grants on %s', async reason => {
  const { box, grants, share, cleanup } = await worker(true);
  try {
    expect(grants()).toMatchObject({ file: { entries: [] } });
    expect(share().ok).toBe(true);
    await drainRemoteUpRunnerForCli(reason);
    expect(grants()).toMatchObject({ file: { entries: [] } });
    expect(readRemoteControlServingState(box.root).serving).toBe(reason === 'stopped');
    if (reason === 'stopped') expect((await box.prepare()).automatic.selected()).toBe(true);
    else expect(readRemoteSetting(box.env)).toBeNull();
  } finally { cleanup(); }
});

it.each(['latch', 'shares', 'all'])('reports an unconfirmed interactive stop on write failure: %s', async fault => {
  const { box, share, grants, setting, client, cleanup } = await worker(true);
  try {
    expect(share().ok).toBe(true);
    const before = grants();
    const write = durable.replaceDurably;
    if (fault !== 'shares') vi.spyOn(durable, 'replaceDurably').mockImplementation((...args) => {
      if (args[1].endsWith('/serving.json')) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
      write(...args);
    });
    if (fault === 'all') vi.spyOn(settings, 'cancelAutomaticStart').mockReturnValue(false);
    if (fault !== 'latch') vi.spyOn(shares, 'revokeAllShareOptIns').mockReturnValue({
      ok: false, reason: 'share-allowlist-unavailable', message: 'disk full',
    });
    await expect(drainRemoteUpRunnerForCli('SIGINT')).rejects.toThrow('stop-unconfirmed');
    expect(client.getState()).toBe('stopped');
    expect(remoteControlStatusLine(readRemoteControlStatus(box))).toContain('stop-unconfirmed');
    expect(readRemoteControlServingState(box.root).serving).toBe(fault !== 'shares');
    expect(readRemoteSetting(box.env)).toEqual(fault === 'all' ? setting : null);
    expect(grants()).toMatchObject(fault === 'latch' ? { file: { entries: [] } } : before);
    if (fault === 'all') expect((await box.prepare()).automatic.selected()).toBe(true);
    else await expect(box.prepare()).rejects.toThrow('remote-disabled');
  } finally { cleanup(); }
});

it('keeps serving latched if an interactive stop crashes just before cancelling the switch', async () => {
  const { box, share, grants, setting, cleanup } = await worker(true);
  try {
    expect(share().ok).toBe(true);
    const before = grants();
    let atCancel;
    vi.spyOn(settings, 'cancelAutomaticStart').mockImplementationOnce(() => {
      atCancel = { serving: readRemoteControlServingState(box.root).serving, grants: grants() };
      throw new Error('crash');
    });
    await expect(drainRemoteUpRunnerForCli('SIGINT')).rejects.toThrow('stop-unconfirmed');
    expect(atCancel).toEqual({ serving: false, grants: before });
    expect(readRemoteSetting(box.env)).toEqual(setting);
    expect(grants()).toMatchObject({ file: { entries: [] } });
    expect(readRemoteControlServingState(box.root)).toMatchObject({ serving: false, requiresFreshUp: true });
    await expect(box.enable()).rejects.toThrow('remote-stopped');
  } finally { cleanup(); }
});

it.each(['notice', 'notice then kill', 'handshake', 'deadline'])('the end of the site only pauses an automatic worker (%s)', async cause => {
  const { box, site, client, setting, before, grants, ended, cleanup } = await worker();
  try {
    const first = site.sockets.at(-1)!;
    if (cause === 'handshake') first.receive('err', { code: 'v1-timebox-expired', retryable: false });
    else {
      first.admit(true, cause === 'deadline' ? 3_000 : 120_000);
      if (cause === 'deadline') site.advance(3_000);
      else first.receive('enrol.lifecycle', { kind: 'hard-expired' });
      expect(client.getAuthority()).toBeNull();
      if (cause === 'notice then kill') {
        first.receive('kill');
        expect(ended).toHaveBeenCalledExactlyOnceWith('killed');
        return expect(readRemoteSetting(box.env)).toBeNull();
      }
      site.advance(50);
    }
    expect(client.getState()).toBe('disconnected');
    if (cause !== 'deadline') expect(client.readLinkStatus()?.reason).toBe('v1-timebox-expired');
    // The site answers again later, with another end.
    for (let i = 0; i < 60 && site.sockets.at(-1) === first; i++) site.advance(1_000);
    expect(site.sockets.at(-1)).not.toBe(first);
    site.sockets.at(-1)!.admit(true, 3_600_000);
    expect(client.getState()).toBe('ready');
    expect(ended).not.toHaveBeenCalled();
    expect(readRemoteSetting(box.env)).toEqual(setting);
    expect(grants()).toEqual(before);
  } finally { cleanup(); }
});

it.each(['revoked', 'kill', 'refused'])('disarms on %s before the drain', async cause => {
  const { box, site, ended, cleanup, grants } = await worker();
  try {
    const socket = site.sockets.at(-1)!;
    if (cause === 'refused') socket.receive('err', { code: 'invalid-signature', retryable: false });
    else {
      socket.admit();
      socket.receive(cause);
    }
    expect(ended).toHaveBeenCalledOnce();
    expect(readRemoteSetting(box.env)).toBeNull();
    await drainRemoteUpRunnerForCli(ended.mock.calls[0][0]);
    expect(grants()).toMatchObject({ file: { entries: [] } });
  } finally { cleanup(); }
});

it('pauses before admission and then starts again with the same activation', async () => {
  const box = pairedBox();
  await box.enable();
  const armed = readRemoteSetting(box.env);
  box.env.H2A_REMOTE_OFF = '1';
  await expect(box.prepare()).rejects.toThrow('remote-disabled');
  expect(readRemoteSetting(box.env)).toEqual(armed);
  delete box.env.H2A_REMOTE_OFF;
  expect((await box.prepare()).automatic.selected()).toBe(true);
});
