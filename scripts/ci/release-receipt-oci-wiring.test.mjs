// Q5 release-receipt OCI tag: static tests for the ci.yml wiring of the
// release-receipt-tag job (push-to-main only, after the publish jobs,
// packages:write, pinned actions, downloads the verdict + publication
// artifacts, runs the static tests).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import test from 'node:test';
import { evaluateSelection } from './ci-expected-results.mjs';

const YAML = createRequire(path.join(process.env.CI_EXPECTED_TOOL_DIR, 'package.json'))('yaml');
const workflow = YAML.parse(readFileSync('.github/workflows/ci.yml', 'utf8'));

test('ci.yml declares a push-to-main release-receipt-tag job after the image publish jobs', () => {
  const job = workflow.jobs['release-receipt-tag'];
  assert.ok(job, 'release-receipt-tag job missing');
  assert.match(job.if, /github\.event_name == 'push'/);
  assert.match(job.if, /refs\/heads\/main/);
  assert.match(job.if, /needs\.api-tool-registry-publish\.result/);
  assert.equal(job.permissions.packages, 'write');
  for (const parent of ['changes', 'release-receipts', 'publish-api-image', 'publish-ui-image', 'publish-remote-image', 'api-tool-registry-publish']) {
    assert.ok([job.needs].flat().includes(parent), `release-receipt-tag must need ${parent}`);
  }
  // A failed api-tool-registry-publish never reaches the tag; a remote-only
  // release still does (api-tool-registry-publish is skipped there).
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

// The release-receipt-tag gate, evaluated with the repo's own selection
// grammar (scripts/ci/ci-expected-results.mjs evaluateSelection). api-tool-
// registry-publish only runs when api or global changed (ci.yml:2135-2137),
// so on a UI-only or remote-only main push it is 'skipped' — the gate must
// still let the Q5 tag publish, while a failed/cancelled api-tool publish or
// an unexpected skip (api or global changed but the job did not run) blocks.
test('the release-receipt-tag gate publishes on UI-only and remote-only releases and blocks a failed api-tool publish', () => {
  const job = workflow.jobs['release-receipt-tag'];
  const gate = (changes, apiToolResult, publishResults = {}) => evaluateSelection(job.if, (key) => {
    if (key === 'github.event_name') return 'push';
    if (key === 'github.ref') return 'refs/heads/main';
    if (key.startsWith('inputs.')) return 'false';
    if (key.startsWith('needs.changes.outputs.')) return changes[key.slice(22)] ?? 'false';
    const parent = key.match(/^needs\.([\w-]+)\.result$/)?.[1];
    if (parent === 'api-tool-registry-publish') return apiToolResult;
    if (parent) return publishResults[parent] ?? 'success';
    throw Error(`Unknown gate context: ${key}`);
  });
  const uiOnly = { ui: 'true', api: 'false', global: 'false', remote: 'false' };
  const remoteOnly = { ui: 'false', api: 'false', global: 'false', remote: 'true' };
  const apiChanged = { ui: 'false', api: 'true', global: 'false', remote: 'false' };
  const globalChanged = { ui: 'false', api: 'false', global: 'true', remote: 'false' };
  // api-tool-registry-publish skipped because neither api nor global changed:
  // the Q5 tag still publishes (one image at least was published).
  assert.equal(gate(uiOnly, 'skipped', { 'publish-ui-image': 'success' }), true, 'UI-only release must publish the tag');
  assert.equal(gate(remoteOnly, 'skipped', { 'publish-remote-image': 'success' }), true, 'remote-only release must publish the tag');
  // api-tool-registry-publish ran and succeeded: the tag publishes.
  assert.equal(gate(apiChanged, 'success'), true);
  assert.equal(gate(globalChanged, 'success'), true);
  // A failed or cancelled api-tool publish never reaches the tag.
  for (const result of ['failure', 'cancelled']) {
    assert.equal(gate(apiChanged, result), false, `api-tool ${result} must block the tag`);
    assert.equal(gate(globalChanged, result), false, `api-tool ${result} must block the tag`);
    assert.equal(gate(uiOnly, result), false, `api-tool ${result} must block the tag even when unselected`);
  }
  // An unexpected skip (api or global changed but the job did not run) blocks.
  assert.equal(gate(apiChanged, 'skipped'), false, 'unexpected api-tool skip must block the tag');
  assert.equal(gate(globalChanged, 'skipped'), false, 'unexpected api-tool skip must block the tag');
  // No image published in this run: no tag.
  assert.equal(gate(uiOnly, 'skipped', {
    'publish-api-image': 'skipped', 'publish-ui-image': 'skipped', 'publish-remote-image': 'skipped' }), false);
});
