/* SPDX-License-Identifier: Apache-2.0 */

import { spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { H2ASession } from '../../src/workstation/local/h2a/session.js';
import { signCanonical } from '../../src/workstation/local/h2a/signature.js';
import { conductorFor, conductorView } from '../../src/workstation/local/h2a/runtime/governance/index.js';
import { conductorViews } from '../../src/workstation/local/h2a/runtime/governance/conductor.js';
import { captureLegacyClaimCutoff } from '../../src/workstation/local/h2a/runtime/governance/operator-seat-grant.js';
import { museProviderStart } from '../../src/workstation/local/h2a/runtime/identity/muse-addresses.js';
import { keeperTerminal } from '../../src/workstation/local/h2a/runtime/identity/keeper-terminal.js';
import { operatorKeyId } from '../../src/workstation/local/h2a/runtime/identity/operator-grant.js';
import { resolveLocalRepoBinding } from '../../src/workstation/local/h2a/runtime/onboarding-core.js';
import * as locks from '../../src/workstation/local/h2a/runtime/local-files/locks.js';
import { localStorePaths, presenceFile } from '../../src/workstation/local/h2a/runtime/local-files/paths.js';
import { H2A_STORE_SCHEMA_FILE } from '../../src/workstation/local/h2a/runtime/local-files/schema.js';
import { createMcpTrace, setActiveMcpTrace } from '../../src/workstation/local/h2a/runtime/mcp/phase-trace.js';
import { fixtureCommit } from './fixtures/conductor-seat-store.js';
import { readSeats, seatBatchReader } from '../../src/workstation/portfolio/seats-worker.js';
import { seatBindings } from '../../src/workstation/portfolio/seats-git.js';

const proc = vi.hoisted(() => ({
  boot: 'a1b2c3d4-1122-3344-5566-778899001122',
  files: new Map<string, string | (() => string)>(),
  wrapper: 31403,
  uids: new Map<number, number>(),
  environments: [] as string[],
  registry: '',
  reads: new Map<string, number>(),
  listings: new Map<string, number>(),
}));

vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  const recordRegistryRead = (path: unknown) => {
    if (proc.registry && typeof path === 'string' && path.startsWith(proc.registry + '/'))
      proc.reads.set(path, (proc.reads.get(path) ?? 0) + 1);
  };
  const read = ((path, ...options) => {
    recordRegistryRead(path);
    if (path === '/etc/machine-id') return 'a1'.repeat(16);
    if (typeof path === 'string' && path.startsWith('/proc/')) {
      const item = proc.files.get(path);
      if (item === undefined) throw Object.assign(new Error('fixture proc entry is absent'), { code: 'ENOENT' });
      const value = typeof item === 'function' ? item() : item;
      if (path.endsWith('/environ')) {
        proc.environments.push(path);
        return Buffer.from(value);
      }
      return value;
    }
    return Reflect.apply(fs.readFileSync, fs, [path, ...options]);
  }) as typeof fs.readFileSync;
  const open: typeof fs.openSync = (path, ...options) => {
    recordRegistryRead(path);
    return fs.openSync(path, ...options);
  };
  const stat = ((path, ...options) => {
    const pid = typeof path === 'string' ? /^\/proc\/(\d+)(?:\/environ)?$/.exec(path) : null;
    if (pid) return { uid: proc.uids.get(Number(pid[1])) ?? process.geteuid?.() };
    return Reflect.apply(fs.statSync, fs, [path, ...options]);
  }) as typeof fs.statSync;
  const readlink = ((path, ...options) => path === '/proc/self/ns/pid' ? 'pid:[10]'
    : Reflect.apply(fs.readlinkSync, fs, [path, ...options])) as typeof fs.readlinkSync;
  const list = ((path, ...options) => {
    if (typeof path === 'string') proc.listings.set(path, (proc.listings.get(path) ?? 0) + 1);
    return Reflect.apply(fs.readdirSync, fs, [path, ...options]);
  }) as typeof fs.readdirSync;
  const overrides = { openSync: open, readFileSync: read, readdirSync: list, readlinkSync: readlink, statSync: stat };
  return { ...fs, ...overrides, default: { ...fs, ...overrides } };
});

vi.mock('node:child_process', async (original) => {
  const cp = await original<typeof import('node:child_process')>();
  return { ...cp, spawnSync: vi.fn(cp.spawnSync) };
});

const now = Date.parse('2026-12-27T12:00:00Z');
const at = new Date(now).toISOString();
const owner = 31400;
const serve = 31401;
const cli = 31402;
const keeper = 31404;
const companion = 31405;
const shell = 31406;
const otherKeeper = 31407;
const socketName = "native-terminal.sock";
const otherSocketName = "native-terminal.lf1.sock";
const wrapper = proc.wrapper;
const terminal = 'h2a-fixture-8f319';
const emptyRevision = createHash('sha256').digest('hex');
let scratch: string;
let socketDir: string;
const servers: Server[] = [];

