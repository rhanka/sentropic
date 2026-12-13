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
import { releasePublicationPins } from '../src/http.js';
import { scheduleBoundedPreparationCleanup } from '../src/server/object-intents.js';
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
      mimeTypes: [...RADAR_ARTIFACTS_PROFILE.rules.mimeTypes, 'image/png'] },
    // The Pages release budget (120 files, 4 MiB per file, 16 MiB aggregate).
    operations: RADAR_ARTIFACTS_PROFILE.operations.map((entry) => entry.operation === 'publish' ? {
      ...entry, limits: { ...entry.limits, publishFilesMax: 120,
        maxDecodedFileBytes: 4 * 1024 * 1024, maxDecodedTotalBytes: 16 * 1024 * 1024,
        releaseFilesMax: 120, releaseFileBytesMax: 4 * 1024 * 1024,
        releaseTotalBytesMax: 16 * 1024 * 1024 },
    } : entry) };
}

const MiB = 1024 * 1024;

/** Instruments blob reads and writes so a test can prove what resolution touched. */
function instrument(world: World) {
  const reads: string[] = [];
  const writes: { key: string; size: number }[] = [];
  const getBlob = world.blobs.getBlob.bind(world.blobs);
  const putBlob = world.blobs.putBlob.bind(world.blobs);
  const getBlobRange = world.blobs.getBlobRange?.bind(world.blobs);
  world.blobs.getBlob = async (key: string) => { reads.push(key); return getBlob(key); };
  if (getBlobRange !== undefined) {
    world.blobs.getBlobRange = async (key: string, start: number, endInclusive: number) => {
      reads.push(key); return getBlobRange(key, start, endInclusive);
    };
  }
  world.blobs.putBlob = async (key: string, bytes: Uint8Array) => {
    writes.push({ key, size: bytes.byteLength }); return putBlob(key, bytes);
  };
  return { reads, writes };
}

