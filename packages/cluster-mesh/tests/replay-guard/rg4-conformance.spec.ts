// RG4 (R24): public API and conformance helper for RM-E2. The helper
// passes a conforming PostgreSQL guard and rejects a guard that accepts
// duplicates; RM-E2 calls it from its own test lane (its R22 wiring
// integration lives on the RM-E2 branch, not here).

import { describe, expect, it } from 'vitest';
import {
  runReplayGuardConformance,
  type ReplayGuard,
  type ReplaySqlSession,
  type VerifiedReplayProof,
} from '../../src/replay-guard/index.js';
import { makeReplayEnv, type ReplayReplica } from './pg-fixture.js';
import { pgEnabled } from '../storage/pg-driver.js';

const makeProcessLocalGuard = (): ReplayGuard => {
  const seen = new Set<string>();
  const tx: ReplaySqlSession = { all: async () => [], run: async () => ({ changes: 0 }) };
  const decide = (proof: VerifiedReplayProof) => {
    if (!proof.nonceId || !proof.principalId || !proof.domain) return { outcome: 'invalid' as const, domain: proof.domain };
    if (Date.parse(proof.signedAtIso) < Date.now() - 300_000) return { outcome: 'expired' as const, domain: proof.domain };
    const key = [proof.tenantId, proof.meshId, proof.domain, proof.principalId, proof.nonceId].join('|');
    if (seen.has(key)) return { outcome: 'replay' as const, domain: proof.domain };
    seen.add(key);
    return { outcome: 'accepted' as const, domain: proof.domain };
  };
  return {
    registerPolicy: () => undefined,
    hasPolicy: () => true,
    applySchema: async () => undefined,
    assertReady: async () => undefined,
    consume: async (proof) => decide(proof),
    consumeInTransaction: async (_tx, proof) => decide(proof),
    withTransaction: async (operation) => operation(tx),
    purgeExpired: async () => 0,
    startPeriodicPurge: () => ({ stop: () => undefined }),
    snapshot: async () => ({ decisions: {}, liveEntries: seen.size, purgeLagSeconds: 0, ready: true, durationBucketsMs: {}, purgeDurationBucketsMs: {}, purgeRuns: 0, purgeFailures: 0 }),
  };
};

describe('RG4 replay-guard conformance helper', () => {
  it.skipIf(!pgEnabled)('passes a conforming real-PostgreSQL guard across replicas and reconstruction', async () => {
    const env = await makeReplayEnv();
    const primary = await env.replica();
    const replica = await env.replica();
    let reconstructed: ReplayReplica | undefined;
    let primaryClosed = false;
    let factoryCalled = false;
    try {
      const target = {
        guard: primary.guard,
        replicaGuard: replica.guard,
        reconstructGuard: async () => {
          expect(primaryClosed).toBe(true);
          factoryCalled = true;
          reconstructed = await env.replica();
          return reconstructed.guard;
        },
        signedProof: env.signedProof,
        closePrimaryPool: async () => {
          await primary.close();
          primaryClosed = true;
        },
      };
      await expect(runReplayGuardConformance(target)).resolves.toBeUndefined();
      expect(factoryCalled).toBe(true);
    } finally {
      if (!primaryClosed) await primary.close().catch(() => undefined);
      await replica.close().catch(() => undefined);
      await reconstructed?.close().catch(() => undefined);
      await env.teardown();
    }
  });

  it.each([1, 2.5, 65, Infinity, NaN])('rejects a concurrency value of %s before running qualification', async (concurrentAttempts) => {
    const target = {
      guard: makeProcessLocalGuard(),
      replicaGuard: makeProcessLocalGuard(),
      reconstructGuard: async () => makeProcessLocalGuard(),
      signedProof: () => { throw new Error('qualification started'); },
      closePrimaryPool: async () => undefined,
      concurrentAttempts,
    };
    await expect(runReplayGuardConformance(target)).rejects.toThrow(/concurrentAttempts/);
  });

  it('rejects a process-local guard that cannot survive cross-replica checks', async () => {
    let seq = 0;
    const signedProof = (over: Partial<VerifiedReplayProof> = {}): VerifiedReplayProof => ({
      tenantId: 'tenant-1',
      meshId: 'mesh-1',
      domain: 'replay-guard-conformance',
      principalId: 'principal-1',
      nonceId: `local-${(seq += 1)}`,
      signedAtIso: new Date().toISOString(),
      ...over,
    });
    await expect(
      runReplayGuardConformance({
        guard: makeProcessLocalGuard(),
        replicaGuard: makeProcessLocalGuard(),
        reconstructGuard: async () => makeProcessLocalGuard(),
        signedProof,
        closePrimaryPool: async () => undefined,
      }),
    ).rejects.toThrow(/cross-replica/);
  });

  it('rejects a guard that accepts duplicates', async () => {
    const makeDuplicateAcceptingGuard = (): ReplayGuard => ({
      registerPolicy: () => undefined,
      hasPolicy: () => true,
      applySchema: async () => undefined,
      assertReady: async () => undefined,
      consume: async (proof: VerifiedReplayProof) => ({ outcome: 'accepted' as const, domain: proof.domain }),
      consumeInTransaction: async (_tx, proof: VerifiedReplayProof) => ({ outcome: 'accepted' as const, domain: proof.domain }),
      withTransaction: async <T>(operation: (tx: never) => Promise<T>): Promise<T> => operation(undefined as never),
      purgeExpired: async () => 0,
      startPeriodicPurge: () => ({ stop: () => undefined }),
      snapshot: async () => ({ decisions: {}, liveEntries: 0, purgeLagSeconds: 0, ready: true, durationBucketsMs: {}, purgeDurationBucketsMs: {}, purgeRuns: 0, purgeFailures: 0 }),
    });
    const signedProof = (over: Partial<VerifiedReplayProof> = {}): VerifiedReplayProof => ({
      tenantId: 'tenant-1',
      meshId: 'mesh-1',
      domain: 'replay-guard-conformance',
      principalId: 'principal-1',
      nonceId: 'nonce-1',
      signedAtIso: new Date().toISOString(),
      ...over,
    });
    await expect(
      runReplayGuardConformance({
        guard: makeDuplicateAcceptingGuard(),
        replicaGuard: makeDuplicateAcceptingGuard(),
        reconstructGuard: async () => makeDuplicateAcceptingGuard(),
        signedProof,
        closePrimaryPool: async () => undefined,
      }),
    ).rejects.toThrow('duplicate consumption');
  });
});
