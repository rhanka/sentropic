import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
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
type Job = { steps?: Step[]; needs?: string[]; if?: string; permissions?: Record<string, string>; 'timeout-minutes'?: number; 'continue-on-error'?: unknown };
const workflow = parse(readFileSync(join(repository, '.github/workflows/ci.yml'), 'utf8')) as {
  on?: { pull_request?: { branches?: string[] } }; jobs?: Record<string, Job>;
};

test('the repository ci.yml parses and runs the Remote package gates', () => {
  assert.ok(workflow?.jobs && Object.keys(workflow.jobs).length, 'ci.yml must define jobs');
  assert.ok(workflow.jobs['validate-remote'], 'ci.yml must define the validate-remote job');
});

test('the Remote job requires all three installation topologies, deployment contracts and database checks', () => {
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
    'test-remote-manifests', 'test-remote-pipeline', 'test-remote-db', 'test-remote-login',
  ]);
  assert.ok(workflow.jobs!['ci-gate'].needs?.includes('validate-remote'), 'the merge gate requires the Remote job');
});

// This package is stacked on the mesh branch until that one merges. Without its
// base in the list, the pull request would show no Remote result at all.
test('a pull request against main or the mesh branch runs the workflow', () => {
  const branches = workflow.on?.pull_request?.branches ?? [];
  for (const base of ['main', 'feat/remote-r1-mesh']) assert.ok(branches.includes(base), base);
});

test('Pages runs the joint code checks without the image-dependent Remote suite', () => {
  const pages = workflow.jobs!['validate-pages'];
  assert.equal(pages['timeout-minutes'], 20);
  const commands = (pages.steps ?? []).flatMap((step) => step.run ? [step.run] : []);
  assert.ok(commands.includes('make typecheck-pages lint-pages test-pages ENV=test-ci-pages'));
  assert.ok(commands.includes('make -f packages/pages/Makefile test-pages-db ENV=test-ci-pages'));
  const joint = commands.find((cmd) => cmd.includes('make -f apps/joint/Makefile typecheck-joint lint-joint test-joint '));
  assert.ok(joint);
  assert.ok(joint.includes("SCOPE='$(filter-out apps/joint/tests/remote-real.test.ts,$(wildcard apps/joint/tests/*.test.ts apps/joint/tests/*.spec.ts))'"));
  assert.ok(joint.trimEnd().endsWith(' ENV=test-ci-joint'));
});

test('CI gates both products without building, transporting or publishing their images', () => {
  const jobs = workflow.jobs!;
  assert.equal(existsSync(join(repository, '.github/workflows/remote-candidate.yml')), false);
  assert.doesNotMatch(JSON.stringify(jobs), /validate-joint|(?:remote|joint)-image|IMAGE_KIND=remote|ghcr-(?:remote|joint)-publication/);
  for (const name of ['validate-pages', 'validate-remote']) {
    const job = jobs[name];
    assert.deepEqual(job.permissions, { contents: 'read' });
    assert.equal(job['continue-on-error'], undefined);
    for (const step of job.steps ?? []) {
      assert.equal(step.if, undefined);
      assert.equal(step['continue-on-error'], undefined);
      if (step.uses) assert.match(step.uses, /@[a-f0-9]{40}$/);
    }
    for (const gate of ['ci-gate', 'ci-capacity-receipts']) assert.ok(jobs[gate].needs?.includes(name), gate);
  }
});
