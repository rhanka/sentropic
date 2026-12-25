import { expect, it, vi } from 'vitest';
import { activeRemoteUpRunner, drainRemoteUpRunnerForCli, productionUpWiring } from '../../src/workstation/local/h2a/runtime/remote-agent/cli-up-runner.js';
import { readRemoteRunnerRecord } from '../../src/workstation/local/h2a/runtime/remote-agent/runner-control.js';
import { startRemoteRunnerWorker } from '../../src/workstation/local/h2a/runtime/remote-agent/runner-worker.js';
import { runRemoteControlVerb, readRemoteControlKillFlag, setRemoteControlKillFlag } from '../../src/workstation/local/h2a/runtime/remote-agent/service.js';
import { readRemoteControlServingState, disableRemoteControlServing } from '../../src/workstation/local/h2a/runtime/remote-agent/serving-state.js';
import { readShareOptIn, setShareOptIn } from '../../src/workstation/local/h2a/runtime/remote-agent/share-allowlist.js';
import { createEmptyCatalogueSource } from '../../src/workstation/local/h2a/runtime/remote-agent/up-runner.js';
import { nativeCatalogueSid } from '../../src/workstation/local/h2a/runtime/remote-agent/wire-ids.js';
import { automaticStartEnabled } from '../../src/workstation/local/remote-setting.js';
import { epoch, day, pairedBox } from './fixtures/auto-start.js';
import { rollingLink, epoch as siteTime } from './fixtures/rolling-link.js';
import { querySite } from './fixtures/query-site.js';

async function setup() {
  const box = pairedBox();
  await box.enable();
  const sid = nativeCatalogueSid('test');
  expect(setShareOptIn({ ...box, sid, hostGeneration: 'g', incarnation: 'i' }).ok).toBe(true);
  const grant = () => readShareOptIn({ ...box, sid });
  const before = grant();
  const options = await box.prepare();
  let elapsed = 0;
  const timers = new Map<() => void, number>();
  function advance(ms: number) {
    elapsed += ms;
    for (const [fn, time] of [...timers]) if (time <= elapsed && timers.delete(fn)) fn();
  }
  const open = vi.fn(() => { throw new Error('no network'); });
  const clock = {
    now: () => epoch + elapsed, monotonicNow: () => elapsed,
    setTimeout(fn: () => void, ms: number) { timers.set(fn, elapsed + ms); return fn; },
    clearTimeout(fn: unknown) { timers.delete(fn as () => void); },
  };
  vi.stubGlobal('fetch', vi.fn(async () => new Response('offline', { status: 503 })));
  const start = (args = options) => startRemoteRunnerWorker({ ...args, wiring: {
    ...productionUpWiring(args), connector: { open }, clock, readBootMs: () => 20_000 + elapsed,
  } });
  const site = () => querySite({ box, automatic: options.automatic, bootAt: 20_000,
    enrolment: { meshId: box.record.meshId, tenantId: box.record.tenantId,
      enrolmentRef: box.record.enrolmentRef, endpoint: options.env.H2A_REMOTE_ENDPOINT! } });
  return { box, start, grant, before, advance, open, site };
}

it('survives a three-hour outage, drains on update and reuses the single worker slot and original grants', async () => {
  const { box, start, grant, before, advance, open } = await setup();
  const first = await start();
  if (!first.ok) throw new Error(first.reason);
  try {
    expect(open).toHaveBeenCalledOnce();
    expect(await start()).toMatchObject({ ok: false, reason: 'runner-lock-held' });
    const client = activeRemoteUpRunner()!.client!;
    const ended = vi.fn();
    client.watchWorkerLifetime(vi.fn(), ended);
    advance(3 * 3_600_000);
    expect(open.mock.calls.length).toBeGreaterThan(1);
    expect(client.getHardExpiryRemainingMs()).toBe(90 * day - 10 - 3 * 3_600_000);
    expect(ended).not.toHaveBeenCalled();
    expect(grant()).toEqual(before);
    await drainRemoteUpRunnerForCli('SIGTERM');
  } finally { first.cleanup(); }
  expect(readRemoteRunnerRecord(box)).toBeNull();
  expect(readRemoteControlServingState(box.root).serving).toBe(true);
  const second = await start(await box.prepare());
  if (!second.ok) throw new Error(second.reason);
  try {
    expect(second.runnerId).not.toBe(first.runnerId);
    expect(grant()).toEqual(before);
    await drainRemoteUpRunnerForCli('down');
  } finally { second.cleanup(); }
  expect(grant()).toBeUndefined();
  expect(automaticStartEnabled(box.env)).toBe(false);
});

it.each(['kill', 'latch', 'down'])('rechecks %s between selection and publication, before the first network effect', async stop => {
  const { box, start, open } = await setup();
  if (stop === 'kill') setRemoteControlKillFlag(box.root);
  if (stop === 'latch') disableRemoteControlServing(box.root);
  if (stop === 'down') runRemoteControlVerb('down', box);
  const worker = await start();
  if (worker.ok) worker.cleanup();
  expect(worker.ok).toBe(false);
  expect(open).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
  expect(readRemoteRunnerRecord(box)).toBeNull();
  expect(readRemoteControlKillFlag(box.root).kill).toBe(stop === 'kill');
  if (stop === 'latch') expect(readRemoteControlServingState(box.root).serving).toBe(false);
});

it('holds a pending watch while the clock is doubtful, opens on qualification and fences on loss', async () => {
  const startWatch = vi.fn();
  const stopWatch = vi.fn();
  let good = false;
  const link = await rollingLink({
    automatic: { selected: () => true, bootDeadline: 1_000_000 },
    clockSampler: { sample: async () => good
      ? { ok: true, sample: { utcMs: siteTime, bootTimeMs: 100_000, utcErrorBoundMs: 10 } }
      : { ok: false, reason: 'clock-unqualified' } },
    catalogue: { ...createEmptyCatalogueSource(), startWatch, stopWatch },
  });
  try {
    link.send('watch.start', { ch: 1 });
    expect(startWatch).not.toHaveBeenCalled();
    good = true;
    link.renew(7800);
    await Promise.resolve();
    expect(startWatch).toHaveBeenCalledOnce();
    good = false;
    link.renew(9800);
    await Promise.resolve();
    expect(stopWatch).toHaveBeenCalledOnce();
  } finally { link.client.stop(); }
});

it('stays unprivileged through a retryable site stop, then resumes with the original grant', async () => {
  const { box, grant, before, site } = await setup();
  const link = site();
  const ended = vi.fn();
  link.client.watchWorkerLifetime(vi.fn(), ended);
  try {
    for (let i = 0; i < 3; i++) {
      link.sockets[i].receive('err', { code: 'handshake_busy', retryable: true, retryAfterMs: 5000 });
      expect(link.client.getAuthority()).toBeNull();
      expect(link.sockets[i].sent).toEqual([]);
      link.advance(4999);
      expect(link.sockets).toHaveLength(i + 1);
      link.advance(1);
    }
    link.sockets[3].admit();
    expect(link.client.getState()).toBe('ready');
    expect(ended).not.toHaveBeenCalled();
    expect(grant()).toEqual(before);
    expect(automaticStartEnabled(box.env)).toBe(true);
  } finally { link.client.stop(); }
});

it('a permanent site removal disarms even before the worker can drain', async () => {
  const { box, site } = await setup();
  const link = site();
  try {
    link.sockets[0].receive('err', { code: 'enrolment-revoked', retryable: true });
    expect(automaticStartEnabled(box.env)).toBe(false);
    link.advance(day);
    expect(link.sockets).toHaveLength(1);
  } finally { link.client.stop(); }
});
