/**
 * M4 wiring — staged publication files (design r2 §4.4): a file whose bytes
 * already sit verified in private staging is published from its staged
 * reference. The publication service copies the exact staged version to the
 * content-addressed destination and verifies it there; it never takes the
 * bytes again. Exactly one of `bytes` / `staged` may be present, and a staged
 * file without a versioned store fails closed.
 */
import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import {
  createGuardedPublicationService, createMemoryBlobStore, createMemoryStateStore,
  createPublicationService, type GuardedPublicationDeps,
} from '../src/server/publication.js';
import { validatePublicationFiles } from '../src/server/publication-limits.js';
import { createMemoryIntentStore } from '../src/server/object-intents.js';
import { createMemoryRefcountStore } from '../src/server/gc.js';
import { createArtifactCommand, createRadarKeyDerivation } from '../src/server/command-identity.js';
import { compileArtifactsProfile, RADAR_ARTIFACTS_PROFILE } from '../src/profile/index.js';
import type { BlobVersionStore, VerifiedBlobRef } from '../src/content/versioned-ref.js';
import { parseManifest } from '../src/codecs.js';

const bytes = new TextEncoder().encode('<p>staged</p>');
const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
const hex = digest.slice('sha256:'.length);
const staged = { key: 'pages-staging/scope-1/attempt-1/0', versionId: 'v-src-1', sha256: digest, byteLength: bytes.byteLength };
const artifactId = '11111111-1111-4111-8111-111111111111';

function fakeVersions() {
  const copies: Array<{ key: string; source: VerifiedBlobRef }> = [];
  const store: BlobVersionStore = {
    versioning: true,
    async openVersionStream() { return (async function* () { yield bytes; })(); },
    async putVerifiedBlob() { throw new Error('staged publish must not put bytes'); },
    async putVerifiedStagedBlob(key, source) {
      copies.push({ key, source });
      return { key, versionId: 'v-dest-1', sha256: source.sha256, byteLength: source.byteLength };
    },
  };
  return { store, copies };
}

const references = {
  async create() { return true; },
  async ensureCutover() { return new Date().toISOString(); },
};

describe('staged publication files', () => {
  it('publishes a staged file by copying its exact version to the CAS key', async () => {
    const versions = fakeVersions();
    const blobs = createMemoryBlobStore();
    const service = createPublicationService({ state: createMemoryStateStore(), blobs,
      intents: createMemoryIntentStore(), versions: versions.store, references });
    const result = await service.publish({ ownerId: 'owner-1', storageScopeId: 'scope-1', artifactId,
      profile: {}, files: [{ path: 'index.html', mimeType: 'text/html', staged }] });
    expect(versions.copies).toEqual([{ key: `artifacts/scope-1/blobs/sha256/${hex}`, source: staged }]);
    expect(await blobs.getBlob(`artifacts/scope-1/blobs/sha256/${hex}`)).toBeUndefined();
    const manifest = parseManifest(result.manifest);
    expect(manifest.files).toEqual([{ path: 'index.html', digest, size: bytes.byteLength, mimeType: 'text/html' }]);
  });

  it('finalizes a staged file through the guarded service and its references', async () => {
    const versions = fakeVersions();
    const refs = createMemoryRefcountStore();
    const writes: string[] = [];
    const deps: GuardedPublicationDeps = {
      coordinator: { finalizePrepared: async (request) => {
        for (const lock of request.locks?.['artifact-lifecycle'] ?? []) await lock({ query: async () => ({ rows: [], rowCount: 0 }) });
        await request.provisional!({ query: async () => ({ rows: [], rowCount: 0 }) });
        return { ok: true, commitState: 'committed', replayed: false,
          result: { receipt: { releaseId: 'rel-1' } } } as never;
      }, replayPrepared: async () => undefined },
      refs, blobs: createMemoryBlobStore(), intents: createMemoryIntentStore(),
      createUnitWriter: () => ({
        lockCurrent: async () => ({ currentReleaseId: null, currentDigest: null }),
        updateMetadata: async (_id, metadata) => metadata,
        readAuthorization: async () => ({ state: 'active', acl: { ownerId: 'owner-1', grants: [], isPublic: false, withdrawn: false } }),
        putSource: async () => {}, putRelease: async () => { writes.push('release'); },
        registerBlob: async (_scope, blobDigest) => { writes.push(`blob:${blobDigest}`); },
        promoteCurrentLatestWins: async () => {}, completeIntent: async () => {},
        addReleaseRef: (blobDigest, holder) => refs.addRef(blobDigest, holder),
      }),
      versions: versions.store, references,
    };
    const identity = createArtifactCommand(compileArtifactsProfile(RADAR_ARTIFACTS_PROFILE), 'artifacts_publish',
      { artifactId, idempotencyKey: 'key-1', files: [{ path: 'index.html', mimeType: 'text/html', bytes: [...bytes] }] },
      { ownerId: 'owner-1', actorId: 'owner-1', storageScopeId: 'scope-1', artifactId },
      createRadarKeyDerivation({ storageScopeId: 'scope-1', actorIds: ['owner-1'] })).identity;
    const outcome = await createGuardedPublicationService(deps).publishFinalized({
      ownerId: 'owner-1', actorId: 'owner-1', storageScopeId: 'scope-1', artifactId, profile: {},
      files: [{ path: 'index.html', mimeType: 'text/html', staged }],
      policyRevision: 'rev-1', identity });
    expect(outcome.ok).toBe(true);
    expect(versions.copies).toHaveLength(1);
    expect(writes).toContain(`blob:${digest}`);
  });

  it('rejects ambiguous or missing content and oversize staged files', () => {
    const limits = { maxFiles: 120, maxFileBytes: 4 * 1024 * 1024, maxTotalBytes: 16 * 1024 * 1024 };
    expect(() => validatePublicationFiles([{ path: 'a.html', mimeType: 'text/html', bytes, staged }], limits))
      .toThrowError(/exactly one/);
    expect(() => validatePublicationFiles([{ path: 'a.html', mimeType: 'text/html' }], limits))
      .toThrowError(/exactly one/);
    expect(() => validatePublicationFiles([{ path: 'a.html', mimeType: 'text/html',
      staged: { ...staged, byteLength: limits.maxFileBytes + 1 } }], limits))
      .toThrowError(/byte budget/);
  });

  it('fails closed for a staged file without a versioned store', async () => {
    const service = createPublicationService({ state: createMemoryStateStore(),
      blobs: createMemoryBlobStore(), intents: createMemoryIntentStore() });
    await expect(service.publish({ ownerId: 'owner-1', storageScopeId: 'scope-1', artifactId,
      profile: {}, files: [{ path: 'index.html', mimeType: 'text/html', staged }] }))
      .rejects.toThrowError(/versioned/);
  });
});
