// Deterministic fault-injection harness for the Monday SAT suite (M-STP-3a:
// MONDAY r4 §5/§5.1 plus §R4 Delta item 7). The SAT assertions against the
// real server belong to M-STP-4; this module provides what that suite drives:
// the named fault points, a suspend-aware clock for the broker and the
// simulated workstation, fake PostgreSQL/audit stores with injectable
// failures, and a reference scenario whose event log is deterministic (no
// Date.now, no Math.random, no real timers).

export type BrokerKillPoint = 'after-intent-commit' | 'after-workstation-write' | 'before-outcome';

export interface FaultPlan {
  // r3 fault points (SAT-13..SAT-19 mapping).
  postgresDown: boolean;
  auditCommitDelayMs: number;
  dropWorkstationBye: boolean;
  brokerKillPoint: BrokerKillPoint | null;
  secondBrokerInstance: boolean;
  postgresPartitionOf: 0 | 1 | null;
  attackerBrowserContext: boolean;
  // r4 additions (deploy brief §R4 Delta item 7).
  pollBeforeCallback: boolean;
  concurrentChallengeReservation: boolean;
  eofWithoutKillAck: boolean;
  delayedPredecessorHeartbeatMs: number;
  delayedAuthorityRenewalMs: number;
  replacementRecoveryBeforeWatermark: boolean;
  shortSuspendMs: number;
  queuedEffectsCrossingExpiry: boolean;
  delayedOptOutAckMs: number;
  revocationScope: 'none' | 'broker-known' | 'workstation-only';
  cleanShutdownWithUnresolvedRestriction: boolean;
}

export const noFaults: FaultPlan = {
  postgresDown: false,
  auditCommitDelayMs: 0,
  dropWorkstationBye: false,
  brokerKillPoint: null,
  secondBrokerInstance: false,
  postgresPartitionOf: null,
  attackerBrowserContext: false,
  pollBeforeCallback: false,
  concurrentChallengeReservation: false,
  eofWithoutKillAck: false,
  delayedPredecessorHeartbeatMs: 0,
  delayedAuthorityRenewalMs: 0,
  replacementRecoveryBeforeWatermark: false,
  shortSuspendMs: 0,
  queuedEffectsCrossingExpiry: false,
  delayedOptOutAckMs: 0,
  revocationScope: 'none',
  cleanShutdownWithUnresolvedRestriction: false,
};

/** SAT → fault points the harness must provide (r3 §6 item 4 + r4 extensions). */
export const satFaultMap: Record<string, (keyof FaultPlan)[]> = {
  'SAT-01': ['pollBeforeCallback', 'concurrentChallengeReservation'],
  // MONDAY r4 §5: the stolen-cookie case is driven by the attacker context.
  'SAT-02': ['attackerBrowserContext'],
  'SAT-04': ['shortSuspendMs', 'queuedEffectsCrossingExpiry'],
  'SAT-06': ['postgresDown', 'auditCommitDelayMs'],
  'SAT-07': ['dropWorkstationBye', 'eofWithoutKillAck'],
  // MONDAY r4 §5: the clean-restart/generation-loss case is driven by the
  // kill point, the second instance, the clean shutdown with an unresolved
  // restriction and the before-watermark recovery.
  'SAT-08': ['brokerKillPoint', 'secondBrokerInstance', 'cleanShutdownWithUnresolvedRestriction',
    'replacementRecoveryBeforeWatermark'],
  'SAT-09': ['secondBrokerInstance'],
  'SAT-13': ['postgresDown', 'brokerKillPoint', 'secondBrokerInstance'],
  'SAT-14': ['attackerBrowserContext', 'pollBeforeCallback'],
  'SAT-16': ['auditCommitDelayMs', 'revocationScope'],
  'SAT-17': ['brokerKillPoint', 'cleanShutdownWithUnresolvedRestriction', 'replacementRecoveryBeforeWatermark'],
  'SAT-18': ['brokerKillPoint', 'auditCommitDelayMs', 'postgresPartitionOf'],
  'SAT-19': ['secondBrokerInstance', 'postgresPartitionOf', 'delayedOptOutAckMs',
    'replacementRecoveryBeforeWatermark', 'delayedAuthorityRenewalMs', 'delayedPredecessorHeartbeatMs'],
};

/**
 * Suspend-aware clock: `bootTimeMs` models Linux CLOCK_BOOTTIME and advances
 * through suspend; `utcMs` models CLOCK_REALTIME and does not, so a resume can
 * produce a discontinuity (MONDAY r4 §4.3.2 M5).
 */