async function expectBudgetRefusal(promise: Promise<unknown>): Promise<void> {
  const failure = await promise.then(() => undefined, (error: unknown) => error);
  expect(failure).toBeInstanceOf(ArtifactOperationError);
  expect((failure as ArtifactOperationError).kind).toBe('verification_failed');
  expect(JSON.stringify((failure as ArtifactOperationError).details)).toContain('budget');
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
    const seen = instrument(world);
    const resolved = await world.app.preparePublicationContent(content(artifactId, {
      operation: 'publish_bundle_v2', keepUnmodifiedPaths: true, expectedCurrentReleaseId: releaseId,
      assets: [{ path: 'pixel.png', digest: sha(png), size: png.byteLength, mimeType: 'image/png' }] }),
      world.invocation());
    expect(resolved.files.map((file) => file.path).sort())
      .toEqual(['index.html', 'pixel.png', 'style.css']);
    expect(resolved.origins).toEqual({ 'pixel.png': 'cas', 'index.html': `carry:${releaseId}`,
      'style.css': `carry:${releaseId}` });
    // R1: storage-derived content resolves to pinned references, never bytes,
    // and resolution itself reads no blob at all.
    for (const file of resolved.files) {
      expect(file.bytes, `${file.path} must not carry bytes`).toBeUndefined();
      expect(file.staged?.sha256).toBe(file.path === 'pixel.png' ? sha(png)
        : sha(encoder.encode(file.path === 'index.html' ? '<p>a</p>' : 'body{}')));
      expect(file.staged?.byteLength).toBeGreaterThan(0);
      expect(file.staged?.key).toBe(blobKey(file.staged!.sha256));
      expect(file.staged?.versionId).toBeTruthy();
    }
    expect(seen.reads).toEqual([], 'assets and retained paths must never be read');
    expect(seen.writes).toEqual([]);
  });

  it('resolves a carried asset from its manifest entry without reading it', async () => {
    const world = createTransportWorld(['alice'], scope, { profile: profile() });
    const releaseId = await seed(world, 'release-1', [
      { path: 'style.css', mimeType: 'text/css', text: 'body{}' }]);
    await world.acls.putArtifactAcl(artifactId, { ownerId: 'alice', storageScopeId: scope,
      isPublic: false, withdrawn: false, grants: [] });
    const seen = instrument(world);
    const resolved = await world.app.preparePublicationContent(content(artifactId, {
      operation: 'publish_bundle_v2',
      assets: [{ path: 'carried.css', carryFromReleaseId: releaseId, sourcePath: 'style.css' }] }),
      world.invocation());
    expect(resolved.files).toHaveLength(1);
    expect(resolved.files[0]!.bytes).toBeUndefined();
    expect(resolved.files[0]!.staged?.sha256).toBe(sha(encoder.encode('body{}')));
    expect(resolved.origins).toEqual({ 'carried.css': `carry:${releaseId}` });
    expect(seen.reads).toEqual([], 'a carried asset must never be read during resolution');
  });

  it('applies an edit set to the pinned release instead of refusing it', async () => {
    const world = createTransportWorld(['alice'], scope, { profile: profile() });
    const releaseId = await seed(world, 'release-1', [
      { path: 'index.html', mimeType: 'text/html', text: '<html><body><p>a</p></body></html>' },
      { path: 'style.css', mimeType: 'text/css', text: 'body{}' }]);
    const seen = instrument(world);
    const resolved = await world.app.preparePublicationContent(content(artifactId, {
      expectedCurrentReleaseId: releaseId,
      edits: [{ path: 'index.html', oldStr: '<p>a</p>', newStr: '<p>b</p>' }] }), world.invocation());
    expect(resolved.files.map((file) => file.path).sort()).toEqual(['index.html', 'style.css']);
    expect(resolved.origins).toEqual({ 'index.html': `edit:${releaseId}`,
      'style.css': `edit:${releaseId}` });
    // R1: only the edited base file is read (one file at a time); the result
    // is staged as a reference and the unedited retained file is never read.
    const edited = resolved.files.find((file) => file.path === 'index.html')!;
    expect(edited.bytes).toBeUndefined();
    expect(edited.staged?.sha256)
      .toBe(sha(encoder.encode('<html><body><p>b</p></body></html>')));
    const retained = resolved.files.find((file) => file.path === 'style.css')!;
    expect(retained.bytes).toBeUndefined();
    expect(retained.staged?.sha256).toBe(sha(encoder.encode('body{}')));
    expect(seen.reads).toEqual([blobKey(sha(encoder.encode('<html><body><p>a</p></body></html>')))],
      'only the edited base file may be read');
    expect(seen.writes).toEqual([{ key: edited.staged!.key,
      size: encoder.encode('<html><body><p>b</p></body></html>').byteLength }],
    'the edited result is staged exactly once, on its own');
    expect(new TextDecoder().decode((await world.blobs.getBlob(edited.staged!.key))!))
      .toBe('<html><body><p>b</p></body></html>');
  });

  it('charges the cumulative budget against edited output, not the base size (N5)', async () => {
    const world = createTransportWorld(['alice'], scope, { profile: profile() });
    const kept = (path: string, size: number) => ({ path, mimeType: 'text/html',
      text: 'y'.repeat(size) });
    const releaseId = await seed(world, 'release-1', [
      kept('a.html', 4 * MiB), kept('b.html', 4 * MiB), kept('c.html', 4 * MiB), kept('d.html', 3 * MiB),
      { path: 'index.html', mimeType: 'text/html', text: `a${'x'.repeat(2 * MiB - 1)}` }]);
    // 15 MiB of preceding output is already spent; the 2 MiB base edited down
    // to 1 MiB lands the release exactly on the 16 MiB aggregate and must be
    // accepted — the base size is never charged against the output budget.
    const resolved = await world.app.preparePublicationContent(content(artifactId, {
      expectedCurrentReleaseId: releaseId,
      edits: [{ path: 'index.html', oldStr: 'x'.repeat(1 * MiB), newStr: '' }] }), world.invocation());
    expect(resolved.files).toHaveLength(5);
    const edited = resolved.files.find((file) => file.path === 'index.html')!;
    expect(edited.staged?.byteLength).toBe(1 * MiB);
    expect(resolved.origins['index.html']).toBe(`edit:${releaseId}`);
  });

  it('refuses an edited base whose stored length differs from the manifest, before reading it (N5)', async () => {
    const world = createTransportWorld(['alice'], scope, { profile: profile() });
    const releaseId = 'release-mismatch';
    const small = encoder.encode('<p>a</p>');
    // The stored object is longer than the manifest entry claims: only the
    // actual stored length may size the bounded read.
    await world.blobs.putBlob(blobKey(sha(small)), encoder.encode('<p>actual is longer</p>'));
    const manifest = canonicalManifest({ schemaVersion: 'artifacts/v1', artifactId,
      ownerId: 'owner-1', files: [{ path: 'index.html', mimeType: 'text/html',
        size: small.byteLength, digest: sha(small) }] });
    await world.state.putRelease({ releaseId, artifactId, manifest,
      manifestDigest: createHash('sha256').update(manifest).digest('hex'), state: 'ready',
      createdAt: '2026-12-01T00:00:00Z' });
    await world.state.compareAndSwapCurrent(artifactId, null, releaseId);
    const seen = instrument(world);
    const failure = await world.app.preparePublicationContent(content(artifactId, {
      expectedCurrentReleaseId: releaseId,
      edits: [{ path: 'index.html', oldStr: '<p>a</p>', newStr: '<p>b</p>' }] }), world.invocation())
      .then(() => undefined, (error: unknown) => error);
    expect(failure).toBeInstanceOf(ArtifactOperationError);
    expect((failure as ArtifactOperationError).kind).toBe('verification_failed');
    expect(JSON.stringify((failure as ArtifactOperationError).details)).toContain('size/digest mismatch');
    expect(seen.reads).toEqual([], 'a stored-length mismatch is refused before any read materializes');
    expect(seen.writes).toEqual([]);
  });

  it('refuses an edited file whose stored size already breaks the per-file budget, before reading it', async () => {
    const world = createTransportWorld(['alice'], scope, { profile: profile() });
    const releaseId = 'release-oversize';
    const small = encoder.encode('<p>a</p>');
    await world.blobs.putBlob(blobKey(sha(small)), small);
    const manifest = canonicalManifest({ schemaVersion: 'artifacts/v1', artifactId,
      ownerId: 'owner-1', files: [{ path: 'index.html', mimeType: 'text/html',
        size: 4 * MiB + 1, digest: sha(small) }] });
    await world.state.putRelease({ releaseId, artifactId, manifest,
      manifestDigest: createHash('sha256').update(manifest).digest('hex'), state: 'ready',
      createdAt: '2026-12-01T00:00:00Z' });
    await world.state.compareAndSwapCurrent(artifactId, null, releaseId);
    const seen = instrument(world);
    await expectBudgetRefusal(world.app.preparePublicationContent(content(artifactId, {
      expectedCurrentReleaseId: releaseId,
      edits: [{ path: 'index.html', oldStr: '<p>a</p>', newStr: '<p>b</p>' }] }), world.invocation()));
    expect(seen.reads).toEqual([], 'the oversize base file must be refused from metadata, unread');
    expect(seen.writes).toEqual([]);
  });

  it('refuses an edit whose result breaks the per-file budget, before staging it', async () => {
    const world = createTransportWorld(['alice'], scope, { profile: profile() });
    const releaseId = await seed(world, 'release-1', [{ path: 'index.html', mimeType: 'text/html',
      text: '<p>a</p>' }]);
    const seen = instrument(world);
    await expectBudgetRefusal(world.app.preparePublicationContent(content(artifactId, {
      expectedCurrentReleaseId: releaseId,
      edits: [{ path: 'index.html', oldStr: '<p>a</p>', newStr: 'x'.repeat(4 * MiB + 1) }] }),
      world.invocation()));
    expect(seen.writes).toEqual([], 'an over-budget edit result must never be staged');
  });

  it('enforces one cumulative budget across staged, asset and retained forms, from metadata', async () => {
    const world = createTransportWorld(['alice'], scope, { profile: profile() });
    const releaseId = await seed(world, 'release-1', [
      { path: 'kept.css', mimeType: 'text/css', text: 'body{}' }]);
    const seen = instrument(world);
    const stagedRef = (name: string, byteLength: number) => ({ path: name, mimeType: 'text/html',
      staged: { key: `staging/${name}`, versionId: 'v-1',
        sha256: sha(encoder.encode(name)), byteLength } });
    // Per-file: a declared CAS size over 4 MiB is refused before any read,
    // even though the blob does not exist (metadata decides first).
    await expectBudgetRefusal(world.app.preparePublicationContent(content(artifactId, {
      operation: 'publish_bundle_v2',
      assets: [{ path: 'big.png', digest: sha(encoder.encode('big')), size: 4 * MiB + 1,
        mimeType: 'image/png' }] }), world.invocation()));
    // Aggregate: four staged 4 MiB files exactly fill 16 MiB; the retained
    // file is the entry that would exceed it.
    await expectBudgetRefusal(world.app.preparePublicationContent(content(artifactId, {
      operation: 'publish_bundle_v2', keepUnmodifiedPaths: true, expectedCurrentReleaseId: releaseId,
      staged: [1, 2, 3, 4].map((n) => stagedRef(`f${n}.html`, 4 * MiB)) }), world.invocation()));
    // Count: 120 files pass, the 121st refuses — across mixed forms.
    const many = Array.from({ length: 120 }, (_, n) => stagedRef(`m${n}.html`, 1));
    const resolved = await world.app.preparePublicationContent(content(artifactId, {
      staged: many }), world.invocation());
    expect(resolved.files).toHaveLength(120);
    await expectBudgetRefusal(world.app.preparePublicationContent(content(artifactId, {
      staged: [...many, stagedRef('overflow.html', 1)] }), world.invocation()));
    expect(seen.reads).toEqual([], 'budget checks run on metadata before any read');
    expect(seen.writes).toEqual([]);
  });

  it('refuses the file that breaks the count, whichever form it takes', async () => {
    const world = createTransportWorld(['alice'], scope, { profile: profile() });
    // 61 retained paths so the count can be broken by a retained file, by a
    // staged reference or by an asset, each against the same 120-file budget.
    const kept = Array.from({ length: 61 }, (_, n) => ({ path: `r${n}.css`,
      mimeType: 'text/css', text: 'body{}' }));
    const releaseId = await seed(world, 'release-1', kept);
    const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10]);
    await world.blobs.putBlob(blobKey(sha(png)), png);
    const seen = instrument(world);
    const stagedRef = (name: string) => ({ path: name, mimeType: 'text/html',
      staged: { key: `staging/${name}`, versionId: 'v-1',
        sha256: sha(encoder.encode(name)), byteLength: 1 } });
    const asset = { path: 'pixel.png', digest: sha(png), size: png.byteLength, mimeType: 'image/png' };
    const bundle = (staged: number) => content(artifactId, {
      operation: 'publish_bundle_v2', keepUnmodifiedPaths: true, expectedCurrentReleaseId: releaseId,
      staged: Array.from({ length: staged }, (_, n) => stagedRef(`s${n}.html`)), assets: [asset] });
    // An asset is the 121st entry: the staged set alone already fills the budget.
    await expectBudgetRefusal(world.app.preparePublicationContent(bundle(120), world.invocation()));
    // 58 staged + 1 asset + 61 retained files are exactly 120: the limit itself
    // is allowed, and every form keeps its own origin.
    const full = await world.app.preparePublicationContent(bundle(58), world.invocation());
    expect(full.files).toHaveLength(120);
    expect(full.origins['pixel.png']).toBe('cas');
    expect(full.origins['r0.css']).toBe(`carry:${releaseId}`);
    expect(full.origins['s0.html']).toBe('inline');
    // One more staged reference is the entry that breaks the count.
    await expectBudgetRefusal(world.app.preparePublicationContent(bundle(59), world.invocation()));
    expect(seen.reads).toEqual([], 'the count is decided from metadata, before any read or copy');
    expect(seen.writes).toEqual([]);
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

  it('resolves staged, asset, retained and edited content without holding the release', async () => {
    const world = createTransportWorld(['alice'], scope, { profile: profile() });
    const releaseId = await seed(world, 'release-1', [
      { path: 'index.html', mimeType: 'text/html', text: '<html><body><p>a</p></body></html>' },
      { path: 'style.css', mimeType: 'text/css', text: 'body{}' },
      { path: 'app.js', mimeType: 'text/javascript', text: 'export default 1;' }]);
    const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10]);
    await world.blobs.putBlob(blobKey(sha(png)), png);
    const seen = instrument(world);
    let outstanding = 0;
    let peakReads = 0;
    const read = world.blobs.getBlob.bind(world.blobs);
    world.blobs.getBlob = async (key: string) => {
      outstanding += 1;
      peakReads = Math.max(peakReads, outstanding);
      try { return await read(key); } finally { outstanding -= 1; }
    };
    // N5 — the edited base is read by its bounded range read; count it too.
    const readRange = world.blobs.getBlobRange?.bind(world.blobs);
    if (readRange !== undefined) {
      world.blobs.getBlobRange = async (key: string, start: number, endInclusive: number) => {
        outstanding += 1;
        peakReads = Math.max(peakReads, outstanding);
        try { return await readRange(key, start, endInclusive); } finally { outstanding -= 1; }
      };
    }
    const stagedBytes = encoder.encode('<p>streamed</p>');
    // R1 — one publication carrying every form the transport did not write
    // inline: a staged reference, a CAS asset and the retained paths of the
    // base release. Nothing here needs the content, so nothing may be read.
    const bundle = await world.app.preparePublicationContent(content(artifactId, {
      operation: 'publish_bundle_v2', keepUnmodifiedPaths: true, expectedCurrentReleaseId: releaseId,
      staged: [{ path: 'index.html', mimeType: 'text/html', staged: { key: 'staging/index.html',
        versionId: 'v-1', sha256: sha(stagedBytes), byteLength: stagedBytes.byteLength } }],
      assets: [{ path: 'pixel.png', digest: sha(png), size: png.byteLength, mimeType: 'image/png' }],
    }), world.invocation());
    expect(bundle.files.map((file) => file.path).sort())
      .toEqual(['app.js', 'index.html', 'pixel.png', 'style.css']);
    for (const file of bundle.files) expect(file.bytes, `${file.path} must not carry bytes`).toBeUndefined();
    expect(seen.reads).toEqual([], 'a staged reference, an asset and a retained path are never read');
    expect(seen.writes).toEqual([], 'a publication of references stages nothing');
    // R1 — the edit form over the same release, which is the only form allowed
    // to read a base file: two files are edited and one is retained, so the
    // resolver must never hold two of them at once nor join their results.
    const edits = await world.app.preparePublicationContent(content(artifactId, {
      expectedCurrentReleaseId: releaseId,
      edits: [{ path: 'index.html', oldStr: '<p>a</p>', newStr: '<p>b</p>' },
        { path: 'style.css', oldStr: 'body{}', newStr: 'body{color:red}' }] }), world.invocation());
    for (const file of edits.files) expect(file.bytes, `${file.path} must not carry bytes`).toBeUndefined();
    expect([...seen.reads].sort(), 'only the two edited base files are read')
      .toEqual([blobKey(sha(encoder.encode('<html><body><p>a</p></body></html>'))),
        blobKey(sha(encoder.encode('body{}')))].sort());
    expect(peakReads).toBe(1, 'the resolver never holds two base files at the same time');
    const editedSizes = [encoder.encode('body{color:red}').byteLength,
      encoder.encode('<html><body><p>b</p></body></html>').byteLength].sort((left, right) => left - right);
    expect(seen.writes.map((write) => write.size).sort((left, right) => left - right),
      'each edited result is staged on its own').toEqual(editedSizes);
    expect(Math.max(...seen.writes.map((write) => write.size)), 'no staging write joins two files')
      .toBe(editedSizes[1]);
  });

  it('refuses an edit sequence whose intermediate result breaks the per-file budget, even when the final result fits (N4)', async () => {
    const world = createTransportWorld(['alice'], scope, { profile: profile() });
    const releaseId = await seed(world, 'release-1', [{ path: 'index.html', mimeType: 'text/html',
      text: '<p>a</p>' }]);
    const seen = instrument(world);
    const filler = 'x'.repeat(4 * MiB);
    await expectBudgetRefusal(world.app.preparePublicationContent(content(artifactId, {
      expectedCurrentReleaseId: releaseId,
      edits: [{ path: 'index.html', oldStr: 'a', newStr: filler },
        { path: 'index.html', oldStr: filler, newStr: 'b' }] }), world.invocation()));
    expect(seen.writes).toEqual([], 'an over-budget intermediate result must never be staged');
  });

  it('edits a base file without copying its bytes (N4)', async () => {
    const world = createTransportWorld(['alice'], scope, { profile: profile() });
    const baseText = `<p>${'x'.repeat(64 * 1024)}a</p>`;
    const releaseId = await seed(world, 'release-1', [{ path: 'index.html', mimeType: 'text/html',
      text: baseText }]);
    const baseBytes = encoder.encode(baseText);
    const real = globalThis.Uint8Array;
    const copied: number[] = [];
    class Counting extends real {
      constructor(...args: unknown[]) {
        super(...(args as [ArrayLike<number>]));
        const first = args[0] as ArrayBufferView | undefined;
        if (first !== undefined && ArrayBuffer.isView(first) && first.byteLength === baseBytes.byteLength) {
          copied.push(first.byteLength);
        }
      }
    }
    globalThis.Uint8Array = Counting as typeof Uint8Array;
    try {
      const resolved = await world.app.preparePublicationContent(content(artifactId, {
        expectedCurrentReleaseId: releaseId,
        edits: [{ path: 'index.html', oldStr: 'a', newStr: 'b' }] }), world.invocation());
      const edited = resolved.files.find((file) => file.path === 'index.html')!;
      expect(edited.staged?.sha256).toBe(sha(encoder.encode(baseText.replace('a', 'b'))));
    } finally {
      globalThis.Uint8Array = real;
    }
    expect(copied, 'the edit path must not copy the whole base file').toEqual([]);
  });

  it('withdraws every edited result staged earlier when a later edit fails (N6)', async () => {
    const world = createTransportWorld(['alice'], scope, { profile: profile() });
    const files = [
      { path: 'a.html', mimeType: 'text/html', text: '<p>one</p>' },
      { path: 'b.html', mimeType: 'text/html', text: '<p>two</p>' },
      { path: 'c.html', mimeType: 'text/html', text: '<p>three</p>' }];
    const releaseId = await seed(world, 'release-1', files);
    // Manifest entries are sorted by canonical bytes (digest first), so the
    // failing edit must target the file whose digest sorts last: every other
    // edit is staged before it is reached, in any manifest order.
    const failing = [...files].sort((a, b) => sha(encoder.encode(a.text)) <
      sha(encoder.encode(b.text)) ? -1 : 1).at(-1)!;
    const seen = instrument(world);
    const recorded: string[] = [];
    const record = world.intents.record.bind(world.intents);
    world.intents.record = async (kind, payload) => {
      const intent = await record(kind, payload);
      recorded.push(intent.intentId);
      return intent;
    };
    const failure = await world.app.preparePublicationContent(content(artifactId, {
      expectedCurrentReleaseId: releaseId,
      edits: [...files.filter((file) => file !== failing)
        .map((file) => ({ path: file.path,
          oldStr: file.text.replace('<p>', '').replace('</p>', ''), newStr: 'edited' })),
      { path: failing.path, oldStr: 'absent', newStr: 'x' }] }), world.invocation())
      .then(() => undefined, (error: unknown) => error);
    expect(failure).toBeInstanceOf(ArtifactOperationError);
    expect((failure as ArtifactOperationError).kind).toBe('edit_mismatch');
    expect(seen.writes.length).toBeGreaterThan(0,
      'earlier edits were staged before the failure');
    for (const write of seen.writes) {
      expect(await world.blobs.statBlob?.(write.key),
        `the staged edit ${write.key} must be withdrawn when a later edit fails`).toBeUndefined();
    }
    expect(recorded.length).toBeGreaterThan(0, 'edit staging registers an intent before writing');
    for (const intentId of recorded) {
      expect((await world.intents.get(intentId))?.state).toBe('failed');
    }
    expect(await world.intents.listPending()).toEqual([]);
  });

  it('preserves a shared CAS blob when a concurrent same-digest publication races a failing edit resolution (D1)', async () => {
    let bobPutReached!: () => void;
    let releaseBob!: () => void;
    const bobPaused = new Promise<void>((resolve) => { bobPutReached = resolve; });
    const bobGate = new Promise<void>((resolve) => { releaseBob = resolve; });
    const world = createTransportWorld(['alice', 'bob'], scope, {
      profile: profile(),
      testObserver: {
        async arrive(point, invocationId) {
          if (point === 'after_blob_put_before_verify' && invocationId === 'bob-race') {
            bobPutReached();
            await bobGate;
          }
        },
      },
    });
    const ensured = await world.http('/ensure', { bindingName: 'bob-site', idempotencyKey: 'bob-ensure' },
      world.invocation('bob'));
    if (!ensured.ok) throw new Error('bob ensure failed');
    const bobArtifactId = (ensured.result.body as { artifactId: string }).artifactId;

    const files = [
      { path: 'a.html', mimeType: 'text/html', text: '<p>one</p>' },
      { path: 'z.html', mimeType: 'text/html', text: '<p>two</p>' }];
    const releaseId = await seed(world, 'release-1', files);
    const ordered = [...files].sort((a, b) => sha(encoder.encode(a.text)) <
      sha(encoder.encode(b.text)) ? -1 : 1);
    const first = ordered[0]!;
    const failing = ordered[1]!;
    const sharedText = '<p>shared-edited</p>';
    const sharedDigest = sha(encoder.encode(sharedText));
    const sharedKey = blobKey(sharedDigest);

    // Trigger Bob's concurrent same-digest publication right after Alice stages
    // `first` at `sharedKey`, before Alice hits the failing edit on `failing`.
    let bobPublish: Promise<unknown> | undefined;
    const putBlob = world.blobs.putBlob.bind(world.blobs);
    world.blobs.putBlob = async (key: string, bytes: Uint8Array) => {
      await putBlob(key, bytes);
      if (key === sharedKey && bobPublish === undefined) {
        bobPublish = world.http('/publish', {
          artifactId: bobArtifactId,
          idempotencyKey: 'bob-pub-race',
          files: [{ path: 'index.html', mimeType: 'text/html', text: sharedText }],
        }, { ...world.invocation('bob'), invocationId: 'bob-race' });
        await bobPaused;
      }
    };

    const failure = await world.app.preparePublicationContent(content(artifactId, {
      expectedCurrentReleaseId: releaseId,
      edits: [
        { path: first.path, oldStr: first.text.replace('<p>', '').replace('</p>', ''), newStr: 'shared-edited' },
        { path: failing.path, oldStr: 'absent', newStr: 'x' },
      ],
    }), world.invocation()).then(() => undefined, (error: unknown) => error);

    expect(failure).toBeInstanceOf(ArtifactOperationError);
    expect((failure as ArtifactOperationError).kind).toBe('edit_mismatch');
    expect(await world.blobs.statBlob?.(sharedKey),
      'concurrent same-digest publication blob must survive failing resolution withdrawal').toBeDefined();
    expect(new TextDecoder().decode((await world.blobs.getBlob(sharedKey))!)).toBe(sharedText);

    releaseBob();
    const bobOutcome = await bobPublish!;
    expect((bobOutcome as { ok: boolean }).ok).toBe(true);
    expect(await world.blobs.statBlob?.(sharedKey)).toBeDefined();
  });

  it('preserves a CAS blob held by a committed release refcount during withdrawal (D1)', async () => {
    const world = createTransportWorld(['alice'], scope, { profile: profile() });
    const files = [
      { path: 'a.html', mimeType: 'text/html', text: '<p>one</p>' },
      { path: 'z.html', mimeType: 'text/html', text: '<p>two</p>' }];
    const releaseId = await seed(world, 'release-1', files);
    const ordered = [...files].sort((a, b) => sha(encoder.encode(a.text)) <
      sha(encoder.encode(b.text)) ? -1 : 1);
    const first = ordered[0]!;
    const failing = ordered[1]!;
    const sharedText = '<p>committed-elsewhere</p>';
    const sharedDigest = sha(encoder.encode(sharedText));
    const sharedKey = blobKey(sharedDigest);

    const putBlob = world.blobs.putBlob.bind(world.blobs);
    world.blobs.putBlob = async (key: string, bytes: Uint8Array) => {
      await putBlob(key, bytes);
      if (key === sharedKey) {
        await world.refs.addRef(sharedDigest, 'concurrent-committed-release');
      }
    };

    const failure = await world.app.preparePublicationContent(content(artifactId, {
      expectedCurrentReleaseId: releaseId,
      edits: [
        { path: first.path, oldStr: first.text.replace('<p>', '').replace('</p>', ''), newStr: 'committed-elsewhere' },
        { path: failing.path, oldStr: 'absent', newStr: 'x' },
      ],
    }), world.invocation()).then(() => undefined, (error: unknown) => error);

    expect(failure).toBeInstanceOf(ArtifactOperationError);
    expect(await world.blobs.statBlob?.(sharedKey),
      'committed release refcount must protect shared CAS blob from withdrawal').toBeDefined();
  });

  it('refuses a CAS asset whose stored bytes do not verify against its digest (N8)', async () => {
    const world = createTransportWorld(['alice'], scope, { profile: profile() });
    const declared = encoder.encode('<p>declared</p>');
    // Same length, different content: length equality alone must never pin a
    // reference — the digest has to bind to the pinned version's bytes.
    await world.blobs.putBlob(blobKey(sha(declared)), encoder.encode('x'.repeat(declared.byteLength)));
    const failure = await world.app.preparePublicationContent(content(artifactId, {
      operation: 'publish_bundle_v2',
      assets: [{ path: 'pixel.png', digest: sha(declared), size: declared.byteLength,
        mimeType: 'image/png' }] }), world.invocation())
      .then(() => undefined, (error: unknown) => error);
    expect(failure).toBeInstanceOf(ArtifactOperationError);
    expect((failure as ArtifactOperationError).kind).toBe('verification_failed');
    expect(JSON.stringify((failure as ArtifactOperationError).details))
      .toContain('size/digest mismatch');
  });

  it('builds the copy origin from the first current lookup (N9)', async () => {
    const world = createTransportWorld(['alice'], scope, { profile: profile() });
    const releaseId = await seed(world, 'release-1', [
      { path: 'style.css', mimeType: 'text/css', text: 'body{}' }]);
    await world.acls.putArtifactAcl(artifactId, { ownerId: 'alice', storageScopeId: scope,
      isPublic: false, withdrawn: false, grants: [] });
    let currentLookups = 0;
    const getCurrentReleaseId = world.state.getCurrentReleaseId.bind(world.state);
    world.state.getCurrentReleaseId = async (id: string) => {
      currentLookups += 1;
      return getCurrentReleaseId(id);
    };
    const resolved = await world.app.preparePublicationContent(content(artifactId, {
      operation: 'publish_bundle_v2',
      assets: [{ path: 'carried.css', sourceArtifactId: artifactId, sourcePath: 'style.css' }] }),
      world.invocation());
    expect(resolved.origins['carried.css']).toBe(`copy:${artifactId}:${releaseId}`);
    expect(currentLookups, 'one lookup selects the release and builds its origin').toBe(1);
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

  it('refuses a stat-capable store without getBlobRange instead of falling back to getBlob (D3)', async () => {
    const world = createTransportWorld(['alice'], scope, { profile: profile() });
    const releaseId = await seed(world, 'release-1', [{ path: 'index.html', mimeType: 'text/html',
      text: '<p>a</p>' }]);
    const seen = instrument(world);
    delete (world.blobs as { getBlobRange?: unknown }).getBlobRange;
    await expect(world.app.preparePublicationContent(content(artifactId, {
      expectedCurrentReleaseId: releaseId,
      edits: [{ path: 'index.html', oldStr: '<p>a</p>', newStr: '<p>b</p>' }] }), world.invocation()))
      .rejects.toThrow(/bounded|pin/i);
    expect(seen.reads).toEqual([], 'edit read must never fall back to unbounded getBlob');
  });

  it('refuses a non-immutable versionId on the edit base stat (D3)', async () => {
    const world = createTransportWorld(['alice'], scope, { profile: profile() });
    const releaseId = await seed(world, 'release-1', [{ path: 'index.html', mimeType: 'text/html',
      text: '<p>a</p>' }]);
    const statBlob = world.blobs.statBlob!.bind(world.blobs);
    world.blobs.statBlob = async (key: string) => {
      const stat = await statBlob(key);
      return stat === undefined ? undefined : { ...stat, versionId: 'null' };
    };
    const seen = instrument(world);
    await expect(world.app.preparePublicationContent(content(artifactId, {
      expectedCurrentReleaseId: releaseId,
      edits: [{ path: 'index.html', oldStr: '<p>a</p>', newStr: '<p>b</p>' }] }), world.invocation()))
      .rejects.toThrow(/pin/i);
    expect(seen.reads).toEqual([], 'non-immutable versionId must be refused before any read');
  });

  async function twoFileEditSetup() {
    const world = createTransportWorld(['alice'], scope, { profile: profile() });
    const files = [
      { path: 'a.html', mimeType: 'text/html', text: '<p>one</p>' },
      { path: 'b.html', mimeType: 'text/html', text: '<p>two</p>' }];
    const releaseId = await seed(world, 'release-1', files);
    const ordered = [...files].sort((a, b) => sha(encoder.encode(a.text)) <
      sha(encoder.encode(b.text)) ? -1 : 1);
    const first = ordered[0]!;
    const second = ordered[1]!;
    const recorded: string[] = [];
    const record = world.intents.record.bind(world.intents);
    world.intents.record = async (kind, payload) => {
      const intent = await record(kind, payload);
      recorded.push(intent.intentId);
      return intent;
    };
    const edits = [
      { path: first.path, oldStr: first.text.replace('<p>', '').replace('</p>', ''), newStr: 'edited-1' },
      { path: second.path, oldStr: second.text.replace('<p>', '').replace('</p>', ''), newStr: 'edited-2' }];
    const failingEdits = [edits[0]!, { path: second.path, oldStr: 'absent', newStr: 'x' }];
    const firstStagedKey = blobKey(sha(encoder.encode('<p>edited-1</p>')));
    return { world, releaseId, recorded, edits, failingEdits, firstStagedKey };
  }

  it('withdraws earlier staged edits and fails intents when the staging write fails (D2)', async () => {
    const { world, releaseId, recorded, edits, firstStagedKey } = await twoFileEditSetup();
    const putVerified = world.versions.putVerifiedBlob.bind(world.versions);
    let writes = 0;
    world.versions.putVerifiedBlob = async (key, bytes) => {
      writes += 1;
      if (writes === 2) throw new Error('staging write failed');
      return putVerified(key, bytes);
    };
    await expect(world.app.preparePublicationContent(content(artifactId, {
      expectedCurrentReleaseId: releaseId, edits }), world.invocation())).rejects.toThrow(/staging write failed/);
    expect(await world.blobs.statBlob?.(firstStagedKey)).toBeUndefined();
    expect(recorded.length).toBe(2);
    for (const id of recorded) expect((await world.intents.get(id))?.state).toBe('failed');
    expect(await world.intents.listPending()).toEqual([]);
  });

  it('withdraws earlier staged edits and fails intents when statBlob fails mid-sequence (D2)', async () => {
    const { world, releaseId, recorded, edits, firstStagedKey } = await twoFileEditSetup();
    const statBlob = world.blobs.statBlob!.bind(world.blobs);
    let stats = 0;
    world.blobs.statBlob = async (key) => {
      stats += 1;
      if (stats === 2) throw new Error('stat unavailable');
      return statBlob(key);
    };
    await expect(world.app.preparePublicationContent(content(artifactId, {
      expectedCurrentReleaseId: releaseId, edits }), world.invocation())).rejects.toThrow(/stat unavailable/);
    world.blobs.statBlob = statBlob;
    expect(await world.blobs.statBlob(firstStagedKey)).toBeUndefined();
    expect(recorded.length).toBe(1);
    expect((await world.intents.get(recorded[0]!))?.state).toBe('failed');
    expect(await world.intents.listPending()).toEqual([]);
  });

  it('never completes an intent while resolving, so a completion failure cannot abort a staged set (D2, E2)', async () => {
    const { world, releaseId, recorded, edits, firstStagedKey } = await twoFileEditSetup();
    const secondStagedKey = blobKey(sha(encoder.encode('<p>edited-2</p>')));
    // Completion is the publication's release step now: a store that cannot
    // complete anything must not disturb resolution or the pending handoff.
    world.intents.complete = async () => { throw new Error('completion unavailable'); };
    const resolved = await world.app.preparePublicationContent(content(artifactId, {
      expectedCurrentReleaseId: releaseId, edits }), world.invocation());
    expect(resolved.uploadPins.map((pin) => pin.intentId)).toEqual(recorded);
    expect(await world.blobs.statBlob?.(firstStagedKey)).toBeDefined();
    expect(await world.blobs.statBlob?.(secondStagedKey)).toBeDefined();
    for (const id of recorded) expect((await world.intents.get(id))?.state).toBe('pending');
  });

  it('surfaces deletion failure during withdrawal and recovers via preparation cleanup (D2)', async () => {
    const { world, releaseId, recorded, failingEdits, firstStagedKey } = await twoFileEditSetup();
    const del = world.blobs.deleteBlob.bind(world.blobs);
    let failDelete = true;
    world.blobs.deleteBlob = async (key) => {
      if (failDelete) throw new Error('delete unavailable');
      return del(key);
    };
    await expect(world.app.preparePublicationContent(content(artifactId, {
      expectedCurrentReleaseId: releaseId, edits: failingEdits }), world.invocation()))
      .rejects.toThrow(/delete unavailable/);
    expect(recorded.length).toBe(1);
    expect((await world.intents.get(recorded[0]!))?.state).toBe('failed');
    expect((await world.intents.listPreparationIntents({ artifactId })).map((i) => i.intentId))
      .toContain(recorded[0]);
    failDelete = false;
    await scheduleBoundedPreparationCleanup({ intents: world.intents, blobs: world.blobs,
      refs: world.refs, claims: world.claims }, Date.now());
    expect(await world.blobs.statBlob?.(firstStagedKey)).toBeUndefined();
    expect((await world.intents.get(recorded[0]!))?.payload.cleanupState).toBe('failed-cleaned');
  });

  it('surfaces markFailed failure during withdrawal and keeps a listed recoverable intent (D2)', async () => {
    const { world, releaseId, recorded, failingEdits, firstStagedKey } = await twoFileEditSetup();
    const markFailed = world.intents.markFailed.bind(world.intents);
    let failMark = true;
    world.intents.markFailed = async (id, error) => {
      if (failMark) throw new Error('markFailed unavailable');
      return markFailed(id, error);
    };
    await expect(world.app.preparePublicationContent(content(artifactId, {
      expectedCurrentReleaseId: releaseId, edits: failingEdits }), world.invocation()))
      .rejects.toThrow(/markFailed unavailable/);
    expect(await world.blobs.statBlob?.(firstStagedKey)).toBeUndefined();
    expect((await world.intents.get(recorded[0]!))?.state).toBe('pending');
    expect((await world.intents.listPending()).map((i) => i.intentId)).toContain(recorded[0]);
    expect((await world.intents.listPreparationIntents({ artifactId })).map((i) => i.intentId))
      .toContain(recorded[0]);
    failMark = false;
    await scheduleBoundedPreparationCleanup({ intents: world.intents, blobs: world.blobs,
      refs: world.refs, claims: world.claims }, Date.now() + 20 * 60_000);
    expect((await world.intents.get(recorded[0]!))?.state).toBe('failed');
    expect((await world.intents.get(recorded[0]!))?.payload.cleanupState).toBe('failed-cleaned');
  });

  it('withdraws on the claim transaction and never holds the lock across blob I/O (E3)', async () => {
    const { world, releaseId, failingEdits } = await twoFileEditSetup();
    const events: string[] = [];
    const claims = world.claims;
    const withDigestLock = claims.withDigestLock.bind(claims);
    let locked = false;
    claims.withDigestLock = async (digest, action) => withDigestLock(digest, async (access) => {
      locked = true;
      events.push('lock');
      try { return await action(access); } finally { locked = false; events.push('unlock'); }
    });
    const { unpin, count, isPinned } = world.refs;
    world.refs.unpin = async (digest, reason) => {
      if (locked) events.push('pool-refs-under-lock');
      return unpin(digest, reason);
    };
    world.refs.count = async (digest) => {
      if (locked) events.push('pool-refs-under-lock');
      return count(digest);
    };
    world.refs.isPinned = async (digest) => {
      if (locked) events.push('pool-refs-under-lock');
      return isPinned(digest);
    };
    const listKeys = world.blobs.listKeys.bind(world.blobs);
    world.blobs.listKeys = async (prefix) => {
      if (locked) events.push('blob-io-under-lock');
      return listKeys(prefix);
    };
    const deleteBlob = world.blobs.deleteBlob.bind(world.blobs);
    world.blobs.deleteBlob = async (key, client) => {
      if (locked) events.push('blob-io-under-lock');
      return deleteBlob(key, client);
    };
    await expect(world.app.preparePublicationContent(content(artifactId, {
      expectedCurrentReleaseId: releaseId, edits: failingEdits }), world.invocation()))
      .rejects.toThrow(/edit_mismatch/);
    // The lock's transaction serves every reference read and the unpin; the
    // listing and DELETE follow the committed claim, before its acknowledgement.
    expect(events).not.toContain('pool-refs-under-lock');
    expect(events).not.toContain('blob-io-under-lock');
    expect(events).toEqual(['lock', 'unlock', 'lock', 'unlock']);
    expect(await claims.isClaimed(`sha256:${'00'.repeat(32)}`)).toBe(false);
    expect((await claims.listClaims()).every((claim) => claim.state === 'done')).toBe(true);
  });

  it('hands the edit preparation pins and intents to the publication instead of releasing them (E2)', async () => {
    const { world, releaseId, recorded, edits } = await twoFileEditSetup();
    const resolved = await world.app.preparePublicationContent(content(artifactId, {
      expectedCurrentReleaseId: releaseId, edits }), world.invocation());
    const staged = resolved.files.find((file) => file.path === 'a.html')!;
    const digest = (staged.staged as { sha256: string }).sha256;
    // The resolver may not answer a blob the publication has not pinned yet:
    // every staged edit is still pinned and every intent is still pending.
    expect(await world.refs.isPinned(digest)).toBe(true);
    expect((await world.intents.get(recorded[0]!))?.state).toBe('pending');
    // The pin travels with its exact owner and intent: only the release that
    // follows `publishFinalized` may drop it.
    expect(resolved.uploadPins).toEqual(expect.arrayContaining([
      expect.objectContaining({ digest, uploadId: recorded[0], intentId: recorded[0],
        pinReason: expect.stringMatching(/^preparation:/) })]));
    const trace: string[] = [];
    const unpin = world.refs.unpin.bind(world.refs);
    world.refs.unpin = async (digest, reason) => {
      trace.push(`unpin:${digest}`); return unpin(digest, reason);
    };
    const complete = world.intents.complete.bind(world.intents);
    world.intents.complete = async (id) => { trace.push(`complete:${id}`); return complete(id); };
    await releasePublicationPins(resolved.uploadPins, { refs: world.refs, intents: world.intents });
    // Unpin strictly before complete: a crash between the two can never leave a
    // done intent owning a live pin.
    expect(trace[0]).toBe(`unpin:${digest}`);
    expect(trace.map((entry) => entry.split(':')[0]))
      .toEqual(['unpin', 'complete', 'unpin', 'complete']);
    expect(trace.filter((entry) => entry.startsWith('complete:')).map((entry) => entry.slice(9)))
      .toEqual(recorded);
    expect(await world.refs.isPinned(digest)).toBe(false);
    expect((await world.intents.get(recorded[0]!))?.state).toBe('done');
  });

  it('keeps a preparation pin and its pending intent when the release cannot unpin (E2)', async () => {
    const { world, releaseId, recorded, edits } = await twoFileEditSetup();
    const unpin = world.refs.unpin.bind(world.refs);
    world.refs.unpin = async (digest, reason) => {
      if (reason.startsWith('preparation:')) throw new Error('unpin unavailable');
      return unpin(digest, reason);
    };
    const resolved = await world.app.preparePublicationContent(content(artifactId, {
      expectedCurrentReleaseId: releaseId, edits }), world.invocation());
    // A failed release leaves the pair intact, so preparation cleanup can still
    // find the pin and collect the blob: never a done intent over a live pin.
    await expect(releasePublicationPins(resolved.uploadPins, { refs: world.refs, intents: world.intents }))
      .rejects.toThrow(/unpin unavailable/);
    const intent = await world.intents.get(recorded[0]!);
    expect(intent?.state).toBe('pending');
    expect(await world.refs.isPinned(resolved.uploadPins[0]!.digest)).toBe(true);
    expect((await world.intents.listPreparationIntents({ artifactId })).map((i) => i.intentId))
      .toContain(recorded[0]);
  });

  it('completes the intent after the unpin so a crash cannot strand a done intent (E2)', async () => {
    const { world, releaseId, recorded, edits } = await twoFileEditSetup();
    const trace: string[] = [];
    const unpin = world.refs.unpin.bind(world.refs);
    world.refs.unpin = async (digest, reason) => {
      trace.push('unpin'); return unpin(digest, reason);
    };
    world.intents.complete = async () => {
      trace.push('complete');
      throw new Error('simulated crash after the unpin');
    };
    const resolved = await world.app.preparePublicationContent(content(artifactId, {
      expectedCurrentReleaseId: releaseId, edits }), world.invocation());
    await expect(releasePublicationPins(resolved.uploadPins, { refs: world.refs, intents: world.intents }))
      .rejects.toThrow(/simulated crash/);
    expect(trace).toEqual(['unpin', 'complete']);
    // The process dies between the unpin and the complete: no done intent is
    // left behind, and the blob is releasable rather than stranded.
    expect((await world.intents.get(recorded[0]!))?.state).toBe('pending');
    expect(await world.refs.isPinned(resolved.uploadPins[0]!.digest)).toBe(false);
  });
});
