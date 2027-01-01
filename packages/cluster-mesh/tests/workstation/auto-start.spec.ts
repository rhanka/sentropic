import { createHash } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, renameSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import * as durable from '../../src/workstation/local/h2a/runtime/identity/durable.js';
import { dirname, join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { saveEnrolmentRecord } from '../../src/workstation/enrolment-client/enrolment-record.js';
import { REMOTE_PAUSED } from '../../src/workstation/local/remote-module.js';
import { armRemote, readRemoteSetting } from '../../src/workstation/local/remote-setting.js';
import { enableRemoteAutoStart, prepareAutomaticStart } from '../../src/workstation/local/h2a/runtime/remote-agent/auto-start.js';
import { automaticPairing } from '../../src/workstation/local/h2a/runtime/remote-agent/auto-pairing.js';
import { resolveRemoteUpPaths } from '../../src/workstation/local/h2a/runtime/remote-agent/up-runner.js';
import { disableRemoteControlServing, enableRemoteControlServing, readRemoteControlServingState }
  from '../../src/workstation/local/h2a/runtime/remote-agent/serving-state.js';
import { clearRemoteRunnerRecord, writeRemoteRunnerRecord } from '../../src/workstation/local/h2a/runtime/remote-agent/runner-control.js';
import { acquireRunnerLock } from '../../src/workstation/local/h2a/runtime/remote-agent/runner-lock.js';
import { runRemoteControlVerb, setRemoteControlKillFlag } from '../../src/workstation/local/h2a/runtime/remote-agent/service.js';
import { readLinkStatusFile, writeLinkStatusFile } from '../../src/workstation/local/h2a/runtime/remote-agent/trunk-client.js';
import { resolveShareAllowlistFilePath, setShareOptIn } from '../../src/workstation/local/h2a/runtime/remote-agent/share-allowlist.js';
import { nativeCatalogueSid } from '../../src/workstation/local/h2a/runtime/remote-agent/wire-ids.js';
import { readRemoteControlStatus, remoteControlStatusLine } from '../../src/workstation/local/h2a/runtime/remote-agent/status.js';
import { day, epoch, pairedBox, sample, SITE } from './fixtures/auto-start.js';

it('starts the worker from an active enrollment for a site outside the built-in list', async () => {
  const { env, root, configDir, record } = pairedBox();
  const publicOrigin = 'https://remote.enterprise.example.test';
  saveEnrolmentRecord(configDir, { ...record, meshId: 'enterprise', publicOrigin }, null);
  const choice = { root, configDir, clusterId: record.clusterId };
  const { pairing } = automaticPairing(choice, env);
  const armed = armRemote(env, () => ({ ...choice, pairing }));
  const started = await prepareAutomaticStart({ ...env, SENTROPIC_REMOTE_START: armed.id }, sample());
  expect(started).toMatchObject({ env: { H2A_REMOTE_ENDPOINT: 'wss://remote.enterprise.example.test/trunk/v1' } });
  if ('exit' in started) throw new Error(started.reason);
  expect(resolveRemoteUpPaths({ ...started, env: { ...started.env, H2A_REMOTE_ENDPOINT: 'wss://wrong.example.test/trunk/v1' } }))
    .toMatchObject({ ok: false, reason: 'endpoint-not-trusted' });
});

it('starts off and requires both a local terminal and the typed confirmation', async () => {
  const { env, tty, choice, setting } = pairedBox();
  expect(await prepareAutomaticStart(env, sample())).toMatchObject({ exit: REMOTE_PAUSED });
  await expect(enableRemoteAutoStart({ ...choice, confirm: 'up' })).rejects.toThrow('remote-terminal-required');
  tty.mockReturnValue(false);
  await expect(enableRemoteAutoStart(choice)).rejects.toThrow('remote-terminal-required');
  expect(existsSync(setting)).toBe(false);
});

it('pins one ceremony, ignores environment overrides and never copies credentials into the switch', async () => {
  const box = pairedBox();
  saveEnrolmentRecord(box.configDir, { ...box.record, clusterId: 'other', meshId: 'other' });
  Object.assign(box.env, { H2A_REMOTE_MESH_ID: 'wrong', H2A_REMOTE_TENANT_ID: 'wrong',
    H2A_REMOTE_ENDPOINT: 'wss://wrong.invalid', H2A_REMOTE_ENROLMENT_REF: 'wrong', TOKEN: 'secret' });
  expect(await box.enable()).toContain('Waiting');
  const { env: resolved } = await box.prepare();
  expect(resolved).toMatchObject({ H2A_REMOTE_MESH_ID: box.record.meshId, H2A_REMOTE_TENANT_ID: box.record.tenantId,
    H2A_REMOTE_ENDPOINT: SITE.endpoint, H2A_REMOTE_ENROLMENT_REF: box.record.enrolmentRef });
  expect(statSync(box.setting).mode & 0o777).toBe(0o600);
  expect(statSync(dirname(box.setting)).mode & 0o777).toBe(0o700);
  expect(readFileSync(box.setting, 'utf8')).not.toMatch(/secret|PRIVATE|example|enrolmentRef/);
  saveEnrolmentRecord(box.configDir, { ...box.record, enrolmentRef: 'different' });
  expect(await prepareAutomaticStart(box.env, sample())).toMatchObject({ exit: REMOTE_PAUSED });
});

it.each(['key', 'pairing', 'selection', 'directory', 'symlink', 'removed', 'new-end'])(
  'stays closed on unsafe or changed %s', async problem => {
    const box = pairedBox();
    await box.enable();
    const key = join(box.configDir, 'remote/keyring', box.record.fingerprint + '.json');
    if (problem === 'key') chmodSync(key, 0o640);
    if (problem === 'pairing') chmodSync(box.path, 0o644);
    if (problem === 'selection') chmodSync(box.setting, 0o660);
    if (problem === 'directory') chmodSync(dirname(box.setting), 0o755);
    if (problem === 'new-end') saveEnrolmentRecord(box.configDir, { ...box.record, hardExpiresAt: new Date(epoch + 100 * day).toISOString() });
    if (problem === 'symlink') {
      renameSync(box.path, box.path + '.moved');
      symlinkSync(box.path + '.moved', box.path);
    }
    if (problem === 'removed') renameSync(key, key + '.removed');
    expect(await prepareAutomaticStart(box.env, sample())).toMatchObject({ exit: REMOTE_PAUSED });
    if (problem === 'removed') expect(existsSync(key)).toBe(false);
  },
);

it('refuses to confirm an old latch while up has synced but not renamed its replacement', () => {
  const box = pairedBox();
  disableRemoteControlServing(box.root, epoch, 'down');
  let stop: ReturnType<typeof runRemoteControlVerb> | undefined;
  vi.spyOn(durable, 'replaceDurably').mockImplementationOnce((tmp, file, bytes) => {
    writeFileSync(tmp, bytes, { mode: 0o600, flush: true });
    stop = runRemoteControlVerb('down', box);
    renameSync(tmp, file);
    durable.syncDirectory(dirname(file));
  });
  const slot = acquireRunnerLock({ ...box, waitMs: 0 });
  if (!slot.ok) throw new Error(slot.reason);
  try { enableRemoteControlServing(box.root); }
  finally { slot.handle.release(); } // Worker exits before draining. Only now does the CLI read ok.
  expect(readRemoteControlServingState(box.root).serving).toBe(true);
  expect(stop).toMatchObject({ ok: false, reason: 'deny-unconfirmed' });
});

it.each(['kill', 'down', 'latch', 'env'])('a %s concurrent with the clock read wins', async stop => {
  const box = pairedBox();
  await box.enable();
  const clock = sample();
  clock.sample.mockImplementationOnce(async () => {
    if (stop === 'kill') setRemoteControlKillFlag(box.root);
    if (stop === 'down') expect(runRemoteControlVerb('down', box).ok).toBe(true);
    if (stop === 'latch') disableRemoteControlServing(box.root);
    if (stop === 'env') box.env.H2A_REMOTE_OFF = '1';
    return sample().sample();
  });
  expect(await prepareAutomaticStart(box.env, clock)).toMatchObject({ exit: REMOTE_PAUSED });
  expect(await prepareAutomaticStart(box.env, sample())).toMatchObject({ exit: REMOTE_PAUSED });
  if (stop === 'down') expect(readRemoteSetting(box.env)).toBeNull();
  if (stop === 'latch') expect(readRemoteControlServingState(box.root).serving).toBe(false);
  if (stop === 'kill') expect(existsSync(join(box.root, 'remote-control/kill'))).toBe(true);
});

it('waits out an uncertain clock, retries without confirmation and ends at the original hard limit', async () => {
  const box = pairedBox();
  await box.enable();
  const bad = { sample: vi.fn(async () => ({ ok: false as const, reason: 'clock-unqualified' as const })) };
  expect(await prepareAutomaticStart(box.env, bad)).toEqual({ exit: 1, reason: 'clock-unqualified' });
  expect(bad.sample).toHaveBeenCalledWith({ fresh: true });
  const end = epoch + 90 * day;
  expect(await prepareAutomaticStart(box.env, sample(end))).toMatchObject({ exit: 1 });
  expect((await box.prepare()).automatic.bootDeadline).toBe(20_000 + 90 * day - 10);
  expect(await prepareAutomaticStart(box.env, sample(end + 11))).toMatchObject({ exit: REMOTE_PAUSED });
  expect(readRemoteSetting(box.env)).toBeNull();
  expect(readLinkStatusFile(box.root)?.reason).toBe('enrolment-hard-expired');
});

it.each(['legacy', 'other site'])('cannot migrate %s shares to an unproven site', async binding => {
  const box = pairedBox();
  enableRemoteControlServing(box.root, epoch, binding === 'legacy' ? undefined : 'a'.repeat(64));
  expect(setShareOptIn({ ...box, sid: nativeCatalogueSid('previous'), hostGeneration: 'g', incarnation: 'a' }).ok).toBe(true);
  await expect(box.enable()).rejects.toThrow('remote-share-scope-unknown');
  expect(readRemoteSetting(box.env)).toBeNull();
  expect(readRemoteControlStatus(box).shares).toHaveLength(1);
});

it('a down in another XDG state directory is final even with a still-present switch', async () => {
  const box = pairedBox();
  await box.enable();
  const env = { ...box.env, XDG_STATE_HOME: join(box.base, 'separate') };
  expect(runRemoteControlVerb('down', { ...box, env }).ok).toBe(true);
  expect(readRemoteSetting(box.env)).not.toBeNull();
  expect(readRemoteControlStatus(box)).toMatchObject({ enforcement: 'committed', serving: { serving: false, reason: 'down' } });
  expect(await prepareAutomaticStart(box.env, sample())).toMatchObject({ exit: REMOTE_PAUSED });
});

it.each(['down', 'down then kill', 'down with the environment off', 'unconfirmed stop', 'kill'])(
  'the typed command opens Remote again only after an ordinary down (%s)', async stop => {
    const box = pairedBox();
    await box.enable();
    expect(setShareOptIn({ ...box, sid: nativeCatalogueSid('ended'), hostGeneration: 'g', incarnation: 'a' }).ok).toBe(true);
    if (stop.startsWith('down')) expect(runRemoteControlVerb('down', box).ok).toBe(true);
    if (stop.endsWith('kill')) setRemoteControlKillFlag(box.root);
    if (stop === 'down with the environment off') box.env.H2A_REMOTE_OFF = '1';
    if (stop === 'unconfirmed stop') disableRemoteControlServing(box.root);
    const before = readRemoteControlServingState(box.root);
    if (stop === 'down') {
      await box.enable();
      expect(readRemoteControlServingState(box.root).serving).toBe(true);
      expect((await box.prepare()).automatic.selected()).toBe(true);
      expect(readRemoteControlStatus(box).shares).toEqual([]);
    } else {
      await expect(box.enable()).rejects.toThrow('remote-stopped');
      expect(readRemoteControlServingState(box.root)).toEqual(before);
      expect(existsSync(join(box.root, 'remote-control/kill'))).toBe(stop.endsWith('kill'));
    }
  });

it('never starts for a site outside the fixed list', async () => {
  const box = pairedBox();
  await box.enable();
  for (const change of [{ publicOrigin: 'https://remote.example.invalid' }, { meshId: 'remote-prod' }]) {
    saveEnrolmentRecord(box.configDir, { ...box.record, ...change });
    expect(await prepareAutomaticStart(box.env, sample())).toEqual({ exit: REMOTE_PAUSED, reason: 'remote-site-unknown' });
  }
});

it('shows a ten-character code once, keeps its digest for 14 days and ends it with the switch', async () => {
  const box = pairedBox();
  const file = join(dirname(box.setting), 'phone-code.json');
  const issue = async () => /Phone permission code: ([A-Z2-9]{10})\. One use/.exec(await box.enable())![1]!;
  const from = Date.now();
  const first = await issue();
  const second = await issue();
  expect(second).not.toBe(first);
  const text = readFileSync(file, 'utf8');
  expect(text).not.toContain(second);
  const saved = JSON.parse(text);
  expect(saved.digest).toBe(createHash('sha256').update(second).digest('hex'));
  expect(Date.parse(saved.expiresAt) - from).toBeGreaterThanOrEqual(14 * day);
  expect(Date.parse(saved.expiresAt) - Date.now()).toBeLessThanOrEqual(14 * day);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(runRemoteControlVerb('down', box).ok).toBe(true);
  expect(existsSync(file)).toBe(false);
});

it('tells the version, the start, the site and the returned shares of the running agent', async () => {
  const box = pairedBox();
  const share = (id: string, now: number) => expect(setShareOptIn({ ...box, sid: nativeCatalogueSid(id), hostGeneration: 'g',
    incarnation: 'a', now: () => now }).ok).toBe(true);
  share('earlier', epoch);
  const slot = acquireRunnerLock({ ...box, now: () => epoch + 1_000 });
  if (!slot.ok) throw new Error(slot.reason);
  try {
    share('later', epoch + 2_000);
    const record = { pid: process.pid, runnerId: 'r', socketPath: '/unused', clientVersion: 'h2a/0.99.0', site: 'preprod.remote.sent-tech.ca' };
    expect(writeRemoteRunnerRecord(box, record)).toBe(true);
    const status = readRemoteControlStatus(box);
    expect(status.shares.filter(item => item.returned).map(item => item.sid)).toEqual([nativeCatalogueSid('earlier')]);
    const line = remoteControlStatusLine(status);
    expect(line).toContain(`agent=h2a/0.99.0 since=${new Date(epoch + 1_000).toISOString()} site=${record.site} returned=1`);
    expect(line).not.toContain(nativeCatalogueSid('earlier'));
    // A site or version that is not plain text never reaches the line.
    expect(writeRemoteRunnerRecord(box, { ...record, site: 'a b\nc' })).toBe(true);
    expect(remoteControlStatusLine(readRemoteControlStatus(box))).toContain('site=unknown');
  } finally { slot.handle.release(); clearRemoteRunnerRecord(box); }
});

it('repeating the switch keeps its identity and reports a withheld grant without identifying it', async () => {
  const box = pairedBox();
  await box.enable();
  const first = readRemoteSetting(box.env);
  const sid = nativeCatalogueSid('original');
  expect(setShareOptIn({ ...box, sid, hostGeneration: 'g', incarnation: 'a', claudeProof: 'b'.repeat(64) }).ok).toBe(true);
  await box.enable();
  expect(readRemoteSetting(box.env)).toEqual(first);
  const status = () => remoteControlStatusLine(readRemoteControlStatus(box));
  writeLinkStatusFile(box.root, { state: 'ready', clockQualified: true, withheldShares: 1 });
  expect(status()).toContain('autostart=on grants=1 not-shared=1');
  expect(status()).toContain('verified native terminal');
  expect(status()).not.toContain(sid);
  writeLinkStatusFile(box.root, { state: 'disconnected' });
  expect(status()).toContain('waiting for verification');
});

it('reports a full disk separately from an unavailable ceremony', async () => {
  const box = pairedBox();
  vi.spyOn(durable, 'replaceDurably').mockImplementationOnce(() => { throw Object.assign(new Error(), { code: 'ENOSPC' }); });
  await expect(box.enable()).rejects.toThrow('remote-storage-full');
  expect(readRemoteSetting(box.env)).toBeNull();
});

it('never reports zero grants from a newer or damaged share file', async () => {
  const box = pairedBox();
  expect(setShareOptIn({ ...box, sid: nativeCatalogueSid('test'), hostGeneration: '1', incarnation: 'a' }).ok).toBe(true);
  writeFileSync(resolveShareAllowlistFilePath(box), '{"version":6,"entries":[]}');
  const line = remoteControlStatusLine(readRemoteControlStatus(box));
  expect(line).toContain('Cannot read the share list. Sharing is blocked.');
  expect(line).not.toContain('shares=0');
});
