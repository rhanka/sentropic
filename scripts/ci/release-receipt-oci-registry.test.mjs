// Q5 release-receipt OCI tag: static tests for the immutability guard and the
// authenticated GHCR manifest read (registry side of the release-receipt push).
// The fixture matches the REAL pushed structure: docker build stores the
// Dockerfile LABEL in the image config (.config.Labels), which the guard reads
// back through the config blob — never in manifest layer annotations.
import assert from 'node:assert/strict';
import test from 'node:test';
import { RECEIPT_FILE_DIGEST_LABEL, receiptTag, sha256Of } from './release-receipt-oci-shape.mjs';
import { RECEIPT_REPOSITORY, dockerRef, immutabilityGuard, pushReceiptArtifact, readRemoteManifest } from './release-receipt-oci-registry.mjs';

const sha = 'a'.repeat(40);
const digest = (c) => `sha256:${c.repeat(64)}`;

// A manifest + config as GHCR holds them after pushReceiptArtifact: one layer,
// the receipt digest in the image config labels.
const existingTag = (receiptBytes, layers) => ({
  digest: digest('1'),
  manifest: { schemaVersion: 2,
    config: { mediaType: 'application/vnd.oci.image.config.v1+json', digest: digest('c'), size: 2 },
    layers: layers ?? [{ mediaType: 'application/vnd.oci.image.layer.v1.tar+gzip',
      digest: sha256Of(receiptBytes), size: receiptBytes.length }] },
  labels: { [RECEIPT_FILE_DIGEST_LABEL]: sha256Of(receiptBytes), 'org.opencontainers.image.title': 'release-receipt.json' },
});

test('dockerRef qualifies every docker reference with the ghcr.io host', () => {
  assert.equal(dockerRef(RECEIPT_REPOSITORY, receiptTag(sha)), `ghcr.io/${RECEIPT_REPOSITORY}:release-receipt-${sha}`);
  assert.throws(() => dockerRef('rhanka', 'tag'), /Invalid GHCR repository/);
  assert.throws(() => dockerRef('ghcr.io/rhanka/sentropic-release-receipts', 'tag'), /Invalid GHCR repository/);
  assert.throws(() => dockerRef('Rhanka/Sentropic', 'tag'), /Invalid GHCR repository/);
});

test('immutability guard: absent tag lets the push proceed', () => {
  assert.equal(immutabilityGuard(null, Buffer.from('{}')), null);
});

test('immutability guard: identical bytes on the existing tag are an idempotent no-op', () => {
  const bytes = Buffer.from('{"a":1}\n');
  assert.equal(immutabilityGuard(existingTag(bytes), bytes), 'identical');
});

test('immutability guard: different bytes on the existing tag are refused, never overwritten', () => {
  const bytes = Buffer.from('{"a":1}\n');
  const other = Buffer.from('{"a":2}\n');
  const problem = immutabilityGuard(existingTag(bytes), other);
  assert.match(problem, /immutable tag already exists with different receipt bytes/);
  assert.match(problem, new RegExp(sha256Of(bytes)));
  assert.match(problem, new RegExp(sha256Of(other)));
});

test('immutability guard: an existing tag with an unexpected manifest shape is refused', () => {
  const bytes = Buffer.from('{"a":1}\n');
  assert.match(immutabilityGuard(existingTag(bytes, []), bytes), /unexpected manifest/);
  assert.match(immutabilityGuard(existingTag(bytes, [{}, {}]), bytes), /unexpected manifest/);
  // A config without the receipt digest label cannot prove identity.
  const noLabel = { ...existingTag(bytes), labels: {} };
  assert.match(immutabilityGuard(noLabel, bytes), /different receipt bytes/);
});

test('readRemoteManifest maps a 404 to null and verifies the docker-content-digest', async () => {
  const manifestBytes = Buffer.from('{"schemaVersion":2}');
  const goodDigest = sha256Of(manifestBytes);
  const configBytes = Buffer.from('{"config":{"Labels":{}}}');
  const fetchOk = async (url, options) => {
    if (url.includes('/token?')) return { ok: true, json: async () => ({ token: 't' }) };
    if (url.includes('/blobs/')) return { ok: true, status: 200, arrayBuffer: async () => configBytes };
    return { ok: true, status: 200, headers: { get: () => goodDigest }, arrayBuffer: async () => manifestBytes };
  };
  const found = await readRemoteManifest(RECEIPT_REPOSITORY, receiptTag(sha), fetchOk);
  assert.equal(found.digest, goodDigest);
  assert.deepEqual(found.labels, {});
  const fetch404 = async (url) => url.includes('/token?')
    ? { ok: true, json: async () => ({ token: 't' }) }
    : { ok: false, status: 404, headers: { get: () => null }, arrayBuffer: async () => Buffer.alloc(0) };
  assert.equal(await readRemoteManifest(RECEIPT_REPOSITORY, receiptTag(sha), fetch404), null);
  const fetchBadDigest = async (url) => url.includes('/token?')
    ? { ok: true, json: async () => ({ token: 't' }) }
    : { ok: true, status: 200, headers: { get: () => digest('0') }, arrayBuffer: async () => manifestBytes };
  await assert.rejects(() => readRemoteManifest(RECEIPT_REPOSITORY, receiptTag(sha), fetchBadDigest), /digest mismatch/);
  const fetch500 = async (url) => url.includes('/token?')
    ? { ok: true, json: async () => ({ token: 't' }) }
    : { ok: false, status: 500, headers: { get: () => null }, arrayBuffer: async () => Buffer.alloc(0) };
  await assert.rejects(() => readRemoteManifest(RECEIPT_REPOSITORY, receiptTag(sha), fetch500), /HTTP 500/);
});

