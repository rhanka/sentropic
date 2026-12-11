// RG4 (R24): public API and conformance helper for RM-E2. The helper
// passes a conforming PostgreSQL guard and rejects a guard that accepts
// duplicates; RM-E2 calls it from its own test lane (its R22 wiring
// integration lives on the RM-E2 branch, not here).

import { describe, expect, it } from 'vitest';
import {
  runReplayGuardConformance,
  type ReplayGuard,
  type VerifiedReplayProof,
} from '../../src/replay-guard/index.js';
import { makeReplayEnv } from './pg-fixture.js';

describe('RG4 replay-guard conformance helper', () => {
  it('passes a conforming real-PostgreSQL guard', async () => {
    const env = await makeReplayEnv();
    try {
      await expect(runReplayGuardConformance({ guard: env.guard, signedProof: env.signedProof })).resolves.toBeUndefined();
    } finally {
      await env.teardown();
    }
  });

  it('rejects a guard that accepts duplicates', async () => {
    const broken = {
      registerPolicy: () => undefined,
      hasPolicy: () => true,
      applySchema: async () => undefined,
      assertReady: async () => undefined,
      consume: async (proof: VerifiedReplayProof) => ({ outcome: 'accepted' as const, domain: proof.domain }),
      consumeInTransaction: async (proof: VerifiedReplayProof) => ({ outcome: 'accepted' as const, domain: proof.domain }),
      withTransaction: async <T>(operation: (tx: never) => Promise<T>): Promise<T> => operation(undefined as never),
      purgeExpired: async () => 0,
      snapshot: async () => ({ decisions: {}, liveEntries: 0, purgeLagSeconds: 0, ready: true }),
    } satisfies ReplayGuard;
    const signedProof = (over: Partial<VerifiedReplayProof> = {}): VerifiedReplayProof => ({
      tenantId: 'tenant-1',
      meshId: 'mesh-1',
      domain: 'replay-guard-conformance',
      principalId: 'principal-1',
      nonceId: 'nonce-1',
      signedAtIso: new Date().toISOString(),
      ...over,
    });
    await expect(runReplayGuardConformance({ guard: broken, signedProof })).rejects.toThrow('duplicate consumption');
  });
});
