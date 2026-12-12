import type { ReplayGuard, VerifiedReplayProof } from './contract.js';

// R24 conformance helper (RG4): the contract RM-E2 calls to qualify its
// replay-guard wiring before the R22 integration goes live. It requires three
// *independent* guard instances over the same storage, then proves duplicate
// refusal, namespace isolation, invalid and expiry refusal, exactly one winner
// under concurrent cross-replica consumption, cross-replica replay refusal, and
// — after the primary pool is mandatorily closed — that consumption fails
// closed as unavailable while the reconstructed guard still refuses the proof.
// A process-local implementation passes the sequential checks but cannot pass
// the cross-replica ones. Every proof is issued by the caller's trusted
// verification adapter through `signedProof` claims; proof fields are never
// mutated after issuance.

export interface ReplayGuardConformanceTarget {
  readonly guard: ReplayGuard;
  /** Independent guard instance/pool over the same storage (another replica). */
  readonly replicaGuard: ReplayGuard;
  /** Separate guard instance, valid only for the post-closure reconstruction check. */
  readonly reconstructedGuard: ReplayGuard;
  /** Builds a fresh verified proof (fresh nonce and signedAt per call). */
  signedProof(over?: Partial<VerifiedReplayProof>): VerifiedReplayProof;
  /** Closes the primary guard's pool; mandatory, called before reconstruction. */
  closePrimaryPool(): Promise<void>;
  /** Concurrent consumption attempts across the two live replicas (default 8). */
  readonly concurrentAttempts?: number;
}

const CONFORMANCE_DOMAIN = 'replay-guard-conformance';
const CONFORMANCE_ALT_DOMAIN = 'replay-guard-conformance-alt';
const DEFAULT_CONCURRENT_ATTEMPTS = 8;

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
  const { guard, replicaGuard, reconstructedGuard } = target;
  // One process-local instance supplied three times is not a replica topology.
  if (guard === replicaGuard || guard === reconstructedGuard || replicaGuard === reconstructedGuard) {
    throw new Error(
      'replay-guard conformance: guard, replicaGuard and reconstructedGuard must be independent instances',
    );
  }
  for (const candidate of [guard, replicaGuard, reconstructedGuard]) {
    candidate.registerPolicy({ domain: CONFORMANCE_DOMAIN });
    candidate.registerPolicy({ domain: CONFORMANCE_ALT_DOMAIN });
    await candidate.assertReady();
  }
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
  const attempts = target.concurrentAttempts ?? DEFAULT_CONCURRENT_ATTEMPTS;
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
  await expectOutcome(reconstructedGuard, 'reconstructed guard replay refusal', restartProof, 'replay');
};
