import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ControlLatchName } from '../src/broker/protocol.ts';
import {
  controlSummaryOf,
  hasRestrictiveLatch,
  isDecimalStateGeneration,
  readConnStateHint,
  readControlLatches,
  recoveryExecutePath,
} from '../src/ui/catalogue/conn-state.ts';
import { readKillResult } from '../src/ui/session-controls/kill.ts';

// r4 §2.4 step 0: the complete conn.state contract — ordered latch array, scalar `control`
// summary, `recoveryAvailable` and `brokerFencePending` hints, required-but-nullable generation.
function latchSet(names: readonly ControlLatchName[]) {
  return {
    killed: names.includes('killed'),
    quarantined: names.includes('quarantined'),
    recoveryRequired: names.includes('recovery-required'),
  };
}

function connStateFrame(names: readonly ControlLatchName[], extra: Record<string, unknown> = {}) {
  return {
    t: 'conn.state', ch: 0, mode: 'restricted', control: controlSummaryOf(latchSet(names)), controlGrant: false,
    latches: [...names], recoveryAvailable: false, brokerFencePending: false, persisted: false,
    stateGeneration: null,
    ...extra,
  };
}

test('should keep only the stop reason and epoch time, independently of a temporary control outage', () => {
  const frame = connStateFrame([], { reason: 'broker-generation-unconfirmed', brokerFencePending: true });
  const empty = readConnStateHint(frame)!;
  assert.equal(empty.reason, 'broker-generation-unconfirmed');
  assert.equal(readConnStateHint({ ...frame, reason: 'broker-superseded' })?.reason, 'broker-superseded');
  assert.equal(Object.hasOwn(empty, 'lastStop'), false);
  for (const reason of ['owner-kill', 'recovery']) {
    const lastStop = { reason, at: 1_798_087_250_000 };
    assert.deepEqual(readConnStateHint({ ...frame, lastStop: { ...lastStop, other: 'ignore' } })?.lastStop, lastStop);
  }
  for (const lastStop of [null, { reason: 'unknown', at: 1 }, { reason: 'recovery', at: -1 },
    { reason: 'owner-kill', at: '1' }, { reason: 'recovery', at: 2.5 }]) {
    assert.equal(readConnStateHint({ ...frame, lastStop })?.lastStop, undefined);
  }
});

