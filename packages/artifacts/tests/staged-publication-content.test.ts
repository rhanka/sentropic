/**
 * M4 wiring — staged publication content (design r2 §4.6, review r2 B1).
 *
 * A transport that streamed a request's inline content never held it: it
 * hands staged references to `preparePublicationContent`, which resolves the
 * rest of the publication (assets, retained paths, edits) from storage and
 * returns the complete file set for the guarded publication service. Staged
 * references stay references — resolving content must never re-inline it — and
 * a form that cannot be resolved fails the whole attempt.
 */
import { createHash, randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ArtifactOperationError } from '../src/server/failures.js';
import { canonicalManifest } from '../src/codecs.js';
import { RADAR_ARTIFACTS_PROFILE, type ArtifactProviderProfile } from '../src/profile/index.js';
import { createTransportWorld } from './fixtures/transport-world.js';

const scope = 'scope-b1';
const encoder = new TextEncoder();
const sha = (bytes: Uint8Array) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
const blobKey = (digest: string) => `artifacts/${scope}/blobs/${digest.replace(':', '/')}`;
type World = ReturnType<typeof createTransportWorld>;

/** The RADAR profile plus the PNG assets the asset and edit forms carry here. */
function profile(): ArtifactProviderProfile {
  return { ...RADAR_ARTIFACTS_PROFILE,
    rules: { ...RADAR_ARTIFACTS_PROFILE.rules,
      mimeTypes: [...RADAR_ARTIFACTS_PROFILE.rules.mimeTypes, 'image/png'] } };
}

const artifactId = '11111111-1111-4111-8111-111111111111';

/** Seeds the pinned release the assets, the retained paths and the edits resolve from. */
async function seed(world: World, releaseId: string,
  files: { path: string; mimeType: string; text: string }[]): Promise<string> {
  const entries = files.map((file) => {
    const bytes = encoder.encode(file.text);
    return { path: file.path, mimeType: file.mimeType, size: bytes.byteLength, digest: sha(bytes) };
  });
  for (const [at, entry] of entries.entries()) {
    await world.blobs.putBlob(blobKey(entry.digest), encoder.encode(files[at]!.text));
  }
  const manifest = canonicalManifest({ schemaVersion: 'artifacts/v1', artifactId,
    ownerId: 'owner-1', files: entries });
  await world.state.putRelease({ releaseId, artifactId, manifest,
    manifestDigest: createHash('sha256').update(manifest).digest('hex'), state: 'ready',
    createdAt: '2026-12-01T00:00:00Z' });
  await world.state.compareAndSwapCurrent(artifactId, null, releaseId);
  return releaseId;
}

const content = (id: string, overrides: Partial<Parameters<World['app']['preparePublicationContent']>[0]>) => ({
  artifactId: id, operation: 'publish' as const, staged: [], assets: [], keepUnmodifiedPaths: false,
  expectedCurrentReleaseId: null, ...overrides });

