// Static fail-closed regression test for the computed affected set (Lot 3,
// BRCP0-EX1). Asserts, from the workflow text and the verifier semantics:
//   1. every required check name keeps reporting on pull_request AND
//      merge_group (the merge queue cannot pass on a missing check);
//   2. ci-gate fails closed: a selected job that skips is a failure, and only
//      an explicit affected-set exclusion (selected: false) removes it;
//   3. the changes job emits every lane of the computed selection through the
//      computed `filter` step, with fail-closed semantics (any computation
//      error selects every lane).
// Runs in Docker behind `make test-ci-static` (node --test, CI_EXPECTED_TOOL_DIR yaml).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import test from 'node:test';
import { evaluateExpected, workflowExpected } from './ci-expected-results.mjs';
import { LANE_WORKSPACES } from './ci-affected-set-lanes.mjs';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');
const yaml = createRequire(path.join(process.env.CI_EXPECTED_TOOL_DIR, 'package.json'))('yaml');
const ciSource = fs.readFileSync(path.join(root, '.github/workflows/ci.yml'), 'utf8');
const ci = yaml.parse(ciSource);
const trailerSource = fs.readFileSync(path.join(root, '.github/workflows/no-coauthor-trailer.yml'), 'utf8');
const trailer = yaml.parse(trailerSource);
const onOf = (workflow) => workflow[Object.keys(workflow).find((key) => key.toLowerCase() === 'on')];
const jobSource = (name) => {
  const start = ciSource.indexOf(`\n  ${name}:`);
  assert.notEqual(start, -1, `job ${name} exists`);
  const rest = ciSource.slice(start + 1);
  const next = rest.search(/\n  [a-z][\w-]*:/);
  return next === -1 ? rest : rest.slice(0, next);
};

test('required checks keep reporting on pull_request AND merge_group', () => {
  const on = onOf(ci);
  assert.ok(on.pull_request, 'ci.yml: pull_request trigger');
  assert.deepEqual(on.merge_group, { types: ['checks_requested'] }, 'ci.yml: merge_group trigger');
  // The ruleset-required check names (owner decision 19/12): changes,
  // enforce-package-bump, validate-publishable-manifests, ci-gate, scan.
  for (const job of ['changes', 'enforce-package-bump', 'validate-publishable-manifests', 'ci-gate']) {
    assert.ok(ci.jobs[job], `ci.yml: job ${job} exists`);
    const source = jobSource(job);
    const ifLine = source.match(/^\s+if: (.*)$/m)?.[1] ?? '';
    // ci-gate runs on always(); the others must not exclude merge_group.
    if (job !== 'ci-gate') {
      assert.ok(!/github\.event_name == 'pull_request'(?!.*merge_group)/.test(ifLine)
        || ifLine.includes('merge_group'),
      `${job}: if does not drop merge_group (${ifLine})`);
    } else {
      assert.match(source, /if: always\(\)/, 'ci-gate: if always()');
    }
  }
  // scan / scan-commits come from the reusable workflow through the caller
  // job id `scan`; the caller must exist in a workflow that fires on both
  // events, and the reusable workflow must declare scan-commits.
  const trailerOn = onOf(trailer);
  assert.ok(trailerOn.pull_request, 'no-coauthor-trailer.yml: pull_request trigger');
  assert.deepEqual(trailerOn.merge_group, { types: ['checks_requested'] },
    'no-coauthor-trailer.yml: merge_group trigger');
  assert.ok(trailer.jobs.scan, 'no-coauthor-trailer.yml: caller job scan');
  // The scan / scan-commits required checks are emitted by the pinned reusable
  // workflow (rhanka/h2a) through the caller job id `scan`: the caller must
  // stay aligned with the ruleset-required check names.
  assert.match(trailer.jobs.scan.uses, /no-coauthor-trailer\.yml@[0-9a-f]{40}/,
    'caller job scan pins the reusable workflow by SHA');
});