test('should read the latch set from conn.state and cross-check the scalar control summary', () => {
  const hint = readConnStateHint(connStateFrame(
    ['killed', 'recovery-required'],
    { stateGeneration: '42' },
  ));
  assert.deepEqual(hint?.latches, { killed: true, quarantined: false, recoveryRequired: true });
  assert.equal(hint?.mode, 'restricted');
  assert.equal(hint?.persisted, false);
  assert.equal(hint?.stateGeneration, '42');
  assert.equal(hint?.control, 'killed', 'killed wins the priority summary over recovery-required');
  assert.equal(hint?.recoveryAvailable, false);
  assert.equal(hint?.brokerFencePending, false);
  assert.equal(hasRestrictiveLatch(hint!.latches), true);

  // A scalar `control` without the latch set is not the wire: the latch set is required.
  assert.equal(readConnStateHint({
    t: 'conn.state', ch: 0, mode: 'full', control: 'killed', controlGrant: true,
    recoveryAvailable: true, brokerFencePending: false, persisted: true,
  }), null);
  // A scalar summary that contradicts the latch set is dropped: compatibility only, never authority.
  assert.equal(readConnStateHint(connStateFrame(
    [],
    { mode: 'full', control: 'killed', controlGrant: true, recoveryAvailable: true, persisted: true },
  )), null);
  // Unknown, duplicated or non-string latch entries are dropped, as is the pre-r4 object shape.
  assert.equal(readConnStateHint({
    t: 'conn.state', ch: 0, mode: 'full', control: 'active', controlGrant: true,
    latches: ['killed', 'bogus'], recoveryAvailable: true, brokerFencePending: false, persisted: true,
    stateGeneration: null,
  }), null);
  assert.equal(readConnStateHint({
    t: 'conn.state', ch: 0, mode: 'full', control: 'killed', controlGrant: true,
    latches: ['killed', 'killed'], recoveryAvailable: true, brokerFencePending: false, persisted: true,
    stateGeneration: null,
  }), null);
  assert.equal(readConnStateHint({
    t: 'conn.state', ch: 0, mode: 'full', control: 'active', controlGrant: true,
    latches: 'killed', recoveryAvailable: true, brokerFencePending: false, persisted: true,
    stateGeneration: null,
  }), null);
  assert.equal(readControlLatches({ killed: true, quarantined: false, recoveryRequired: false }), null);
  assert.equal(readControlLatches(['killed', 'killed']), null);
  assert.deepEqual(readControlLatches(['quarantined', 'killed']),
    { killed: true, quarantined: true, recoveryRequired: false }, 'order is preserved as a set');
  // The r4 hint fields are required: a frame without them is dropped.
  assert.equal(readConnStateHint({
    t: 'conn.state', ch: 0, mode: 'full', control: 'active', controlGrant: true,
    latches: [], persisted: true,
  }), null);
  // No latch set means no restrictive transition.
  const clear = readConnStateHint(connStateFrame(
    [],
    { mode: 'full', control: 'active', controlGrant: true, recoveryAvailable: true, persisted: true },
  ));
  assert.equal(hasRestrictiveLatch(clear!.latches), false);
  assert.equal(clear?.control, 'active');
});

test('should derive every control summary with the priority killed, quarantined, recovery-required, active', () => {
  assert.equal(controlSummaryOf({ killed: true, quarantined: true, recoveryRequired: true }), 'killed');
  assert.equal(controlSummaryOf({ killed: false, quarantined: true, recoveryRequired: true }), 'quarantined');
  assert.equal(controlSummaryOf({ killed: false, quarantined: false, recoveryRequired: true }), 'recovery-required');
  assert.equal(controlSummaryOf({ killed: false, quarantined: false, recoveryRequired: false }), 'active');
  // Independent latch combinations are all readable on the wire.
  const combo = readConnStateHint(connStateFrame(
    ['quarantined', 'recovery-required'],
    { control: 'quarantined', stateGeneration: '9007199254740993' },
  ));
  assert.equal(combo?.control, 'quarantined');
  assert.equal(combo?.latches.quarantined && combo.latches.recoveryRequired, true, 'each latch stays listed separately');
  // The predecessor-barrier hints ride on the same frame.
  const barrier = readConnStateHint(connStateFrame(
    ['recovery-required'],
    { control: 'recovery-required', recoveryAvailable: false, brokerFencePending: true },
  ));
  assert.equal(barrier?.brokerFencePending, true);
  assert.equal(barrier?.recoveryAvailable, false);
  assert.equal(readConnStateHint(connStateFrame(
    [],
    { control: 'active', controlGrant: true, recoveryAvailable: true, brokerFencePending: 'yes', persisted: true, mode: 'full' },
  )), null, 'brokerFencePending must be a boolean');
  // A missing stateGeneration is not the r4 wire: the field is required but nullable.
  const { stateGeneration: _dropped, ...withoutGeneration } = connStateFrame([]);
  assert.equal(readConnStateHint(withoutGeneration), null, 'stateGeneration is required');
});

