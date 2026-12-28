import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { H2A_SESSION_DEFAULT_EXPIRY_MS, type H2ASession } from '../../src/workstation/local/h2a/session.js';
import { conductorView } from '../../src/workstation/local/h2a/runtime/governance/conductor.js';
import { captureLegacyClaimCutoff } from '../../src/workstation/local/h2a/runtime/governance/operator-seat-grant.js';
import { establishWriterControl, GOVERNANCE_MUTATION_LOCK_WAIT_MS, MutationLockUnavailableError, resolveMutationFlock } from '../../src/workstation/local/h2a/runtime/handover/mutation.js';
import { LockTimeoutError, observeLocks } from '../../src/workstation/local/h2a/runtime/local-files/locks.js';
import { localStorePaths } from '../../src/workstation/local/h2a/runtime/local-files/paths.js';
import { deletePresenceAsync, listPresence, readPresence, updatePresenceAsync, writePresence } from '../../src/workstation/local/h2a/runtime/local-files/presence.js';
import { SessionRegistry } from '../../src/workstation/local/h2a/runtime/mcp/sessions.js';

const disk = vi.hoisted(() => ({
  fsyncs: 0,
  onExists: undefined as ((path: unknown) => void) | undefined
}));
vi.mock('node:fs', async original => {
  const fs = await original<typeof import('node:fs')>();
  return {
    ...fs,
    fsyncSync(fd: number) {
      disk.fsyncs++;
      return fs.fsyncSync(fd);
    },
    existsSync(path: Parameters<typeof fs.existsSync>[0]) {
      const exists = fs.existsSync(path);
      if (exists) disk.onExists?.(path);
      return exists;
    },
    readFileSync: (await import('./fixtures/machine-id.mjs')).readWithMachineId
  };
});

const children = new Set<() => Promise<unknown>>();
const roots = new Set<string>();
// These Linux tests count disk syncs, so a busy disk must not affect their duration.
// The central also rejects /tmp work paths. Docker provides a private tmpfs here.
function scratch() {
  const path = realpathSync(mkdtempSync(join('/dev/shm', 'central-disk-waits-')));
  roots.add(path);
  return path;
}

