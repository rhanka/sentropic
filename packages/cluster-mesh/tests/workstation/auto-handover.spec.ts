import { spawn } from 'node:child_process';
import { createHash, createPublicKey, generateKeyPairSync } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { rawPublicKeyBase64 } from '../../src/node-enrolment/wire.js';
import { loadEnrolmentRecord } from '../../src/workstation/enrolment-client/enrolment-record.js';
import * as store from '../../src/workstation/profile/store.js';
import * as durable from '../../src/workstation/local/h2a/runtime/identity/durable.js';
import { LOCAL_MODULE_READY } from '../../src/workstation/local/module-process.js';
import { readRemoteSetting } from '../../src/workstation/local/remote-setting.js';
import { serveLocal } from '../../src/workstation/local/service.js';
import { makeLockRec, procStartInfo } from '../../src/workstation/local/h2a/runtime/local-files/succession-lock.js';
import { enableRemoteAutoStart } from '../../src/workstation/local/h2a/runtime/remote-agent/auto-start.js';
import { loadNodeKey } from '../../src/workstation/local/h2a/runtime/remote-agent/node-key.js';
import { readRemoteRunnerRecord, writeRemoteRunnerRecord } from '../../src/workstation/local/h2a/runtime/remote-agent/runner-control.js';
import { resolveRunnerLockPath } from '../../src/workstation/local/h2a/runtime/remote-agent/runner-lock.js';
import { enableRemoteControlServing } from '../../src/workstation/local/h2a/runtime/remote-agent/serving-state.js';
import { readShareAllowlist, setShareOptIn } from '../../src/workstation/local/h2a/runtime/remote-agent/share-allowlist.js';
import { pairingScope } from '../../src/workstation/local/h2a/runtime/remote-agent/up-runner.js';
import { nativeCatalogueSid } from '../../src/workstation/local/h2a/runtime/remote-agent/wire-ids.js';
import { day, epoch, pairedBox, SITE } from './fixtures/auto-start.js';

vi.mock('node:fs', async original => {
  const fs = await original<typeof import('node:fs')>();
  return { ...fs, default: fs, statfsSync: (path: string) => path === '/dev/shm' ? fs.statfsSync(path) : { type: 0xef53 },
    readFileSync: (path: string, ...rest: []) => path === '/etc/machine-id' ? 'ab'.repeat(16) : fs.readFileSync(path, ...rest) };
});

/** A real process started as `up` starts its worker, holding the slot of a pairing that has no saved record. */
function byHand(change: { endpoint?: string; key?: string; renewed?: boolean; holder?: number; age?: number; window?: number; hard?: number } = {}) {
  const box = pairedBox();
  const { root, configDir, env, record } = box;
  rmSync(box.path);
  const runtime = mkdtempSync(join(tmpdir(), 'cm-'));
  onTestFinished(() => rmSync(runtime, { recursive: true, force: true }));
  symlinkSync(process.execPath, join(box.base, 'h2a'));
  Object.assign(env, { PATH: box.base, XDG_RUNTIME_DIR: runtime });
  const script = join(box.base, 'worker.mjs');
  writeFileSync(script, 'setInterval(() => {}, 1000);\n');
  const binding = { meshId: record.meshId, tenantId: record.tenantId, enrolmentRef: record.enrolmentRef,
    endpoint: change.endpoint ?? SITE.endpoint, nodeId: record.nodeId };
  const worker = spawn(process.execPath, [script, 'remote', '__runner-worker', '--root', root, '--config-dir', configDir], {
    detached: true, stdio: 'ignore', env: { H2A_REMOTE_RUNNER_WORKER: '1', H2A_REMOTE_MESH_ID: binding.meshId,
      H2A_REMOTE_TENANT_ID: binding.tenantId, H2A_REMOTE_ENROLMENT_REF: binding.enrolmentRef, H2A_REMOTE_ENDPOINT: binding.endpoint },
  });
  onTestFinished(() => { worker.kill('SIGKILL'); });
  const pid = change.holder ?? worker.pid!;
  const token = 'c'.repeat(32);
  const provenance = { ...makeLockRec(token), pid, start: procStartInfo(pid)!.start };
  const startedAt = new Date(epoch + 100).toISOString();
  writeFileSync(resolveRunnerLockPath(box), JSON.stringify({ pid, hostname: hostname(), startedAt, token, reads: 5, provenance }), { mode: 0o600 });
  expect(writeRemoteRunnerRecord(box, { pid, runnerId: 'by-hand', socketPath: '/unused', provenance })).toBe(true);
  enableRemoteControlServing(root, epoch + 101, pairingScope(binding));
  expect(setShareOptIn({ ...box, sid: nativeCatalogueSid('kept'), hostGeneration: 'g', incarnation: 'i',
    claudeProof: 'b'.repeat(64) }).ok).toBe(true);
  // The ends are compared with the clock of this machine. `age`, `window` and `hard` are days.
  const at = (days: number) => new Date(now + days * day).toISOString();
  const now = Date.now() - (change.age ?? 0) * day;
  const lease = { serverTime: at(0), lastRefreshedAt: at(0), linkAuthExpiresAt: at(2), refreshExpiresAt: at(change.window ?? 14),
    hardExpiresAt: at(change.hard ?? 60), stepUpRequired: false };
  if (change.renewed !== false) {
    const key = loadNodeKey(box);
    if (key.state !== 'present') throw new Error(key.state);
    const signer = rawPublicKeyBase64(createPublicKey(change.key ?? key.privateKeyPem));
    const id = createHash('sha256').update(JSON.stringify([binding.meshId, binding.endpoint, binding.tenantId,
      binding.enrolmentRef, binding.nodeId, signer])).digest('hex');
    const file = join(configDir, 'remote/renewals', id + '.json');
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, JSON.stringify({ family: 'f', due: now + day, clientVersion: 'h2a/0.99.0', lease }), { mode: 0o600 });
  }
  const alive = () => worker.exitCode === null && worker.signalCode === null;
  const records = () => readdirSync(configDir).filter(name => name.startsWith('enrolment-record'));
  const enable = () => enableRemoteAutoStart({ ...box.choice, clusterId: undefined });
  return { box, lease, startedAt, alive, records, enable, grants: () => readShareAllowlist(box) };
}

