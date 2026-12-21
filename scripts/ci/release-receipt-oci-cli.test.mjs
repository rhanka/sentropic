// Q5 release-receipt OCI tag: static tests for the CLI build mode
// (release-receipt-oci.mjs build): receipt assembly from the verdict + the
// downloaded publication receipts, fail-closed on stale receipts.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { buildArgs, digest, sha, workspace } from './release-receipt-oci-cli-fixtures.mjs';
import { main } from './release-receipt-oci.mjs';

test('CLI build assembles the receipt with every image kind and the library digests', async () => {
  const dir = workspace();
  const out = path.join(dir, 'release-receipt.json');
  const receipt = await main(buildArgs(dir, out), {});
  assert.deepEqual(receipt.images.map((e) => e.kind).sort(), ['api', 'e2e', 'remote', 'ui']);
  assert.deepEqual(receipt.libraries, [{ name: '@sentropic/llm-mesh', version: '1.2.3', digest: digest('5') }]);
  assert.equal(JSON.parse(readFileSync(out, 'utf8')).sourceSha, sha);
});

test('CLI build fails closed when a publication receipt is stale or missing', async () => {
  const dir = workspace();
  const stale = JSON.parse(readFileSync(path.join(dir, 'api-image.published.json'), 'utf8'));
  stale.sourceSha = 'b'.repeat(40);
  writeFileSync(path.join(dir, 'api-image.published.json'), JSON.stringify(stale));
  await assert.rejects(() => main(buildArgs(dir, path.join(dir, 'out.json')), {}), /source mismatch for api/);
});
