/**
 * M3 fix1 (review finding 4) — the guarded pinned publication path production
 * uses via `http.ts` (`publishFinalized`): cutover before pinned blobs, the
 * sidecar stored before `finalizePrepared` commits, denial leaves nothing.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  createGuardedPublicationService, createMemoryBlobStore,
  type GuardedPublicationDeps, type PublicationUnitWriter, type ReleaseRecord, type ReleaseReferencesStore,
} from '../src/server/publication.js';
import { createMemoryIntentStore } from '../src/server/object-intents.js';
import { createMemoryRefcountStore } from '../src/server/gc.js';
import type {
  ArtifactCommitContext, ArtifactCommitTransaction, FinalizeRequest, FinalizeResult,
} from '../src/server/commit/types.js';
import type { ArtifactState } from '../src/server/lifecycle.js';
import { createArtifactCommand, createRadarKeyDerivation } from '../src/server/command-identity.js';
import { compileArtifactsProfile, RADAR_ARTIFACTS_PROFILE } from '../src/profile/index.js';
import type { BlobVersionStore, VersionedReferenceDocument } from '../src/content/versioned-ref.js';

const SCOPE = 'scope-1';
const ARTIFACT = '11111111-1111-4111-8111-111111111111';
const OWNER = 'owner-1';
const FILES = [
  { path: 'index.html', mimeType: 'text/html', bytes: new TextEncoder().encode('<p>guarded</p>') },
  { path: 'app.js', mimeType: 'text/javascript', bytes: new TextEncoder().encode('pinned') },
];
const shaOf = (bytes: Uint8Array) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
const keyOf = (bytes: Uint8Array) => `artifacts/${SCOPE}/blobs/sha256/${shaOf(bytes).slice(7)}`;

/**
 * Guarded fixture whose fake coordinator runs the request the way the real
 * one does (locks, precondition, provisional writes, guard, intent
 * completion) against transactional staging: provisional effects become
 * visible only on an allowed guard, and are discarded on denial.
 */
function guardedFixture(options: { lifecycle?: ArtifactState; cutover?: string } = {}) {
  const order: string[] = [];
  const committed = new Map<string, ReleaseRecord>();
  const sidecars = new Map<string, VersionedReferenceDocument>();
  const createdSidecars: string[] = [];
  const deletedSidecars: string[] = [];
  const sidecarsAtFinalize: string[] = [];
  const written: string[] = [];
  let current: string | undefined;
  let stagedReleases = new Map<string, ReleaseRecord>();
  let stagedCurrent: string | undefined;
  const refs = createMemoryRefcountStore();
  const versions: BlobVersionStore = {
    versioning: true,
    async putVerifiedBlob(key, bytes) {
      written.push(key);
      order.push(`put:${key}`);
      return { key, versionId: `v-${written.length}`, sha256: shaOf(bytes), byteLength: bytes.byteLength };
    },
    async *openVersionStream() { throw new Error('write-only double'); },
  };
  const references: ReleaseReferencesStore & { deletedSidecars: string[] } = {
    deletedSidecars,
    async create(document) { order.push('references'); createdSidecars.push(document.releaseId);
      sidecars.set(document.releaseId, document); return true; },
    async delete(releaseId) { order.push('delete-references'); deletedSidecars.push(releaseId);
      sidecars.delete(releaseId); },
    async ensureCutover(cutoverAt) { order.push('cutover'); return options.cutover ?? cutoverAt; },
  };
  const finalizePrepared = async (request: FinalizeRequest): Promise<FinalizeResult> => {
    order.push('finalize');
    sidecarsAtFinalize.push(...sidecars.keys());
    const client = { query: async () => ({ rows: [], rowCount: 0 }) };
    for (const lock of request.locks?.['artifact-lifecycle'] ?? []) await lock(client);
    request.assertPrecondition?.();
    await request.provisional?.(client);
    const context: ArtifactCommitContext = {
      invocationId: request.invocationId, actorId: request.actorId, storageScopeId: request.scopeId,
      authorizeCommit: request.guard, operation: request.operation, artifactId: request.artifactId ?? '',
      bindingId: request.bindingName ?? '', policyRevision: request.policyRevision, purpose: 'finalize',
      commandIdentity: { internalKey: request.internalKey, commandHash: request.commandHash,
        codecVersion: request.codecVersion },
    };
    const transaction = {
      transactionId: 'tx-1', invocationId: request.invocationId, policyRevision: request.policyRevision,
      participant: {
        readRevision: async () => request.policyRevision,
        checkApproval: async () => ({ approved: true }),
        mintFence: (revision: string, invocationId: string) =>
          ({ fenceId: 'fence-1', transactionId: 'tx-1', invocationId, policyRevision: revision }),
      },
    } as unknown as ArtifactCommitTransaction;
    const decision = await request.guard(context, transaction);
    if (!decision.allowed) {
      stagedReleases = new Map();
      stagedCurrent = undefined;
      return { ok: false, failure: { commitState: 'not_committed' } } as FinalizeResult;
    }
    await request.finishIntents?.(client);
    for (const [id, release] of stagedReleases) committed.set(id, release);
    stagedReleases = new Map();
    if (stagedCurrent !== undefined) current = stagedCurrent;
    stagedCurrent = undefined;
    return { ok: true, result: { receipt: request.receiptData }, invocationId: request.invocationId,
      commitState: 'committed', replayed: false } as unknown as FinalizeResult;
  };
  const createUnitWriter: GuardedPublicationDeps['createUnitWriter'] = () => ({
    lockCurrent: async () => ({ currentReleaseId: current ?? null, currentDigest: null }),
    updateMetadata: async (_id, metadata) => metadata,
    readAuthorization: async () => ({ state: options.lifecycle ?? 'active',
      acl: { ownerId: OWNER, grants: [], isPublic: false, withdrawn: false } }),
    putSource: async () => {},
    putRelease: async (release) => { stagedReleases.set(release.releaseId, release); },
    registerBlob: async () => {},
    promoteCurrentLatestWins: async (_id, releaseId) => { stagedCurrent = releaseId; },
    completeIntent: async () => {},
    addReleaseRef: (digest, holder) => refs.addRef(digest, holder),
  } satisfies PublicationUnitWriter);
  const deps: GuardedPublicationDeps = {
    coordinator: { finalizePrepared, replayPrepared: finalizePrepared } as GuardedPublicationDeps['coordinator'],
    refs, blobs: createMemoryBlobStore(), intents: createMemoryIntentStore(), createUnitWriter,
    versions, references,
  };
  const base = { ownerId: OWNER, actorId: OWNER, storageScopeId: SCOPE, artifactId: ARTIFACT,
    profile: {}, files: FILES, policyRevision: 'rev-1', callerKey: 'key-1' };
  const identity = createArtifactCommand(compileArtifactsProfile(RADAR_ARTIFACTS_PROFILE),
    'artifacts_publish', { artifactId: ARTIFACT, idempotencyKey: 'key-1',
      files: FILES.map((file) => ({ ...file, bytes: [...file.bytes] })) }, base,
    createRadarKeyDerivation({ storageScopeId: SCOPE, actorIds: [OWNER] })).identity;
  return {
    service: createGuardedPublicationService(deps), deps, refs, order, committed, sidecars,
    createdSidecars, deletedSidecars, sidecarsAtFinalize, written,
    get current() { return current; },
    input: { ...base, identity },
  };
}