it('saves the pairing of the running agent, then the service takes its place with the same grants', async () => {
  const { box, lease, startedAt, alive, enable, grants } = byHand();
  const { env, configDir } = box;
  const before = grants();
  const controller = new AbortController();
  const ready = Promise.withResolvers<void>();
  const takenAfter: boolean[] = [];
  const done = serveLocal({ env, uid: process.getuid!(), service: 'remote', stop: controller.signal, onReady: () => ready.resolve(), spawnModule() {
    takenAfter.push(alive());
    const child = Object.assign(new EventEmitter(), { pid: 300, kill() { queueMicrotask(() => child.emit('exit', 0)); } });
    queueMicrotask(() => child.emit('message', LOCAL_MODULE_READY));
    return child;
  } });
  try {
    await Promise.race([ready.promise, done]);
    const message = await enable();
    expect(message).toContain('The pairing is saved as remote-preprod. Remote worker: serving');
    expect(takenAfter).toEqual([false]);
  } finally { controller.abort(); await done; }
  expect(loadEnrolmentRecord(configDir, SITE.meshId)).toEqual({ ...box.record, clusterId: SITE.meshId, clientVersion: 'h2a/0.99.0',
    enrolledAt: startedAt, hardExpiresAt: lease.hardExpiresAt, refreshExpiresAt: lease.refreshExpiresAt });
  expect(grants()).toEqual(before);
  expect(existsSync(resolveRunnerLockPath(box))).toBe(false);
  expect(readRemoteRunnerRecord(box)).toBeNull();
  env.SENTROPIC_REMOTE_START = readRemoteSetting(env)!.id;
  expect((await box.prepare()).automatic.selected()).toBe(true);
});

it('leaves the running agent alone while the service does not answer', async () => {
  const { box, alive, enable, records } = byHand();
  expect(await enable()).toContain('Waiting for the sentropic-remote user service');
  expect(alive()).toBe(true);
  expect(statSync(join(box.configDir, records()[0]!)).mode & 0o777).toBe(0o600);
  // The saved pairing now has a name: a second call without one never chooses for the owner.
  await expect(enable()).rejects.toThrow('remote-pairing-ambiguous');
});

// The settings of the caller name the right pairing each time: they are never read.
it.each([
  ['another process', 'remote-agent-required', () => ({ holder: process.pid })],
  ['another site', 'remote-site-unknown', () => ({ endpoint: 'wss://remote.example.invalid/trunk/v1' })],
  ['another key', 'remote-renewal-missing', () => ({
    key: generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }) as string })],
  ['no renewal', 'remote-renewal-missing', () => ({ renewed: false })],
  ['a renewal whose window is past', 'remote-renewal-invalid', () => ({ age: 20 })],
  ['a renewal whose both ends are past', 'remote-renewal-invalid', () => ({ age: 70 })],
  ['a renewal with a window beyond the limit', 'remote-renewal-invalid', () => ({ window: 15 })],
  ['a renewal with an end beyond the limit', 'remote-renewal-invalid', () => ({ hard: 91 })],
] as const)('saves no pairing from %s', async (_source, reason, change) => {
  const { box, alive, enable, records, grants } = byHand(change());
  Object.assign(box.env, { H2A_REMOTE_MESH_ID: SITE.meshId, H2A_REMOTE_ENDPOINT: SITE.endpoint });
  const before = grants();
  await expect(enable()).rejects.toThrow(`h2a remote autostart: ${reason}`);
  expect(records()).toEqual([]);
  expect(readRemoteSetting(box.env)).toBeNull();
  expect(grants()).toEqual(before);
  expect(alive()).toBe(true);
});

it.each(['pairing', 'code'])('a full disk while writing the %s leaves no saved pairing and the agent running', async step => {
  const { box, alive, enable, records, grants } = byHand();
  const before = grants();
  const full = () => { throw Object.assign(new Error('full'), { code: 'ENOSPC' }); };
  const disk = step === 'pairing' ? vi.spyOn(store, 'writeAtomicSecretFile').mockImplementationOnce(full)
    : vi.spyOn(durable, 'replaceDurably').mockImplementationOnce(full);
  await expect(enable()).rejects.toThrow('remote-storage-full');
  expect(disk).toHaveBeenCalledOnce();
  expect(records()).toEqual([]);
  expect(readRemoteSetting(box.env)).toBeNull();
  expect(grants()).toEqual(before);
  expect(alive()).toBe(true);
  expect(await enable()).toContain('The pairing is saved as remote-preprod.');
});
