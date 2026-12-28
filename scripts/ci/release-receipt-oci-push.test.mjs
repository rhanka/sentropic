// Q5 release-receipt OCI tag: static tests for the CLI push mode
// (release-receipt-oci.mjs push): the tag/SHA cross-check, the immutable
// no-op on identical bytes, the refusal to overwrite different bytes, and the
// post-push digest verification.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { RECEIPT_FILE_DIGEST_LABEL, sha256Of } from './release-receipt-oci-shape.mjs';
import { RECEIPT_REPOSITORY } from './release-receipt-oci-registry.mjs';
import { buildArgs, digest, ghcrStub, recordedTag, sha, workspace } from './release-receipt-oci-cli-fixtures.mjs';
import { main } from './release-receipt-oci.mjs';

const pushArgs = (dir) => ['push', '--sha', sha, '--file', 'release-receipt.json', '--workdir', dir];
const env = { GHCR_TOKEN: 'actor:token' };

async function builtReceipt(dir) {
  const out = path.join(dir, 'release-receipt.json');
  await main(buildArgs(dir, out), {});
  return readFileSync(out);
}

test('CLI push refuses when the receipt sourceSha does not match the tag SHA', async () => {
  const dir = workspace();
  await builtReceipt(dir);
  await assert.rejects(
    () => main(['push', '--sha', 'b'.repeat(40), '--file', 'release-receipt.json', '--workdir', dir], env, ghcrStub(assert, { manifest: null })),
    /does not match the tag SHA/);
});

const unexpectedPush = () => assert.fail('must never push to an existing tag');

test('CLI push is an idempotent no-op when the tag already holds the identical receipt', async () => {
  const dir = workspace();
  const bytes = await builtReceipt(dir);
  const result = await main(pushArgs(dir), env, ghcrStub(assert, recordedTag(bytes)), unexpectedPush);
  assert.equal(result.status, 'identical');
});

test('CLI push reuses a later attempt of the same run and leaves the exact tagged bytes for upload', async (t) => {
  t.mock.method(process, 'exit', (code) => { throw Error(`unexpected exit ${code}`); });
  const dir = workspace();
  const receipt = JSON.parse(await builtReceipt(dir));
  receipt.runId = '52223460212';
  for (const image of receipt.images) image.runId = receipt.runId;
  const file = path.join(dir, 'release-receipt.json');
  const cases = [
    { from: '1', to: '2', qualification: receipt.qualification },
    { from: '9', to: '10', qualification: { mode: 'tested-tree', testedTree: true, run: '123', attempt: '3', headSha: sha, tree: receipt.tree } },
  ];
  for (const { from, to, qualification } of cases) {
    const recorded = Buffer.from(JSON.stringify({ ...receipt, qualification, attempt: from }) + '\n');
    writeFileSync(file, JSON.stringify({ ...receipt, qualification, attempt: to }, null, 2));
    const result = await main(pushArgs(dir), env, ghcrStub(assert, recordedTag(recorded)), unexpectedPush);
    assert.equal(result.status, 'reused');
    assert.deepEqual(readFileSync(file), recorded);
  }
});

test('CLI push rejects differences outside the current run attempt', async (t) => {
  t.mock.method(process, 'exit', (code) => { throw Error(`unexpected exit ${code}`); });
  const dir = workspace();
  const receipt = JSON.parse(await builtReceipt(dir));
  receipt.qualification = { mode: 'tested-tree', testedTree: true, run: '123', attempt: '3', headSha: sha, tree: receipt.tree };
  const file = path.join(dir, 'release-receipt.json');
  const current = Buffer.from(JSON.stringify({ ...receipt, attempt: '2' }));
  writeFileSync(file, current);
  const otherSha = 'b'.repeat(40);
  const changes = {
    'different run': (r) => { r.runId = '4243'; },
    'different source SHA': (r) => {
      r.sourceSha = otherSha;
      for (const image of r.images) image.sourceSha = otherSha;
    },
    'different source tree': (r) => { r.tree = otherSha; },
    'older current attempt': (r) => { r.attempt = '3'; },
    'same attempt with different bytes': (r) => { r.attempt = '2'; },
    'invalid recorded attempt': (r) => { r.attempt = '0'; },
    'different qualification attempt': (r) => { r.qualification.attempt = '2'; },
    'different qualification run': (r) => { r.qualification.run = '124'; },
    'different image config digest': (r) => { r.images[0].configDigest = digest('0'); },
    'different image archive digest': (r) => { r.images[0].archiveDigest = digest('0'); },
    'different image manifest digest': (r) => {
      r.images[0].manifestDigest = digest('0');
      r.images[0].image = `ghcr.io/rhanka/sentropic-api@${digest('0')}`;
    },
    'different api-tool digest': (r) => { r.apiTool.digest = digest('0'); },
    'different library digest': (r) => { r.libraries[0].digest = digest('0'); },
    'different verdict': (r) => { r.verdict = 'release-receipt: FAIL'; },
    'extra field': (r) => { r.extra = 'unexpected'; },
  };
  for (const [name, change] of Object.entries(changes)) {
    await t.test(name, async () => {
      const recorded = structuredClone(receipt);
      change(recorded);
      await assert.rejects(
        () => main(pushArgs(dir), env, ghcrStub(assert, recordedTag(Buffer.from(JSON.stringify(recorded) + '\n'))), unexpectedPush),
        /invalid.*attempt|immutable tag already exists with different receipt bytes/i);
      assert.deepEqual(readFileSync(file), current);
    });
  }
});

