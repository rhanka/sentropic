import type { BrokerGeneration, BrokerGenerationState } from '../../../src/server/broker-generation.ts';
import type { Clock } from './scenario.ts';

/**
 * r4 §4.3.9: a runtime without PostgreSQL cannot claim a broker generation,
 * and an unclaimed generation keeps `/trunk/v1` closed. Tests that drive a
 * live trunk inject this claimed, barrier-complete stand-in.
 */
export function fakeClaimedBrokerGeneration(clock: Clock): BrokerGeneration {
  const state = (): BrokerGenerationState => ({
    confirmed: true,
    brokerGeneration: 1,
    bootId: 'boot-test',
    runState: 'running',
    recoveryRequiredAtBoot: false,
    confirmedAgeMs: 0,
    superseded: false,
    stateGeneration: 1,
    fencedThroughGeneration: 0,
    authorityExpiresAtMs: clock.now() + 6_000,
    authorityBootDeadline: null,
    barrierPending: false,
    barrierComplete: true,
    clockUnqualified: false,
  });
  return {
    claim: async () => ({
      kind: 'claimed',
      claim: {
        brokerGeneration: 1,
        bootId: 'boot-test',
        recoveryRequired: false,
        killed: false,
        quarantined: false,
        revokedNodeFingerprints: [],
        stateGeneration: 1,
        fencedThroughGeneration: 0,
      },
    }),
    start: () => {},
    isConfirmed: () => true,
    authorityValid: () => true,
    barrierComplete: () => true,
    checkClockContinuity: () => true,
    state,
    markCleanStop: async () => true,
    stop: () => {},
    close: async () => {},
  };
}
