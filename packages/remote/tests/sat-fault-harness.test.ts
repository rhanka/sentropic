import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  type FaultPlan, noFaults, runReferenceScenario, satFaultMap, SuspendAwareClock,
} from './fixtures/sat/harness.ts';

// M-STP-3a: the harness provides the fault points the SAT suite drives
// (MONDAY r4 §5/§5.1, deploy brief §R4 Delta item 7). These tests pin the
// harness itself: full fault coverage, deterministic logs and the
// suspend-aware clock semantics the M5 clock qualification relies on.

test('every fault-driven SAT case maps to harness fault points', () => {
  // The harness provides fault points for the 13 fault-driven cases (MONDAY
  // r4 §5/§5.1, deploy brief §R4 Delta item 7): SAT-02 is the stolen-cookie
  // case driven by the attacker-browser-context fault, and SAT-08 is the
  // clean-restart/generation-loss case driven by the kill-point,
  // second-instance, clean-shutdown and recovery-before-watermark faults.
  // The remaining six cases have no harness entry, one line each:
  // SAT-03: predicate case — no fault point to drive, assertion only.
  // SAT-05: fixture case — no fault point to drive, fixture setup only.
  // SAT-10: fixture case — no fault point to drive, fixture setup only.
  // SAT-11: live-only case — drivable only against the real server, not the harness.
  // SAT-12: live-only case — drivable only against the real server, not the harness.
  // SAT-15: live-only case — executed on the real activation workstation, live in Wave 3, with no deploy-side fault point to drive.
  const expected = [
    'SAT-01', 'SAT-02', 'SAT-04', 'SAT-06', 'SAT-07', 'SAT-08', 'SAT-09',
    'SAT-13', 'SAT-14', 'SAT-16', 'SAT-17', 'SAT-18', 'SAT-19',
  ];
  for (const sat of expected) {
    const faults = satFaultMap[sat];
    assert.ok(Array.isArray(faults) && faults.length > 0, sat + ' has fault points');
    for (const fault of faults) {
      assert.ok(fault in noFaults, sat + ' fault ' + fault + ' exists in the FaultPlan');
    }
  }
  // The r4 extensions are all reachable through the map.
  for (const fault of ['pollBeforeCallback', 'concurrentChallengeReservation', 'eofWithoutKillAck',
    'delayedPredecessorHeartbeatMs', 'replacementRecoveryBeforeWatermark', 'shortSuspendMs',
    'queuedEffectsCrossingExpiry', 'delayedOptOutAckMs', 'revocationScope',
    'cleanShutdownWithUnresolvedRestriction'] as (keyof FaultPlan)[]) {
    assert.ok(Object.values(satFaultMap).some((list) => list.includes(fault)), fault + ' is mapped');
  }
});

test('the reference scenario is deterministic: identical faults, identical log', () => {
  const faults: FaultPlan = {
    ...noFaults,
    auditCommitDelayMs: 120,
    secondBrokerInstance: true,
    delayedOptOutAckMs: 700,
    shortSuspendMs: 4_000,
    queuedEffectsCrossingExpiry: true,
  };
  const first = runReferenceScenario(faults);
  const second = runReferenceScenario(faults);
  assert.deepEqual(first.events, second.events);
  assert.deepEqual(runReferenceScenario(noFaults).events, runReferenceScenario({ ...noFaults }).events);
});

test('the no-fault baseline commits intent and audit before the forward, then the outcome', () => {
  const { events } = runReferenceScenario(noFaults);
  assert.deepEqual(events, ['intent-commit:op-1', 'audit-commit', 'workstation-write:op-1', 'outcome:op-1:applied']);
});

test('SIGKILL between chosen steps stops the scenario at exactly that step', () => {
  for (const [point, marker] of [
    ['after-intent-commit', 'broker-killed:after-intent-commit'],
    ['after-workstation-write', 'broker-killed:after-workstation-write'],
    ['before-outcome', 'broker-killed:before-outcome'],
  ] as const) {
    const { events } = runReferenceScenario({ ...noFaults, brokerKillPoint: point });
    assert.equal(events.at(-1), marker);
    assert.ok(!events.some((event) => event.startsWith('outcome:')), 'no outcome after the kill point');
    if (point === 'after-intent-commit') {
      assert.ok(!events.some((event) => event.startsWith('workstation-write')), 'no forward before the audit confirmation');
    }
  }
});