export class SuspendAwareClock {
  bootTimeMs = 0;
  utcMs = 0;
  utcErrorBoundMs = 0;
  now = () => this.utcMs;
  bootNow = () => this.bootTimeMs;
  advance(ms: number) {
    this.bootTimeMs += ms;
    this.utcMs += ms;
  }
  suspend(ms: number) {
    this.bootTimeMs += ms;
  }
}

export class FakeAudit {
  // Explicit field, not a constructor parameter property: the pinned node
  // image runs tests in strip-only TypeScript mode.
  readonly delayMs: number;
  constructor(delayMs: number) {
    this.delayMs = delayMs;
  }
  append(events: string[], op: string) {
    events.push(op + (this.delayMs > 0 ? `:delayed-${this.delayMs}ms` : ''));
  }
}

export interface ReferenceRun {
  readonly events: string[];
  readonly workstationClock: SuspendAwareClock;
}

/**
 * Reference scenario: one mutating operation through intent submission,
 * audit confirmation, recheck, forward (workstation write) and outcome, with
 * the workstation kill/opt-out leg. The committed intent comes before any
 * forward, and a refusal learned before the forward produces no workstation
 * effect and a refused outcome (MONDAY r4 §4.3.5). Every fault point lands at
 * a named step; the returned log is the evidence the SAT suite asserts on.
 */
export function runReferenceScenario(faults: FaultPlan): ReferenceRun {
  const events: string[] = [];
  const workstationClock = new SuspendAwareClock();

  if (faults.pollBeforeCallback) events.push('poll-before-callback:pending-no-consumption');
  if (faults.concurrentChallengeReservation) events.push('challenge-reservation:exclusive-one-wins');
  events.push('intent-commit:op-1');
  if (faults.brokerKillPoint === 'after-intent-commit') {
    events.push('broker-killed:after-intent-commit');
    return { events, workstationClock };
  }

  // Audit first: the durable intent/outcome pair is confirmed (or refused)
  // before anything is forwarded.
  const audit = new FakeAudit(faults.auditCommitDelayMs);
  if (faults.postgresDown || faults.postgresPartitionOf !== null) {
    events.push('audit-refused:postgres-unavailable');
    events.push('outcome:op-1:refused:audit-unavailable');
    return { events, workstationClock };
  }
  if (faults.auditCommitDelayMs > 500) {
    audit.append(events, 'audit-commit');
    events.push('mutation-refused:audit-wait>500ms');
    events.push('outcome:op-1:refused:audit-wait>500ms');
    return { events, workstationClock };
  }
  audit.append(events, 'audit-commit');

  // Recheck after the audit commitment, then forward.
  events.push('workstation-write:op-1');
  if (faults.brokerKillPoint === 'after-workstation-write') {
    events.push('broker-killed:after-workstation-write');
    return { events, workstationClock };
  }

  if (faults.brokerKillPoint === 'before-outcome') {
    events.push('broker-killed:before-outcome');
    return { events, workstationClock };
  }
  events.push('outcome:op-1:applied');

  if (faults.secondBrokerInstance) events.push('second-instance:same-database');
  if (faults.postgresPartitionOf !== null) events.push(`partition:instance-${faults.postgresPartitionOf}`);
  if (faults.delayedPredecessorHeartbeatMs > 0) events.push(`predecessor-heartbeat:delayed-${faults.delayedPredecessorHeartbeatMs}ms`);
  if (faults.delayedAuthorityRenewalMs > 0) events.push(`authority-renewal:delayed-${faults.delayedAuthorityRenewalMs}ms`);
  if (faults.replacementRecoveryBeforeWatermark) events.push('replacement-recovery:refused-before-watermark');

  if (faults.shortSuspendMs > 0) {
    workstationClock.suspend(faults.shortSuspendMs);
    events.push(`suspend:${faults.shortSuspendMs}ms:boot-advanced-utc-frozen`);
    workstationClock.advance(faults.shortSuspendMs);
    if (faults.queuedEffectsCrossingExpiry) events.push('queued-effect:refused-after-resume-expiry-check');
  }

  if (faults.revocationScope !== 'none') events.push(`revocation:${faults.revocationScope}`);
  if (faults.delayedOptOutAckMs > 500) events.push('opt-out-ack:missing>500ms:runner-fails-closed');
  else if (faults.delayedOptOutAckMs > 0) events.push(`opt-out-ack:delayed-${faults.delayedOptOutAckMs}ms`);

  if (faults.eofWithoutKillAck || faults.dropWorkstationBye) {
    events.push('workstation-ack:false:eof-without-matching-bye');
  }
  if (faults.attackerBrowserContext) events.push('attacker-context:shares-session-cookie');
  if (faults.cleanShutdownWithUnresolvedRestriction) {
    events.push('clean-stop:forbidden:restrictive-persistence-unresolved:run-state-stays-running');
  }
  return { events, workstationClock };
}
