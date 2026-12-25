import { expect, it, vi } from 'vitest';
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

it('keeps serving latched if an interactive stop crashes just before cancelling the switch', async () => {
  const { box, share, grants, setting, cleanup } = await worker(true);
  try {
    expect(share().ok).toBe(true);
    const before = grants();
    vi.spyOn(settings, 'cancelAutomaticStart').mockImplementationOnce(() => { throw new Error('crash'); });
    await expect(activeRemoteUpRunner()!.drain('SIGINT')).rejects.toThrow('crash');
    expect(readRemoteSetting(box.env)).toEqual(setting);
    expect(grants()).toEqual(before);
    expect(readRemoteControlServingState(box.root)).toMatchObject({ serving: false, requiresFreshUp: true });
    await expect(box.enable()).rejects.toThrow('remote-stopped');
  } finally { cleanup(); }
});

it.each(['revoked', 'kill', 'expired', 'refused'])('disarms on %s before the drain', async cause => {
  const { box, site, ended, cleanup, grants } = await worker();
  try {
    const socket = site.sockets.at(-1)!;
    if (cause === 'refused') socket.receive('err', { code: 'invalid-signature', retryable: false });
    else {
      socket.admit();
      if (cause === 'expired') { socket.receive('enrol.lifecycle', { kind: 'hard-expired' }); site.advance(50); }
      else socket.receive(cause);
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
