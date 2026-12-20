// Q5 release-receipt OCI tag: static tests for the receipt shape
// (per-image configDigest/archiveDigest/manifest digest, tested_tree
// qualification, api-tool digest; images is an ARRAY, extensible by kind).
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import {
  buildReceipt, imageEntry, receiptTag, validateReceipt,
} from './release-receipt-oci-shape.mjs';

const sha = 'a'.repeat(40);
const otherSha = 'b'.repeat(40);
const digest = (c) => `sha256:${c.repeat(64)}`;
const sha256Of = (bytes) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;

const published = (kind, overrides = {}) => ({
  schema: 1, kind, ref: `ghcr.io/rhanka/sentropic-${kind}:abc123`,
  image: `ghcr.io/rhanka/sentropic-${kind}@${digest('d')}`,
  sourceSha: sha, runId: '4242',
  configDigest: digest('e'), archiveDigest: digest('f'), digest: digest('d'),
  producer: { job: `build-${kind}-image`, attempt: '1' },
  ...overrides,
});

const passingVerdict = () => ({
  ok: true, problems: [], summary: 'release-receipt: PASS',
  evidence: { source: { sha, runId: '4242', attempt: '1', tree: 't'.repeat(40) },
    qualification: { mode: 'in-run' } },
});

const baseReceiptArgs = () => ({
  sha, runId: '4242', attempt: '1', tree: 't'.repeat(40),
  verdict: passingVerdict(),
  qualifications: { mode: 'in-run', testedTree: 'false' },
  publications: { api: published('api'), ui: published('ui'), e2e: published('e2e') },
  apiTool: { image: `ghcr.io/rhanka/sentropic-ci-toolbox:tool-${'0'.repeat(64)}`, digest: digest('9') },
});

test('receiptTag binds the tag to the full main SHA and rejects anything else', () => {
  assert.equal(receiptTag(sha), `release-receipt-${sha}`);
  for (const bad of ['', 'abc123', 'A'.repeat(40), 'a'.repeat(39), 'a'.repeat(41), undefined, null]) {
    assert.throws(() => receiptTag(bad), /Invalid main SHA/);
  }
});

test('buildReceipt carries per-image configDigest, archiveDigest and pushed manifest digest (array of images)', () => {
  const receipt = buildReceipt(baseReceiptArgs());
  validateReceipt(receipt);
  assert.equal(receipt.kind, 'release-receipt');
  assert.equal(receipt.sourceSha, sha);
  assert.equal(receipt.tree, 't'.repeat(40));
  assert.ok(Array.isArray(receipt.images), 'images must be an array (extensible by the remote-image lane)');
  assert.deepEqual(receipt.images.map((e) => e.kind).sort(), ['api', 'e2e', 'ui']);
  for (const entry of receipt.images) {
    assert.equal(entry.configDigest, digest('e'), entry.kind);
    assert.equal(entry.archiveDigest, digest('f'), entry.kind);
    assert.equal(entry.manifestDigest, digest('d'), entry.kind);
  }
  assert.equal(receipt.apiTool.digest, digest('9'));
  assert.match(receipt.apiTool.image, /sentropic-ci-toolbox:tool-[a-f0-9]{64}$/);
  assert.equal(receipt.qualification.mode, 'in-run');
  assert.equal(receipt.qualification.testedTree, false);
});

test('buildReceipt images array is extensible: an extra kind (e.g. remote) is appended without schema change', () => {
  const args = baseReceiptArgs();
  args.publications.remote = published('remote');
  const receipt = buildReceipt(args);
  validateReceipt(receipt);
  assert.deepEqual(receipt.images.map((e) => e.kind).sort(), ['api', 'e2e', 'remote', 'ui']);
  const remote = receipt.images.find((e) => e.kind === 'remote');
  assert.equal(remote.configDigest, digest('e'));
  assert.equal(remote.manifestDigest, digest('d'));
});

test('buildReceipt records the tested_tree qualification when the release reused a tested tree', () => {
  const args = baseReceiptArgs();
  args.qualifications = { mode: 'tested-tree', testedTree: 'true', run: '777', attempt: '2',
    headSha: otherSha, tree: 'u'.repeat(40) };
  const receipt = buildReceipt(args);
  assert.equal(receipt.qualification.mode, 'tested-tree');
  assert.equal(receipt.qualification.testedTree, true);
  assert.equal(receipt.qualification.run, '777');
  assert.equal(receipt.qualification.attempt, '2');
  assert.equal(receipt.qualification.headSha, otherSha);
  assert.equal(receipt.qualification.tree, 'u'.repeat(40));
});

test('buildReceipt fails closed on a non-PASS verdict, a bad api-tool digest, or no image', () => {
  const failing = baseReceiptArgs();
  failing.verdict = { ok: false, problems: ['x'], summary: 'release-receipt: FAIL (1): x' };
  assert.throws(() => buildReceipt(failing), /verdict is not PASS/);
  const noTool = baseReceiptArgs();
  noTool.apiTool = { image: 'ref', digest: 'not-a-digest' };
  assert.throws(() => buildReceipt(noTool), /Invalid api-tool image digest/);
  const noImages = baseReceiptArgs();
  noImages.publications = {};
  assert.throws(() => buildReceipt(noImages), /No published image receipt/);
});

test('imageEntry rejects missing or invalid digests and kind mismatches', () => {
  assert.throws(() => imageEntry('api', null), /Missing publication receipt/);
  assert.throws(() => imageEntry('api', published('api', { configDigest: 'sha256:zz' })), /Invalid configDigest/);
  assert.throws(() => imageEntry('api', published('api', { archiveDigest: '' })), /Invalid archiveDigest/);
  assert.throws(() => imageEntry('api', published('api', { digest: 42 })), /Invalid digest/);
  assert.throws(() => imageEntry('api', published('ui')), /kind mismatch/);
});

test('validateReceipt rejects malformed receipts', () => {
  const receipt = buildReceipt(baseReceiptArgs());
  assert.equal(validateReceipt(receipt), receipt);
  assert.throws(() => validateReceipt({ ...receipt, schema: 2 }), /schema/);
  assert.throws(() => validateReceipt({ ...receipt, sourceSha: 'abc' }), /sourceSha/);
  assert.throws(() => validateReceipt({ ...receipt, images: [] }), /no image/);
  assert.throws(() => validateReceipt({ ...receipt, images: {} }), /no image/);
  assert.throws(() => validateReceipt({ ...receipt, images: [{ ...receipt.images[0], manifestDigest: 'x' }] }), /manifestDigest/);
  assert.throws(() => validateReceipt({ ...receipt, apiTool: { image: 'r', digest: 'y' } }), /apiTool digest/);
});