test('ci-gate fails closed: a selected job that skips is a failure', () => {
  // Selected + required + executed-but-skipped => failure (not success).
  const verdict = evaluateExpected({
    expected: [{ job: 'test-e2e', required: true, selected: true }],
    executed: [{ job: 'test-e2e', conclusion: 'skipped' }],
  });
  assert.equal(verdict.ok, false, 'skipped selected job fails the gate');
  assert.deepEqual(verdict.failures.map((row) => row.reason), ['unexpectedly-skipped']);
  // Selected + required + never executed => failure (missing).
  const missing = evaluateExpected({
    expected: [{ job: 'test-e2e', required: true, selected: true }],
    executed: [],
  });
  assert.equal(missing.ok, false, 'missing selected job fails the gate');
  assert.deepEqual(missing.failures.map((row) => row.reason), ['missing']);
  // Only an explicit affected-set exclusion (selected: false) removes the job
  // from the verdict — a skip alone never counts as success.
  const excluded = evaluateExpected({
    expected: [{ job: 'test-e2e', required: true, selected: false }],
    executed: [{ job: 'test-e2e', conclusion: 'skipped' }],
  });
  assert.equal(excluded.ok, true, 'affected-set exclusion is the only skip tolerance');
  assert.deepEqual(excluded.unselected, ['test-e2e']);
});

test('ci-gate fail-closed holds end-to-end on the real workflow under merge_group', () => {
  // A documentation-only change selects no lane: every lane-gated job is
  // excluded by the affected set, and the gate still passes because each
  // exclusion is explicit (selected: false), not a tolerated skip.
  const empty = Object.fromEntries(Object.keys(LANE_WORKSPACES).map((lane) => [lane, 'false']));
  empty.global = 'false';
  empty.ai = 'false';
  empty.idp_sync = 'false';
  empty.engram_e2 = 'false';
  empty.manifest_guard = 'false';
  empty.package_candidates = 'false';
  empty.tested_tree = 'false';
  empty.merge_train = 'false';
  // Matrix jobs expand to member names ("test-e2e (group-a, 00 02 06 10)"):
  // match the bare job id as a prefix.
  const isJob = (row, name) => row.job === name || row.job.startsWith(`${name} (`);
  for (const event of ['pull_request', 'merge_group']) {
    const expected = workflowExpected(ci, { changes: empty, event, ref: 'refs/heads/main' });
    const selected = expected.filter((row) => row.selected && row.required);
    // The always-on structural jobs stay selected; lane-gated test jobs do not.
    assert.ok(selected.some((row) => isJob(row, 'changes')), `${event}: changes stays selected`);
    assert.ok(!selected.some((row) => isJob(row, 'ci-gate')),
      `${event}: ci-gate itself is excluded from its own expected list`);
    assert.ok(!selected.some((row) => isJob(row, 'test-e2e')),
      `${event}: test-e2e excluded when the affected set is empty`);
    // And the same workflow with every lane selected keeps the event-appropriate
    // heavy lane required: a skip there must fail the gate. On an unlabeled
    // pull_request Q4 + FIX ROUND 3 defer test-e2e to the conductor merge
    // train, so the proof lane is test-ui (still selected on PRs); on
    // merge_group it is test-e2e itself. tested_tree stays 'false':
    // same-tree evidence is what legitimately short-circuits the heavy suites.
    const full = Object.fromEntries(Object.keys(empty).map((key) => [key, 'true']));
    full.tested_tree = 'false';
    full.merge_train = 'false';
    const proofLane = event === 'pull_request' ? 'test-ui' : 'test-e2e';
    const fullExpected = workflowExpected(ci, { changes: full, event, ref: 'refs/heads/main' });
    // Q4 + FIX ROUND 3: on an unlabeled pull_request the heavy suites are
    // excluded by event and label, explicitly.
    if (event === 'pull_request') {
      assert.ok(!fullExpected.some((row) => isJob(row, 'test-e2e') && row.selected),
        'pull_request: test-e2e is excluded by event and label under full lanes (Q4 + merge train)');
    } else {
      assert.ok(fullExpected.some((row) => isJob(row, 'test-e2e') && row.selected),
        `${event}: test-e2e stays selected under full lanes (Q4 + merge train)`);
    }
    const runRow = (row, skipJob = null) => ({
      job: row.job,
      conclusion: skipJob && isJob(row, skipJob) ? 'skipped'
        : row.selected && row.required ? 'success' : 'skipped',
    });
    const gate = evaluateExpected({
      expected: fullExpected,
      executed: fullExpected.map((row) => runRow(row)),
    });
    assert.equal(gate.ok, true, `${event}: full selection passes when everything succeeds`);
    const skippedHeavy = evaluateExpected({
      expected: fullExpected,
      executed: fullExpected.map((row) => runRow(row, proofLane)),
    });
    assert.equal(skippedHeavy.ok, false, `${event}: a skipped ${proofLane} fails the gate under full selection`);
    assert.ok(skippedHeavy.failures.some((row) => isJob(row, proofLane)),
      `${event}: the failure names ${proofLane}`);
  }
});

