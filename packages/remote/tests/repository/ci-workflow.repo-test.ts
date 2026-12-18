import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { parse } from 'yaml';

// Repository-dependent contract: it reads files above this package, so it
// cannot run in the standalone or packed installation. The `.repo-test.ts`
// suffix keeps it out of the package test glob; `make test-remote-pipeline`
// runs it with the checkout mounted and named by REMOTE_REPOSITORY_ROOT.
const repository = process.env.REMOTE_REPOSITORY_ROOT;
assert.ok(repository, 'REMOTE_REPOSITORY_ROOT must name the mounted repository checkout');

type Step = { name?: string; run?: string; uses?: string; if?: string; 'continue-on-error'?: unknown };
type Job = { steps?: Step[]; needs?: string[]; 'continue-on-error'?: unknown };
const workflow = parse(readFileSync(join(repository, '.github/workflows/ci.yml'), 'utf8')) as {
  on?: { pull_request?: { branches?: string[] } }; jobs?: Record<string, Job>;
};

test('the repository ci.yml parses and runs the Remote package gates', () => {
  assert.ok(workflow?.jobs && Object.keys(workflow.jobs).length, 'ci.yml must define jobs');
  assert.ok(workflow.jobs['validate-remote'], 'ci.yml must define the validate-remote job');
});

// The three topologies, the deployment contracts, the database witness and the
// candidate gates all run on the checkout of the same job: one combined head,
// and one image built once, then exercised by each candidate gate.
test('the Remote job runs every gate, the candidate ones on a single build', () => {
  const job = workflow.jobs!['validate-remote'];
  const prefix = 'make -f packages/remote/Makefile ';
  const makes = (job.steps ?? []).filter((step) => step.run?.includes('packages/remote/Makefile'));
  for (const step of [job, ...makes]) assert.equal(step['continue-on-error'], undefined, 'a Remote gate never passes by default');
  for (const step of makes) {
    assert.ok(step.run!.startsWith(prefix) && step.run!.endsWith(' ENV=test-ci-remote'), step.run);
    assert.equal(step.if, undefined, `${step.name} is unconditional`);
  }
  const targets = makes.flatMap((step) => step.run!.slice(prefix.length).split(' ').filter((word) => !word.includes('=')));
  assert.deepEqual(targets, [
    'typecheck-remote', 'lint-remote', 'build-remote', 'test-remote', 'test-remote-workspace', 'test-remote-packed',
    'test-remote-manifests', 'test-remote-pipeline', 'test-remote-db',
    'build-remote-image', 'test-remote-image', 'test-remote-browser', 'test-remote-interop',
  ]);
  assert.ok(workflow.jobs!['ci-gate'].needs?.includes('validate-remote'), 'the merge gate requires the Remote job');
});

// This package is stacked on the mesh branch until that one merges. Without its
// base in the list, the pull request would show no Remote result at all.
test('a pull request against main or the mesh branch runs the workflow', () => {
  const branches = workflow.on?.pull_request?.branches ?? [];
  for (const base of ['main', 'feat/remote-r1-mesh']) assert.ok(branches.includes(base), base);
});

test('Remote publication runs only on request from main after strict single-image qualification', () => {
  const release = parse(readFileSync(join(repository!, '.github/workflows/remote-candidate.yml'), 'utf8'));
  assert.deepEqual(Object.keys(release.on), ['workflow_dispatch']);
  const { qualify } = release.jobs;
  assert.equal(qualify.if, "github.repository == 'rhanka/sentropic' && github.ref == 'refs/heads/main'");
  assert.deepEqual(qualify.permissions, { contents: 'read', packages: 'write' });
  const commands = [];
  for (const step of qualify.steps) {
    assert.equal(step.if, undefined);
    assert.equal(step['continue-on-error'], undefined);
    if (step.uses) assert.match(step.uses, /@[a-f0-9]{40}$/);
    if (step.run) commands.push(step.run);
  }
  assert.equal(commands.length, 3);
  assert.match(commands[0], /test-remote-manifests test-remote-pipeline test-remote-db /);
  assert.match(commands[1], /build-remote-image test-remote-image test-remote-browser test-remote-interop INTEROP_STRICT=1 /);
  assert.match(commands[2], / publish-remote-candidate /);
  for (const command of commands) assert.match(command, / ENV=test-remote-cond5$/);
});
