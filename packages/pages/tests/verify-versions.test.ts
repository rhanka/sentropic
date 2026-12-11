import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { verifyReleaseVersions, type VerifiedRefs, type VerifyVersionPorts } from '../server/v1/verify-versions.ts';

// M3 — historical verification tooling (design r2 §4.2). Existing releases
// are resolved to an immutable version once, verified against the recorded
// SHA-256 and length, and bound without changing release or artifact
// identity. Runs are bounded, resumable and idempotent, and an unverifiable
// release is never bound on the assumption that the visible object is right.

const BLOBS = 'artifacts/scope-1';
const sha = (text: string) => `sha256:${createHash('sha256').update(text).digest('hex')}`;

type Release = { releaseId: string; files: Array<{ path: string; text: string; versionId?: string; digest?: string }> };

function ports(releases: Release[], options: { headVersion?: string; missing?: string[] } = {}) {
  const refs = new Map<string, VerifiedRefs>();
  const calls = { hash: [] as string[], head: [] as string[], writes: [] as string[] };
  const versions = new Map<string, string>();
  for (const release of releases) {
    for (const file of release.files) {
      const key = `artifacts/scope-1/blobs/sha256/${sha(file.text).slice(7)}`;
      versions.set(key, file.versionId ?? options.headVersion ?? 'v-current');
    }
  }
  const store: VerifyVersionPorts = {
    async listReleases(cursor, limit) {
      const start = cursor === undefined ? 0 : releases.findIndex((release) => release.releaseId > cursor);
      const batch = releases.slice(start === -1 ? releases.length : start, (start === -1 ? releases.length : start) + limit);
      const next = batch.length === limit ? batch[batch.length - 1]?.releaseId : undefined;
      return { releaseIds: batch.map((release) => release.releaseId), ...(next === undefined ? {} : { nextCursor: next }) };
    },
    async getRelease(releaseId) {
      const release = releases.find((entry) => entry.releaseId === releaseId);
      if (release === undefined) return undefined;
      return { manifest: JSON.stringify({ artifactId: 'artifact-1', files: release.files.map((file) => ({
        path: file.path, size: Buffer.byteLength(file.text), mimeType: 'text/html',
        digest: file.digest ?? sha(file.text),
        ...(file.versionId === undefined ? {} : { versionId: file.versionId }),
      })) }) };
    },
    async headVersion(key) {
      calls.head.push(key);
      const versionId = versions.get(key);
      return versionId === undefined ? undefined : { versionId, byteLength: 0 };
    },
    async hashVersion(key, versionId) {
      calls.hash.push(`${key}@${versionId}`);
      if (options.missing?.includes(versionId)) return { sha256: 'sha256:missing', byteLength: 0 };
      const release = releases.flatMap((entry) => entry.files).find((file) =>
        `artifacts/scope-1/blobs/sha256/${sha(file.text).slice(7)}` === key);
      if (release === undefined || versions.get(key) !== versionId) return { sha256: 'sha256:missing', byteLength: 0 };
      return { sha256: sha(release.text), byteLength: Buffer.byteLength(release.text) };
    },
    async readRefs(releaseId) { return refs.get(releaseId); },
    async writeRefs(document) { calls.writes.push(document.releaseId); refs.set(document.releaseId, document); },
    now: () => new Date('2026-12-11T00:00:00.000Z'),
  };
  return { store, refs, calls };
}

const release = (id: string, files: Release['files']): Release => ({ releaseId: id, files });

test('binds the current version once and skips an already verified release', async () => {
  const { store, refs, calls } = ports([release('r1', [{ path: 'index.html', text: '<p>a</p>' }])]);
  const first = await verifyReleaseVersions(store, { limit: 10, apply: true, blobPrefix: BLOBS });
  assert.deepEqual(first.verified, ['r1']);
  assert.deepEqual(first.failed, []);
  assert.deepEqual(refs.get('r1'), { releaseId: 'r1', verifiedAt: '2026-12-11T00:00:00.000Z',
    refs: { 'index.html': { versionId: 'v-current', sha256: sha('<p>a</p>'), byteLength: 8 } } });
  assert.equal(calls.writes.length, 1);

  const second = await verifyReleaseVersions(store, { limit: 10, apply: true, blobPrefix: BLOBS });
  assert.deepEqual(second.skipped, ['r1']);
  assert.equal(calls.writes.length, 1);
  assert.equal(calls.hash.length, 1);
});

test('rejects a release whose stored version no longer matches its digest', async () => {
  const { store, refs, calls } = ports([release('r2', [{ path: 'index.html', text: '<p>a</p>',
    digest: sha('<p>changed</p>') }])]);
  const result = await verifyReleaseVersions(store, { limit: 10, apply: true, blobPrefix: BLOBS });
  assert.deepEqual(result.verified, []);
  assert.equal(result.failed[0]?.releaseId, 'r2');
  assert.match(result.failed[0]?.reason ?? '', /digest/);
  assert.equal(refs.has('r2'), false);
  assert.deepEqual(calls.writes, []);
});

test('never substitutes a version when the release cannot be resolved', async () => {
  const { store, refs } = ports([release('r3', [{ path: 'index.html', text: '<p>a</p>', versionId: 'v-gone' }])], { missing: ['v-gone'] });
  const result = await verifyReleaseVersions(store, { limit: 10, apply: true, blobPrefix: BLOBS });
  assert.equal(result.verified.length, 0);
  assert.match(result.failed[0]?.reason ?? '', /missing|digest/);
  assert.equal(refs.has('r3'), false);
});

test('honours the batch limit and resumes after the last processed release', async () => {
  const releases = ['r1', 'r2', 'r3', 'r4', 'r5'].map((id) => release(id, [{ path: 'index.html', text: id }]));
  const { store, refs } = ports(releases);
  const seen: string[] = [];
  let cursor: string | undefined;
  for (let pass = 0; pass < 4; pass += 1) {
    const result = await verifyReleaseVersions(store, { limit: 2, cursor, apply: true, blobPrefix: BLOBS });
    seen.push(...result.verified);
    cursor = result.nextCursor;
    if (cursor === undefined) break;
  }
  assert.deepEqual(seen, ['r1', 'r2', 'r3', 'r4', 'r5']);
  assert.deepEqual([...refs.keys()].sort(), ['r1', 'r2', 'r3', 'r4', 'r5']);
});

test('pins the manifest version when the release already carries one', async () => {
  const { store, calls } = ports([release('r4', [{ path: 'index.html', text: '<p>a</p>', versionId: 'v-pinned' }])]);
  const result = await verifyReleaseVersions(store, { limit: 10, apply: true, blobPrefix: BLOBS });
  assert.deepEqual(result.verified, ['r4']);
  assert.deepEqual(calls.head, []);
  assert.equal(calls.hash.length, 1);
  assert.match(calls.hash[0] ?? '', /@v-pinned$/);
});
