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
type Job = { steps?: Step[]; needs?: string[]; if?: string; env?: Record<string, string>; permissions?: Record<string, string>; 'continue-on-error'?: unknown };
const workflow = parse(readFileSync(join(repository, '.github/workflows/ci.yml'), 'utf8')) as {
  on?: { pull_request?: { branches?: string[] } }; jobs?: Record<string, Job>;
};

test('the repository ci.yml parses and runs the Remote package gates', () => {
  assert.ok(workflow?.jobs && Object.keys(workflow.jobs).length, 'ci.yml must define jobs');
  assert.ok(workflow.jobs['validate-remote'], 'ci.yml must define the validate-remote job');
});

test('the Remote workspace resolves the same Svelte compiler as the standalone build', () => {
  const read = (path: string) => JSON.parse(readFileSync(join(repository!, path), 'utf8'));
  const root = read('package-lock.json').packages;
  const standalone = read('packages/remote/package-lock.json').packages['node_modules/svelte'];
  const workspace = root['packages/remote/node_modules/svelte'] ?? root['node_modules/svelte'];
  assert.equal(standalone.version, read('packages/remote/package.json').devDependencies.svelte);
  assert.equal(workspace.version, standalone.version);
  assert.equal(workspace.integrity, standalone.integrity);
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

test('Remote publication runs only on main pushes after single-image qualification', () => {
  const publish = workflow.jobs!['publish-remote-image'];
  assert.ok(publish, 'ci.yml must define the publish-remote-image job');
  assert.deepEqual(publish.needs, ['changes', 'validate-remote']);
  assert.equal(publish.permissions?.contents, 'read');
  assert.equal(publish.permissions?.packages, 'write');
  assert.match(publish.if ?? '', /github\.event_name == 'push'/);
  assert.match(publish.if ?? '', /github\.ref == 'refs\/heads\/main'/);
  assert.equal(publish.env?.REMOTE_IMAGE_NAME, 'sentropic-apps-remote');
  assert.equal(publish['continue-on-error'], undefined);
  for (const step of publish.steps ?? []) {
    assert.equal(step.if, undefined);
    assert.equal(step['continue-on-error'], undefined);
    if (step.uses) assert.match(step.uses, /@[a-f0-9]{40}$/);
  }
  const commands = (publish.steps ?? []).flatMap((step) => step.run ? [step.run] : []);
  const loadIndex = commands.findIndex((cmd) => cmd.includes('make ci-load-image IMAGE_KIND=remote '));
  const interopIndex = commands.findIndex((cmd) =>
    cmd.includes('make -f packages/remote/Makefile test-remote-interop ')
    && cmd.includes('REMOTE_IMAGE=sentropic-remote:test-ci-remote'),
  );
  const publishIndex = commands.findIndex((cmd) => cmd.includes('node scripts/ci/publish-remote-image.mjs'));
  assert.ok(loadIndex >= 0, 'publish job must load the tested Remote image artifact');
  assert.ok(interopIndex > loadIndex, 'publish job must run interop on the loaded image');
  assert.ok(publishIndex > interopIndex, 'publish job must run interop before publishing');
  assert.ok(!commands.some((cmd) => /build-remote-image|docker build/.test(cmd)), 'publish job must never rebuild');
});
