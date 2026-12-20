import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { evaluateSelection, workflowExpected } from './ci-expected-results.mjs';
import { publicImage } from './public-image.mjs';
import { publishRemote } from './publish-remote-image.mjs';

const YAML = createRequire(join(process.env.CI_EXPECTED_TOOL_DIR, 'package.json'))('yaml');
const ci = YAML.parse(readFileSync('.github/workflows/ci.yml', 'utf8'));
const mainSha = 'a'.repeat(40);
const imageId = `sha256:${'f'.repeat(64)}`;
const configDigest = `sha256:${'c'.repeat(64)}`;
const archiveDigest = `sha256:${'d'.repeat(64)}`;
const manifest = JSON.stringify({ config: { digest: configDigest } });
const manifestDigest = `sha256:${createHash('sha256').update(manifest).digest('hex')}`;
const clientMeta = { version: '0.98.13-rc.6', integrity: 'sha512-fixtureIntegrity==' };

async function withFixture(run, { missing = true, collision = false, localId = imageId, receiptPatch = {}, clientLock = { packages: { 'node_modules/@sentropic/h2a': clientMeta } } } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'remote-publisher-'));
  const cwd = process.cwd(), previousPath = process.env.PATH;
  const receipt = {
    kind: 'remote', ref: 'sentropic-remote:test-ci-remote', imageId, configDigest, archiveDigest,
    sourceSha: mainSha, runId: '777', producer: { job: 'validate-remote', attempt: '1' }, ...receiptPatch,
  };
  try {
    mkdirSync(join(dir, 'packages/remote/tests/interop-gate/h2a-client'), { recursive: true });
    writeFileSync(join(dir, 'packages/remote/tests/interop-gate/h2a-client/package-lock.json'), JSON.stringify(clientLock));
    writeFileSync(join(dir, 'remote-image.json'), JSON.stringify(receipt));
    writeFileSync(join(dir, 'out.txt'), '');
    writeFileSync(join(dir, 'docker'), [
      `#!${process.execPath}`,
      'const fs = require("node:fs"); const a = process.argv.slice(2);',
      'fs.appendFileSync("calls.jsonl", JSON.stringify(a) + "\\n");',
      `if (a[0] === 'image') console.log(${JSON.stringify(localId)});`,
      `else if (a[0] === 'manifest') { if (${missing} && !fs.existsSync('pushed')) { console.error('manifest unknown'); process.exit(1); } console.log(${JSON.stringify(collision ? JSON.stringify({ config: { digest: `sha256:${'b'.repeat(64)}` } }) : manifest)}); }`,
      `else if (a[0] === 'push') fs.writeFileSync('pushed', '1');`,
      `else if (a[0] === 'buildx') console.log('Digest: ${manifestDigest}');`,
    ].join('\n'), { mode: 0o755 });
    process.chdir(dir); process.env.PATH = `${dir}:${previousPath}`;
    const env = {
      REGISTRY: 'ghcr.io/rhanka', GITHUB_REPOSITORY: 'rhanka/sentropic', GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main',
      GITHUB_SHA: mainSha, GITHUB_RUN_ID: '777', GITHUB_RUN_ATTEMPT: '1', GITHUB_OUTPUT: join(dir, 'out.txt'),
    };
    const fetchImpl = async (url) => url.includes('/token?')
      ? Response.json({ token: 'anonymous-fixture' })
      : new Response(manifest, { headers: { 'docker-content-digest': manifestDigest } });
    const calls = () => existsSync('calls.jsonl')
      ? readFileSync('calls.jsonl', 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : [];
    await run({ env, fetchImpl, calls, outFile: join(dir, 'out.txt') });
  } finally {
    process.chdir(cwd); process.env.PATH = previousPath; rmSync(dir, { recursive: true, force: true });
  }
}

test('should push tested remote image by immutable main sha without rebuilding or mutable tags', async () => withFixture(async ({ env, fetchImpl, calls, outFile }) => {
  const result = await publishRemote(env, fetchImpl);
  const target = `ghcr.io/rhanka/sentropic-apps-remote:${mainSha}`;
  assert.equal(result.status, 'published');
  assert.equal(result.source, mainSha);
  assert.equal(result.config, configDigest);
  assert.deepEqual(result.client, clientMeta);
  assert.equal(result.digest, manifestDigest);
  assert.equal(result.configDigest, configDigest);
  assert.equal(result.archiveDigest, archiveDigest);
  assert.equal(result.image, `ghcr.io/rhanka/sentropic-apps-remote@${manifestDigest}`);
  assert.deepEqual(calls().filter((call) => call[0] === 'tag'), [['tag', imageId, target]]);
  assert.deepEqual(calls().filter((call) => call[0] === 'push'), [['push', target]]);
  assert(!calls().some((call) => ['build', 'buildx'].includes(call[0]) && call[1] === 'build'));
  assert.match(readFileSync(outFile, 'utf8'), new RegExp(`publication_digest=${manifestDigest}`));
  assert.match(readFileSync(outFile, 'utf8'), new RegExp(`publication_config_digest=${configDigest}`));
  assert.match(readFileSync(outFile, 'utf8'), new RegExp(`publication_archive_digest=${archiveDigest}`));
}));

test('should refuse overwriting an existing tag with a different config digest', async () => withFixture(async ({ env, fetchImpl, calls }) => {
  await assert.rejects(publishRemote(env, fetchImpl), /Immutable tag collision/);
  assert(!calls().some((call) => ['tag', 'push'].includes(call[0])));
}, { missing: false, collision: true }));