describe('guarded pinned publication (publishFinalized)', () => {
  it('refuses a factory configured with only half of the pinned stores', () => {
    const f = guardedFixture();
    const { references: _references, ...withoutReferences } = f.deps;
    const { versions: _versions, ...withoutVersions } = f.deps;
    expect(() => createGuardedPublicationService({ ...withoutReferences, versions: f.deps.versions }))
      .toThrow(/references/);
    expect(() => createGuardedPublicationService({ ...withoutVersions, references: f.deps.references }))
      .toThrow(/versioned/);
  });

  it('records the cutover before the pinned blobs and stores the sidecar before finalizing', async () => {
    const f = guardedFixture();
    expect((await f.service.publishFinalized(f.input)).ok).toBe(true);
    const releaseId = f.current!;
    expect(releaseId).toBeDefined();
    expect(f.order[0]).toBe('cutover');
    expect(f.written).toEqual(expect.arrayContaining([keyOf(FILES[0].bytes), keyOf(FILES[1].bytes)]));
    expect(f.written).toHaveLength(2);
    const lastPut = f.order.reduce((at, step, index) => (step.startsWith('put:') ? index : at), -1);
    expect(f.order.indexOf('references')).toBeGreaterThan(lastPut);
    expect(f.order.indexOf('finalize')).toBeGreaterThan(f.order.indexOf('references'));
    expect(f.sidecarsAtFinalize).toEqual([releaseId]);
    expect(JSON.parse(f.committed.get(releaseId)!.manifest).publicationMode).toBe('pinned');
    const document = f.sidecars.get(releaseId)!;
    expect(document.refs['index.html']).toMatchObject({ sha256: shaOf(FILES[0].bytes),
      byteLength: FILES[0].bytes.byteLength });
    expect(document.refs['app.js']).toMatchObject({ sha256: shaOf(FILES[1].bytes),
      byteLength: FILES[1].bytes.byteLength });
    expect(new Set([document.refs['index.html'].versionId, document.refs['app.js'].versionId]).size).toBe(2);
    expect(await f.refs.count(shaOf(FILES[0].bytes))).toBe(1);
  });

  it('clamps the release instant to the authoritative cutover', async () => {
    const f = guardedFixture({ cutover: '2027-06-01T00:00:00.000Z' });
    expect((await f.service.publishFinalized(f.input)).ok).toBe(true);
    expect(f.committed.get(f.current!)?.createdAt).toBe('2027-06-01T00:00:00.000Z');
  });

  it('leaves no visible release and compensates the sidecar on guard denial', async () => {
    const f = guardedFixture({ lifecycle: 'withdrawn' });
    const outcome = await f.service.publishFinalized(f.input);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.failure.commitState).toBe('not_committed');
    expect(f.current).toBeUndefined();
    expect(f.committed.size).toBe(0);
    expect(await f.refs.count(shaOf(FILES[0].bytes))).toBe(0);
    // Finding 5: the sidecar written before authorization is compensated when
    // the outcome provably never committed.
    expect(f.createdSidecars).toHaveLength(1);
    expect(f.deletedSidecars).toEqual(f.createdSidecars);
    expect(f.sidecars.size).toBe(0);
  });
});
