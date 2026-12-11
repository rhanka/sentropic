import type { ReplayGuard, VerifiedReplayProof } from './contract.js';

// R24 conformance helper (RG4): the contract RM-E2 calls to qualify its
// replay-guard wiring before the R22 integration goes live. It exercises
// duplicate refusal, namespace isolation, invalid proof refusal and
// expiry refusal against the guard under test, and throws on the first
// violation. The caller supplies proofs built by its trusted
// verification adapter from authenticated claims.

export interface ReplayGuardConformanceTarget {
  readonly guard: ReplayGuard;
  /** Builds a fresh verified proof (fresh nonce and signedAt per call). */
  signedProof(over?: Partial<VerifiedReplayProof>): VerifiedReplayProof;
}

const CONFORMANCE_DOMAIN = 'replay-guard-conformance';
const CONFORMANCE_ALT_DOMAIN = 'replay-guard-conformance-alt';

const expectOutcome = async (
  target: ReplayGuardConformanceTarget,
  label: string,
  proof: VerifiedReplayProof,
  expected: string,
): Promise<void> => {
  const decision = await target.guard.consume(proof);
  if (decision.outcome !== expected) {
    throw new Error(`replay-guard conformance: ${label} expected ${expected}, got ${decision.outcome}`);
  }
};

export const runReplayGuardConformance = async (target: ReplayGuardConformanceTarget): Promise<void> => {
  const { guard } = target;
  guard.registerPolicy({ domain: CONFORMANCE_DOMAIN });
  guard.registerPolicy({ domain: CONFORMANCE_ALT_DOMAIN });
  await guard.assertReady();
  const base = target.signedProof({ domain: CONFORMANCE_DOMAIN });
  await expectOutcome(target, 'first consumption', base, 'accepted');
  await expectOutcome(target, 'duplicate consumption', base, 'replay');
  await expectOutcome(target, 'tenant isolation', { ...base, tenantId: `${base.tenantId}-other` }, 'accepted');
  await expectOutcome(target, 'mesh isolation', { ...base, meshId: `${base.meshId}-other` }, 'accepted');
  await expectOutcome(target, 'domain isolation', { ...base, domain: CONFORMANCE_ALT_DOMAIN }, 'accepted');
  await expectOutcome(target, 'principal isolation', { ...base, principalId: `${base.principalId}-other` }, 'accepted');
  await expectOutcome(target, 'empty nonce refusal', target.signedProof({ domain: CONFORMANCE_DOMAIN, nonceId: '' }), 'invalid');
  const expiredProof = target.signedProof({
    domain: CONFORMANCE_DOMAIN,
    signedAtIso: new Date(Date.parse(base.signedAtIso) - 3_600_000).toISOString(),
  });
  await expectOutcome(target, 'expired proof refusal', expiredProof, 'expired');
};
