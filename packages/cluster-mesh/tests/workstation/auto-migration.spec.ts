import { statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import * as claude from '../../src/workstation/conversation/claude-session.js';
import { HISTORY_CONSENT } from '../../src/workstation/conversation/consent.js';
import { saveEnrolmentRecord } from '../../src/workstation/enrolment-client/enrolment-record.js';
import { readRemoteSetting } from '../../src/workstation/local/remote-setting.js';
import * as catalogue from '../../src/workstation/local/h2a/runtime/remote-agent/catalogue-watch.js';
import { publishRunnerAuthority } from '../../src/workstation/local/h2a/runtime/remote-agent/runner-authority-store.js';
import { clearRemoteRunnerRecord, writeRemoteRunnerRecord } from '../../src/workstation/local/h2a/runtime/remote-agent/runner-control.js';
import { acquireRunnerLock } from '../../src/workstation/local/h2a/runtime/remote-agent/runner-lock.js';
import { enableRemoteControlServing } from '../../src/workstation/local/h2a/runtime/remote-agent/serving-state.js';
import { readShareAllowlist, setShareOptIn } from '../../src/workstation/local/h2a/runtime/remote-agent/share-allowlist.js';
import { nativeCatalogueSid } from '../../src/workstation/local/h2a/runtime/remote-agent/wire-ids.js';
import { epoch, pairedBox } from './fixtures/auto-start.js';
import { identity } from './fixtures/rolling-link.js';

// The fixture owns a real slot. Its simulated detached launch is the only
// process description available, including on negative paths.
const launch = vi.hoisted(() => ({ args: '', env: '' }));
vi.mock('node:fs', async original => {
  const fs = await original<typeof import('node:fs')>();
  return { ...fs, default: fs, readFileSync(path: string, ...args: []) {
    if (path === '/etc/machine-id') return 'ab'.repeat(16);
    if (path === `/proc/${process.pid}/cmdline`) return launch.args;
    if (path === `/proc/${process.pid}/environ`) return launch.env;
    if (/^\/proc\/\d+\/(cmdline|environ)$/.test(String(path))) throw new Error('unknown process');
    return fs.readFileSync(path, ...args);
  } };
});

function legacy(version = 1, fault = '') {
  const box = pairedBox();
  const { root, configDir, record } = box;
  const slot = acquireRunnerLock({ ...box, now: () => epoch + 100 });
  if (!slot.ok) throw new Error(slot.reason);
  const release = () => { slot.handle.release(); clearRemoteRunnerRecord(box); };
  onTestFinished(release);
  enableRemoteControlServing(root, epoch + 101);
  expect(writeRemoteRunnerRecord(box, { runnerId: 'old', pid: process.pid, socketPath: 'fixture' })).toBe(true);
  expect(publishRunnerAuthority({ ...box, ...identity, runnerIncarnation: fault === 'wrong runner' ? 'other' : slot.handle.owner.token,
    serverNowMs: epoch, authorityExpiresAtMs: epoch + 60_000 }).state).toBe('valid');
  launch.args = ['node', 'fixture', 'remote', '__runner-worker', '--root', root, '--config-dir', configDir, ''].join('\0');
  launch.env = ['H2A_REMOTE_RUNNER_WORKER=1', 'H2A_REMOTE_ENDPOINT=wss://remote.example.invalid/trunk/v1',
    'H2A_REMOTE_MESH_ID=' + record.meshId, 'H2A_REMOTE_TENANT_ID=' + record.tenantId,
    'H2A_REMOTE_ENROLMENT_REF=' + record.enrolmentRef, ''].join('\0');
  const sessions = ['first', 'second'].map((id, i) => {
    expect(setShareOptIn({ ...box, sid: nativeCatalogueSid(id), hostGeneration: 'g', incarnation: id,
      now: () => fault === 'old share' && i ? epoch : epoch + 102, liveChat: version >= 2,
      ...(version === 3 && { historyConsent: HISTORY_CONSENT }) }).ok).toBe(true);
    return { id, pid: 400 + i, generation: 'g', incarnation: id, status: 'running' as const, socketPath: id };
  });
  vi.spyOn(catalogue, 'defaultListNativeInventoryForRemote').mockResolvedValue({ complete: true, sessions });
  vi.spyOn(claude, 'findClaudeSession').mockImplementation(async pid => {
    const path = join(box.base, pid + '.jsonl');
    writeFileSync(path, '', { mode: 0o600 });
    const { dev, ino } = statSync(path);
    return { pid, sessionId: 'conversation-' + pid, cwd: root, procStart: '123', status: 'idle', transcript: { path, dev, ino } };
  });
  const initial = readShareAllowlist(box);
  if (!initial.ok) throw new Error(initial.reason);
  expect(initial.file.version).toBe(version);
  return { box, release, before: initial.file.entries };
}

it.each([1, 2, 3])('one command binds both v%i grants to the live site, including proof capture', async version => {
  const { box, release, before } = legacy(version);
  await box.enable();
  expect(readRemoteSetting(box.env)?.legacyServing).toMatch(/^[a-f0-9]{64}$/);
  expect(readShareAllowlist(box)).toMatchObject({ file: { version: 4, entries:
    before.map(entry => ({ ...entry, claudeProof: expect.stringMatching(/^[a-f0-9]{64}$/) })) } });
  release();
  expect((await box.prepare()).automatic.selected()).toBe(true);
  enableRemoteControlServing(box.root, epoch + 500);
  await expect(box.prepare()).rejects.toThrow('remote-share-scope-unknown');
});

it('retains later grants when a vacant legacy store was armed before the first share', async () => {
  const box = pairedBox();
  enableRemoteControlServing(box.root, epoch);
  await box.enable();
  expect(setShareOptIn({ ...box, sid: nativeCatalogueSid('first'), hostGeneration: 'g', incarnation: 'i' }).ok).toBe(true);
  expect((await box.prepare()).automatic.selected()).toBe(true);
});

it.each(['old share', 'wrong runner', 'no worker', 'different site', 'other root', 'two records', 'duplicate value'])(
  'never infers the site from a remaining file or caller settings with %s', async fault => {
    const { box, release, before } = legacy(2, fault);
    if (fault === 'no worker') release();
    if (fault === 'different site') launch.env = launch.env.replace('remote.example', 'elsewhere.example');
    if (fault === 'other root') launch.args = launch.args.replace(box.root, '/elsewhere');
    if (fault === 'two records') saveEnrolmentRecord(box.configDir, { ...box.record, clusterId: 'another' });
    if (fault === 'duplicate value') launch.env += 'H2A_REMOTE_TENANT_ID=conflict\0';
    await expect(box.enable()).rejects.toThrow('remote-share-scope-unknown');
    expect(readRemoteSetting(box.env)).toBeNull();
    expect(readShareAllowlist(box)).toEqual({ ok: true, file: { version: 2, entries: before } });
  });