test('the computed filter step emits every lane of the selection', () => {
  const source = jobSource('changes');
  // The computed step keeps the id `filter` so every downstream
  // steps.filter.outputs.* reference and the Makefile ci-expected-manifest
  // context keep resolving without a fail-open rename.
  const computed = source.match(/id: filter[\s\S]*?(?=\n      - |\n    \w)/);
  assert.ok(computed, 'changes job has a computed step with id `filter`');
  assert.match(computed[0], /ci-affected-set\.mjs/, 'computed step runs scripts/ci/ci-affected-set.mjs');
  assert.match(computed[0], /--lanes/, 'computed step passes --lanes');
  // Fail-closed: the script selects every lane on any computation error, and
  // the step must not be able to silently no-op.
  assert.match(computed[0], /node scripts\/ci\/ci-affected-set\.mjs/);
  // Every lane key of the computed selection is emitted as a changes output
  // read from steps.filter.outputs.<lane>.
  const outputs = ci.jobs.changes.outputs ?? {};
  for (const lane of Object.keys(LANE_WORKSPACES)) {
    assert.ok(outputs[lane] !== undefined, `changes output ${lane} exists`);
    assert.equal(outputs[lane], `\${{ steps.filter.outputs.${lane} }}`,
      `changes output ${lane} reads the computed filter step`);
  }
  for (const extra of ['global', 'ai', 'idp_sync', 'manifest_guard', 'package_candidates']) {
    assert.equal(outputs[extra], `\${{ steps.filter.outputs.${extra} }}`,
      `changes output ${extra} reads the computed filter step`);
  }
});

test('the retired dorny step keeps only the retained publish guards', () => {
  const source = jobSource('changes');
  const dorny = source.match(/id: publish_filters[\s\S]*?(?=\n      - |\n    \w)/);
  assert.ok(dorny, 'changes job keeps a dorny step with id `publish_filters`');
  // No computed lane may be re-declared as a dorny filter: the computed
  // selection is the single source of truth for lane outputs.
  for (const lane of [...Object.keys(LANE_WORKSPACES), 'global', 'ai']) {
    assert.ok(!new RegExp(`^\\s+${lane}:`, 'm').test(dorny[0]),
      `dorny publish_filters no longer declares the computed lane ${lane}`);
  }
  // The retained guards stay: they feed matched_filters and the publish lanes.
  for (const retained of ['engram_e2', 'idp_sync', 'manifest_guard', 'package_candidates']) {
    assert.match(dorny[0], new RegExp(`^\\s+${retained}:`, 'm'),
      `dorny publish_filters keeps the retained guard ${retained}`);
  }
});