test('should skip push when existing tag already holds the exact tested config digest', async () => withFixture(async ({ env, fetchImpl, calls }) => {
  const result = await publishRemote(env, fetchImpl);
  assert.equal(result.status, 'already-published');
  assert(!calls().some((call) => ['tag', 'push'].includes(call[0])));
}, { missing: false }));

test('should reject non-main events, wrong repo, bad sha, stale receipt, missing client lock and mismatched local image id', async () => {
  await assert.rejects(publicImage(`ghcr.io/rhanka/sentropic-remote:${mainSha}`), /Expected a public/);
  await withFixture(async ({ env, fetchImpl, calls }) => {
    await assert.rejects(publishRemote({ ...env, GITHUB_REPOSITORY: 'fork/sentropic' }, fetchImpl), /rhanka\/sentropic only/);
    await assert.rejects(publishRemote({ ...env, GITHUB_EVENT_NAME: 'pull_request' }, fetchImpl), /push to main only/);
    await assert.rejects(publishRemote({ ...env, GITHUB_REF: 'refs/heads/feature' }, fetchImpl), /push to main only/);
    await assert.rejects(publishRemote({ ...env, GITHUB_SHA: 'short' }, fetchImpl), /full main commit sha/);
    await assert.rejects(publishRemote({ ...env, GITHUB_RUN_ID: '778' }, fetchImpl), /Stale tested remote image/);
    assert.equal(calls().length, 0);
  });
  await withFixture(async ({ env, fetchImpl, calls }) => {
    await assert.rejects(publishRemote(env, fetchImpl), /differs from tested bytes/);
    assert(!calls().some((call) => ['tag', 'push'].includes(call[0])));
  }, { localId: `sha256:${'e'.repeat(64)}` });
  await withFixture(async ({ env, fetchImpl }) => {
    await assert.rejects(publishRemote(env, fetchImpl), /Missing tested archiveDigest/);
  }, { receiptPatch: { archiveDigest: '' } });
  await withFixture(async ({ env, fetchImpl }) => {
    await assert.rejects(publishRemote(env, fetchImpl), /Missing pinned @sentropic\/h2a/);
  }, { clientLock: { packages: {} } });
});

test('should wire publish-remote-image on main pushes only and never on PRs or merge_group', () => {
  const job = ci.jobs['publish-remote-image'];
  assert.ok(job, 'publish-remote-image job must exist');
  assert.deepEqual(job.needs, ['changes', 'validate-remote']);
  assert.deepEqual(job.permissions, { contents: 'read', packages: 'write' });
  assert.equal(job.env.REMOTE_IMAGE_NAME, 'sentropic-apps-remote');
  assert.equal(existsSync('.github/workflows/remote-candidate.yml'), false, 'legacy remote-candidate.yml must be removed');
  assert.equal(job.concurrency.cancel_in_progress ?? job.concurrency['cancel-in-progress'], false);
  const select = (ctx) => workflowExpected(ci, ctx).find((row) => row.job === 'publish-remote-image').selected;
  assert.equal(select({ changes: { remote: 'true' }, event: 'push', ref: 'refs/heads/main' }), true);
  assert.equal(select({ changes: { global: 'true' }, event: 'push', ref: 'refs/heads/main' }), true);
  assert.equal(select({ changes: { remote: 'true' }, event: 'push', ref: 'refs/heads/main', inputs: { decision_fixtures_only: true } }), false);
  assert.equal(select({ changes: { remote: 'true' }, event: 'push', ref: 'refs/heads/main', inputs: { capacity_publish_dry_run: true } }), false);
  assert.equal(select({ changes: { api: 'true' }, event: 'push', ref: 'refs/heads/main' }), false);
  assert.equal(select({ changes: { remote: 'true', global: 'true' }, event: 'pull_request', ref: 'refs/pull/1/merge' }), false);
  assert.equal(select({ changes: { remote: 'true', global: 'true' }, event: 'merge_group', ref: 'refs/heads/gh-readonly-queue/main/pr-1-abc' }), false);
  assert.equal(evaluateSelection(job.if, (key) => ({
    'github.event_name': 'push', 'github.ref': 'refs/heads/main',
    'needs.changes.result': 'success', 'needs.changes.outputs.remote': 'true', 'needs.validate-remote.result': 'failure',
  })[key] ?? 'false'), false, 'failed validate-remote must block publication');
  assert.ok(ci.jobs['validate-remote'].steps.some((s) => s.run === 'make ci-save-image IMAGE_KIND=remote IMAGE_REF=sentropic-remote:test-ci-remote ENV=test-ci-remote'));
  assert.ok(job.steps.some((s) => s.run === 'make ci-load-image IMAGE_KIND=remote IMAGE_REF=sentropic-remote:test-ci-remote ENV=test-ci-publish'));
  assert.ok(!job.steps.some((s) => /build-remote-image|docker build/.test(s.run ?? '')), 'publish job must never rebuild');
  assert.ok(ci.jobs['release-receipts'].needs.includes('publish-remote-image'));
  assert.match(ci.jobs['release-receipts'].steps.find((s) => s.name === 'Assess the tested-bytes release receipt').run, /--remote "\$\{\{ needs\.changes\.outputs\.remote \}\}"/);
  for (const key of ['publication_status', 'publication_image', 'publication_tag', 'publication_config_digest', 'publication_archive_digest', 'publication_digest']) {
    assert.ok(job.outputs[key], `missing output ${key}`);
  }
});
