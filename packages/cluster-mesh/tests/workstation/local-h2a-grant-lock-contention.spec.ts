/**
 * Conductor seat writes under mutation-lock contention (0.48.2).
 *
 * The central served `h2a_conductor_grant` with a synchronous `flock` wait on
 * the loop that must also release its own queued asynchronous turns: the wait
 * could only end in `mutation_lock_unavailable`, and every other process
 * queued behind the frozen holder timed out with it. Real store, real
 * util-linux flock; only the machine-id read is substituted.
 */
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it, vi } from 'vitest';

const machine = vi.hoisted(() => ({ id: 'd4'.repeat(16) }));
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  return {
    ...fs,
    default: fs,
    readFileSync: (path: string, ...rest: []) =>
      path === '/etc/machine-id' || path === '/var/lib/dbus/machine-id'
        ? machine.id
        : fs.readFileSync(path, ...rest),
  };
});
import {
  mutationLockAsync,
  resolveMutationFlock,
  withRequestLockBudget,
} from '../../src/workstation/local/h2a/runtime/handover/mutation.js';
import { observeProcess } from '../../src/workstation/local/h2a/runtime/handover/admission.js';
import { durableWorkspaceId } from '../../src/workstation/local/h2a/runtime/identity/workspace-id.js';
import { writePresence } from '../../src/workstation/local/h2a/runtime/local-files/presence.js';
import { createLocalStore } from '../../src/workstation/local/h2a/runtime/local-files/store.js';
import {
  handleConductorClaimAsync,
  handleConductorReleaseAsync,
} from '../../src/workstation/local/h2a/runtime/mcp/handlers.js';
import { conductorSeatStore } from './fixtures/conductor-seat-store.js';

