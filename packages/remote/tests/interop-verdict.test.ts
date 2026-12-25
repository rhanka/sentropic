import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { cases, stopContract } from './interop-gate/cases.ts';
import { judge } from './interop-gate/verdict.ts';
import { WireTap } from './interop-gate/wire-tap.ts';

const enforced = { fenced: true, persisted: true, enforced: true };
const acknowledged = { fenced: true, persisted: true, workstationAcked: true };
const disconnected = { tap: new WireTap(), killed: () => false, status: () => ({ state: 'disconnected' }) };

test('the candidate requires site enforcement by default and rejects a legacy answer', () => {
  assert.equal(stopContract().id, 'site-stop-enforced');
  stopContract('strict').verify(enforced, disconnected);
  assert.throws(() => stopContract().verify({ fenced: true, persisted: true }, disconnected));
  assert.throws(() => stopContract().verify(acknowledged, disconnected));
  assert.throws(() => stopContract().verify({ ...enforced, workstationAcked: false }, disconnected));
  assert.throws(() => stopContract().verify(enforced, { ...disconnected, killed: () => true }));
  for (const invalid of ['', 'legacy', 'auto']) assert.throws(() => stopContract(invalid), /REMOTE_INTEROP_STOP_CONTRACT/);
});

test('the pinned legacy contract requires an acknowledged kill and its matching bye', () => {
  const { id, verify } = stopContract('legacy-8562bd3f');
  assert.equal(id, 'legacy-kill-bye');
  const tap = new WireTap();
  const workstation = { tap, killed: () => true, status: () => ({ state: 'killed' }) };
  tap.events.push({ from: 'broker', at: 1, record: { t: 'kill', killId: 'one' } });
  assert.throws(() => verify(acknowledged, workstation));
  tap.events.push({ from: 'h2a', at: 2, record: { t: 'bye', reason: 'killed', killId: 'other' } });
  assert.throws(() => verify(acknowledged, workstation));
  tap.events[1].record.killId = 'one';
  verify(acknowledged, workstation);
  assert.throws(() => verify({ ...acknowledged, workstationAcked: false }, workstation));
  assert.throws(() => verify({ ...acknowledged, enforced: true }, workstation));
  assert.throws(() => verify(enforced, workstation));
  assert.throws(() => stopContract('strict').verify(enforced, { ...disconnected, tap }));
});

test('the interop suite has 21 distinct cases and exempts none', () => {
  const ids = cases.map(({ id }) => id);
  assert.equal(ids.length, 21);
  assert.equal(new Set(ids).size, ids.length);
  const file = new URL('./interop-gate/expected-failures.json', import.meta.url);
  const recorded = JSON.parse(readFileSync(file, 'utf8')) as Parameters<typeof judge>[2];
  assert.deepEqual(recorded, { reasons: {}, cases: {} });
  const passed = judge(ids, ids.map((id) => ({ id })), recorded, false);
  assert.equal(passed.green, true);
  assert.equal(passed.lines.at(-1), '21 cases: 21 passed, 0 expected failures, 0 failed');
});

const expected = { reasons: { ruling: 'an open question' }, cases: { b: { reason: 'ruling', error: 'exact error' } } };
const green = [{ id: 'a' }, { id: 'b', error: 'exact error' }];

test('a known failure with its exact error keeps the gate green and is printed', () => {
  const verdict = judge(['a', 'b'], green, expected, false);
  assert.equal(verdict.green, true);
  assert.deepEqual(verdict.lines, [
    'PASS a', 'EXPECTED FAILURE b [ruling]: exact error', '[ruling] an open question',
    '2 cases: 1 passed, 1 expected failures, 0 failed',
  ]);
});

test('strict mode reports every failing case as a failure', () => {
  const verdict = judge(['a', 'b'], green, expected, true);
  assert.equal(verdict.green, false);
  assert.ok(verdict.lines.includes('FAIL b: exact error'));
});

for (const [label, results] of [
  ['a known failure that passes', [{ id: 'a' }, { id: 'b' }]],
  ['a known failure with another error', [{ id: 'a' }, { id: 'b', error: 'exact error, and more' }]],
  ['an unknown failure', [{ id: 'a', error: 'x' }, { id: 'b', error: 'exact error' }]],
  ['a case that never ran', [{ id: 'b', error: 'exact error' }]],
  ['a case that ran twice', [...green, { id: 'a' }]],
  ['a result without a case', [...green, { id: 'c' }]],
] as const) {
  test(`${label} turns the gate red`, () => {
    assert.equal(judge(['a', 'b'], results, expected, false).green, false);
  });
}

test('an expected failure without a case or without a reason turns the gate red', () => {
  assert.equal(judge(['a'], [{ id: 'a' }], expected, false).green, false);
  assert.equal(judge(['a', 'b'], green, { ...expected, reasons: {} }, false).green, false);
});