test('should treat stateGeneration as a decimal string and never a JS number', () => {
  // Above Number.MAX_SAFE_INTEGER: a JS number would silently round, the string must not.
  const big = '9007199254740993';
  assert.equal(isDecimalStateGeneration(big), true);
  assert.equal(readConnStateHint(connStateFrame(
    ['killed'],
    { control: 'killed', stateGeneration: big },
  ))?.stateGeneration, big);
  // A JSON number is rejected on the wire even when it is a safe integer.
  assert.equal(readConnStateHint(connStateFrame(
    ['killed'],
    { control: 'killed', stateGeneration: 9007199254740993 },
  )), null);
  assert.equal(isDecimalStateGeneration('0x10'), false);
  assert.equal(isDecimalStateGeneration('1e3'), false);
  assert.equal(isDecimalStateGeneration(' 12'), false);
  assert.equal(isDecimalStateGeneration(''), false);
  assert.equal(isDecimalStateGeneration(12), false);
  // null is the available-but-unknown generation, not a decimal string — but a valid hint field.
  assert.equal(isDecimalStateGeneration(null), false);
  assert.notEqual(readConnStateHint(connStateFrame(
    ['killed'],
    { control: 'killed', stateGeneration: null },
  )), null, 'null generation is accepted');
  assert.equal(readConnStateHint(connStateFrame(
    ['killed'],
    { control: 'killed', stateGeneration: undefined },
  )), null, 'a missing generation is dropped');
});

test('should read the verbatim r4 conn.state frame with an ordered latch array and null generation', () => {
  // Frozen r4 frame (§2.4 step 0): array latches, null generation, compat control summary.
  const hint = readConnStateHint({
    t: 'conn.state', mode: 'full', control: 'killed', controlGrant: false,
    latches: ['killed'], recoveryAvailable: true, brokerFencePending: false,
    persisted: false, stateGeneration: null,
  });
  assert.deepEqual(hint?.latches, { killed: true, quarantined: false, recoveryRequired: false });
  assert.equal(hint?.control, 'killed');
  assert.equal(hint?.stateGeneration, null);
  assert.equal(hint?.recoveryAvailable, true);

  // A decimal-string generation rides the same array shape.
  const decimal = readConnStateHint({
    t: 'conn.state', mode: 'full', control: 'active', controlGrant: true,
    latches: [], recoveryAvailable: true, brokerFencePending: false,
    persisted: true, stateGeneration: '9007199254740993',
  });
  assert.deepEqual(decimal?.latches, { killed: false, quarantined: false, recoveryRequired: false });
  assert.equal(decimal?.stateGeneration, '9007199254740993');

  // The pre-r4 object shape is no longer the wire and is dropped.
  assert.equal(readConnStateHint({
    t: 'conn.state', mode: 'full', control: 'killed', controlGrant: false,
    latches: { killed: true, quarantined: false, recoveryRequired: false },
    recoveryAvailable: true, brokerFencePending: false, persisted: false, stateGeneration: null,
  }), null, 'pre-r4 object latches are dropped');
});

test('should read the kill result with fenced, persisted and workstationAcked as separate facts', () => {
  assert.deepEqual(readKillResult({
    fenced: true, persisted: false, workstationAcked: true, stateGeneration: '9007199254740993',
  }), { fenced: true, persisted: false, workstationAcked: true, stateGeneration: '9007199254740993' });
  assert.deepEqual(readKillResult({ fenced: true, persisted: true, workstationAcked: false }), {
    fenced: true, persisted: true, workstationAcked: false, stateGeneration: null,
  });
  // fenced must be literally true: nothing else is a local fence.
  assert.equal(readKillResult({ fenced: 'true', persisted: true, workstationAcked: true }), null);
  assert.equal(readKillResult({ persisted: true, workstationAcked: true }), null);
  // A numeric stateGeneration is not accepted: decimal string only.
  assert.equal(readKillResult({ fenced: true, persisted: true, workstationAcked: true, stateGeneration: 7 }), null);
});

test('should keep the frozen recovery endpoints in place', () => {
  assert.equal(recoveryExecutePath('reactivate'), '/api/v1/reactivate');
  assert.equal(recoveryExecutePath('resume-after-unclean'), '/api/v1/reactivate');
  assert.equal(recoveryExecutePath('unquarantine'), '/api/v1/quarantine/recover');
});