test('CLI push rejects unreadable or altered tagged receipts', async (t) => {
  const dir = workspace();
  const current = await builtReceipt(dir);
  const recordedDigest = sha256Of(current);
  const altered = Buffer.from(JSON.stringify({ ...JSON.parse(current), attempt: '2' }));
  const missingLayer = recordedTag(current);
  missingLayer.blobs = {};
  const corruptLayer = recordedTag(current);
  corruptLayer.blobs[corruptLayer.manifest.layers[0].digest] = Buffer.from('corrupt');
  const multipleLayers = recordedTag(current);
  multipleLayers.manifest.layers.push(multipleLayers.manifest.layers[0]);
  const missingLabel = recordedTag(current);
  missingLabel.labels = {};
  const cases = [
    ['unexpected manifest layers', multipleLayers, /unexpected manifest/i],
    ['missing digest label', missingLabel, /digest label/i],
    ['missing layer blob', missingLayer, /read.*layer/i],
    ['corrupt layer blob', corruptLayer, /layer digest mismatch/i],
    ['missing receipt file', recordedTag(current, { member: 'other.json' }), /extract.*receipt/i],
    ['receipt differs from its label', recordedTag(altered, { recordedDigest }), /receipt digest mismatch/i],
    ['invalid receipt schema', recordedTag(Buffer.from('{}')), /receipt schema/i],
  ];
  for (const [name, state, error] of cases) {
    await t.test(name, async () => {
      await assert.rejects(() => main(pushArgs(dir), env, ghcrStub(assert, state), unexpectedPush), error);
      assert.deepEqual(readFileSync(path.join(dir, 'release-receipt.json')), current);
    });
  }
});

test('CLI push publishes and verifies the manifest digest on an absent tag', async () => {
  const dir = workspace();
  const bytes = await builtReceipt(dir);
  const pushedManifest = { schemaVersion: 2, config: { digest: digest('c') },
    layers: [{ mediaType: 'application/vnd.oci.image.layer.v1.tar+gzip', digest: sha256Of(bytes), size: bytes.length }] };
  const state = { manifest: null, labels: {} };
  // First read: tag absent. After the push, the stub holds the pushed manifest.
  let reads = 0;
  const stub = async (url, options = {}) => {
    if (url.includes('/manifests/')) {
      reads += 1;
      if (reads === 1) return { ok: false, status: 404, headers: { get: () => null }, arrayBuffer: async () => Buffer.alloc(0) };
      state.manifest = pushedManifest;
      state.labels = { [RECEIPT_FILE_DIGEST_LABEL]: sha256Of(bytes) };
    }
    return ghcrStub(assert, state)(url, options);
  };
  // The pushed manifest digest is what the stub serves once it holds the tag:
  // the config digest is pinned to the real config blob bytes by ghcrStub.
  const configBytes = Buffer.from(JSON.stringify({ config: { Labels: { [RECEIPT_FILE_DIGEST_LABEL]: sha256Of(bytes) } } }));
  const manifestBytes = Buffer.from(JSON.stringify({ ...pushedManifest,
    config: { ...pushedManifest.config, digest: sha256Of(configBytes) } }));
  const result = await main(pushArgs(dir), env, stub,
    () => ({ ref: `ghcr.io/${RECEIPT_REPOSITORY}:release-receipt-${sha}`, manifestDigest: sha256Of(manifestBytes) }));
  assert.equal(result.status, 'published');
  assert.equal(result.digest, sha256Of(manifestBytes));
  assert.ok(reads >= 2, 'post-push verification must re-read the tag');
});

test('CLI push fails closed when the post-push digest verification mismatches', async () => {
  const dir = workspace();
  await builtReceipt(dir);
  let reads = 0;
  // The registry answers with a well-formed manifest+config pair (config blob
  // bytes hash to the pinned config digest) whose manifest digest differs from
  // the pushed one: the post-push verification must catch the mismatch.
  const configBytes = Buffer.from(JSON.stringify({ config: { Labels: {} } }));
  const remoteBytes = Buffer.from(JSON.stringify({ schemaVersion: 2,
    config: { digest: sha256Of(configBytes) }, layers: [{}] }));
  const stub = async (url, options = {}) => {
    if (url.includes('/token?')) return { ok: true, json: async () => ({ token: 't' }) };
    if (url.includes('/blobs/')) return { ok: true, status: 200, arrayBuffer: async () => configBytes };
    if (url.includes('/manifests/')) {
      reads += 1;
      if (reads === 1) return { ok: false, status: 404, headers: { get: () => null }, arrayBuffer: async () => Buffer.alloc(0) };
      return { ok: true, status: 200, headers: { get: () => sha256Of(remoteBytes) }, arrayBuffer: async () => remoteBytes };
    }
    throw Error(`unexpected fetch: ${url}`);
  };
  await assert.rejects(() => main(pushArgs(dir), env, stub,
    () => ({ ref: `ghcr.io/${RECEIPT_REPOSITORY}:release-receipt-${sha}`, manifestDigest: digest('d') })),
  /Post-push verification failed/);
});