describe('staged publication content', () => {
  it('passes a staged file through as the reference it already is', async () => {
    const world = createTransportWorld(['alice'], scope, { profile: profile() });
    const bytes = encoder.encode('<p>streamed</p>');
    const staged = { key: `preprod/staging/${artifactId}/index.html`, versionId: 'v-1',
      sha256: sha(bytes), byteLength: bytes.byteLength };
    const resolved = await world.app.preparePublicationContent(content(artifactId, { staged: [
      { path: 'index.html', mimeType: 'text/html', staged }] }), world.invocation());
    expect(resolved.files).toEqual([{ path: 'index.html', mimeType: 'text/html', staged }]);
    expect('bytes' in resolved.files[0]!).toBe(false);
    expect(resolved.origins).toEqual({ 'index.html': 'inline' });
    expect(resolved.uploadPins).toEqual([]);
  });

  it('resolves a CAS asset and carries the retained paths of the pinned release', async () => {
    const world = createTransportWorld(['alice'], scope, { profile: profile() });
    const releaseId = await seed(world, 'release-1', [
      { path: 'index.html', mimeType: 'text/html', text: '<p>a</p>' },
      { path: 'style.css', mimeType: 'text/css', text: 'body{}' }]);
    const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10]);
    await world.blobs.putBlob(blobKey(sha(png)), png);
    const resolved = await world.app.preparePublicationContent(content(artifactId, {
      operation: 'publish_bundle_v2', keepUnmodifiedPaths: true, expectedCurrentReleaseId: releaseId,
      assets: [{ path: 'pixel.png', digest: sha(png), size: png.byteLength, mimeType: 'image/png' }] }),
      world.invocation());
    expect(resolved.files.map((file) => file.path).sort())
      .toEqual(['index.html', 'pixel.png', 'style.css']);
    expect(resolved.origins).toEqual({ 'pixel.png': 'cas', 'index.html': `carry:${releaseId}`,
      'style.css': `carry:${releaseId}` });
    expect(resolved.files[0]!.bytes).toEqual(png);
  });

  it('applies an edit set to the pinned release instead of refusing it', async () => {
    const world = createTransportWorld(['alice'], scope, { profile: profile() });
    const releaseId = await seed(world, 'release-1', [{ path: 'index.html', mimeType: 'text/html',
      text: '<html><body><p>a</p></body></html>' }]);
    const resolved = await world.app.preparePublicationContent(content(artifactId, {
      expectedCurrentReleaseId: releaseId,
      edits: [{ path: 'index.html', oldStr: '<p>a</p>', newStr: '<p>b</p>' }] }), world.invocation());
    expect(resolved.files.map((file) => file.path)).toEqual(['index.html']);
    expect(new TextDecoder().decode(resolved.files[0]!.bytes))
      .toBe('<html><body><p>b</p></body></html>');
    expect(resolved.origins).toEqual({ 'index.html': `edit:${releaseId}` });
  });

  it('refuses a publication whose content cannot be resolved', async () => {
    const world = createTransportWorld(['alice'], scope, { profile: profile() });
    const missing = sha(encoder.encode('gone'));
    const staged = { key: `preprod/staging/${artifactId}/x.bin`, versionId: 'v-1', sha256: missing,
      byteLength: 4 };
    const refusals: [string, Partial<Parameters<World['app']['preparePublicationContent']>[0]>][] = [
      ['MIME type not allowed by profile', { staged: [{ path: 'x.bin',
        mimeType: 'application/x-msdownload', staged }] }],
      ['blob missing', { assets: [{ path: 'pixel.png', digest: missing, size: 4,
        mimeType: 'image/png' }] }],
      ['unknown upload', { assets: [{ path: 'pixel.png', uploadId: randomUUID() }] }],
    ];
    for (const [reason, overrides] of refusals) {
      const failure = await world.app.preparePublicationContent(content(artifactId, overrides), world.invocation())
        .then(() => undefined, (error: unknown) => error);
      expect(failure).toBeInstanceOf(ArtifactOperationError);
      expect((failure as ArtifactOperationError).kind).toBe('verification_failed');
      expect(JSON.stringify((failure as ArtifactOperationError).details))
        .toContain(reason);
    }
    const mismatched = encoder.encode('not the digest');
    await world.blobs.putBlob(blobKey(missing), mismatched);
    const mismatch = await world.app.preparePublicationContent(content(artifactId, { assets: [
      { path: 'pixel.png', digest: missing, size: 4, mimeType: 'image/png' }] }), world.invocation())
      .then(() => undefined, (error: unknown) => error);
    expect((mismatch as ArtifactOperationError).details).toMatchObject({ publicDetails: {
      asset: { path: 'pixel.png', reason: 'size/digest mismatch' } } });
  });

  it('refuses a staged set combined with edits: one publication has one source', async () => {
    const world = createTransportWorld(['alice'], scope, { profile: profile() });
    const releaseId = await seed(world, 'release-1', [{ path: 'index.html', mimeType: 'text/html',
      text: '<p>a</p>' }]);
    const bytes = encoder.encode('<p>staged</p>');
    await expect(world.app.preparePublicationContent(content(artifactId, {
      expectedCurrentReleaseId: releaseId,
      edits: [{ path: 'index.html', oldStr: '<p>a</p>', newStr: '<p>b</p>' }],
      staged: [{ path: 'other.html', mimeType: 'text/html', staged: { key: 'k', versionId: 'v',
        sha256: sha(bytes), byteLength: bytes.byteLength } }] }), world.invocation()))
      .rejects.toThrow();
  });
});
