// Merge-train label gating assertions (FIX ROUND 3, 20/12 — conductor
// architecture call within the owner's decisions). The repo has no GitHub
// merge queue (the ruleset merge_queue rule was refused 422), so merge_group
// never fires; the conductor runs a serial merge train and adds the
// `merge-train` label when the train reaches a PR. Asserts, from the real
// workflow text and the verifier semantics:
//   1. the pull_request trigger carries the `labeled` type and the changes
//      job exposes the label as the merge_train output (empty off-PR);
//   2. label present on pull_request -> the heavy suites are selected and
//      ci-gate requires them green (a skip fails the gate);
//   3. label absent -> light selection only, and ci-gate reports clearly
//      (never silently) that the heavy suites are pending the train;
//   4. the merge_group path is unchanged (heavy suites required whatever
//      the label output says);
//   5. fail-closed unknown areas still select the full set.
// Runs in Docker behind `make test-ci-static` (node --test, CI_EXPECTED_TOOL_DIR yaml).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import test from 'node:test';
import { evaluateExpected, workflowExpected } from './ci-expected-results.mjs';
import { computeLanes, LANE_WORKSPACES } from './ci-affected-set-lanes.mjs';
import { MERGE_QUEUE_LANES, verifyDispatch, loadBoundaries } from './consumer-contracts.mjs';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');
const yaml = createRequire(path.join(process.env.CI_EXPECTED_TOOL_DIR, 'package.json'))('yaml');
const ciSource = fs.readFileSync(path.join(root, '.github/workflows/ci.yml'), 'utf8');
const ci = yaml.parse(ciSource);
const boundaries = loadBoundaries(path.join(root, 'scripts/ci/consumer-boundaries.json'));
const onOf = (workflow) => workflow[Object.keys(workflow).find((key) => key.toLowerCase() === 'on')];
const jobSource = (name) => {
  const start = ciSource.indexOf(`\n  ${name}:`);
  assert.notEqual(start, -1, `job ${name} exists`);
  const rest = ciSource.slice(start + 1);
  const next = rest.search(/\n  [a-z][\w-]*:/);
  return next === -1 ? rest : rest.slice(0, next);
};

// The heavy suites moved off ordinary pull_request runs by Q4 and gated by
// the merge-train label in FIX ROUND 3. test-api-ai additionally requires the
// ai lane; the three browser/editor/IdP lanes are the MERGE_QUEUE_LANES.
const HEAVY = ['test-e2e', 'e2e-vscode', 'smoke-idp-screens', 'test-api-ai'];
const isJob = (row, name) => row.job === name || row.job.startsWith(`${name} (`);
const membersOf = (expected, name) => expected.filter((row) => isJob(row, name));

// Every lane output the computed selection emits, all false: the empty
// affected set (documentation-only change).
const emptyChanges = () => {
  const changes = Object.fromEntries(Object.keys(LANE_WORKSPACES).map((lane) => [lane, 'false']));
  for (const key of ['global', 'ai', 'idp_sync', 'engram_e2', 'manifest_guard',
    'package_candidates', 'tested_tree', 'api', 'ui']) changes[key] = 'false';
  return changes;
};
// Every lane selected (shared tooling change), tested_tree pinned false so
// the same-tree shortcut never short-circuits the heavy suites.
const fullChanges = (mergeTrain) => {
  const changes = Object.fromEntries(Object.keys(emptyChanges()).map((key) => [key, 'true']));
  changes.tested_tree = 'false';
  changes.engram_e2 = 'false';
  if (mergeTrain !== undefined) changes.merge_train = mergeTrain;
  return changes;
};

test('the pull_request trigger carries labeled and the changes job exposes merge_train', () => {
  const on = onOf(ci);
  assert.ok(on.pull_request, 'ci.yml: pull_request trigger');
  assert.deepEqual(on.pull_request.types, ['opened', 'synchronize', 'reopened', 'labeled'],
    'pull_request re-triggers on the merge-train label event');
  assert.deepEqual(on.merge_group, { types: ['checks_requested'] },
    'merge_group stays declared for a future org move');
  const outputs = ci.jobs.changes.outputs ?? {};
  assert.equal(outputs.merge_train, '${{ steps.merge_train.outputs.merge_train }}',
    'changes exposes the merge_train output');
  const source = jobSource('changes');
  const step = source.match(/id: merge_train[\s\S]*?(?=\n      - |\n    \w)/);
  assert.ok(step, 'changes job has a step with id `merge_train`');
  assert.ok(step[0].includes("github.event_name == 'pull_request'"),
    'the label is read on pull_request only');
  assert.ok(step[0].includes("contains(github.event.pull_request.labels.*.name, 'merge-train')"),
    'the step reads the merge-train label');
  // The expected-manifest context carries the label through changes so the
  // evaluator sees exactly what the jobs see.
  assert.ok(source.includes('MERGE_TRAIN: ${{ steps.merge_train.outputs.merge_train }}'),
    'CI_SELECTION_CONTEXT receives MERGE_TRAIN');
  assert.ok(source.includes('context.changes.merge_train = process.env.MERGE_TRAIN'),
    'the context mutation injects changes.merge_train');
});