async function startFixture(root: string, mode: 'hold' | 'heartbeat', sessionId = '') {
  const fixture = fileURLToPath(new URL('./fixtures/central-disk-waits.mjs', import.meta.url));
  const child = spawn(process.execPath, [fixture, mode, root, sessionId], {
    env: { HOME: root, PATH: process.env.PATH, TMPDIR: root, TMP: root, TEMP: root },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  const closed = once(child, 'close');
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', data => { stderr += data; });
  children.add(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await closed;
  });
  await Promise.race([
    once(child.stdout, 'data').then(([data]) => expect(data.toString()).toBe('ready\n')),
    closed.then(([code]) => { throw new Error(`Fixture exited early (${code}): ${stderr}`); })
  ]);
  return {
    release: () => writeFileSync(join(root, 'release'), ''),
    crash: () => child.kill('SIGKILL'),
    closed
  };
}

async function cleanFixtures() {
  disk.onExists = undefined;
  await Promise.all([...children].map(close => close()));
  children.clear();
  vi.unstubAllEnvs();
  for (const root of roots) rmSync(root, { recursive: true, force: true });
  roots.clear();
}
afterEach(cleanFixtures);

const linux = process.platform === 'linux' && process.getuid?.() !== 0;
function hasUtilLinuxFlock() {
  try {
    return spawnSync(resolveMutationFlock(), ['--version'], { encoding: 'utf8' }).stdout.includes('util-linux');
  } catch {
    return false;
  }
}
const writerProfile = linux && hasUtilLinuxFlock();
// The central needs optional peers that the source-only CI steps do not install.
function hasCentralPeers() {
  try {
    createRequire(import.meta.url).resolve('@modelcontextprotocol/sdk/types.js');
    return true;
  } catch {
    return false;
  }
}
const centralProfile = writerProfile && hasCentralPeers() && [22, 24].includes(Number(process.versions.node.split('.')[0])) &&
  Boolean(process.report?.getReport().header.glibcVersionRuntime);

describe.skipIf(!linux).each([true, false])('startup cutoff (lock released: %s)', release => {
  let root: string, markerPath: string, elapsed: number, failure: unknown, published = false;
  afterAll(cleanFixtures);
  // The existing five-second production wait fits the standard beforeAll budget.
  beforeAll(async () => {
    root = scratch();
    const runtimeBase = join(root, 'runtime');
    mkdirSync(runtimeBase, { mode: 0o700 });
    markerPath = join(runtimeBase, 'h2a-mcp-central', 'marker.json');
    const holder = await startFixture(root, 'hold');
    const lock = join(root, 'governance', '.lock');
    let firstPoll: number | undefined;
    disk.onExists = path => {
      if (path !== lock || firstPoll !== undefined) return;
      firstPoll = performance.now();
      if (release) holder.release();
    };
    try {
      if (centralProfile) {
        vi.stubEnv('HOME', root);
        vi.stubEnv('XDG_CONFIG_HOME', join(root, 'config'));
        vi.stubEnv('XDG_RUNTIME_DIR', runtimeBase);
        const { registerHostPaths, hostPathsFromPackageRoot } = await import('../../src/workstation/local/h2a/inject-ports.js');
        writeFileSync(join(root, 'package.json'), '{"name":"@sentropic/h2a","version":"0.0.0-fixture"}');
        mkdirSync(join(root, 'dist'));
        writeFileSync(join(root, 'dist', 'bin.js'), '');
        mkdirSync(join(root, 'registry'));
        writeFileSync(join(root, 'registry', 'entries.v1.json'), '{"format":"sentropic.registry-package/v1","entries":[]}');
        registerHostPaths(hostPathsFromPackageRoot(root));
        const { startCentralMcpServer } = await import('../../src/workstation/local/h2a/runtime/mcp-central.js');
        const server = await startCentralMcpServer({
          root, runtimeBase, physicalPrefix: root, env: { HOME: root, XDG_RUNTIME_DIR: runtimeBase },
          reapOrphanIdentityWorkers: () => ({ reaped: [], failed: [], changed: [] })
        });
        if (server.kind !== 'started') throw new Error('Expected a fresh central');
        try { published = existsSync(server.markerPath); }
        finally { await server.stop(); }
      } else {
        // The central admission profile rejects other Node majors before startup.
        captureLegacyClaimCutoff(root);
      }
    } catch (error) {
      failure = error;
    }
    if (firstPoll === undefined) throw failure ?? new Error('Startup never tested the held governance lock');
    elapsed = performance.now() - firstPoll;
  });

  it(release ? 'publishes after release' : 'times out with no cutoff or marker', () => {
    const governance = join(root, 'governance');
    expect(elapsed).toBeLessThan(GOVERNANCE_MUTATION_LOCK_WAIT_MS + 1000);
    if (release) {
      expect(failure).toBeUndefined();
      expect(existsSync(join(governance, 'conductor-legacy-cutoff.json'))).toBe(true);
      expect(existsSync(join(governance, 'conductor-claims.jsonl'))).toBe(true);
      if (centralProfile) expect(published).toBe(true);
    } else {
      expect(failure).toBeInstanceOf(LockTimeoutError);
      expect(failure).toMatchObject({ lockPath: join(governance, '.lock'),
        message: expect.stringContaining(`within ${GOVERNANCE_MUTATION_LOCK_WAIT_MS}ms`) });
      expect(elapsed).toBeGreaterThanOrEqual(GOVERNANCE_MUTATION_LOCK_WAIT_MS - 5);
      expect(existsSync(join(governance, 'conductor-legacy-cutoff.json'))).toBe(false);
      expect(existsSync(join(governance, 'conductor-claims.jsonl'))).toBe(false);
      expect(existsSync(markerPath)).toBe(false);
    }
    console.info(`${centralProfile ? 'central startup' : 'startup cutoff only'} (${release ? 'released' : 'held'}): ${Math.round(elapsed)} ms`);
  });
});

async function countWrites(operation: () => unknown) {
  const before = disk.fsyncs;
  let governance = 0;
  await observeLocks(event => {
    if (event.lock === 'governance' && event.event === 'acquired') governance++;
  }, operation);
  return [disk.fsyncs - before, governance];
}

it.skipIf(!writerProfile)('skips disk syncs only for managed timestamp renewals', async () => {
  const counts = [];
  for (const managed of [false, true]) {
    const root = scratch();
    if (managed) establishWriterControl(root, root);
    const registry = new SessionRegistry(root, { autoHeartbeat: false });
    let row!: H2ASession;
    const open = await countWrites(() => { row = registry.open({ instance: 'fixture' }); });
    const sync = await countWrites(() => registry.touch(row.sessionId));
    registry.markActivity(row.sessionId);
    const async = await countWrites(() => registry.touchAsync(row.sessionId));
    const seal = await countWrites(() => writePresence(root, {
      ...readPresence(root, row.sessionId)!,
      attachmentSeal: { by: 'fixture', alg: 'ed25519', value: 'fixture' }
    }));
    const close = await countWrites(() => registry.closeAsync(row.sessionId));
    counts.push({ open, sync, async, seal, close });
  }
  console.info('Measured [fsyncs, governance acquisitions], unmanaged then managed:', JSON.stringify(counts));
  expect(counts).toEqual([
    { open: [2, 1], sync: [2, 1], async: [2, 1], seal: [2, 1], close: [4, 2] },
    { open: [2, 1], sync: [0, 0], async: [0, 0], seal: [2, 1], close: [4, 2] }
  ]);
});

it.skipIf(!writerProfile).each(['delete', 'crash'] as const)('keeps election consistent during a heartbeat and %s', async (scenario) => {
  const root = scratch();
  establishWriterControl(root, root);
  const now = Date.now();
  const beat = new Date(now - H2A_SESSION_DEFAULT_EXPIRY_MS).toISOString();
  const registry = new SessionRegistry(root, { autoHeartbeat: false });
  const row: H2ASession = {
    ...registry.open({ sessionId: 'fixture', instance: 'fixture',
      workspace: { id: 'fixture', host: 'fixture', label: 'fixture' } }),
    heartbeatAt: beat
  };
  writePresence(root, row);
  mkdirSync(join(root, 'governance'), { recursive: true });
  writeFileSync(join(root, 'governance', 'conductor-claims.jsonl'), JSON.stringify({
    type: 'claim', instance: row.instance, workspaceId: row.workspace!.id, at: beat
  }) + '\n');
  captureLegacyClaimCutoff(root);
  const elect = (time: number) => conductorView({ root, workspaceId: 'fixture', now: time }).conductor;
  const fixture = await startFixture(root, 'heartbeat', row.sessionId);
  expect(elect(now)).toBe(row.instance);
  expect(elect(now + 1)).toBeNull();
  expect(readPresence(root, row.sessionId)?.heartbeatAt).toBe(beat);
  if (scenario === 'delete') {
    await expect(deletePresenceAsync(root, row.sessionId, { nonBlocking: true })).rejects.toBeInstanceOf(MutationLockUnavailableError);
    fixture.release();
    expect(await fixture.closed).toEqual([0, null]);
    expect(elect(now + 1)).toBe(row.instance);
    await deletePresenceAsync(root, row.sessionId);
    expect(await updatePresenceAsync(root, row.sessionId, { heartbeatAt: new Date().toISOString() })).toBeUndefined();
    // A late heartbeat after a long freeze must bring a reaped session back.
    expect(registry.touch(row.sessionId)?.sessionId).toBe(row.sessionId);
    await deletePresenceAsync(root, row.sessionId);
    expect((await registry.touchAsync(row.sessionId))?.sessionId).toBe(row.sessionId);
    expect(readPresence(root, row.sessionId)?.sessionId).toBe(row.sessionId);
  } else {
    fixture.crash();
    expect(await fixture.closed).toEqual([null, 'SIGKILL']);
    expect(existsSync(join(root, 'governance', '.lock'))).toBe(false);
    expect(readPresence(root, row.sessionId)?.heartbeatAt).toBe(beat);
    const dir = localStorePaths(root).presence;
    expect(readdirSync(dir)).toHaveLength(2);
    listPresence(root, { now: Date.now() + 25 * 60 * 60 * 1000 });
    expect(readdirSync(dir)).toEqual([`${row.sessionId}.json`]);
    expect(elect(now)).toBe(row.instance);
  }
});