function frame(pid: number, ppid: number, start: number) {
  return `${pid} (process (fixture)) S ${ppid} ${'0 '.repeat(17)}${start} 0\n`;
}

function cmdline(pid: number, ...args: string[]) {
  proc.files.set(`/proc/${pid}/cmdline`, args.join('\0') + '\0');
}

function wrapperCommand(profile = 'muse') {
  cmdline(wrapper, '/bin/bash', '-lc', 'h2a_run_native_agent "$cli" "$@"', '', profile,
    'fixture display label', 'muse:318ad056-6bb3-435a-ae23-d19f53869cb7');
}

async function openSocket(name: string) {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(join(socketDir, name), resolve);
  });
  servers.push(server);
}

function writeOwner(name: string, pid: number, startTime: number, pidNamespace = '10') {
  const path = join(socketDir, name);
  const { dev, ino } = statSync(path);
  writeFileSync(path + '.owner', JSON.stringify({
    dev, ino, pid, startTime, bootId: proc.boot, pidNamespace,
    machineId: 'a1'.repeat(16), nsNet: '11', bootTimeMs: now - 4000,
  }), { mode: 0o600 });
}

beforeEach(async () => {
  scratch = mkdtempSync(join(tmpdir(), 'cm-conductor-view-'));
  socketDir = join(scratch, 'h2a-nt');
  mkdirSync(socketDir, { mode: 0o700 });
  vi.stubEnv('XDG_RUNTIME_DIR', scratch);
  vi.stubEnv('H2A_NATIVE_SOCKET', undefined);
  await openSocket(socketName);
  writeOwner(socketName, keeper, 100);
  proc.uids.clear();
  proc.environments.length = 0;
  proc.files.clear();
  proc.registry = '';
  proc.reads.clear();
  proc.listings.clear();
  proc.files.set('/proc/sys/kernel/random/boot_id', proc.boot);
  proc.files.set('/proc/self/stat', frame(20, 1, 200));
  proc.files.set('/proc/stat', `btime ${(now - 4000) / 1000}\n`);
  for (const [pid, parent, start] of [
    [owner, serve, 140], [serve, cli, 130], [cli, wrapper, 120],
    [wrapper, keeper, 110], [keeper, 1, 100], [companion, wrapper, 115],
  ]) proc.files.set(`/proc/${pid}/stat`, frame(pid, parent, start));
  cmdline(serve, '/fixture/bin/muse', 'serve');
  cmdline(cli, '/fixture/bin/muse', '--resume', 'fixture');
  wrapperCommand();
  vi.stubEnv('H2A_LOCK_MODE', 'pid');
  proc.files.set(`/proc/${wrapper}/environ`, `LANG=C\0H2A_NATIVE_PTY_SESSION=${terminal}\0`);
  vi.mocked(spawnSync).mockClear();
  vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
    if (signal === 0 && proc.files.has(`/proc/${pid}/stat`)) return true;
    throw Object.assign(new Error('fixture process is absent'), { code: 'ESRCH' });
  });
});

afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => server.close(() => resolve()))));
  vi.unstubAllEnvs();
  vi.useRealTimers();
  vi.restoreAllMocks();
  rmSync(scratch, { recursive: true, force: true });
});

function fixture() {
  const root = join(scratch, 'store');
  const path = join(scratch, 'repo');
  mkdirSync(path);
  fixtureCommit(path);
  const { workspaceId, gitCommonDir } = resolveLocalRepoBinding(path, 'a1'.repeat(16))!;
  vi.mocked(spawnSync).mockClear();
  const workspace = { id: workspaceId, path, host: 'muse', label: 'fixture' };
  const row: H2ASession = {
    instance: 'muse:fixture:111111111111', sessionId: 'fixture-owner', host: 'muse',
    pid: owner, startTime: 140, bootId: proc.boot, workspace, state: 'live',
    startedAt: at, heartbeatAt: at, interests: { scopes: [], negotiations: [] }, subscribedTopics: [],
    providerTransport: 'stdio', providerEvidence: {
      host: 'muse', cwd: path, sessionClass: 'human', origin: [], launchId: 'launch',
      attachmentId: 'attachment', attemptId: 'fixture', agentProcessIdentity: {
        machineId: 'a1'.repeat(16), bootId: proc.boot, pidNamespace: '10', nsNet: '11', pid: owner, startTime: 140,
      },
    },
  };
  const paths = localStorePaths(root);
  mkdirSync(paths.presence, { recursive: true });
  mkdirSync(join(root, 'governance'));
  writeFileSync(join(root, 'governance', 'conductor-claims.jsonl'), JSON.stringify({
    type: 'claim', version: 1, revision: emptyRevision, decisionId: 'fixture-claim',
    at, workspaceId, gitCommonDir, instance: row.instance, sessionId: row.sessionId, providerEvidence: row.providerEvidence,
  }) + '\n');
  const publish = (session: H2ASession) => writeFileSync(presenceFile(paths, session.sessionId), JSON.stringify(session));
  publish(row);
  const addCompanion = () => publish({
    ...row, host: 'agent', instance: 'agent:fixture:222222222222', sessionId: 'fixture-companion',
    pid: companion, startTime: 115,
    launchContext: { cwd: path, command: 'fixture', nativePty: { session: 'h2a-sibling' } },
  });
  return {
    row, paths, publish, addCompanion,
    opts: { root, workspaceId, workspacePath: path, now, bootTimeMs: null },
    elected: { conductor: row.instance, live: true, claimedBy: row.instance },
  };
}

