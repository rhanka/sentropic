// Q5 release-receipt OCI tag: static tests for the ci.yml wiring of the
// release-receipt-tag job (push-to-main only, after the publish jobs,
// packages:write, pinned actions, downloads the verdict + publication
// artifacts, runs the static tests).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import test from 'node:test';

const YAML = createRequire(path.join(process.env.CI_EXPECTED_TOOL_DIR, 'package.json'))('yaml');
const workflow = YAML.parse(readFileSync('.github/workflows/ci.yml', 'utf8'));

test('ci.yml declares a push-to-main release-receipt-tag job after the image publish jobs', () => {
  const job = workflow.jobs['release-receipt-tag'];
  assert.ok(job, 'release-receipt-tag job missing');
  assert.match(job.if, /github\.event_name == 'push'/);
  assert.match(job.if, /refs\/heads\/main/);
  assert.match(job.if, /needs\.api-tool-registry-publish\.result == 'success'/);
  assert.equal(job.permissions.packages, 'write');
  for (const parent of ['changes', 'release-receipts', 'publish-api-image', 'publish-ui-image', 'publish-remote-image', 'api-tool-registry-publish']) {
    assert.ok([job.needs].flat().includes(parent), `release-receipt-tag must need ${parent}`);
  }
  // A failed api-tool-registry-publish never reaches the tag; a remote-only
  // release still does.
  assert.match(job.if, /needs\.publish-remote-image\.result == 'success'/);
  const runSteps = (job.steps ?? []).map((step) => step.run ?? '').join('\n');
  assert.match(runSteps, /release-receipt-oci\.mjs build/);
  assert.match(runSteps, /release-receipt-oci\.mjs push/);
  // The job never rebuilds an image: no build target, no image build job touched.
  assert.doesNotMatch(runSteps, /ci-build-(api|ui|e2e|api-tool)\b/);
});

test('ci.yml pins every action of the release-receipt-tag job to a commit SHA', () => {
  const job = workflow.jobs['release-receipt-tag'];
  for (const step of job.steps ?? []) {
    if (step.uses) assert.match(step.uses, /@[a-f0-9]{40}(\s+#.*)?$/, `unpinned action: ${step.uses}`);
  }
});

test('ci.yml serializes the release-receipt-tag pushes (concurrency group)', () => {
  const job = workflow.jobs['release-receipt-tag'];
  assert.equal(job.concurrency?.group, 'release-receipt-tag');
  assert.equal(job.concurrency?.['cancel-in-progress'], false);
});

test('ci.yml runs the release-receipt-oci static tests in the capacity qualification job', () => {
  const qualify = workflow.jobs['validate-ci-capacity-metrics'];
  const runSteps = (qualify.steps ?? []).map((step) => step.run ?? '').join('\n');
  assert.match(runSteps, /test-ci-release-receipt-oci/);
});

test('the release-receipt-tag job downloads the verdict and every publication artifact', () => {
  const job = workflow.jobs['release-receipt-tag'];
  const downloads = (job.steps ?? []).filter((step) => step.uses?.startsWith('actions/download-artifact@'))
    .map((step) => step.with?.name);
  assert.ok(downloads.includes('release-receipt'), 'verdict artifact download missing');
  assert.ok(downloads.includes('ghcr-api-e2e-publication'));
  assert.ok(downloads.includes('ghcr-ui-publication'));
  assert.ok(downloads.includes('ghcr-remote-publication'), 'remote publication artifact download missing');
});

test('the release-receipt-tag push step authenticates GHCR reads with the workflow token', () => {
  const job = workflow.jobs['release-receipt-tag'];
  const push = (job.steps ?? []).find((step) => step.run?.includes('release-receipt-oci.mjs push'));
  assert.ok(push, 'push step missing');
  assert.match(push.env?.GHCR_TOKEN ?? '', /github\.actor/);
  assert.match(push.env?.GHCR_TOKEN ?? '', /secrets\.GITHUB_TOKEN/);
  // The receipt file is uploaded only on success: no spurious second failure.
  const upload = (job.steps ?? []).find((step) => step.uses?.startsWith('actions/upload-artifact@'));
  assert.equal(upload.if, undefined);
});

test('the deploy-preprod hold is intact (LEGACY_DEPLOY_PREPROD opt-in)', () => {
  const raw = readFileSync('.github/workflows/ci.yml', 'utf8');
  assert.match(raw, /vars\.LEGACY_DEPLOY_PREPROD == 'enabled'/);
});
