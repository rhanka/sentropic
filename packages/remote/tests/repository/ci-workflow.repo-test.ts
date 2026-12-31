import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { parse } from 'yaml';

// Repository-dependent contract: it reads files above this package, so it
// cannot run in the standalone or packed installation. The `.repo-test.ts`
// suffix keeps it out of the package test glob; `make test-remote-pipeline`
// runs it with the checkout mounted and named by REMOTE_REPOSITORY_ROOT.
const repository = process.env.REMOTE_REPOSITORY_ROOT;
assert.ok(repository, 'REMOTE_REPOSITORY_ROOT must name the mounted repository checkout');

type Step = { with?: { script?: string }; name?: string; run?: string; uses?: string; if?: string; 'continue-on-error'?: unknown };
type Job = { strategy?: unknown; steps?: Step[]; needs?: string[]; if?: string; permissions?: Record<string, string>; 'timeout-minutes'?: string; 'continue-on-error'?: unknown };
const workflow = parse(readFileSync(join(repository, '.github/workflows/ci.yml'), 'utf8')) as {
  on?: { pull_request?: { branches?: string[] } }; jobs?: Record<string, Job>;
};

const jobs = workflow.jobs!;
const staticJob = jobs['api-static'];
const tests = jobs['test-api-unit-integration'];

test('the shared matrices require all installation topologies, deployment contracts and database checks', () => {
  assert.deepEqual(staticJob.steps?.filter(step => step.run?.includes('remote')).map(step => [step.if, step.run]), [
    ["matrix.lane == 'remote'", 'make -f packages/remote/Makefile typecheck-remote lint-remote build-remote ENV=test-ci-remote'],
  ]);
  const commands = [
    ['locks', 'test-remote'],
    ['locks', 'test-remote-workspace'],
    ['packed', 'test-remote-packed'],
    ['packed', 'test-remote-manifests test-remote-pipeline'],
    ['migration', 'test-remote-db REMOTE_DB_SHARD=migration'],
    ['heartbeat', 'test-remote-db REMOTE_DB_SHARD=heartbeat'],
    ['browser', 'test-remote-login'],
  ] as const;
  assert.deepEqual(tests.steps?.filter(step => step.run?.includes('packages/remote/Makefile')).map(step => [step.if, step.run]),
    commands.map(([lane, targets]) => [
      "matrix.suite == 'remote-" + lane + "'",
      'make -f packages/remote/Makefile ' + targets + ' ENV=test-ci-remote'
        + (targets.includes('REMOTE_DB_SHARD') ? '-' + lane : ''),
    ]));
});

test('every PostgreSQL file runs exactly once across the two CI shards', () => {
  const root = join(repository, 'packages/remote');
  const makefile = readFileSync(join(root, 'Makefile'), 'utf8');
  const full = readdirSync(join(root, 'tests')).filter(file => file.endsWith('-pg.test.ts')).map(file => 'tests/' + file);
  const shards = ['REMOTE_DB_migration', 'REMOTE_DB_heartbeat', 'REMOTE_COPY_TESTS'].flatMap(key => {
    const files = makefile.match(new RegExp('^' + key + ' := (.+)$', 'm'))?.[1].split(' ');
    assert.ok(files?.length, key);
    return files;
  });
  assert.deepEqual(shards.sort(), full.sort());
  assert.ok(makefile.includes('REMOTE_DB_TESTS := $(REMOTE_DB_migration) $(REMOTE_DB_heartbeat)'));
  assert.ok(makefile.includes('test-remote-db: check-env $(if $(filter heartbeat,$(REMOTE_DB_SHARD)),,test-remote-copy)'));
  for (const [shard, count] of [['migration', 97], ['heartbeat', 47]]) {
    assert.ok(makefile.includes('ifeq ($(REMOTE_DB_SHARD),' + shard + ')\n'
      + 'REMOTE_DB_TESTS := $(REMOTE_DB_' + shard + ')\nREMOTE_DB_EXPECTED_PASS := ' + count + '\n'));
  }
  assert.ok(makefile.includes('REMOTE_DB_EXPECTED_PASS := 144\n'));
  assert.ok(makefile.includes('REMOTE_COPY_EXPECTED_PASS := 41\n'));
});

