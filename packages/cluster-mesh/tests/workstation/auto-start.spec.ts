import { chmodSync, existsSync, readFileSync, renameSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import * as durable from '../../src/workstation/local/h2a/runtime/identity/durable.js';
import { dirname, join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { saveEnrolmentRecord } from '../../src/workstation/enrolment-client/enrolment-record.js';
import { REMOTE_PAUSED } from '../../src/workstation/local/remote-module.js';
import { readRemoteSetting } from '../../src/workstation/local/remote-setting.js';
import { enableRemoteAutoStart, prepareAutomaticStart } from '../../src/workstation/local/h2a/runtime/remote-agent/auto-start.js';
import { disableRemoteControlServing, enableRemoteControlServing, readRemoteControlServingState }
  from '../../src/workstation/local/h2a/runtime/remote-agent/serving-state.js';
import { acquireRunnerLock } from '../../src/workstation/local/h2a/runtime/remote-agent/runner-lock.js';
import { runRemoteControlVerb, setRemoteControlKillFlag } from '../../src/workstation/local/h2a/runtime/remote-agent/service.js';
import { readLinkStatusFile, writeLinkStatusFile } from '../../src/workstation/local/h2a/runtime/remote-agent/trunk-client.js';
import { resolveShareAllowlistFilePath, setShareOptIn } from '../../src/workstation/local/h2a/runtime/remote-agent/share-allowlist.js';
import { nativeCatalogueSid } from '../../src/workstation/local/h2a/runtime/remote-agent/wire-ids.js';
import { readRemoteControlStatus, remoteControlStatusLine } from '../../src/workstation/local/h2a/runtime/remote-agent/status.js';
import { day, epoch, pairedBox, sample } from './fixtures/auto-start.js';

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
    H2A_REMOTE_ENDPOINT: 'wss://remote.example.invalid/trunk/v1', H2A_REMOTE_ENROLMENT_REF: box.record.enrolmentRef });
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
  await expect(box.enable()).rejects.toThrow('remote-stopped');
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
  writeFileSync(resolveShareAllowlistFilePath(box), '{"version":5,"entries":[]}');
  const line = remoteControlStatusLine(readRemoteControlStatus(box));
  expect(line).toContain('Cannot read the share list. Sharing is blocked.');
  expect(line).not.toContain('shares=0');
});