it('projects the proved Muse terminal through serve and CLI while ignoring a sibling companion', () => {
  const { opts, addCompanion, elected } = fixture();
  addCompanion();
  const { workspacePath: _path, ...inferred } = opts;
  expect(conductorView(inferred)).toEqual({ ...elected, terminal });
  expect(proc.environments).toEqual([`/proc/${wrapper}/environ`]);
  expect(process.kill).not.toHaveBeenCalled();
  const gitCalls = vi.mocked(spawnSync).mock.calls.filter(([exe]) => exe === 'git');
  expect(gitCalls.map(([, args]) => (args as string[]).find((arg) => arg === 'rev-parse' || arg === 'log'))).toEqual(['rev-parse', 'log']);
});

it('requires keeper evidence even when a terminal is recorded', () => {
  const { opts, row, publish, elected } = fixture();
  publish({ ...row, launchContext: { cwd: opts.workspacePath, command: 'fixture', nativePty: { session: 'h2a-recorded' } } });
  expect(conductorView(opts)).toEqual({ ...elected, terminal });
  proc.files.delete(`/proc/${wrapper}/environ`);
  expect(conductorView(opts)).toEqual({ ...elected, reason: 'terminal-evidence-unreadable' });
});

it('retains the existing Muse address argv proof', () => {
  proc.files.delete(`/proc/${wrapper}/environ`);
  expect(museProviderStart({
    H2A_NATIVE_PRESENCE_PID: String(cli),
    H2A_NATIVE_PRESENCE_NAME: 'fixture display label',
    H2A_NATIVE_PRESENCE_BINDING: 'muse:318ad056-6bb3-435a-ae23-d19f53869cb7',
  }, owner)).toBe(140);
});

it('accepts a same-boot legacy row born 2.6 seconds before opening', () => {
  const { opts, row, publish, elected } = fixture();
  publish({ ...row, startTime: undefined });
  expect(conductorView(opts)).toEqual({ ...elected, terminal });
});

it('accepts up to one second of rounding and refuses a later unstamped birth', () => {
  const { row } = fixture();
  const legacy = { ...row, startTime: undefined };
  expect(keeperTerminal({ ...legacy, startedAt: new Date(now - 3600).toISOString() })).toEqual({ terminal });
  expect(keeperTerminal({ ...legacy, startedAt: new Date(now - 3601).toISOString() })).toEqual({ reason: 'terminal-row-unverified' });
});

it('resolves a hand-relaunched CLI under bash -l and bash -c', () => {
  const { opts, elected } = fixture();
  proc.files.set(`/proc/${cli}/stat`, frame(cli, shell, 120));
  proc.files.set(`/proc/${shell}/stat`, frame(shell, wrapper, 115));
  cmdline(shell, '/bin/bash', '-l');
  cmdline(wrapper, '/bin/bash', '-c', 'launch without a marker');
  expect(conductorView(opts)).toEqual({ ...elected, terminal });
});

it('scans both keepers and reads only the row’s own child when their names match', async () => {
  const { opts, elected } = fixture();
  await openSocket(otherSocketName);
  writeOwner(otherSocketName, otherKeeper, 95);
  proc.files.set(`/proc/${otherKeeper}/stat`, frame(otherKeeper, 1, 95));
  proc.files.set(`/proc/${companion}/stat`, frame(companion, keeper, 110));
  proc.files.set(`/proc/${wrapper}/stat`, frame(wrapper, otherKeeper, 110));
  const otherEnvironment = `/proc/${companion}/environ`;
  proc.files.set(otherEnvironment, `H2A_NATIVE_PTY_SESSION=${terminal}\0`);
  expect(conductorView(opts)).toEqual({ ...elected, terminal });
  expect(proc.environments).toEqual([`/proc/${wrapper}/environ`]);
  proc.files.set(`/proc/${wrapper}/environ`, 'LANG=C\0');
  expect(conductorView(opts)).toEqual({ ...elected, reason: 'terminal-session-unverified' });
});

