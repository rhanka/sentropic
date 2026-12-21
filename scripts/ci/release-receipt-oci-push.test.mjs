// Q5 release-receipt OCI tag: static tests for the CLI push mode
// (release-receipt-oci.mjs push): the tag/SHA cross-check, the immutable
// no-op on identical bytes, the refusal to overwrite different bytes, and the
// post-push digest verification.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { RECEIPT_FILE_DIGEST_LABEL, sha256Of } from './release-receipt-oci-shape.mjs';
import { RECEIPT_REPOSITORY } from './release-receipt-oci-registry.mjs';
import { buildArgs, digest, ghcrStub, sha, workspace } from './release-receipt-oci-cli-fixtures.mjs';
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

test('CLI push is an idempotent no-op when the tag already holds the identical receipt', async () => {
  const dir = workspace();
  const bytes = await builtReceipt(dir);
  const state = { manifest: { schemaVersion: 2, config: { digest: digest('c') },
    layers: [{ mediaType: 'application/vnd.oci.image.layer.v1.tar+gzip', digest: sha256Of(bytes), size: bytes.length }] },
    labels: { [RECEIPT_FILE_DIGEST_LABEL]: sha256Of(bytes) } };
  const result = await main(pushArgs(dir), env, ghcrStub(assert, state));
  assert.equal(result.status, 'identical');
});

test('CLI push refuses to overwrite an existing tag holding different bytes', async () => {
  const dir = workspace();
  await builtReceipt(dir);
  const other = Buffer.from('{"different":true}\n');
  const state = { manifest: { schemaVersion: 2, config: { digest: digest('c') },
    layers: [{ mediaType: 'application/vnd.oci.image.layer.v1.tar+gzip', digest: sha256Of(other), size: other.length }] },
    labels: { [RECEIPT_FILE_DIGEST_LABEL]: sha256Of(other) } };
  const exit = [];
  const realExit = process.exit;
  process.exit = (code) => { exit.push(code); throw Error(`exit ${code}`); };
  try {
    await assert.rejects(() => main(pushArgs(dir), env, ghcrStub(assert, state)), /exit 1/);
  } finally {
    process.exit = realExit;
  }
  assert.deepEqual(exit, [1]);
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
