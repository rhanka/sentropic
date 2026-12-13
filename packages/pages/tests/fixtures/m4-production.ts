import { createHash, randomUUID } from 'node:crypto';
import { canonicalManifest } from '@sentropic/artifacts/codecs';
import { createHttpArtifactApp } from '@sentropic/artifacts/http';
import { compileArtifactsProfile, createRadarKeyDerivation, RADAR_ARTIFACTS_PROFILE } from '@sentropic/artifacts/mcp-core';
import { createMemoryAclStore } from '@sentropic/artifacts/server/access';
import { createArtifactCommitCoordinator } from '@sentropic/artifacts/server/commit-contract';
import type { CommitExecutor, FinalizeTxClient } from '@sentropic/artifacts/server/commit-contract';
import type { BlobVersionStore } from '@sentropic/artifacts/content/versioned-ref';
import { createClaimGuardedRefs, createMemoryDeletionClaimStore, createMemoryRefcountStore } from '@sentropic/artifacts/server/gc';
import { createMemoryIntentStore } from '@sentropic/artifacts/server/object-intents';
import { createGuardedPublicationService, createMemoryBlobStore } from '@sentropic/artifacts/server/publication';
import type { ReleaseRecord } from '@sentropic/artifacts/server/publication';
import { publishStagedPublication } from '../../server/v1/artifacts.ts';
import type { StagedPublisherPorts, StagedPublishInput } from '../../server/v1/artifacts.ts';

// The commit contract exposes the executor and the transaction client; the
// connection and the stored receipt are derived from them so the fixture types
// against the shipped contract without asking the package for a wider barrel.
type FinalizeConnection = Awaited<ReturnType<CommitExecutor['beginFinalization']>>;
type StoredCommitReceipt = NonNullable<Awaited<ReturnType<FinalizeConnection['readReceipt']>>>;

// M7 (round-3 review) — the published composition used to be exercised only
// against doubles of both the content resolver and the guarded commit service,
// so the production decisions were the ones the tests never ran. This fixture
// wires the production resolver (`createHttpArtifactApp`), the production
// commit coordinator and the production guarded publication service to
// in-memory stores. Only ports a host supplies are doubled — the SQL executor,
// the blob, version, ACL, intent and refcount stores, the unit writer and the
// commit authorization — never the resolver, the replay lookup or the guarded
// commit under test.

export const productionScope = 'pages-preprod';
export const productionOwner = 'owner-1';
export const productionArtifactId = '11111111-1111-4111-8111-111111111111';
export const productionPolicyRevision = 'pages-artifacts.v2';
const encoder = new TextEncoder();
export const shaOf = (bytes: Uint8Array) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
export const blobKeyOf = (digest: string) => `artifacts/${productionScope}/blobs/sha256/${digest.slice(7)}`;