it('refuses a stale owner birth stamp', () => {
  const { opts, elected } = fixture();
  writeOwner(socketName, keeper, 99);
  expect(conductorView(opts)).toEqual({ ...elected, reason: 'terminal-keeper-unverified' });
  expect(proc.environments).toEqual([]);
});

it('refuses a keeper in a different PID namespace with the same PID and birth stamp', () => {
  const { opts, elected } = fixture();
  writeOwner(socketName, keeper, 100, '11');
  expect(conductorView(opts)).toEqual({ ...elected, reason: 'terminal-keeper-unverified' });
  expect(proc.environments).toEqual([]);
});

it('refuses a socket replaced at the same path', async () => {
  const { opts, elected } = fixture();
  renameSync(join(socketDir, socketName), join(socketDir, 'previous.sock'));
  await openSocket(socketName);
  expect(conductorView(opts)).toEqual({ ...elected, reason: 'terminal-keeper-unverified' });
  expect(proc.environments).toEqual([]);
});

it('refuses a changed parent even when all births stay the same', () => {
  const { opts, elected } = fixture();
  proc.files.set(`/proc/${wrapper}/environ`, () => {
    proc.files.set(`/proc/${cli}/stat`, frame(cli, companion, 120));
    return `H2A_NATIVE_PTY_SESSION=${terminal}\0`;
  });
  expect(conductorView(opts)).toEqual({ ...elected, reason: 'terminal-ancestry-changed' });
});

it.each([
  ['an absent row boot ID', undefined, proc.boot],
  ['an absent kernel boot ID', proc.boot, undefined],
  ['a different boot ID', '01234567-89ab-cdef-0123-456789abcdef', proc.boot],
] as const)('refuses terminal evidence with %s even with a matching birth stamp', (_reason, bootId, kernelBoot) => {
  const { row } = fixture();
  if (kernelBoot === undefined) proc.files.delete('/proc/sys/kernel/random/boot_id');
  expect(keeperTerminal({ ...row, bootId })).toEqual({ reason: 'terminal-row-unverified' });
  expect(keeperTerminal({ ...row, bootId, startTime: undefined })).toEqual({ reason: 'terminal-row-unverified' });
});

it('requires exact process birth ticks for a stamped row', () => {
  const { row } = fixture();
  expect(keeperTerminal(row)).toEqual({ terminal });
  expect(keeperTerminal({ ...row, startTime: 139 })).toEqual({ reason: 'terminal-row-unverified' });
});

it.each([
  ['wrong intermediate owner', 'terminal-keeper-unverified', () => proc.uids.set(serve, process.geteuid!() + 1)],
  ['wrong keeper owner', 'terminal-keeper-unverified', () => proc.uids.set(keeper, process.geteuid!() + 1)],
  ['inaccessible proc environment', 'terminal-evidence-unreadable', () => proc.files.delete(`/proc/${wrapper}/environ`)],
  ['headless child', 'terminal-session-unverified', () => proc.files.set(`/proc/${wrapper}/environ`, 'LANG=C\0')],
  ['invalid terminal name', 'terminal-session-unverified', () => proc.files.set(`/proc/${wrapper}/environ`, 'H2A_NATIVE_PTY_SESSION=../other\0')],
  ['ambiguous session variable', 'terminal-session-unverified', () => proc.files.set(`/proc/${wrapper}/environ`, 'H2A_NATIVE_PTY_SESSION=h2a-a\0H2A_NATIVE_PTY_SESSION=h2a-b\0')],
] as const)('keeps the conductor without a terminal for %s', (_problem, reason, change) => {
  const { opts, elected, addCompanion } = fixture();
  addCompanion();
  change();
  expect(conductorView(opts)).toEqual({ ...elected, reason });
});

it.each([
  [owner, serve], [serve, cli], [cli, wrapper], [wrapper, keeper], [keeper, 1],
])('refuses terminal when PID %d is recycled during the proof', (pid, parent) => {
  const { opts, elected } = fixture();
  const environ = `/proc/${wrapper}/environ`;
  const initial = proc.files.get(environ) as string;
  proc.files.set(environ, () => {
    proc.files.set(`/proc/${pid}/stat`, frame(pid, parent, 999));
    return initial;
  });
  expect(conductorView(opts)).toEqual({ ...elected, reason: 'terminal-ancestry-changed' });
});

it('returns a dormant claim reason with no conductor when the PID was already recycled', () => {
  const { opts } = fixture();
  proc.files.set(`/proc/${owner}/stat`, frame(owner, serve, 999));
  expect(conductorView(opts)).toEqual({ conductor: null, reason: 'claim-dormant', live: false, claimedBy: null });
});

