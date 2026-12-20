// Q5 release-receipt OCI tag: static tests for the ci.yml wiring of the
// release-receipt-tag job (main-only, after the publish jobs, packages:write,
// downloads the verdict + publication artifacts, runs the static tests).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import test from 'node:test';

const YAML = createRequire(path.join(process.env.CI_EXPECTED_TOOL_DIR, 'package.json'))('yaml');
const workflow = YAML.parse(readFileSync('.github/workflows/ci.yml', 'utf8'));

test('ci.yml declares a main-only release-receipt-tag job after the image publish jobs', () => {
  const job = workflow.jobs['release-receipt-tag'];
  assert.ok(job, 'release-receipt-tag job missing');
  assert.match(job.if, /refs\/heads\/main/);
  assert.equal(job.permissions.packages, 'write');
  for (const parent of ['changes', 'release-receipts', 'publish-api-image', 'publish-ui-image', 'api-tool-registry-publish']) {
    assert.ok([job.needs].flat().includes(parent), `release-receipt-tag must need ${parent}`);
  }
  const runSteps = (job.steps ?? []).map((step) => step.run ?? '').join('\n');
  assert.match(runSteps, /release-receipt-oci\.mjs build/);
  assert.match(runSteps, /release-receipt-oci\.mjs push/);
  // The job never rebuilds an image: no build target, no image build job touched.
  assert.doesNotMatch(runSteps, /ci-build-(api|ui|e2e|api-tool)\b/);
});

test('ci.yml runs the release-receipt-oci static tests in the capacity qualification job', () => {
  const qualify = workflow.jobs['validate-ci-capacity-metrics'];
  const runSteps = (qualify.steps ?? []).map((step) => step.run ?? '').join('\n');
  assert.match(runSteps, /test-ci-release-receipt-oci/);
});

test('the release-receipt-tag job downloads the release-receipts verdict artifact', () => {
  const job = workflow.jobs['release-receipt-tag'];
  const downloads = (job.steps ?? []).filter((step) => step.uses?.startsWith('actions/download-artifact@'))
    .map((step) => step.with?.name);
  assert.ok(downloads.includes('release-receipt'), 'verdict artifact download missing');
  assert.ok(downloads.includes('ghcr-api-e2e-publication'));
  assert.ok(downloads.includes('ghcr-ui-publication'));
});
