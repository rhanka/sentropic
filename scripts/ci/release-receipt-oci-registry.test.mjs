// Q5 release-receipt OCI tag: static tests for the immutability guard and the
// anonymous GHCR manifest read (registry side of the release-receipt push).
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { RECEIPT_FILE_DIGEST_ANNOTATION, receiptTag, sha256Of } from './release-receipt-oci-shape.mjs';
import { RECEIPT_REPOSITORY, immutabilityGuard, readRemoteManifest } from './release-receipt-oci-registry.mjs';

const sha = 'a'.repeat(40);
const digest = (c) => `sha256:${c.repeat(64)}`;

const existingManifest = (receiptBytes, layers) => ({
  digest: digest('1'),
  manifest: { schemaVersion: 2, layers: layers ?? [{ mediaType: 'application/vnd.oci.image.layer.v1.tar+gzip',
    digest: sha256Of(receiptBytes), size: receiptBytes.length,
    annotations: { [RECEIPT_FILE_DIGEST_ANNOTATION]: sha256Of(receiptBytes) } }] },
});

test('immutability guard: absent tag lets the push proceed', () => {
  assert.equal(immutabilityGuard(null, Buffer.from('{}')), null);
});

test('immutability guard: identical bytes on the existing tag are an idempotent no-op', () => {
  const bytes = Buffer.from('{"a":1}\n');
  assert.equal(immutabilityGuard(existingManifest(bytes), bytes), 'identical');
});

test('immutability guard: different bytes on the existing tag are refused, never overwritten', () => {
  const bytes = Buffer.from('{"a":1}\n');
  const other = Buffer.from('{"a":2}\n');
  const problem = immutabilityGuard(existingManifest(bytes), other);
  assert.match(problem, /immutable tag already exists with different receipt bytes/);
  assert.match(problem, new RegExp(sha256Of(bytes)));
  assert.match(problem, new RegExp(sha256Of(other)));
});

test('immutability guard: an existing tag with an unexpected manifest shape is refused', () => {
  const bytes = Buffer.from('{"a":1}\n');
  assert.match(immutabilityGuard(existingManifest(bytes, []), bytes), /unexpected manifest/);
  assert.match(immutabilityGuard(existingManifest(bytes, [{}, {}]), bytes), /unexpected manifest/);
  // A layer without the receipt digest annotation cannot prove identity.
  const noAnnotation = existingManifest(bytes, [{ mediaType: 'application/vnd.oci.image.layer.v1.tar+gzip', digest: digest('2'), size: 8, annotations: {} }]);
  assert.match(immutabilityGuard(noAnnotation, bytes), /different receipt bytes/);
});

test('readRemoteManifest maps a 404 to null and verifies the docker-content-digest', async () => {
  const manifestBytes = Buffer.from('{"schemaVersion":2}');
  const goodDigest = sha256Of(manifestBytes);
  const fetchOk = async (url) => url.includes('/token?')
    ? { ok: true, json: async () => ({ token: 't' }) }
    : { ok: true, status: 200, headers: { get: () => goodDigest }, arrayBuffer: async () => manifestBytes };
  const found = await readRemoteManifest(RECEIPT_REPOSITORY, receiptTag(sha), fetchOk);
  assert.equal(found.digest, goodDigest);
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
