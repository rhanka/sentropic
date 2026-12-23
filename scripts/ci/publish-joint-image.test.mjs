import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { evaluateSelection, workflowExpected } from './ci-expected-results.mjs';
import { publishJoint } from './publish-joint-image.mjs';

const YAML = createRequire(join(process.env.CI_EXPECTED_TOOL_DIR, 'package.json'))('yaml');
const ci = YAML.parse(readFileSync('.github/workflows/ci.yml', 'utf8'));
const sha = 'a'.repeat(40);
const testedId = `sha256:${'f'.repeat(64)}`;
const digestOf = (bytes) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
const config = '{"architecture":"amd64"}';
const manifest = JSON.stringify({ config: { digest: digestOf(config) } });
const other = JSON.stringify({ config: { digest: `sha256:${'b'.repeat(64)}` } });
const target = `ghcr.io/rhanka/sentropic-apps-remote:joint-${sha}`;

/** A fake `docker` that saves a real archive, so that the config digest is read from bytes. */
async function withRegistry(run, { existing, refusal = 'manifest unknown', localId = testedId } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'joint-publisher-'));
  const cwd = process.cwd(), previousPath = process.env.PATH;
  try {
    const name = `${digestOf(config).slice(7)}.json`;
    writeFileSync(join(dir, name), config);
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify([{ Config: name }]));
    execFileSync('tar', ['-cf', 'saved.tar', name, 'manifest.json'], { cwd: dir });
    if (existing) writeFileSync(join(dir, 'registry'), existing);
    writeFileSync(join(dir, 'docker'), `#!${process.execPath}
const fs = require('node:fs'); const a = process.argv.slice(2);
fs.appendFileSync('calls.jsonl', JSON.stringify(a) + '\\n');
if (a[0] === 'image') console.log(${JSON.stringify(localId)});
if (a[0] === 'save') fs.copyFileSync('saved.tar', a[a.indexOf('-o') + 1]);
if (a[0] === 'push') fs.writeFileSync('registry', ${JSON.stringify(manifest)});
if (a[0] === 'buildx') console.log('Digest: ${digestOf(manifest)}');
if (a[0] === 'manifest') {
  if (!fs.existsSync('registry')) { console.error(${JSON.stringify(refusal)}); process.exit(1); }
  console.log(fs.readFileSync('registry', 'utf8'));
}
`, { mode: 0o755 });
    process.chdir(dir); process.env.PATH = `${dir}:${previousPath}`;
    const env = { REGISTRY: 'ghcr.io/rhanka', GITHUB_REPOSITORY: 'rhanka/sentropic', GITHUB_EVENT_NAME: 'push',
      GITHUB_REF: 'refs/heads/main', GITHUB_SHA: sha, GITHUB_STEP_SUMMARY: join(dir, 'summary.md'),
      JOINT_IMAGE: 'sentropic-joint:test', JOINT_TESTED_ID: testedId };
    const fetchImpl = async (url) => url.includes('/token?') ? Response.json({ token: 'anonymous-fixture' })
      : new Response(manifest, { headers: { 'docker-content-digest': digestOf(manifest) } });
    const calls = () => existsSync('calls.jsonl')
      ? readFileSync('calls.jsonl', 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : [];
    await run({ env, fetchImpl, calls, writes: () => calls().filter(([name]) => ['tag', 'push'].includes(name)) });
  } finally {
    process.chdir(cwd); process.env.PATH = previousPath; rmSync(dir, { recursive: true, force: true });
  }
}