it.each(['ENOENT', 'ESRCH', 'EACCES'])('does not elect an unobservable process (%s)', code => {
  const { opts, elected } = fixture();
  proc.files.delete('/proc/self/stat');
  proc.files.set(`/proc/${owner}/stat`, () => { throw Object.assign(new Error('fixture proc entry is unavailable'), { code }); });
  expect(conductorView(opts)).toEqual({ conductor: null, reason: 'claim-dormant', live: false, claimedBy: null });
  // The mutable election still checks existence with signal 0 on platforms without procfs.
  expect(conductorFor(opts)).toMatchObject({ conductor: elected.conductor, live: true });
});

function snapshot(root: string) {
  return ['.', ...readdirSync(root, { recursive: true }).sort()].map(path => {
    const file = join(root, path);
    const { ctimeMs, mtimeMs, mode, ino } = statSync(file);
    return { path, ctimeMs, mtimeMs, mode, ino, bytes: (mode & 0o170000) === 0o100000 ? readFileSync(file) : undefined };
  });
}

it('leaves the snapshotted root intact even with a sweepable orphan and torn registry', () => {
  const { opts, paths, elected } = fixture();
  const orphan = join(paths.presence, 'orphan.json.tmp-31406-1');
  writeFileSync(orphan, 'orphan');
  utimesSync(orphan, 1, 1);
  mkdirSync(paths.registry);
  writeFileSync(paths.instances, '{"id":');
  const lock = vi.spyOn(locks, 'withLockSync');
  const before = snapshot(opts.root);
  proc.registry = paths.registry;
  expect(conductorView(opts)).toEqual({ ...elected, terminal });
  expect(proc.reads.size).toBe(0);
  expect(snapshot(opts.root)).toEqual(before);
  expect(lock).not.toHaveBeenCalled();

  expect(conductorFor(opts)).toMatchObject(elected);
  expect(lock).toHaveBeenCalled();
  expect(() => statSync(orphan)).toThrow(expect.objectContaining({ code: 'ENOENT' }));
});

it('leaves an absent store uninitialized', () => {
  const root = join(scratch, 'not-created');
  expect(conductorView({ root, workspaceId: 'legacy' })).toEqual({ conductor: null, claimedBy: null, live: false });
  expect(() => statSync(root)).toThrow(expect.objectContaining({ code: 'ENOENT' }));
});

function grantFixture({ large = false, legacy = false } = {}) {
  const { row, paths, opts } = fixture();
  const grantor = 'claude:fixture:333333333333';
  const grantorKeys = generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const granteeKey = generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  }).publicKey;
  mkdirSync(paths.registry);
  writeFileSync(paths.instances, [
    { id: grantor, instance: grantor, publicKeys: [grantorKeys.publicKey] },
    { id: row.instance, instance: row.instance, publicKeys: [granteeKey] },
    ...Array.from({ length: large ? 43_998 : 0 }, (_, i) => ({
      id: `muse:history:${i.toString(16).padStart(12, '0')}`,
      roles: ['AGENTS'], scopes: [opts.workspaceId], publicKeys: [granteeKey],
      capabilities: ['fixture'], endpoints: [], acceptedPolicies: [],
    })),
  ].map(entry => JSON.stringify(entry) + '\n').join(''));
  const grant = {
    version: 1, type: 'grant', revision: emptyRevision, decisionId: 'fixture-grant', at,
    workspaceId: opts.workspaceId, gitCommonDir: join(opts.workspacePath, '.git'),
    expiresAt: new Date(now + 60_000).toISOString(), reason: 'fixture', assurance: 'operator-grant',
    grantor: { instance: grantor, keyId: operatorKeyId(grantorKeys.publicKey) },
    grantee: { instance: row.instance, keyId: operatorKeyId(granteeKey), sessionId: row.sessionId },
  };
  const journal = join(opts.root, 'governance', 'conductor-claims.jsonl');
  let prefix = '';
  if (legacy) {
    writeFileSync(journal, JSON.stringify({
      type: 'claim', workspaceId: opts.workspaceId, instance: grantor,
      at: new Date(now - 1000).toISOString(),
    }) + '\n');
    captureLegacyClaimCutoff(opts.root, () => now - 500);
    prefix = readFileSync(journal, 'utf8');
  }
  const writeGrants = (tamper = false) => {
    let bytes = prefix;
    for (let i = 0; i < (large ? 4 : 1); i++) {
      const body = { ...grant, at: new Date(now - i).toISOString(), decisionId: `fixture-grant-${i}`,
        revision: createHash('sha256').update(bytes).digest('hex') };
      const signature = signCanonical(body, { by: grantor, privateKeyPem: grantorKeys.privateKey });
      bytes += JSON.stringify({ ...body, signature: tamper && i === 2 ? { ...signature, value: 'invalid' } : signature }) + '\n';
    }
    writeFileSync(journal, bytes);
  };
  writeGrants();
  const elected = { conductor: row.instance, claimedBy: null, live: true };
  return { opts, paths, row, elected, writeGrants, journal };
}

