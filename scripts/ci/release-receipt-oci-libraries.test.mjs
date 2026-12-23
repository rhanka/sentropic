// Q5 release-receipt OCI tag: static tests for the published-library digests
// and the source/image-pin cross-checks of the receipt shape (Helium fix round
// findings 4 and 7).
import assert from 'node:assert/strict';
import test from 'node:test';
import { buildReceipt, libraryEntry, validateReceipt } from './release-receipt-oci-shape.mjs';
import { baseReceiptArgs, digest, libraryPublication, otherSha, published } from './release-receipt-oci-shape-fixtures.mjs';

test('buildReceipt includes the published library digests from the verdict evidence', () => {
  const receipt = buildReceipt(baseReceiptArgs());
  validateReceipt(receipt);
  // Only the actually-published library is recorded; a skipped publisher is not.
  assert.deepEqual(receipt.libraries, [{ name: '@sentropic/llm-mesh', version: '1.2.3', digest: digest('5') }]);
  const none = baseReceiptArgs();
  none.verdict.evidence.publications = none.verdict.evidence.publications.filter((p) => p.kind !== 'package');
  assert.deepEqual(buildReceipt(none).libraries, []);
});

test('buildReceipt cross-checks the verdict source and per-publication source and image pin', () => {
  const wrongVerdict = baseReceiptArgs();
  wrongVerdict.verdict.evidence.source.sha = otherSha;
  assert.throws(() => buildReceipt(wrongVerdict), /Verdict source mismatch/);
  const wrongSource = baseReceiptArgs();
  wrongSource.publications.api = published('api', { sourceSha: otherSha });
  assert.throws(() => buildReceipt(wrongSource), /source mismatch for api/);
  const unpinned = baseReceiptArgs();
  unpinned.publications.ui = published('ui', { image: 'ghcr.io/rhanka/sentropic-ui:abc123' });
  assert.throws(() => buildReceipt(unpinned), /does not pin its digest for ui/);
});

test('libraryEntry rejects malformed library publication evidence', () => {
  assert.throws(() => libraryEntry(null), /Missing library publication/);
  assert.throws(() => libraryEntry(libraryPublication('@sentropic/llm-mesh', { digest: 'x' })), /Invalid library digest/);
  assert.throws(() => libraryEntry(libraryPublication('@sentropic/llm-mesh', { ref: '' })), /Invalid library version/);
  assert.throws(() => libraryEntry({ kind: 'image', name: 'sentropic-api' }), /Missing library publication/);
});

test('validateReceipt rejects malformed library entries', () => {
  const receipt = buildReceipt(baseReceiptArgs());
  assert.throws(() => validateReceipt({ ...receipt, libraries: undefined }), /libraries/);
  assert.throws(() => validateReceipt({ ...receipt, libraries: [{ name: 'x', version: '1', digest: 'y' }] }), /library entry/);
});