const packageTmp = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'tmp');
mkdirSync(packageTmp, { recursive: true });
const scratch = mkdtempSync(join(packageTmp, 'grant-lock-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const fixture = (seats: number) => conductorSeatStore(scratch, seats);
// The flock of BusyBox, in the Wolfi test image, lacks these options, which the lock and the holder below need.
// The Node 22 and 24.15 replays of CI have the real one; with CI set, a missing flock fails instead of skipping.
const timedFlock = spawnSync('flock', ['--exclusive', '--timeout', '1', '--no-fork', scratch, 'true']).status === 0;

/** Longest interval during which this event loop served nothing. */
async function longestFreeze<T>(work: () => Promise<T>): Promise<{ value: T; freezeMs: number }> {
  let last = performance.now();
  let freezeMs = 0;
  const tick = () => {
    const now = performance.now();
    freezeMs = Math.max(freezeMs, now - last);
    last = now;
  };
  const timer = setInterval(tick, 10);
  try {
    const value = await work();
    tick();
    return { value, freezeMs };
  } finally {
    clearInterval(timer);
  }
}

/** Another process holding the kernel lock; resolves once it really holds it. */
async function externalHolder(lockDirectory: string, seconds: number) {
  const tool = resolveMutationFlock();
  const path = join(lockDirectory, '.mutation.lock');
  const child = spawn(tool, ['--exclusive', '--no-fork', path, 'sleep', String(seconds)], { stdio: 'ignore' });
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  while (spawnSync(tool, ['--exclusive', '--nonblock', path, 'true']).status === 0) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return { exited, stop: () => { child.kill('SIGKILL'); return exited; } };
}

/** Asynchronous turns of the same process, as heartbeats and drains take them. */
const queuedTurns = (lockDirectory: string) =>
  Promise.all(Array.from({ length: 3 }, () => mutationLockAsync(lockDirectory, () => {}, { label: 'heartbeat' })));

/** A verified conductor claim, ready to be released to a live receiver. */
async function claimedSeat(f: ReturnType<typeof fixture>) {
  const root = dirname(f.lockDirectory);
  const { instance, workspacePath } = f.grantees[0]!;
  const { startTime } = observeProcess(process.pid);
  const participant = (name: string, sessionId: string) => {
    const now = new Date().toISOString();
    const session = {
      instance: name,
      sessionId,
      state: 'live',
      startedAt: now,
      heartbeatAt: now,
      interests: { scopes: [], negotiations: [] },
      subscribedTopics: [],
      pid: process.pid,
      startTime,
      workspace: { id: durableWorkspaceId(workspacePath)!, path: workspacePath, host: 'claude', label: 'fixture' },
      providerTransport: 'stdio',
      providerEvidence: {
        attachmentId: `attachment-${sessionId}`,
        attemptId: `attempt-${sessionId}`,
        launchId: `launch-${sessionId}`,
        agentProcessIdentity: {
          machineId: machine.id, bootId: 'boot', pidNamespace: 'pid:[1]', nsNet: 'net:[1]',
          pid: process.pid, startTime: Number(startTime),
        },
        sessionClass: 'human',
        origin: [],
        host: 'claude',
      },
    };
    writePresence(root, session as never);
    return session;
  };
  const source = participant(instance, 'sess:2');
  const target = participant('claude:receiver:999999999999', 'sess:9');
  const args = { instance, workspacePath };
  const options = {
    env: { PATH: process.env.PATH, H2A_SESSION_CLASS: 'human' },
    identity: { state: 'identity_ready', instance, sessionId: source.sessionId },
    provider: (session: { providerEvidence?: unknown }) => session.providerEvidence,
  };
  const claimed = await handleConductorClaimAsync(root, args, options as never);
  expect(claimed).toMatchObject({ claimedBy: instance });
  const transfer = {
    id: '99999999-1111-4111-8111-111111111111',
    actorKeys: createLocalStore({ root, initialize: false }).listInstanceKeys(instance),
    ref: (f.rows('claim')[0] as unknown as { at: string }).at,
    receiver: target.instance,
    participants: [source, target],
  };
  return {
    release: () => handleConductorReleaseAsync(root, args, { ...options, transfer } as never),
    releaseWithoutTransfer: () => handleConductorReleaseAsync(root, args),
  };
}

describe.skipIf(!timedFlock && !process.env.CI)('conductor seat writes under mutation-lock contention', () => {
  it('grants launched together behind queued turns of the same process all land, once each', async () => {
    const f = fixture(4);
    const { value: results, freezeMs } = await longestFreeze(async () => {
      const turns = queuedTurns(f.lockDirectory);
      const granted = await Promise.all(f.grantees.map((_, index) => f.grant(index)));
      await turns;
      return granted;
    });
    expect(results.map((result) => result.error ?? result.granted)).toEqual([true, true, true, true]);
    expect(f.rows('grant').map((row) => row.grantee?.instance).sort())
      .toEqual(f.grantees.map((grantee) => grantee.instance).sort());
    expect(freezeMs).toBeLessThan(2_500);

    const turns = queuedTurns(f.lockDirectory);
    const revoked = await f.revoke((results[0] as { grantId: string }).grantId);
    await turns;
    expect(revoked.error).toBeUndefined();
    expect(f.rows('revoke')).toHaveLength(1);
  }, 60_000);

  it('a release queued behind turns of the same process lands once without freezing the loop', async () => {
    const f = fixture(1);
    const seat = await claimedSeat(f);
    // The holder keeps the queued turns pending until the release has joined them.
    const holder = await externalHolder(f.lockDirectory, 2);
    try {
      const { value: released, freezeMs } = await longestFreeze(async () => {
        const turns = queuedTurns(f.lockDirectory);
        const result = await seat.release();
        await turns;
        return result;
      });
      expect(released).not.toHaveProperty('error');
      expect(released).toMatchObject({ conductor: null, claimedBy: null });
      expect(f.rows('release')).toHaveLength(1);
      expect(freezeMs).toBeLessThan(2_500);
    } finally {
      await holder.stop();
    }
  }, 30_000);

  it('a release without a transfer is refused at once and never waits for the lock', async () => {
    const f = fixture(1);
    const seat = await claimedSeat(f);
    const holder = await externalHolder(f.lockDirectory, 20);
    try {
      const startedAt = performance.now();
      expect(await seat.releaseWithoutTransfer()).toEqual({ error: 'conductor-unverified-release' });
      expect(performance.now() - startedAt).toBeLessThan(3_000);
      expect(f.rows('release')).toHaveLength(0);
    } finally {
      await holder.stop();
    }
  }, 30_000);

  it('a grant outwaits another process that holds the lock for a few seconds', async () => {
    const f = fixture(1);
    const holder = await externalHolder(f.lockDirectory, 6);
    try {
      const { value: result, freezeMs } = await longestFreeze(() => f.grant(0));
      expect(result.error ?? result.granted).toBe(true);
      expect(f.rows('grant')).toHaveLength(1);
      expect(freezeMs).toBeLessThan(2_500);
    } finally {
      await holder.stop();
    }
  }, 30_000);

  it('the wait stays bounded by the request budget and a refusal writes nothing', async () => {
    const f = fixture(1);
    const holder = await externalHolder(f.lockDirectory, 20);
    try {
      const startedAt = performance.now();
      const refused = await withRequestLockBudget(
        { deadline: performance.now() + 400 },
        () => f.grant(0),
      );
      expect(refused).toMatchObject({ code: 'mutation_lock_unavailable', retryable: true });
      expect(performance.now() - startedAt).toBeLessThan(3_000);
      expect(f.rows('grant')).toHaveLength(0);
    } finally {
      await holder.stop();
    }
    expect((await f.grant(0)).granted).toBe(true);
    expect(f.rows('grant')).toHaveLength(1);
  }, 30_000);
});