it('reads all 32 repositories from one presence, journal and registry snapshot', () => {
  const { opts, paths, journal, elected } = grantFixture();
  const repositories = [opts];
  for (let index = 1; index < 32; index++) {
    const path = join(scratch, `repo-${index}`);
    mkdirSync(path);
    fixtureCommit(path);
    const binding = resolveLocalRepoBinding(path, 'a1'.repeat(16))!;
    repositories.push({ ...opts, workspacePath: path, workspaceId: binding.workspaceId });
  }
  writeFileSync(paths.keys, '');
  proc.registry = opts.root;
  const start = performance.now();
  const views = conductorViews(opts.root, repositories, undefined, now);
  console.info(`Synthetic reading of 32 seats: ${(performance.now() - start).toFixed(1)} ms`);
  expect(views[0]).toEqual({ ...elected, terminal });
  expect(views.slice(1)).toEqual(Array.from({ length: 31 }, () => ({ conductor: null, claimedBy: null, live: false })));
  expect(proc.listings.get(paths.presence)).toBe(1);
  for (const file of [journal, paths.instances, paths.keys]) expect(proc.reads.get(file)).toBe(1);
  expect(views).toEqual(repositories.map(repo => conductorView(repo)));
});

it.each([true, false])('displays an expired grant while its tool still runs (explicit PID: %s)', explicit => {
  const { opts, paths, row, elected } = grantFixture();
  proc.files.set(`/proc/${owner}/stat`, frame(owner, cli, 140));
  writeFileSync(presenceFile(paths, row.sessionId), JSON.stringify({
    ...row, ...(explicit ? { launchContext: { cwd: opts.workspacePath, command: 'fixture', nativePty: { session: terminal, cliPid: cli } } } : {}),
  }));
  const afterExpiry = now + 60_000;
  const views = () => conductorViews(opts.root, [opts], undefined, afterExpiry);
  expect(views()).toEqual([{ ...elected, terminal }]);
  expect(conductorView({ ...opts, now: afterExpiry }).conductor).toBeNull();
  proc.files.delete(`/proc/${cli}/stat`);
  expect(views()[0]?.conductor).toBeNull();
});

it('leaves stale presences out of each new election and leaves the seat unread without a prior proof', async () => {
  const { opts, elected, row, publish } = fixture();
  const views = (age: number) => conductorViews(opts.root, [opts], undefined, now + age);
  expect(views(89_999)).toEqual([{ ...elected, terminal }]);
  expect(views(90_001)[0]).toMatchObject({ conductor: null, live: false });
  vi.setSystemTime(now + 90_001);
  const seat = seatInput(opts.workspacePath);
  expect((await readSeats(opts.root, [seat])).get(seat.sid)).toMatchObject({
    conducts: false, unread: true, noFreshPresence: true,
  });
  publish({ ...row, instance: 'muse:fresh:222222222222', sessionId: 'fixture-fresh',
    heartbeatAt: new Date(now + 90_001).toISOString() });
  expect(views(90_002)[0]).toMatchObject({ conductor: null, live: true });
});

it('prefers a later claim to the expired grant and declines a disputed or unread seat', () => {
  const { opts, paths, row, journal } = grantFixture();
  const at = new Date(now + 60_001).toISOString();
  const later = { ...row, instance: 'muse:fixture:444444444444', sessionId: 'fixture-later', heartbeatAt: at };
  writeFileSync(presenceFile(paths, later.sessionId), JSON.stringify(later));
  const append = (holder: H2ASession) => {
    const bytes = readFileSync(journal, 'utf8');
    writeFileSync(journal, bytes + JSON.stringify({
      type: 'claim', version: 1, revision: createHash('sha256').update(bytes).digest('hex'), decisionId: holder.sessionId,
      at, workspaceId: opts.workspaceId, gitCommonDir: join(opts.workspacePath, '.git'), instance: holder.instance,
      sessionId: holder.sessionId, providerEvidence: holder.providerEvidence,
    }) + '\n');
  };
  const views = () => conductorViews(opts.root, [opts], undefined, now + 60_002);
  append(later);
  expect(views()[0]).toEqual({ conductor: later.instance, claimedBy: later.instance, live: true, terminal });
  append(row);
  expect(views()[0]).toMatchObject({ conductor: null, reason: 'multiple-claims-reconciliation-required' });
  writeFileSync(journal, '{');
  expect(views()[0]).toMatchObject({ conductor: null, reason: 'claim-journal-reconciliation-required' });
});

