import type { ReplayGuard, VerifiedReplayProof } from './contract.js';

// R24 wiring smoke test (RG4). Callers provision independent replica clients
// over the same storage and issue proofs through their verification adapter.
// Qualification of separate processes and database recovery is operational.

export interface ReplayGuardConformanceTarget {
  readonly guard: ReplayGuard;
  /** Independent guard instance/pool over the same storage (another replica). */
  readonly replicaGuard: ReplayGuard;
  /** Opens a fresh client and constructs its guard after the primary closes. */
  reconstructGuard(): Promise<ReplayGuard>;
  /** Builds a fresh verified proof (fresh nonce and signedAt per call). */
  signedProof(over?: Partial<VerifiedReplayProof>): VerifiedReplayProof;
  /** Closes the primary guard's pool; mandatory, called before reconstruction. */
  closePrimaryPool(): Promise<void>;
  /** Concurrent attempts across two replicas, an integer from 2 to 64 (default 8). */
  readonly concurrentAttempts?: number;
}

const CONFORMANCE_DOMAIN = 'replay-guard-conformance';
const CONFORMANCE_ALT_DOMAIN = 'replay-guard-conformance-alt';
const DEFAULT_CONCURRENT_ATTEMPTS = 8;
const MAX_CONCURRENT_ATTEMPTS = 64;

const prepareGuard = async (guard: ReplayGuard): Promise<void> => {
  guard.registerPolicy({ domain: CONFORMANCE_DOMAIN });
  guard.registerPolicy({ domain: CONFORMANCE_ALT_DOMAIN });
  await guard.assertReady();
};

const expectOutcome = async (
  guard: ReplayGuard,
  label: string,
  proof: VerifiedReplayProof,
  expected: string,
): Promise<void> => {
  const decision = await guard.consume(proof);
  if (decision.outcome !== expected) {
    throw new Error(`replay-guard conformance: ${label} expected ${expected}, got ${decision.outcome}`);
  }
};

export const runReplayGuardConformance = async (target: ReplayGuardConformanceTarget): Promise<void> => {
  const { guard, replicaGuard } = target;
  const attempts = target.concurrentAttempts ?? DEFAULT_CONCURRENT_ATTEMPTS;
  if (!Number.isInteger(attempts) || attempts < 2 || attempts > MAX_CONCURRENT_ATTEMPTS) {
    throw new Error(`replay-guard conformance: concurrentAttempts must be an integer in 2..${MAX_CONCURRENT_ATTEMPTS}`);
  }
  if (guard === replicaGuard) {
    throw new Error('replay-guard conformance: primary and replica must have independent clients');
  }
  await prepareGuard(guard);
  await prepareGuard(replicaGuard);
  const base = target.signedProof({ domain: CONFORMANCE_DOMAIN });
  await expectOutcome(guard, 'first consumption', base, 'accepted');
  await expectOutcome(guard, 'duplicate consumption', base, 'replay');
  const sameNonce = { nonceId: base.nonceId, signedAtIso: base.signedAtIso };
  await expectOutcome(
    guard,
    'tenant isolation',
    target.signedProof({ domain: CONFORMANCE_DOMAIN, tenantId: `${base.tenantId}-other`, ...sameNonce }),
    'accepted',
  );
  await expectOutcome(
    guard,
    'mesh isolation',
    target.signedProof({ domain: CONFORMANCE_DOMAIN, meshId: `${base.meshId}-other`, ...sameNonce }),
    'accepted',
  );
  await expectOutcome(
    guard,
    'domain isolation',
    target.signedProof({ domain: CONFORMANCE_ALT_DOMAIN, ...sameNonce }),
    'accepted',
  );
  await expectOutcome(
    guard,
    'principal isolation',
    target.signedProof({ domain: CONFORMANCE_DOMAIN, principalId: `${base.principalId}-other`, ...sameNonce }),
    'accepted',
  );
  await expectOutcome(guard, 'empty nonce refusal', target.signedProof({ domain: CONFORMANCE_DOMAIN, nonceId: '' }), 'invalid');
  const expiredProof = target.signedProof({
    domain: CONFORMANCE_DOMAIN,
    signedAtIso: new Date(Date.parse(base.signedAtIso) - 3_600_000).toISOString(),
  });
  await expectOutcome(guard, 'expired proof refusal', expiredProof, 'expired');
  // Concurrent consumption across two independent replicas: exactly one winner,
  // every other attempt replayed. A per-process cache cannot satisfy this.
  const contended = target.signedProof({ domain: CONFORMANCE_DOMAIN });
  const decisions = await Promise.all(
    Array.from({ length: attempts }, (_, index) => (index % 2 === 0 ? guard : replicaGuard).consume(contended)),
  );
  const accepted = decisions.filter((decision) => decision.outcome === 'accepted').length;
  const replayed = decisions.filter((decision) => decision.outcome === 'replay').length;
  if (accepted !== 1 || replayed !== attempts - 1) {
    throw new Error(
      `replay-guard conformance: cross-replica concurrent consumption accepted ${accepted} and replayed ${replayed} of ${attempts}, expected exactly 1 accepted and ${attempts - 1} replays`,
    );
  }
  const crossProof = target.signedProof({ domain: CONFORMANCE_DOMAIN });
  await expectOutcome(guard, 'cross-replica first consumption', crossProof, 'accepted');
  await expectOutcome(replicaGuard, 'cross-replica replay refusal', crossProof, 'replay');
  const reverseProof = target.signedProof({ domain: CONFORMANCE_DOMAIN });
  await expectOutcome(replicaGuard, 'cross-replica reverse first consumption', reverseProof, 'accepted');
  await expectOutcome(guard, 'cross-replica reverse replay refusal', reverseProof, 'replay');
  // Reconstruction is only meaningful once the primary storage is gone.
  const restartProof = target.signedProof({ domain: CONFORMANCE_DOMAIN });
  await expectOutcome(guard, 'reconstruction first consumption', restartProof, 'accepted');
  await target.closePrimaryPool();
  await expectOutcome(
    guard,
    'closed primary fails closed',
    target.signedProof({ domain: CONFORMANCE_DOMAIN }),
    'unavailable',
  );
  await expectOutcome(replicaGuard, 'replica survives primary closure', restartProof, 'replay');
  const reconstructedGuard = await target.reconstructGuard();
  if (reconstructedGuard === guard || reconstructedGuard === replicaGuard) {
    throw new Error('replay-guard conformance: reconstruction must open an independent client');
  }
  await prepareGuard(reconstructedGuard);
  await expectOutcome(reconstructedGuard, 'reconstructed guard replay refusal', restartProof, 'replay');
};
