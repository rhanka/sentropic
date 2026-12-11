import type { ReplayGuard, VerifiedReplayProof } from './contract.js';

// R24 conformance helper (RG4): the contract RM-E2 calls to qualify its
// replay-guard wiring before the R22 integration goes live. It exercises
// duplicate refusal, namespace isolation, invalid and expiry refusal on
// the primary guard, then cross-replica refusal (a second independent
// guard instance over the same storage) and refusal by a reconstructed
// guard after the primary pool is closed. A process-local implementation
// passes the sequential checks but fails the cross-replica ones. Every
// proof is issued by the caller's trusted verification adapter through
// `signedProof` claims; proof fields are never mutated after issuance.

export interface ReplayGuardConformanceTarget {
  readonly guard: ReplayGuard;
  /** Independent guard instance/pool over the same storage (another replica). */
  readonly replicaGuard: ReplayGuard;
  /** Fresh guard instance used only after the primary pool is closed. */
  readonly reconstructedGuard: ReplayGuard;
  /** Builds a fresh verified proof (fresh nonce and signedAt per call). */
  signedProof(over?: Partial<VerifiedReplayProof>): VerifiedReplayProof;
  /** Closes the primary guard's pool; called before the reconstruction check. */
  closePrimaryPool?: () => Promise<void>;
}

const CONFORMANCE_DOMAIN = 'replay-guard-conformance';
const CONFORMANCE_ALT_DOMAIN = 'replay-guard-conformance-alt';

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
  const crossProof = target.signedProof({ domain: CONFORMANCE_DOMAIN });
  await expectOutcome(guard, 'cross-replica first consumption', crossProof, 'accepted');
  await expectOutcome(replicaGuard, 'cross-replica replay refusal', crossProof, 'replay');
  const reverseProof = target.signedProof({ domain: CONFORMANCE_DOMAIN });
  await expectOutcome(replicaGuard, 'cross-replica reverse first consumption', reverseProof, 'accepted');
  await expectOutcome(guard, 'cross-replica reverse replay refusal', reverseProof, 'replay');
  const restartProof = target.signedProof({ domain: CONFORMANCE_DOMAIN });
  await expectOutcome(guard, 'reconstruction first consumption', restartProof, 'accepted');
  if (target.closePrimaryPool) await target.closePrimaryPool();
  await expectOutcome(reconstructedGuard, 'reconstructed guard replay refusal', restartProof, 'replay');
};