it('joins the renewed terminal and checks both repository folders', async () => {
  const { opts } = fixture();
  vi.setSystemTime(now);
  const renewed = 'h2a-renewed';
  proc.files.set(`/proc/${wrapper}/environ`, `H2A_NATIVE_PTY_SESSION=${renewed}\0`);
  const old = { sid: 'old', nativeId: terminal, pid: cli, identity: 'old', folder: opts.workspacePath, labelled: true };
  const current = { ...old, sid: 'new', nativeId: renewed };
  const seats = await readSeats(opts.root, [old, current, { ...current, sid: 'elsewhere', repoFolder: scratch }]);
  expect(seats.get('old')?.conducts).toBe(false);
  expect(seats.get('new')?.conducts).toBe(true);
  expect(seats.get('elsewhere')).toEqual({ conducts: false, unread: true });
});

function seatInput(folder: string) {
  return { sid: 'current', nativeId: terminal, pid: cli, identity: 'current', folder, labelled: true };
}

it.each(['claim', 'grant'])('keeps the %s through a reconnect and refuses an old conversation resumed in the same terminal', async kind => {
  const { paths, row, opts } = kind === 'claim' ? fixture() : grantFixture();
  vi.setSystemTime(now);
  const shelf = (session: H2ASession) => writeFileSync(presenceFile(paths, session.sessionId), JSON.stringify(session));
  const launchContext = { cwd: opts.workspacePath, command: 'fixture', nativePty: { session: terminal, cliPid: cli } };
  const seat = seatInput(opts.workspacePath);
  const read = seatBatchReader(opts.root);
  shelf({ ...row, launchContext });
  expect((await read([seat])).get(seat.sid)?.conducts).toBe(true);
  rmSync(presenceFile(paths, row.sessionId));
  shelf({ ...row, launchContext, sessionId: 'reconnected', providerEvidence: undefined });
  expect((await readSeats(opts.root, [seat])).get(seat.sid)?.conducts).toBe(false);
  expect((await read([seat])).get(seat.sid)?.conducts).toBe(true);
  rmSync(presenceFile(paths, 'reconnected'));
  proc.files.set(`/proc/${cli}/stat`, frame(cli, wrapper, 150));
  proc.files.set(`/proc/${owner}/stat`, frame(owner, cli, 160));
  shelf({ ...row, launchContext, sessionId: 'resumed', startTime: 160, providerEvidence: undefined });
  expect((await read([seat])).get(seat.sid)?.conducts).toBe(false);
});

it('keeps the one proven running claimant only when the other claimant is proven ended', async () => {
  const { row, opts, publish } = fixture();
  vi.setSystemTime(now);
  publish({ ...row, launchContext: { cwd: opts.workspacePath, command: 'fixture', nativePty: { session: terminal, cliPid: cli } } });
  const journal = join(opts.root, 'governance', 'conductor-claims.jsonl');
  const bytes = readFileSync(journal, 'utf8');
  const first = JSON.parse(bytes);
  const append = (machineId: string) => writeFileSync(journal, bytes + JSON.stringify({
    ...first, revision: createHash('sha256').update(bytes).digest('hex'), decisionId: 'other',
    instance: 'muse:fixture:555555555555', sessionId: 'other',
    providerEvidence: { ...first.providerEvidence, agentProcessIdentity: {
      ...first.providerEvidence.agentProcessIdentity, pid: otherKeeper, machineId,
      bootId: '01234567-89ab-cdef-0123-456789abcdef',
    } },
  }) + '\n');
  const seat = seatInput(opts.workspacePath);
  const unknown = seatBatchReader(opts.root);
  const ended = seatBatchReader(opts.root);
  expect((await unknown([seat])).get(seat.sid)?.conducts).toBe(true);
  expect((await ended([seat])).get(seat.sid)?.conducts).toBe(true);
  append('b2'.repeat(16));
  expect((await unknown([seat])).get(seat.sid)).toMatchObject({ conducts: false, unread: true });
  append('a1'.repeat(16));
  expect((await ended([seat])).get(seat.sid)?.conducts).toBe(true);
});