test('database outage and audit delay above 500 ms refuse the mutation with no forward', () => {
  assert.ok(runReferenceScenario({ ...noFaults, postgresDown: true }).events
    .includes('audit-refused:postgres-unavailable'));
  assert.ok(runReferenceScenario({ ...noFaults, postgresPartitionOf: 1 }).events
    .some((event) => event === 'audit-refused:postgres-unavailable' || event.startsWith('partition:')));
  const delayed = runReferenceScenario({ ...noFaults, auditCommitDelayMs: 600 }).events;
  assert.ok(delayed.includes('mutation-refused:audit-wait>500ms'));
  const fast = runReferenceScenario({ ...noFaults, auditCommitDelayMs: 120 }).events;
  assert.ok(!fast.includes('mutation-refused:audit-wait>500ms'));
  assert.ok(fast.includes('audit-commit:delayed-120ms'));
  assert.ok(fast.includes('workstation-write:op-1'), 'a committed audit still forwards');
  assert.ok(fast.includes('outcome:op-1:applied'));
});

test('a refused mutation produces no workstation write and no applied outcome', () => {
  // The suite must prove the absence of unauthorized effects, not merely the
  // presence of a refusal marker.
  for (const faults of [
    { ...noFaults, postgresDown: true },
    { ...noFaults, postgresPartitionOf: 1 as const },
    { ...noFaults, auditCommitDelayMs: 600 },
  ]) {
    const { events } = runReferenceScenario(faults);
    assert.ok(!events.some((event) => event.startsWith('workstation-write')),
      'no forward after a refusal: ' + JSON.stringify(events));
    assert.ok(!events.some((event) => event === 'outcome:op-1:applied'),
      'no applied outcome after a refusal: ' + JSON.stringify(events));
    assert.ok(events.some((event) => event.startsWith('outcome:op-1:refused')),
      'a refused outcome is recorded: ' + JSON.stringify(events));
    assert.ok(events.indexOf('intent-commit:op-1') < events.findIndex((event) => event.startsWith('audit-')),
      'the intent is committed before the audit attempt');
  }
});

test('EOF without a matching bye is never an acknowledgement', () => {
  for (const fault of ['eofWithoutKillAck', 'dropWorkstationBye'] as const) {
    const { events } = runReferenceScenario({ ...noFaults, [fault]: true });
    assert.ok(events.includes('workstation-ack:false:eof-without-matching-bye'), fault);
  }
  assert.ok(!runReferenceScenario(noFaults).events.some((event) => event.startsWith('workstation-ack')));
});

test('a short suspend advances boot time through suspend and freezes UTC', () => {
  const clock = new SuspendAwareClock();
  clock.advance(1_000);
  clock.suspend(4_000);
  assert.equal(clock.bootNow(), 5_000, 'CLOCK_BOOTTIME advances through suspend');
  assert.equal(clock.now(), 1_000, 'CLOCK_REALTIME does not');
  const { events, workstationClock } = runReferenceScenario({ ...noFaults, shortSuspendMs: 4_000, queuedEffectsCrossingExpiry: true });
  assert.ok(events.includes('suspend:4000ms:boot-advanced-utc-frozen'));
  assert.ok(events.includes('queued-effect:refused-after-resume-expiry-check'));
  assert.equal(workstationClock.bootNow(), 8_000);
  assert.equal(workstationClock.now(), 4_000);
});

test('replacement recovery before the watermark and delayed renewals are recorded', () => {
  const { events } = runReferenceScenario({
    ...noFaults,
    replacementRecoveryBeforeWatermark: true,
    delayedPredecessorHeartbeatMs: 3_000,
    delayedAuthorityRenewalMs: 6_000,
  });
  assert.ok(events.includes('replacement-recovery:refused-before-watermark'));
  assert.ok(events.includes('predecessor-heartbeat:delayed-3000ms'));
  assert.ok(events.includes('authority-renewal:delayed-6000ms'));
});

test('opt-out acknowledgement beyond 500 ms fails the runner closed', () => {
  assert.ok(runReferenceScenario({ ...noFaults, delayedOptOutAckMs: 700 }).events
    .includes('opt-out-ack:missing>500ms:runner-fails-closed'));
  assert.ok(runReferenceScenario({ ...noFaults, delayedOptOutAckMs: 200 }).events
    .includes('opt-out-ack:delayed-200ms'));
});

test('revocation scope distinguishes broker-known from workstation-only', () => {
  assert.ok(runReferenceScenario({ ...noFaults, revocationScope: 'broker-known' }).events
    .includes('revocation:broker-known'));
  assert.ok(runReferenceScenario({ ...noFaults, revocationScope: 'workstation-only' }).events
    .includes('revocation:workstation-only'));
});

test('clean shutdown with unresolved restrictive persistence writes no clean marker', () => {
  const { events } = runReferenceScenario({ ...noFaults, cleanShutdownWithUnresolvedRestriction: true });
  assert.ok(events.includes('clean-stop:forbidden:restrictive-persistence-unresolved:run-state-stays-running'));
});
