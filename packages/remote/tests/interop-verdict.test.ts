import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { cases } from './interop-gate/cases.ts';
import { judge } from './interop-gate/verdict.ts';

test('the interop suite has 20 distinct cases and exempts only the 6 shared-catalogue workspaceId cases', () => {
  const ids = cases.map(({ id }) => id);
  assert.equal(ids.length, 20);
  assert.equal(new Set(ids).size, ids.length);
  const file = new URL('./interop-gate/expected-failures.json', import.meta.url);
  const recorded = JSON.parse(readFileSync(file, 'utf8')) as {
    reasons: Record<string, string>;
    cases: Record<string, { reason: string; error: string }>;
  };
  assert.deepEqual(Object.keys(recorded.cases).sort(), [
    'b1-err-before-term-opened',
    'b1-string-generation-resume',
    'shared-broker-drain',
    'shared-heartbeat-renewal',
    'shared-kill-acknowledged',
    'shared-workstation-stop',
  ]);
  const observedError = 'the page saw no matching record in 10000 ms: conn.state cat.snapshot.end';
  for (const [id, entry] of Object.entries(recorded.cases)) {
    assert.ok(ids.includes(id), `expected failure names unknown case: ${id}`);
    assert.ok(recorded.reasons[entry.reason], `missing reason for ${id}: ${entry.reason}`);
    assert.equal(entry.error, observedError, `unexpected error string for ${id}`);
  }
  assert.match(recorded.reasons['workspace-id-pending'], /harness emission of workspaceId pending/u);
  const results = ids.map((id) => (id in recorded.cases ? { id, error: observedError } : { id }));
  const nonStrict = judge(ids, results, recorded, false);
  assert.equal(nonStrict.green, true);
  assert.equal(nonStrict.lines.at(-1), '20 cases: 14 passed, 6 expected failures, 0 failed');
  const drifted = results.map((entry) =>
    entry.id === 'shared-heartbeat-renewal' ? { id: entry.id, error: `${observedError} extra` } : entry);
  assert.equal(judge(ids, drifted, recorded, false).green, false);
  const newFailure = results.map((entry) =>
    entry.id === 'row-1-protocol-revision' ? { id: entry.id, error: 'new failure' } : entry);
  assert.equal(judge(ids, newFailure, recorded, false).green, false);
  assert.equal(judge(ids, results, recorded, true).green, false);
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