it('drops the holder when its seat is given back even though the same tool still runs', async () => {
  const { opts } = fixture();
  vi.setSystemTime(now);
  const read = seatBatchReader(opts.root);
  const seat = seatInput(opts.workspacePath);
  expect((await read([seat])).get(seat.sid)?.conducts).toBe(true);
  const journal = join(opts.root, 'governance', 'conductor-claims.jsonl');
  const bytes = readFileSync(journal, 'utf8');
  const { providerEvidence: _evidence, ...claim } = JSON.parse(bytes);
  writeFileSync(journal, bytes + JSON.stringify({ ...claim, type: 'release', decisionId: 'given-back',
    revision: createHash('sha256').update(bytes).digest('hex'), at: new Date(now + 1).toISOString(),
    receiver: 'fixture', switchId: 'fixture-release' }) + '\n');
  expect((await read([seat])).get(seat.sid)).toMatchObject({ conducts: false, live: true });
});

it('reuses a Git identity after refresh and publishes other repositories before a failed binding completes', async () => {
  const { opts } = fixture();
  vi.setSystemTime(now);
  const seat = seatInput(opts.workspacePath);
  const subfolder = join(seat.folder, 'subfolder');
  mkdirSync(subfolder);
  const beside = { ...seat, sid: 'beside', nativeId: 'h2a-beside', folder: subfolder };
  const broken = { ...seat, sid: 'broken', folder: scratch };
  let fail!: () => void;
  const binding = vi.fn(async (path: string, machine: string) => path === broken.folder
    ? new Promise<undefined>(resolve => { fail = () => resolve(undefined); })
    : resolveLocalRepoBinding(path, machine));
  const read = seatBatchReader(opts.root, seatBindings(binding));
  const receive = vi.fn();
  const waiting = read([broken, seat, beside], receive);
  await vi.waitFor(() => expect(receive).toHaveBeenCalledWith(new Map([
    [seat.sid, expect.objectContaining({ conducts: true })],
    [beside.sid, expect.objectContaining({ conducts: false })],
  ])));
  expect(receive).toHaveBeenCalledOnce();
  fail();
  expect((await waiting).get(broken.sid)).toEqual({ conducts: false, unread: true });
  expect((await read([seat])).get(seat.sid)?.conducts).toBe(true);
  expect(binding).toHaveBeenCalledTimes(3);
});

it('projects a signed operator grant and refuses a torn keyring without locking', () => {
  const { opts, paths, elected } = grantFixture();
  expect(conductorFor(opts)).toMatchObject(elected);
  expect(conductorView(opts)).toEqual({ ...elected, terminal });

  writeFileSync(paths.keys, '{"instance":');
  const before = snapshot(opts.root);
  const lock = vi.spyOn(locks, 'withLockSync');
  expect(conductorView(opts)).toEqual({
    conductor: null, claimedBy: null, live: true, reason: 'claim-journal-reconciliation-required',
  });
  expect(conductorViews(opts.root, [opts], undefined, now)[0]?.conductor).toBeNull();
  expect(snapshot(opts.root)).toEqual(before);
  expect(lock).not.toHaveBeenCalled();
});

it('reads a large registry once per view call and still verifies older grants', () => {
  const { opts, paths, row, elected, writeGrants } = grantFixture({ large: true });
  for (let i = 0; i < 49; i++) {
    const sessionId = `fixture-live-${i}`;
    writeFileSync(presenceFile(paths, sessionId), JSON.stringify({
      ...row, sessionId, instance: `muse:live:${i.toString(16).padStart(12, '0')}`,
    }));
  }
  writeFileSync(paths.keys, '');
  proc.registry = paths.registry;
  const start = performance.now();
  const result = conductorView(opts);
  console.info(`Synthetic conductorView: ${(performance.now() - start).toFixed(1)} ms`, [...proc.reads.values()]);
  expect(result).toEqual({ ...elected, terminal });
  expect(proc.reads).toEqual(new Map([[paths.instances, 1], [paths.keys, 1]]));

  writeGrants(true);
  proc.reads.clear();
  expect(conductorView(opts)).toEqual({
    conductor: null, claimedBy: null, live: true, reason: 'operator-grant-invalid',
  });
  expect(proc.reads).toEqual(new Map([[paths.instances, 1], [paths.keys, 1]]));
});

it('shares the quiet snapshot across legacy supersession and active grants', () => {
  const { opts, paths, elected } = grantFixture({ legacy: true });
  writeFileSync(paths.keys, '');
  writeFileSync(join(opts.root, H2A_STORE_SCHEMA_FILE), JSON.stringify({ version: 'fixture-old' }));
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  const trace = createMcpTrace({ detailed: true, writer: vi.fn() });
  const span = vi.spyOn(trace, 'span');
  proc.registry = paths.registry;
  setActiveMcpTrace(trace);
  try {
    expect(conductorView(opts)).toEqual({ ...elected, terminal });
    expect(stderr).not.toHaveBeenCalled();
    expect(span).not.toHaveBeenCalled();
    expect(proc.reads).toEqual(new Map([[paths.instances, 1], [paths.keys, 1]]));
  } finally {
    setActiveMcpTrace(undefined);
  }
});
