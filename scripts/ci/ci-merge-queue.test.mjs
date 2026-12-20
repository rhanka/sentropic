// Merge-queue wiring assertions (BRCIQ-EX1): the merge queue can only run the
// required checks when ci.yml declares the merge_group trigger and every
// pull_request-only context expression reads the merge_group SHAs. Runs in
// Docker behind `make test-ci-static` (node --test, CI_EXPECTED_TOOL_DIR yaml).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import test from 'node:test';
import { evaluateExpected, workflowExpected } from './ci-expected-results.mjs';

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

test('should declare the merge_group checks_requested trigger on every required-check workflow', () => {
  for (const [name, workflow] of [['ci.yml', ci], ['no-coauthor-trailer.yml', trailer]]) {
    const on = onOf(workflow);
    assert.ok(on, `${name}: on block`);
    assert.deepEqual(on.merge_group, { types: ['checks_requested'] }, `${name}: merge_group trigger`);
  }
  // The scan / scan-commits required check is emitted by the reusable workflow
  // through the caller job id `scan`; both job names must stay aligned.
  assert.ok(trailer.jobs.scan, 'no-coauthor-trailer.yml: caller job scan');
  assert.match(trailer.jobs.scan.uses, /no-coauthor-trailer\.yml@/, 'caller pins the reusable workflow');
});

test('should isolate merge_group concurrency from pull_request runs', () => {
  assert.equal(ci.concurrency.group, 'ci-${{ github.event.merge_group.head_ref || github.ref }}');
  assert.equal(ci.concurrency['cancel-in-progress'], "${{ github.event_name == 'pull_request' }}");
});

test('should run enforce-package-bump on merge_group against the merge_group base', () => {
  const source = jobSource('enforce-package-bump');
  assert.match(source, /if: github\.event_name == 'pull_request' \|\| github\.event_name == 'merge_group'/);
  assert.ok(source.includes('${{ github.event.pull_request.base.sha || github.event.merge_group.base_sha }}'),
    'BASE_SHA falls back to merge_group.base_sha');
  assert.ok(source.includes('${{ github.event.pull_request.head.sha || github.event.merge_group.head_sha }}'),
    'HEAD_SHA falls back to merge_group.head_sha');
  // base_ref is refs/heads/main; head_ref is the temporary gh-readonly-queue ref
  // and must never be fetched as the comparison base.
  assert.ok(source.includes('${{ github.base_ref || github.event.merge_group.base_ref }}'),
    'BASE ref falls back to merge_group.base_ref');
  assert.ok(!source.includes('github.event.merge_group.head_ref'), 'BASE never reads the queue head_ref');
});