test('should push the tested image under its joint tag and put the digest in the summary', async () => withRegistry(async ({ env, fetchImpl, writes }) => {
  const result = await publishJoint(env, fetchImpl);
  const image = `ghcr.io/rhanka/sentropic-apps-remote@${digestOf(manifest)}`;
  assert.deepEqual(writes(), [['tag', testedId, target], ['push', target]]);
  assert.deepEqual([result.status, result.image, result.configDigest], ['published', image, digestOf(config)]);
  assert.ok(readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8').includes(image));
  assert.equal(JSON.parse(readFileSync('joint-image.published.json', 'utf8')).image, image);
}));

test('should never replace an existing tag nor write when the registry is unclear', async () => {
  await withRegistry(async ({ env, fetchImpl, writes }) => {
    await assert.rejects(publishJoint(env, fetchImpl), /Immutable tag collision/);
    assert.deepEqual(writes(), []);
  }, { existing: other });
  await withRegistry(async ({ env, fetchImpl, writes }) => {
    assert.equal((await publishJoint(env, fetchImpl)).status, 'already-published');
    assert.deepEqual(writes(), []);
  }, { existing: manifest });
  await withRegistry(async ({ env, fetchImpl, writes }) => {
    await assert.rejects(publishJoint(env, fetchImpl), /Cannot establish registry tag identity/);
    assert.deepEqual(writes(), []);
  }, { refusal: 'denied' });
});

test('should refuse any source but a main push of this repository, and any image but the tested one', async () => {
  await withRegistry(async ({ env, fetchImpl, calls }) => {
    for (const [change, message] of [[{ GITHUB_REPOSITORY: 'fork/sentropic' }, /rhanka\/sentropic only/],
      [{ GITHUB_EVENT_NAME: 'pull_request' }, /push to main only/], [{ GITHUB_REF: 'refs/heads/x' }, /push to main only/],
      [{ GITHUB_SHA: 'short' }, /full main commit sha/], [{ REGISTRY: 'local' }, /Invalid public GHCR/],
      [{ JOINT_TESTED_ID: '' }, /Missing tested image/]]) {
      await assert.rejects(publishJoint({ ...env, ...change }, fetchImpl), message);
    }
    assert.deepEqual(calls(), []);
  });
  await withRegistry(async ({ env, fetchImpl, writes }) => {
    await assert.rejects(publishJoint(env, fetchImpl), /differs from the tested image/);
    assert.deepEqual(writes(), []);
  }, { localId: `sha256:${'e'.repeat(64)}` });
});

// The scan comes first: a finding must show even when a later suite is red.
const imageGates = ['build-joint-image', 'scan-joint-image', 'typecheck-joint lint-joint test-joint ', 'test-joint-image ',
  'traffic-joint-image', 'heap-joint-image', ' test-joint-image-remote', 'pages,remote',
  'browser-joint-image-remote', 'peak-joint-image', 'interop-joint-image-remote'];

test('should run every gate of the validation even when another one is red, and still fail', () => {
  const { steps } = ci.jobs['validate-joint'];
  const at = imageGates.map((name) => steps.findIndex((step) => step.run?.includes(name)));
  assert.ok(at.every((index, rank) => index >= 0 && (rank === 0 || index > at[rank - 1])), String(at));
  assert.equal(steps[at[0]].id, 'build');
  for (const index of at.slice(1)) assert.equal(steps[index].if, "${{ !cancelled() && steps.build.outcome == 'success' }}", steps[index].name);
  for (const step of steps) assert.equal(step['continue-on-error'], undefined);
});

test('should end a job that hangs', () => {
  const limits = ['validate-pages', 'validate-joint', 'publish-joint-image'].map((name) => ci.jobs[name]['timeout-minutes']);
  assert.deepEqual(limits, [20, 40, 40]);
});

test('should run every image gate before the credentials, on main pushes only', () => {
  const job = ci.jobs['publish-joint-image'];
  assert.deepEqual(job.permissions, { contents: 'read', packages: 'write' });
  assert.equal(job.env, undefined, 'no credential at job level');
  const holders = job.steps.filter((step) => JSON.stringify(step).includes('github.token'));
  assert.deepEqual(holders, job.steps.slice(-3, -2), 'only the login, right before the publication, reads the token');
  assert.equal(job.steps[0].with['persist-credentials'], false);
  const runs = job.steps.map((step) => step.run ?? '').join('\n');
  const order = [...imageGates, 'docker-login', 'publish-joint-image.mjs'].map((name) => runs.indexOf(name));
  assert.ok(order.every((at, index) => at >= 0 && (index === 0 || at > order[index - 1])), String(order));
  for (const step of job.steps) assert.deepEqual([step.if, step['continue-on-error']], [undefined, undefined]);
  // A red validate-pages stops the publication; a skipped one only when it had nothing to run.
  assert.deepEqual(job.needs, ['changes', 'validate-pages']);
  assert.match(job.if, /needs\.validate-pages\.result == 'success' \|\| \(needs\.validate-pages\.result == 'skipped' &&/);
  const selected = (event, ref, changes, inputs) => workflowExpected(ci, { event, ref, changes, inputs })
    .find((row) => row.job === 'publish-joint-image').selected;
  for (const lane of ['pages', 'remote', 'global']) {
    assert.equal(selected('push', 'refs/heads/main', { [lane]: 'true' }), true, lane);
    assert.equal(selected('pull_request', 'refs/pull/1/merge', { [lane]: 'true' }), false, lane);
    assert.equal(selected('workflow_dispatch', 'refs/heads/main', { [lane]: 'true' }), false, lane);
    assert.equal(selected('push', 'refs/heads/main', { [lane]: 'true' }, { capacity_publish_dry_run: true }), false, lane);
  }
  assert.equal(selected('push', 'refs/heads/main', { api: 'true' }), false);
});

test('should publish after a green validate-pages, or a skipped one that had nothing to run', () => {
  const condition = ci.jobs['publish-joint-image'].if;
  const published = (validation, lanes, testedTree) => evaluateSelection(condition, (key) => ({
    'github.event_name': 'push', 'github.ref': 'refs/heads/main', 'needs.changes.result': 'success',
    'needs.changes.outputs.tested_tree': testedTree, 'needs.validate-pages.result': validation,
    ...Object.fromEntries(['pages', 'remote', 'global'].map((lane) => [`needs.changes.outputs.${lane}`, String(lanes.includes(lane))])),
  })[key]);
  // Skipped: published for Remote alone, or for a tree whose tests already passed on its pull request.
  for (const [lanes, skipped] of [[['remote'], true], [['pages'], false], [['global'], false], [['pages', 'remote'], false]]) {
    for (const testedTree of ['true', 'false']) {
      const label = `${lanes} with tested_tree ${testedTree}`;
      assert.equal(published('success', lanes, testedTree), true, label);
      assert.equal(published('failure', lanes, testedTree), false, label);
      assert.equal(published('cancelled', lanes, testedTree), false, label);
      assert.equal(published('skipped', lanes, testedTree), skipped || testedTree === 'true', label);
    }
  }
  assert.equal(published('success', [], 'false'), false, 'nothing to publish');
});
