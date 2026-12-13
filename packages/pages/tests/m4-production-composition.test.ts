import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseManifest } from '@sentropic/artifacts/codecs';
import { publishStagedPublication } from '../server/v1/artifacts.ts';
import { blobKeyOf, createProductionComposition, editSubmission, productionArtifactId, shaOf } from './fixtures/m4-production.ts';

// M7 (round-3 review) — one publication run end to end over the composition
// that actually ships: the production content resolver, the production commit
// coordinator and the production guarded publication service, with only the
// SQL executor and the storage driver supplied by the host.

const encoder = new TextEncoder();

test('publishes through the production resolver and the guarded commit service (M7)', async () => {
  const f = createProductionComposition();
  const base = await f.seedBase();
  const outcome = await publishStagedPublication(f.ports, editSubmission(base), f.ctx);
  assert.equal(outcome.ok, true, JSON.stringify(outcome));
  // R1: the resolver read the one edited base file and never the retained one.
  assert.deepEqual(f.reads, [blobKeyOf(shaOf(encoder.encode('<p>a</p>')))],
    'only the edited base file may be read');
  const receipt = (outcome as { result: { status: number; body: Record<string, unknown> } }).result;
  assert.equal(receipt.status, 201);
  const body = receipt.body;
  assert.equal(typeof body.releaseId, 'string');
  assert.notEqual(body.releaseId, base, 'the publication creates a new release');
  const manifest = parseManifest(body.manifest as string);
  assert.deepEqual((manifest.files as { path: string }[]).map((file) => file.path).sort(),
    ['index.html', 'style.css'], 'the release carries every path of the base release');
  assert.equal(manifest.ownerId, 'user-ref-1', 'the receipt manifest is projected to the caller');
  assert.equal(body.stableUrl, `https://${'11111111-1111-4111-8111-111111111111'}.pages.test/`);
  assert.equal(f.receipts.size, 1, 'the guarded service recorded exactly one receipt');
  const stored = [...f.receipts.values()][0]!;
  assert.equal(stored.codecVersion, 'artifacts-command/v1');
  const committed = parseManifest((stored.receipt as { manifest: string }).manifest);
  const edited = (committed.files as { path: string; digest: string }[])
    .find((file) => file.path === 'index.html')!;
  assert.equal(edited.digest, shaOf(encoder.encode('<p>b</p>')),
    'the committed release carries the edited content');
  // E2 — the edit's preparation pin travelled with its intent through the
  // handoff and was released only after the publication pinned its digests.
  assert.equal(f.unpinned.filter((entry) => entry.includes('@preparation:')).length, 1,
    'the staged edit pin is released once, by its own owner');
  assert.deepEqual((await f.intents.listPending()).filter((intent) => intent.kind === 'stage-blob'), [],
    'the handed-over stage-blob intent is completed after its unpin');
});

test('replays after its source retired, and refuses a changed submission (R3, M7)', async () => {
  const f = createProductionComposition();
  const base = await f.seedBase();
  const first = await publishStagedPublication(f.ports, editSubmission(base), f.ctx);
  assert.equal(first.ok, true, JSON.stringify(first));
  f.retire();
  const replay = await publishStagedPublication(f.ports, editSubmission(base), f.ctx);
  assert.equal(replay.ok, true, 'a replay must not depend on a retired source');
  const firstRelease = (first as { result: { body: Record<string, unknown> } }).result.body.releaseId;
  assert.equal(typeof firstRelease, 'string', 'the first publication returned a release');
  assert.equal((replay as { result: { body: Record<string, unknown> } }).result.body.releaseId,
    firstRelease, 'a replay returns the recorded outcome');
  assert.deepEqual(f.reads, [blobKeyOf(shaOf(encoder.encode('<p>a</p>')))],
    'a replay resolves nothing again');
  assert.equal(f.receipts.size, 1, 'a replay commits nothing again');
  // The retirement is real: a first submission under a new key cannot resolve.
  const fresh = await publishStagedPublication(f.ports, editSubmission(base, { idempotencyKey: 'key-2' }),
    f.ctx).then((value) => value, (error: unknown) => ({ ok: false as const, failure: error }));
  assert.equal(fresh.ok, false, 'a retired source cannot serve a first submission');
  // Same key, changed submission: the canonical digest differs under the same
  // internal key, which the production coordinator refuses as a conflict.
  const changed = await publishStagedPublication(f.ports, editSubmission(base,
    { edits: [{ path: 'index.html', oldStr: '<p>a</p>', newStr: '<p>c</p>' }] }), f.ctx);
  assert.equal(changed.ok, false, 'a changed command under the same key must be refused');
  assert.equal((changed as { failure: { publicCode: string } }).failure.publicCode, 'conflict');
  assert.equal(f.receipts.size, 1, 'a refused command never records a receipt');
});

test('the staged-copy double copies and verifies the source bytes (N8)', async () => {
  const f = createProductionComposition();
  const declared = encoder.encode('declared-content');
  const key = blobKeyOf(shaOf(declared));
  const source = { key, versionId: 'v-1', sha256: shaOf(declared), byteLength: declared.byteLength };
  // Same length, wrong content under the digest's key: the copy must refuse,
  // not echo the submitted digest back as if it had verified anything.
  assert.ok(f.versions.putVerifiedStagedBlob, 'the fixture must wire putVerifiedStagedBlob');
  const copyStaged = f.versions.putVerifiedStagedBlob;
  await f.blobs.putBlob(key, encoder.encode('x'.repeat(declared.byteLength)));
  await assert.rejects(() => copyStaged(key, source),
    'a staged copy whose source bytes do not verify must be refused');
  await f.blobs.putBlob(key, declared);
  const ref = await copyStaged(key, source);
  assert.equal(ref.sha256, shaOf(declared));
  assert.deepEqual(await f.blobs.getBlob(key), declared,
    'the published destination carries the copied bytes');
});

test('refuses a CAS asset whose stored bytes do not verify, and commits nothing (N8)', async () => {
  const f = createProductionComposition();
  const base = await f.seedBase();
  const declared = encoder.encode('declared-content');
  await f.blobs.putBlob(blobKeyOf(shaOf(declared)),
    encoder.encode('x'.repeat(declared.byteLength)));
  const outcome = await publishStagedPublication(f.ports, {
    tool: 'artifacts_publish_bundle_v2', artifactId: productionArtifactId,
    idempotencyKey: 'key-cas', expectedCurrentReleaseId: base, files: [],
    assets: [{ path: 'pixel.png', digest: shaOf(declared), size: declared.byteLength,
      mimeType: 'image/png' }],
  }, f.ctx).then((value) => value, (error: unknown) => ({ ok: false as const, failure: error }));
  assert.equal(outcome.ok, false, 'an unverifiable CAS asset must refuse the publication');
  assert.equal(f.receipts.size, 0, 'a refused publication commits nothing');
});

test('refuses a publication the caller does not own before resolving content (M3)', async () => {
  const f = createProductionComposition();
  const base = await f.seedBase();
  await assert.rejects(() => publishStagedPublication(f.ports, editSubmission(base),
    { ...f.ctx, actorId: 'someone-else' }), (error: { status?: number }) => error.status === 403);
  assert.deepEqual(f.reads, [], 'an unauthorized publication resolves nothing');
  assert.equal(f.receipts.size, 0, 'an unauthorized publication commits nothing');
});