// This package is stacked on the mesh branch until that one merges. Without its
// base in the list, the pull request would show no Remote result at all.
test('a pull request against main or the mesh branch runs the workflow', () => {
  const branches = workflow.on?.pull_request?.branches ?? [];
  for (const base of ['main', 'feat/remote-r1-mesh']) assert.ok(branches.includes(base), base);
});

test('Pages runs the joint code checks without the image-dependent Remote suite', () => {
  const checks = staticJob.steps?.find(step => step.if === "matrix.lane == 'pages'");
  assert.equal(checks?.run?.trim(), 'make typecheck-pages lint-pages ENV=test-ci-pages\n'
    + 'make -f apps/joint/Makefile typecheck-joint lint-joint ENV=test-ci-joint');
  const commands = tests.steps!.filter(step => step.run?.includes('ENV=test-ci-pages') || step.run?.includes('ENV=test-ci-joint'));
  assert.deepEqual(commands.map(step => step.if), [
    "matrix.suite == 'pages-joint'", "matrix.suite == 'pages-joint'", "matrix.suite == 'pages-postgres'",
    "matrix.suite == 'pages-postgres-frame'", "matrix.suite == 'pages-joint'",
  ]);
  const [nginx, source, postgres, frame, jointStep] = commands;
  assert.equal(nginx.run, 'make -f packages/pages/Makefile test-pages-nginx ENV=test-ci-pages-nginx');
  assert.equal(source.run, 'make test-pages ENV=test-ci-pages');
  const db = 'make -f packages/pages/Makefile test-pages-db';
  assert.equal(postgres.run?.trim().replace(/ \\\n +/g, ' '),
    db + " SCOPE='$(filter-out packages/pages/tests/artifact-frame.test.ts,$(wildcard packages/pages/tests/*.test.ts))' PAGES_DB_EXPECTED_SKIPS=2 PAGES_PUBLIC_ACCESS_SCREENSHOTS=1 PAGES_FOLLOW_SCREENSHOTS=1 ENV=test-ci-pages");
  assert.equal(frame.run, db + ' SCOPE=packages/pages/tests/artifact-frame.test.ts PAGES_DB_EXPECTED_SKIPS=0 ENV=test-ci-pages-frame');
  const joint = jointStep.run!;
  assert.ok(joint.startsWith('make -f apps/joint/Makefile test-joint '));
  assert.ok(joint.includes("SCOPE='$(filter-out apps/joint/tests/remote-real.test.ts,$(wildcard apps/joint/tests/*.test.ts apps/joint/tests/*.spec.ts))'"));
  assert.ok(joint.trimEnd().endsWith(' ENV=test-ci-joint'));
});

