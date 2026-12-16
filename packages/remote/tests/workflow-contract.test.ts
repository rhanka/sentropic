import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const { parse } = createRequire(new URL('../node_modules/yaml/package.json', import.meta.url))('yaml');
const workflows = new URL('../../../.github/workflows/', import.meta.url);
const fixtures = new URL('./fixtures/workflows/', import.meta.url);
const imageDigest = /^[^\s@]+@sha256:[a-f0-9]{64}$/;
const actionCommit = /^(?:[^/\s@]+\/){1,}[^/\s@]+@([a-f0-9]{40})$/i;
const kubectlApply = /\bkubectl["']?\s+(?:[^\n;&|]*?\s+)?["']?apply["']?(?=\s|$|[;&|])/;

type Job = {
  environment?: string | { name: string };
  needs?: string[];
  if?: string;
};

function violations(path: URL, deploy = false): string[] {
  const workflow = parse(readFileSync(path, 'utf8'));
  assert.ok(workflow?.jobs && Object.keys(workflow.jobs).length, `${path.pathname} must define jobs`);
  const problems: string[] = [];

  function checkImage(value: unknown) {
    if (typeof value !== 'string' || !imageDigest.test(value)) problems.push('mutable image');
  }

  function checkReferences(value: unknown) {
    if (!value || typeof value !== 'object') return;

    for (const [key, field] of Object.entries(value)) {
      if (key === 'image' || (key === 'container' && typeof field === 'string')) checkImage(field);
      if (key === 'uses' && typeof field === 'string' && field.startsWith('docker://')) {
        checkImage(field.slice('docker://'.length));
      } else if (key === 'uses') {
        const commit = typeof field === 'string' ? actionCommit.exec(field)?.[1] : undefined;
        // A repeated hex digit is reserved for placeholder SHAs.
        if (!commit || /^(.)\1{39}$/i.test(commit)) problems.push('unpinned action');
      }
      if (key === 'run' && typeof field === 'string' && kubectlApply.test(field.replace(/\\\r?\n/g, ' '))) {
        problems.push('kubectl apply step');
      }
      checkReferences(field);
    }
  }

  checkReferences(workflow.jobs);
  if (deploy) {
    const jobs: Record<string, Job> = workflow.jobs;
    const render = jobs.render;
    for (const app of ['remote', 'pages']) {
      const environment = `${app}-prod`;
      const gated = Object.entries(jobs).some(([id, job]) => {
        const name = typeof job.environment === 'string' ? job.environment : job.environment?.name;
        return name === environment && render?.needs?.includes(id) &&
          render.if?.includes(`needs.${id}.result == 'success'`);
      });
      if (!gated) problems.push(`missing ${environment} gate`);
    }
  }
  return problems;
}

function lintWorkflows(directory: URL) {
  const linter = fileURLToPath(new URL('./fixtures/lint-repo.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [linter, fileURLToPath(directory)], {
    encoding: 'utf8',
    input: '',
  });
  assert.ifError(result.error);
  return result;
}

// Adapted from the sentropic-apps real-workflow tests: that repo's ci.yml
// and deploy.yml (SHA-pinned actions, render-gated prod deploys) do not
// exist in the monorepo, whose own CI conventions differ. The contract
// logic itself is exercised against the fixtures below plus a valid
// deploy-workflow fixture; the monorepo ci.yml gets a parse smoke only.
test('monorepo ci.yml parses and defines jobs', () => {
  const workflow = parse(readFileSync(new URL('ci.yml', workflows), 'utf8'));
  assert.ok(workflow?.jobs && Object.keys(workflow.jobs).length, 'ci.yml must define jobs');
});

test('accepts a valid gated deploy workflow fixture', () => {
  assert.deepEqual(violations(new URL('valid-deploy.yml', fixtures), true), []);
});

test('rejects a mutable image in a Docker command', () => {
  const result = lintWorkflows(new URL('mutable-docker-image/', fixtures));
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr.trim(), /^workflow\.yml: .*\[image-digest\]$/);
});

for (const [fixture, expected] of [
  ['mutable-image', 'mutable image'],
  ['unpinned-action', 'unpinned action'],
  ['placeholder-action', 'unpinned action'],
  ['missing-remote-prod', 'missing remote-prod gate'],
  ['missing-pages-prod', 'missing pages-prod gate'],
  ['kubectl-apply', 'kubectl apply step'],
]) {
  test(`rejects ${fixture}`, () => {
    assert.deepEqual(violations(new URL(`${fixture}.yml`, fixtures), fixture.startsWith('missing-')), [expected]);
  });
}