test('readRemoteManifest verifies the config blob digest against manifest.config.digest', async () => {
  const configBytes = Buffer.from('{"config":{"Labels":{}}}');
  const manifestBytes = Buffer.from(JSON.stringify({ schemaVersion: 2,
    config: { mediaType: 'application/vnd.oci.image.config.v1+json', digest: sha256Of(configBytes), size: configBytes.length },
    layers: [] }));
  const fetchOk = async (url) => {
    if (url.includes('/token?')) return { ok: true, json: async () => ({ token: 't' }) };
    if (url.includes('/blobs/')) return { ok: true, status: 200, arrayBuffer: async () => configBytes };
    return { ok: true, status: 200, headers: { get: () => sha256Of(manifestBytes) }, arrayBuffer: async () => manifestBytes };
  };
  const found = await readRemoteManifest(RECEIPT_REPOSITORY, receiptTag(sha), fetchOk);
  assert.deepEqual(found.labels, {});
  // A config blob whose bytes do not hash to manifest.config.digest fails closed.
  const tampered = Buffer.from('{"config":{"Labels":{"org.sentropic.release-receipt.sha256":"sha256:forged"}}}');
  const fetchTampered = async (url) => {
    if (url.includes('/token?')) return { ok: true, json: async () => ({ token: 't' }) };
    if (url.includes('/blobs/')) return { ok: true, status: 200, arrayBuffer: async () => tampered };
    return { ok: true, status: 200, headers: { get: () => sha256Of(manifestBytes) }, arrayBuffer: async () => manifestBytes };
  };
  await assert.rejects(() => readRemoteManifest(RECEIPT_REPOSITORY, receiptTag(sha), fetchTampered), /config digest mismatch/);
});

test('readRemoteManifest authenticates the token request with the workflow token when supplied', async () => {
  const seen = [];
  const configBytes = Buffer.from(JSON.stringify({ config: { Labels: { [RECEIPT_FILE_DIGEST_LABEL]: sha256Of(Buffer.from('x')) } } }));
  const manifestBytes = Buffer.from(JSON.stringify({ schemaVersion: 2,
    config: { digest: sha256Of(configBytes) } }));
  const fetchAuth = async (url, options = {}) => {
    seen.push({ url, authorization: options.headers?.Authorization });
    if (url.includes('/token?')) return { ok: true, json: async () => ({ token: 't' }) };
    if (url.includes('/blobs/')) return { ok: true, status: 200, arrayBuffer: async () => configBytes };
    return { ok: true, status: 200, headers: { get: () => sha256Of(manifestBytes) }, arrayBuffer: async () => manifestBytes };
  };
  const found = await readRemoteManifest(RECEIPT_REPOSITORY, receiptTag(sha), fetchAuth, 'actor:token');
  assert.equal(found.labels[RECEIPT_FILE_DIGEST_LABEL], sha256Of(Buffer.from('x')));
  const basic = `Basic ${Buffer.from('actor:token').toString('base64')}`;
  assert.equal(seen[0].authorization, basic, 'token request must carry the workflow credentials');
  assert.equal(seen[1].authorization, 'Bearer t');
  // Anonymous read (no auth): no Authorization header on the token request.
  seen.length = 0;
  await readRemoteManifest(RECEIPT_REPOSITORY, receiptTag(sha), fetchAuth);
  assert.equal(seen[0].authorization, undefined);
});

test('pushReceiptArtifact pushes the ghcr.io-qualified ref and returns the manifest digest', () => {
  const calls = [];
  const pushed = pushReceiptArtifact({
    repo: RECEIPT_REPOSITORY, tag: receiptTag(sha), workDir: '/w', receiptFile: 'release-receipt.json',
    buildAndPush: (ref, dir, file) => calls.push({ ref, dir, file }),
    dockerCli: (...args) => {
      assert.deepEqual(args, ['buildx', 'imagetools', 'inspect', `ghcr.io/${RECEIPT_REPOSITORY}:release-receipt-${sha}`]);
      return 'Digest: sha256:' + 'd'.repeat(64);
    },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].ref, `ghcr.io/${RECEIPT_REPOSITORY}:release-receipt-${sha}`);
  assert.equal(calls[0].dir, '/w');
  assert.equal(calls[0].file, 'release-receipt.json');
  assert.equal(pushed.ref, `ghcr.io/${RECEIPT_REPOSITORY}:release-receipt-${sha}`);
  assert.equal(pushed.manifestDigest, digest('d'));
});

test('pushReceiptArtifact fails closed when the pushed manifest digest cannot be read back', () => {
  assert.throws(() => pushReceiptArtifact({
    repo: RECEIPT_REPOSITORY, tag: receiptTag(sha), workDir: '/w', receiptFile: 'release-receipt.json',
    buildAndPush: () => {},
    dockerCli: () => 'no digest here',
  }), /Missing pushed manifest digest/);
});