test('should feed the merge_group base/head to the changes path filters and the computed selection', () => {
  const source = jobSource('changes');
  // Lot 3: the retained dorny step (publish guards) and the computed
  // affected-set step both read the merge_group base/head SHAs.
  const filters = [...source.matchAll(/id: (publish_filters|publishable_files)[\s\S]*?(?=\n      - |\n    \w)/g)];
  assert.equal(filters.length, 2, 'both dorny/paths-filter steps are in the changes job');
  for (const [, id] of filters) {
    const step = filters.find((row) => row[1] === id)[0];
    assert.ok(step.includes('base: ${{ github.event.pull_request.base.sha || github.event.merge_group.base_sha }}'),
      `${id}: base`);
    assert.ok(step.includes('ref: ${{ github.event.pull_request.head.sha || github.event.merge_group.head_sha }}'),
      `${id}: ref`);
  }
  const computed = source.match(/id: filter[\s\S]*?(?=\n      - |\n    \w)/);
  assert.ok(computed, 'the computed affected-set step keeps the id `filter`');
  assert.ok(computed[0].includes('github.event.merge_group.base_sha || github.event.before'),
    'computed step: base falls back to merge_group.base_sha then push before');
  assert.ok(computed[0].includes('github.event.merge_group.head_sha || github.sha'),
    'computed step: head falls back to merge_group.head_sha then github.sha');
  assert.ok(source.includes('github.event.merge_group.head_sha || github.sha'),
    'CI_SELECTION_CONTEXT headSha falls back to merge_group.head_sha');
  // The E2 topic qualification reads github.base_ref/github.head_ref, which are
  // empty on merge_group: it must stay pull_request-only.
  assert.match(source, /github\.event_name == 'pull_request' && \(github\.base_ref == 'feat\/engram-e2-integration'/);
});

test('should make the changes diff base available under merge_group', () => {
  const source = jobSource('changes');
  const checkout = source.match(/- uses: actions\/checkout@[\s\S]*?(?=\n      - |\n    \w)/);
  assert.ok(checkout, 'changes checks out the tree');
  // merge_group base_sha is the queue base commit, not the checked-out ref: the
  // paths-filter base..ref diff needs the full history to resolve it.
  assert.match(checkout[0], /fetch-depth: 0/, 'changes checkout fetches full history for the base..head diff');
});

test('should read the merge_group base in validate-publishable-manifests and consumer-contracts', () => {
  assert.ok(jobSource('validate-publishable-manifests').includes(
    'CI_MANIFEST_BASE_SHA: ${{ github.event.pull_request.base.sha || github.event.merge_group.base_sha }}'));
  const contracts = jobSource('consumer-contracts');
  assert.ok(contracts.includes('${{ github.event.pull_request.base.sha || github.event.merge_group.base_sha || github.event.before'));
  assert.ok(contracts.includes('${{ github.event.pull_request.head.sha || github.event.merge_group.head_sha || github.sha }}'));
});

test('should read the merge_group head in validate-chat-core QUALIFY_HEAD_SHA', () => {
  const source = jobSource('validate-chat-core');
  assert.ok(source.includes('QUALIFY_HEAD_SHA=${{ github.event.pull_request.head.sha || github.event.merge_group.head_sha || github.sha }}'),
    'QUALIFY_HEAD_SHA falls back to merge_group.head_sha then github.sha');
});

test('should select the required checks and no publisher on a merge_group queue ref', () => {
  const context = { changes: { global: 'true' }, event: 'merge_group',
    ref: 'refs/heads/gh-readonly-queue/main/pr-1295-abc123' };
  const expected = workflowExpected(ci, context);
  const selected = new Set(expected.filter((row) => row.selected).map((row) => row.job));
  for (const required of ['changes', 'enforce-package-bump', 'validate-publishable-manifests']) {
    assert.ok(selected.has(required), `merge_group selects ${required}`);
  }
  assert.equal(selected.has('qualify-engram-e2'), false, 'merge_group never selects qualify-engram-e2');
  const publishers = [...selected].filter((job) => /^(publish-|bootstrap-publish|deploy-preprod|release-receipts|api-tool-registry-publish|verify-train-lock-integrity)/.test(job));
  assert.deepEqual(publishers, [], 'merge_group selects zero publish/deploy jobs');
});

test('should keep ci-gate fail closed on merge_group', () => {
  const gate = jobSource('ci-gate');
  assert.match(gate, /if: always\(\)/, 'ci-gate still runs whatever the upstream results');
  assert.ok(gate.includes('make ci-expected-results'), 'ci-gate still reconciles the expected set');
  for (const needed of ['changes', 'validate-publishable-manifests', 'enforce-package-bump']) {
    assert.ok(ci.jobs['ci-gate'].needs.includes(needed), `ci-gate needs ${needed}`);
  }
  // Fail closed through the real verdict: a selected required job that is
  // skipped, failed or missing on merge_group must reject the run.
  const expected = workflowExpected(ci, { changes: { global: 'true' }, event: 'merge_group',
    ref: 'refs/heads/gh-readonly-queue/main/pr-1295-abc123' });
  const good = expected.filter((row) => row.selected).map((row) => ({ job: row.job, conclusion: 'success' }));
  assert.equal(evaluateExpected({ expected, executed: good }).ok, true, 'all-green merge_group run passes');
  for (const row of good.filter((entry) => ['changes', 'enforce-package-bump', 'validate-publishable-manifests'].includes(entry.job))) {
    for (const conclusion of ['skipped', 'failure', 'cancelled']) {
      const executed = good.map((other) => other === row ? { ...other, conclusion } : other);
      assert.equal(evaluateExpected({ expected, executed }).ok, false, `${row.job}: ${conclusion} rejected`);
    }
    assert.equal(evaluateExpected({ expected, executed: good.filter((other) => other !== row) }).ok, false,
      `${row.job}: missing rejected`);
  }
});