test('label present on pull_request selects the heavy suites and the gate requires them', () => {
  const changes = fullChanges('true');
  const expected = workflowExpected(ci, { changes, event: 'pull_request', ref: 'refs/pull/1297/merge' });
  for (const job of HEAVY) {
    const members = membersOf(expected, job);
    assert.ok(members.length > 0 && members.every((row) => row.selected === true),
      `${job} is selected on a labeled pull_request`);
  }
  // Fail closed: with the label present a skipped or missing heavy member
  // fails the gate — the light-run tolerance never applies to the train.
  const executed = expected.filter((row) => row.selected && row.required)
    .map((row) => ({ job: row.job, conclusion: 'success' }));
  assert.equal(evaluateExpected({ expected, executed }).ok, true, 'all-green labeled run passes');
  for (const job of HEAVY) {
    const member = executed.find((row) => isJob(row, job));
    assert.ok(member, `${job} has an executed member`);
    const skipped = executed.map((row) => row === member ? { ...row, conclusion: 'skipped' } : row);
    const verdict = evaluateExpected({ expected, executed: skipped });
    assert.equal(verdict.ok, false, `${job}: a skip fails the gate on a labeled pull_request`);
    assert.ok(verdict.failures.some((row) => isJob(row, job)), `${job}: the failure names the suite`);
    const missing = executed.filter((row) => row !== member);
    assert.equal(evaluateExpected({ expected, executed: missing }).ok, false,
      `${job}: a missing member fails the gate on a labeled pull_request`);
  }
  // The consumer-contract verifier requires the heavy lanes on a labeled PR.
  for (const kind of ['unknown', 'breaking']) {
    const verdict = verifyDispatch({ kind, boundaries, workflow: ci, workflowText: ciSource,
      changes: { global: 'true', merge_train: 'true' }, event: 'pull_request' });
    for (const lane of MERGE_QUEUE_LANES) {
      assert.ok(verdict.required.some((row) => row.identity === lane),
        `${kind}: ${lane} required on a labeled pull_request`);
    }
  }
});

test('label absent on pull_request runs the light selection and the gate reports the train', () => {
  for (const mergeTrain of [undefined, '', 'false']) {
    const changes = fullChanges(mergeTrain);
    const expected = workflowExpected(ci, { changes, event: 'pull_request', ref: 'refs/pull/1297/merge' });
    for (const job of HEAVY) {
      const members = membersOf(expected, job);
      assert.ok(members.length > 0 && members.every((row) => row.selected === false),
        `${job} is excluded on an unlabeled pull_request (merge_train=${JSON.stringify(mergeTrain)})`);
    }
    // The light selection still runs its own gates and passes when green.
    const executed = expected.filter((row) => row.selected && row.required)
      .map((row) => ({ job: row.job, conclusion: 'success' }));
    assert.ok(executed.some((row) => isJob(row, 'test-ui')), 'test-ui stays selected on the light run');
    assert.equal(evaluateExpected({ expected, executed }).ok, true, 'the light run passes when green');
    // The consumer-contract verifier defers the heavy lanes on an unlabeled PR.
    const verdict = verifyDispatch({ kind: 'unknown', boundaries, workflow: ci, workflowText: ciSource,
      changes: { global: 'true', ...(mergeTrain ? { merge_train: mergeTrain } : {}) }, event: 'pull_request' });
    assert.ok(!verdict.required.some((row) => MERGE_QUEUE_LANES.includes(row.identity)),
      `no heavy lane required on an unlabeled pull_request (merge_train=${JSON.stringify(mergeTrain)})`);
  }
  // ci-gate must report clearly — never pass silently — that the heavy suites
  // are pending the train when the label is absent. The notice is the last
  // step of the job, so the extraction also accepts the end of the job source.
  const gate = jobSource('ci-gate');
  const notice = gate.match(/- name: Report heavy suites pending the merge train[\s\S]*?(?=\n      - |\n    \w|\n  \w|$)/);
  assert.ok(notice, 'ci-gate has the merge-train pending notice step');
  assert.ok(notice[0].includes("if: github.event_name == 'pull_request' && needs.changes.outputs.merge_train != 'true'"),
    'the notice fires exactly on unlabeled pull_request runs');
  assert.ok(notice[0].includes('merge-train'), 'the notice names the merge-train label');
  for (const job of HEAVY) {
    assert.ok(notice[0].includes(job), `the notice names ${job}`);
  }
  assert.ok(/::notice/.test(notice[0]) && /GITHUB_STEP_SUMMARY/.test(notice[0]),
    'the notice is visible in the run log and the step summary');
  // The notice never fails the run: it only reports.
  assert.ok(!/exit 1|::error/.test(notice[0]), 'the notice step never fails the gate');
});