test('publication, receipts and final verdict require both shared matrices and publication checks individual results', () => {
  assert.equal(existsSync(join(repository, '.github/workflows/remote-candidate.yml')), false);
  assert.doesNotMatch(JSON.stringify(jobs), /validate-(?:pages|remote|joint)|(?:remote|joint)-image|IMAGE_KIND=remote|ghcr-(?:remote|joint)-publication/);
  const publisher = jobs['publish-api-image'];
  for (const [id, output] of [['api-static', 'static_matrix'], ['test-api-unit-integration', 'test_matrix']]) {
    const job = jobs[id];
    assert.deepEqual(job.needs, ['changes', 'build-api-tool-image']);
    assert.deepEqual(job.permissions, { contents: 'read' });
    assert.deepEqual(job.strategy, {
      'fail-fast': false, matrix: '${{ fromJSON(needs.changes.outputs.' + output + ') }}',
      ...(id === 'api-static' ? {} : { 'max-parallel': 28 }),
    });
    assert.match(job['timeout-minutes']!, /pages-?'\)? && 20 \|\| 360/);
    assert.equal(job['continue-on-error'], undefined);
    for (const step of job.steps!) {
      assert.equal(step['continue-on-error'], undefined);
      if (step.uses && !step.if?.includes('typecheck') && !step.if?.includes('!startsWith')) {
        assert.match(step.uses, /@[a-f0-9]{40}$/);
      }
    }
    for (const gate of ['ci-gate', 'ci-capacity-receipts', 'publish-api-image']) assert.ok(jobs[gate].needs?.includes(id), gate);
    assert.ok(publisher.if?.includes("(needs." + id + ".result == 'success' || (needs." + id
      + ".result == 'skipped' && needs.changes.outputs.tested_tree == 'true'))"));
  }
  const steps = publisher.steps!;
  const guard = steps.findIndex(step => step.with?.script?.includes('publicationProblems('));
  assert.ok(guard >= 0 && guard < steps.findIndex(step => step.run?.includes('ci-publish-api-image')));
  assert.equal(steps[guard].if, undefined);
  assert.equal(steps[guard]['continue-on-error'], undefined);
  assert.match(steps[guard].with!.script!, /listJobsForWorkflowRunAttempt[\s\S]*if \(problems.length\) core.setFailed/);
});

test('each source test has one primary owner across the module legs', () => {
  const read = (file: string) => readFileSync(join(repository, file), 'utf8');
  const list = (root: string) => readdirSync(join(repository, root, 'tests'), { recursive: true })
    .map(String).filter(file => /\.(?:test|spec|repo-test|browser)\.ts$/.test(file)).sort();
  const remote = list('packages/remote');
  const pages = list('packages/pages');
  const imageOnly = ['image/heap.test.ts', 'image/peak.test.ts', 'image/smoke.test.ts', 'image/traffic.test.ts'];
  for (const file of imageOnly) assert.ok(read('apps/joint/image.mk').includes('tests/' + file));
  const joint = list('apps/joint').filter(file => file !== 'remote-real.test.ts' && !imageOnly.includes(file));
  const makefile = read('packages/remote/Makefile');
  const files = (key: string) => [...makefile.matchAll(new RegExp('^REMOTE_' + key + ' [:+]= (.+)$', 'gm'))]
    .flatMap(match => match[1].split(' ').map(file => file.replace(/^tests\//, '')));
  const deployment = [...files('MANIFEST_TESTS'), ...files('PIPELINE_TESTS'), ...files('REPOSITORY_TESTS')];
  assert.equal(files('MANIFEST_TESTS').length, 8);
  assert.deepEqual(files('PIPELINE_TESTS'), ['pipeline.test.ts', 'workflow-contract.test.ts']);
  assert.ok(makefile.includes('$(REMOTE_PIPELINE_TESTS) $(REMOTE_REPOSITORY_TESTS)'));
  assert.ok(makefile.includes('--test-concurrency=2 $(REMOTE_MANIFEST_TESTS)'));
  // The same unit corpus also runs under both other dependency resolutions.
  assert.ok(JSON.parse(read('packages/remote/package.json')).scripts.test.endsWith("'tests/**/*.test.ts'"));
  assert.equal(makefile.split('$(REMOTE_SUITE)').length - 1, 3);
  const login = 'browser-gate/login.browser.ts';
  assert.ok(makefile.includes('--test-concurrency=1 tests/' + login));
  const imports = [...read('packages/remote/tests/' + login).matchAll(/^import '\.\/(.+\.browser\.ts)';/gm)];
  const owners = {
    'remote-browser': [login, ...imports.map(match => 'browser-gate/' + match[1])],
    'remote-migration': [...files('DB_migration'), ...files('COPY_TESTS')],
    'remote-heartbeat': files('DB_heartbeat'),
    'remote-packed': deployment,
    'remote-locks': remote.filter(file => file.endsWith('.test.ts') && !file.endsWith('-pg.test.ts') && !deployment.includes(file)),
  };
  // old-page uses historical assets in its own local target.
  assert.deepEqual(Object.values(owners).flat().sort(), remote.filter(file => file !== 'browser-gate/old-page.browser.ts'));
  assert.ok(read('packages/pages/scripts/run-pages-tests.mjs').includes("entry.name.endsWith('.test.ts')"));
  assert.ok(read('Makefile').includes('else node scripts/run-pages-tests.mjs; fi'));
  assert.ok(read('packages/pages/Makefile').includes('node scripts/run-pages-tests.mjs --concurrency 1'));
  // Pages repeats the complete top-level list with PostgreSQL enabled.
  assert.deepEqual(pages.filter(file => /^[^/]+\.test\.ts$/.test(file)), pages);
  assert.deepEqual(joint.filter(file => /^[^/]+\.(test|spec)\.ts$/.test(file)), joint);
  assert.ok(pages.length && joint.length);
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