export function createProductionComposition() {
  const scope = productionScope;
  const owner = productionOwner;
  const artifactId = productionArtifactId;
  const policyRevision = productionPolicyRevision;
  const receipts = new Map<string, StoredCommitReceipt>();
  const pending = new Map<FinalizeTxClient, (() => Promise<void>)[]>();
  const releases = new Map<string, ReleaseRecord>();
  const current = new Map<string, string>();
  const reads: string[] = [];
  const unpinned: string[] = [];
  const versioned = new Map<string, Uint8Array>();
  let sourceRetired = false;
  const executor: CommitExecutor = {
    async ensureCoordinationRow() {},
    async beginFinalization() {
      const writes: (() => Promise<void>)[] = [];
      const connection: FinalizeConnection = {
        query: async () => ({ rows: [], rowCount: 0 }),
        async beginReadCommitted() {},
        async lockOperationKey() {},
        async readReceipt(scopeId, internalKey) { return receipts.get(`${scopeId}/${internalKey}`); },
        async insertReceipt(receipt) {
          writes.push(async () => { receipts.set(`${receipt.scopeId}/${receipt.internalKey}`, receipt); });
        },
        async commit() { for (const write of writes) await write(); },
        async rollback() { writes.length = 0; },
        release() { pending.delete(connection); },
      };
      pending.set(connection, writes);
      return connection;
    },
  };
  const coordinator = createArtifactCommitCoordinator({ executor,
    policy: { createParticipant: (_client, transactionId) => ({
      async readRevision() { return policyRevision; },
      async checkApproval() { return { approved: true }; },
      async reserveQuota() { return { reserved: true }; },
      mintFence: (revision: string, invocationId: string) =>
        ({ fenceId: randomUUID(), transactionId, invocationId, policyRevision: revision }),
    }) } });
  const blobs = createMemoryBlobStore();
  const read = blobs.getBlob.bind(blobs);
  blobs.getBlob = async (key: string) => { reads.push(key); return read(key); };
  // N5 — the edited base arrives by its bounded range read; count it too.
  const readRange = blobs.getBlobRange?.bind(blobs);
  if (readRange !== undefined) {
    blobs.getBlobRange = async (key: string, start: number, endInclusive: number) => {
      reads.push(key);
      return readRange(key, start, endInclusive);
    };
  }
  const versions: BlobVersionStore = {
    versioning: true,
    openVersionStream() { throw new Error('the versioned read path is not used here'); },
    async putVerifiedBlob(key, bytes) {
      if (blobKeyOf(shaOf(bytes)) !== key) throw new Error(`digest does not name key: ${key}`);
      await blobs.putBlob(key, bytes);
      versioned.set(key, bytes);
      return { key, versionId: `v-${versioned.size}`, sha256: shaOf(bytes), byteLength: bytes.byteLength };
    },
    // N8 — the staged copy really copies: it reads the exact source version's
    // bytes (the raw store read — a server-side copy, not a resolver read),
    // verifies digest and length against the staged reference, publishes
    // them at the destination and only then answers. A source whose bytes
    // do not verify is refused instead of echoed back as published.
    async putVerifiedStagedBlob(key, source) {
      if (blobKeyOf(source.sha256) !== key) {
        throw new Error(`staged digest ${source.sha256} does not name destination key ${key}`);
      }
      const bytes = await read(source.key);
      if (bytes === undefined || shaOf(bytes) !== source.sha256 ||
        bytes.byteLength !== source.byteLength) {
        throw new Error(`staged copy source does not verify: ${source.key}`);
      }
      await blobs.putBlob(key, new Uint8Array(bytes));
      versioned.set(key, new Uint8Array(bytes));
      return { key, versionId: `v-copy-${versioned.size}`, sha256: source.sha256,
        byteLength: source.byteLength };
    },
  };
  const references = { async create() { return true; },
    async ensureCutover(at: string) { return at; } };
  const acls = createMemoryAclStore();
  const intents = createMemoryIntentStore();
  // E3 — the claim store holds the same reference store, so a digest re-check
  // and unpin run on the transaction that already holds the lock.
  const refcounts = createMemoryRefcountStore();
  const claims = createMemoryDeletionClaimStore(refcounts);
  const refs = createClaimGuardedRefs(refcounts, claims);
  const lifecycle = {
    async stateOf() { return 'active' as const; },
    canRead() { return true; },
    async getReleaseState() { return sourceRetired ? 'purged' as const : 'ready' as const; },
  };
  const unitWriter = (client: FinalizeTxClient) => ({
    async lockCurrent(target: string) {
      const releaseId = current.get(target);
      return { currentReleaseId: releaseId ?? null,
        currentDigest: releaseId === undefined ? null : releases.get(releaseId)!.manifestDigest };
    },
    async updateMetadata(_target: string, metadata: Record<string, unknown>) { return metadata; },
    async readAuthorization(target: string) {
      return { state: 'active' as const, acl: await acls.getArtifactAcl(target) };
    },
    async putSource() {},
    async putRelease(release: ReleaseRecord) {
      pending.get(client)!.push(async () => { releases.set(release.releaseId, release); });
    },
    async registerBlob() {},
    async addReleaseRef() {},
    async promoteCurrentLatestWins(target: string, releaseId: string) {
      pending.get(client)!.push(async () => { current.set(target, releaseId); });
    },
    async completeIntent() {},
  });
  const profile = compileArtifactsProfile({
    ...RADAR_ARTIFACTS_PROFILE, profileRevisionId: policyRevision,
    requireExpectedCurrentReleaseId: true, resultEnvelopeVersion: 2,
    selectedCapabilities: ['artifacts_publish'],
    operations: RADAR_ARTIFACTS_PROFILE.operations.map((entry) => entry.operation === 'publish'
      ? { ...entry, limits: { ...entry.limits, publishFilesMax: 120,
        maxDecodedFileBytes: 4 * 1024 * 1024, maxDecodedTotalBytes: 16 * 1024 * 1024,
        releaseFilesMax: 120, releaseFileBytesMax: 4 * 1024 * 1024,
        releaseTotalBytesMax: 16 * 1024 * 1024 } } : entry),
  });
  const app = createHttpArtifactApp({
    profile, coordinator, acls, lifecycle,
    derivation: createRadarKeyDerivation({ storageScopeId: scope, actorIds: [owner] }),
    legacyRecords: { async get() { return undefined; } },
    ensureHost: { async readPolicyRevision() { return policyRevision; }, async lockBinding() {},
      async abandonAttempt() {},
      async resolveBinding() { throw new Error('binding resolution is not used here'); } },
    publication: { blobs, versions, references, intents, refs, claims, createUnitWriter: unitWriter,
      getRelease: async (releaseId: string) => releases.get(releaseId),
      async getCurrent(target: string) {
        const releaseId = current.get(target);
        return releaseId === undefined ? undefined : releases.get(releaseId);
      },
      async listReleases(target: string) {
        return [...releases.values()].filter((release) => release.artifactId === target);
      } },
  });
  const filePublication = createGuardedPublicationService({ coordinator, blobs, versions, references,
    intents, refs, createUnitWriter: unitWriter });
  const ports: StagedPublisherPorts = {
    app, storageScopeId: scope, policyRevision,
    store: { getArtifactAcl: (id) => acls.getArtifactAcl(id) },
    // E2 — the release runs on the real pin/intent stores, so a test observes
    // the handoff (pin owner, then intent completion) as production does.
    refs: { async unpin(digest, pinOwner) {
      unpinned.push(`${digest}@${pinOwner}`);
      await refs.unpin(digest, pinOwner);
    } },
    intents,
    directory: { async describePrincipal() { return { userRef: 'user-ref-1' }; } },
    filePublication,
    urls: (id, releaseId) => ({ stableUrl: `https://${id}.pages.test/`,
      versionUrl: `https://${releaseId}.pages.test/` }),
  };
  // The host's own commit authorization: the fixture answers as an approving
  // policy adapter would, so the guarded service's guard runs for real.
  const ctx = { invocationId: 'inv-1', actorId: owner, storageScopeId: scope,
    authorizeCommit: async (context: { policyRevision: string; invocationId: string },
      transaction: { participant: { mintFence(revision: string, invocationId: string): unknown } }) =>
      ({ allowed: true as const,
        fence: transaction.participant.mintFence(context.policyRevision, context.invocationId) }),
  } as Parameters<typeof publishStagedPublication>[2];
  /** Seeds the pinned base release the edit set of these tests applies to. */
  async function seedBase(): Promise<string> {
    const files = [{ path: 'index.html', mimeType: 'text/html', text: '<p>a</p>' },
      { path: 'style.css', mimeType: 'text/css', text: 'body{}' }];
    const entries = files.map((file) => {
      const bytes = encoder.encode(file.text);
      return { path: file.path, mimeType: file.mimeType, size: bytes.byteLength, digest: shaOf(bytes) };
    });
    for (const [at, entry] of entries.entries()) {
      await blobs.putBlob(blobKeyOf(entry.digest), encoder.encode(files[at]!.text));
    }
    const manifest = canonicalManifest({ schemaVersion: 'artifacts/v1', artifactId, ownerId: owner,
      files: entries });
    releases.set('release-1', { releaseId: 'release-1', artifactId, manifest,
      manifestDigest: createHash('sha256').update(manifest).digest('hex'), state: 'ready',
      createdAt: '2026-12-12T00:00:00Z' });
    current.set(artifactId, 'release-1');
    await acls.putArtifactAcl(artifactId, { ownerId: owner, storageScopeId: scope,
      isPublic: false, withdrawn: false, grants: [] });
    reads.length = 0;
    return 'release-1';
  }
  return { ports, ctx, seedBase, reads, unpinned, receipts, releases, blobs, versions, intents,
    retire: () => { sourceRetired = true; } };
}

/** One edit-set publication over the base release these tests seed. */
export const editSubmission = (base: string, overrides: Partial<StagedPublishInput> = {}):
StagedPublishInput => ({ tool: 'artifacts_publish', artifactId: productionArtifactId,
  idempotencyKey: 'key-1', expectedCurrentReleaseId: base, metadata: { title: 'Page' }, files: [],
  edits: [{ path: 'index.html', oldStr: '<p>a</p>', newStr: '<p>b</p>' }], ...overrides });

export type ProductionComposition = ReturnType<typeof createProductionComposition>;