test('the merge_group path is unchanged whatever the label output says', () => {
  for (const mergeTrain of [undefined, '', 'false', 'true']) {
    const changes = fullChanges(mergeTrain);
    const expected = workflowExpected(ci, { changes, event: 'merge_group',
      ref: 'refs/heads/gh-readonly-queue/main/pr-1297-abc' });
    for (const job of HEAVY) {
      const members = membersOf(expected, job);
      assert.ok(members.length > 0 && members.every((row) => row.selected === true),
        `${job} stays selected on merge_group (merge_train=${JSON.stringify(mergeTrain)})`);
    }
    // And the gate notice must not fire on merge_group.
    const gate = jobSource('ci-gate');
    const notice = gate.match(/- name: Report heavy suites pending the merge train[\s\S]*?(?=\n      - |\n    \w|\n  \w|$)/);
    assert.ok(notice, 'ci-gate has the merge-train pending notice step');
    assert.ok(notice[0].includes("github.event_name == 'pull_request'"),
      'the notice is pull_request-only');
  }
  // The consumer-contract verifier keeps the heavy lanes mandatory on
  // merge_group, label or not.
  for (const mergeTrain of [undefined, 'true']) {
    const verdict = verifyDispatch({ kind: 'unknown', boundaries, workflow: ci, workflowText: ciSource,
      changes: { global: 'true', ...(mergeTrain ? { merge_train: mergeTrain } : {}) }, event: 'merge_group' });
    for (const lane of MERGE_QUEUE_LANES) {
      assert.ok(verdict.required.some((row) => row.identity === lane),
        `${lane} required on merge_group (merge_train=${JSON.stringify(mergeTrain)})`);
    }
  }
});

test('fail-closed unknown areas still select the full set', () => {
  // An unowned path (outside every workspace, known area and ignored set)
  // fails closed to the full selection, label or not.
  const report = { all: true, image: false, areas: new Set(), workspaces: new Set(), files: ['vendor/uncovered.ts'] };
  const lanes = computeLanes(report);
  assert.equal(lanes.global, 'true', 'unknown area selects global');
  assert.equal(lanes.api, 'true', 'unknown area selects api');
  assert.equal(lanes.ui, 'true', 'unknown area selects ui');
  // The full selection on an unlabeled pull_request still excludes the heavy
  // suites by event+label (the light path), and on merge_group requires them.
  const changes = { ...fullChanges(''), ...lanes, tested_tree: 'false', engram_e2: 'false' };
  const pr = workflowExpected(ci, { changes, event: 'pull_request', ref: 'refs/pull/1297/merge' });
  assert.ok(membersOf(pr, 'test-e2e').every((row) => row.selected === false),
    'unlabeled pull_request stays light even under a fail-closed full selection');
  const queue = workflowExpected(ci, { changes, event: 'merge_group',
    ref: 'refs/heads/gh-readonly-queue/main/pr-1297-abc' });
  assert.ok(membersOf(queue, 'test-e2e').every((row) => row.selected === true),
    'merge_group requires the heavy suites under a fail-closed full selection');
  // An unknown app subtree also fails closed to global through computeLanes.
  const appReport = { all: false, image: false, areas: new Set(['apps/unknown-host']), workspaces: new Set(), files: ['apps/unknown-host/src/x.ts'] };
  assert.equal(computeLanes(appReport).global, 'true', 'unknown app subtree selects global');
});
