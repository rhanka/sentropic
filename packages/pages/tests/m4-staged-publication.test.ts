import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { canonicalManifest, manifestDigest, parseManifest } from '@sentropic/artifacts/codecs';
import type { GuardedPublishInput } from '@sentropic/artifacts/server/publication';
import { publishStagedPublication } from '../server/v1/artifacts.ts';
import type { StagedPublisherPorts, StagedPublishInput } from '../server/v1/artifacts.ts';

// M7 — the production staged publication, not a double of it. `publishStaged`
// used to be reachable only through a database and an S3 bucket, so the seam
// suites published through a stand-in host and the composition that actually
// runs in production (content resolution, M4 command identity, the guarded
// publication request, the upload pins it consumes and the receipt it returns)
// was never executed. These ports are the ones that host wires; the double for
// the commit service replays an identity the way the guarded service does.

const scope = 'pages-preprod';
const owner = 'owner-1';
const artifactId = '11111111-1111-4111-8111-111111111111';
const sha = (bytes: Uint8Array) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;

type StoredReceipt = { scopeId: string; internalKey: string; commandHash: string;
  codecVersion: string; createdAt: string; receipt: unknown };

function world() {
  const publications: GuardedPublishInput[] = [];
  const receipts = new Map<string, StoredReceipt>();
  const unpinned: string[] = [];
  const ids = new Map<string, { releaseId: string; manifest: string }>();
  const ports: StagedPublisherPorts = {
    app: { preparePublicationContent: async (input) => ({
      files: input.staged.length > 0
        ? input.staged.map(({ path, mimeType, staged }) => ({ path, mimeType, staged }))
        : [{ path: 'pixel.png', mimeType: 'image/png', bytes: Uint8Array.from([1, 2, 3]) }],
      origins: Object.fromEntries(input.assets.map((asset) => [asset.path as string, 'cas'])),
      uploadPins: input.staged.length > 0 ? [] : [{ digest: sha(Uint8Array.from([1, 2, 3])), uploadId: 'u-1' }],
    }) },
    store: { getArtifactAcl: async (id) => id === artifactId
      ? { ownerId: owner, storageScopeId: scope } : { ownerId: 'other', storageScopeId: scope } },
    refs: { unpin: async (digest, pinOwner) => { unpinned.push(`${digest}@${pinOwner}`); } },
    directory: { describePrincipal: async () => ({ userRef: 'user-ref-1' }) },
    filePublication: { publishFinalized: async (input) => {
      publications.push(input);
      const key = `${input.identity.internalKey}/${input.identity.commandHash}`;
      const replayed = receipts.get(key);
      const committed = (stored: StoredReceipt, wasReplayed: boolean) => ({ ok: true as const,
        result: stored, invocationId: input.invocationId ?? 'inv-1', commitState: 'committed' as const,
        replayed: wasReplayed });
      if (replayed) return committed(replayed, true);
      let releaseId = ids.get(key)?.releaseId;
      let manifest = ids.get(key)?.manifest;
      if (releaseId === undefined || manifest === undefined) {
        releaseId = `release-${ids.size + 1}`;
        const body = { schemaVersion: 'artifacts/v1' as const, artifactId,
          ownerId: owner, files: input.files.map((file) => ({ path: file.path,
            mimeType: file.mimeType, size: 4, digest: sha(Uint8Array.from([9])) })) };
        manifest = canonicalManifest({ ...body, digest: manifestDigest(body) });
        ids.set(key, { releaseId, manifest });
      }
      const stored = { scopeId: scope, internalKey: input.identity.internalKey,
        commandHash: input.identity.commandHash, codecVersion: input.identity.codecVersion,
        createdAt: '2026-12-12T00:00:00Z', receipt: { releaseId, manifest,
          ...(input.metadata === undefined ? {} : { metadata: input.metadata }) } };
      receipts.set(key, stored);
      return committed(stored, false);
    } },
    urls: (id, releaseId) => ({ stableUrl: `https://${id}.pages.test/`,
      versionUrl: `https://${releaseId}.pages.test/` }),
    storageScopeId: scope, policyRevision: 'pages-artifacts.v2',
  };
  return { ports, publications, unpinned };
}

const ctx = { invocationId: 'inv-1', actorId: owner, storageScopeId: scope,
  authorizeCommit: async () => ({ allowed: false, reason: 'denied', publicCode: 'access_denied',
    status: 403, retriable: false }) } as Parameters<typeof publishStagedPublication>[2];

const staged = (path: string, bytes: Uint8Array) => ({ path, mime: 'text/html',
  size: bytes.byteLength, staged: { key: `preprod/staging/${artifactId}/${path}`, versionId: 'v-1',
    sha256: sha(bytes), byteLength: bytes.byteLength } });

const submission = (overrides: Partial<StagedPublishInput> = {}): StagedPublishInput => ({
  tool: 'artifacts_publish', artifactId, idempotencyKey: 'key-1',
  expectedCurrentReleaseId: null, metadata: { title: 'Page' },
  files: [staged('index.html', new TextEncoder().encode('<p>a</p>'))], ...overrides });

test('publishes the resolved content through the guarded commit service', async () => {
  const f = world();
  const outcome = await publishStagedPublication(f.ports, submission(), ctx);
  assert.equal(outcome.ok, true);
  assert.equal(f.publications.length, 1);
  const request = f.publications[0]!;
  assert.equal(request.identity.codecVersion, 'artifacts-command/v1');
  assert.equal(request.policyRevision, 'pages-artifacts.v2');
  assert.equal(request.ownerId, owner);
  assert.equal(request.actorId, owner);
  assert.equal(request.expectedCurrentReleaseId, null);
  assert.deepEqual(request.metadata, { title: 'Page' });
  assert.deepEqual(request.files, [{ path: 'index.html', mimeType: 'text/html',
    staged: staged('index.html', new TextEncoder().encode('<p>a</p>')).staged }],
    'a staged reference must reach the commit service as the reference it is');
  assert.equal('bytes' in request.files[0]!, false, 'the staged content must not be re-inlined');
  assert.equal(outcome.ok && (outcome.result as { status: number }).status, 201);
  const body = (outcome as { result: { body: Record<string, unknown> } }).result.body;
  assert.equal(body.releaseId, 'release-1');
  assert.equal(body.stableUrl, `https://${artifactId}.pages.test/`);
  assert.equal(body.versionUrl, 'https://release-1.pages.test/');
  assert.equal(body.title, 'Page');
  assert.equal(parseManifest(body.manifest as string).ownerId, 'user-ref-1',
    'the receipt manifest is projected to the caller userRef');
  assert.deepEqual(f.unpinned, [], 'a staged publication consumes no upload pin');
});

test('one submission is one command: a replay publishes once and unpins once', async () => {
  const f = world();
  const assetRun = submission({ files: [], assets: [{ path: 'pixel.png', digest: sha(Uint8Array.from([1, 2, 3])),
    size: 3, mimeType: 'image/png' }] });
  const first = await publishStagedPublication(f.ports, assetRun, ctx);
  const second = await publishStagedPublication(f.ports, assetRun, ctx);
  assert.equal(first.ok && second.ok, true);
  assert.equal(f.publications.length, 2, 'both submissions reach the commit service');
  assert.equal(f.publications[0]!.identity.internalKey, f.publications[1]!.identity.internalKey);
  assert.equal(f.publications[0]!.identity.commandHash, f.publications[1]!.identity.commandHash,
    'the same submission must hash to the same command');
  assert.deepEqual((second as { result: { body: { releaseId: string } } }).result.body.releaseId,
    (first as { result: { body: { releaseId: string } } }).result.body.releaseId,
    'a replay in M4 returns the release it already published');
  assert.deepEqual(f.unpinned, [`${sha(Uint8Array.from([1, 2, 3]))}@upload:u-1`,
    `${sha(Uint8Array.from([1, 2, 3]))}@upload:u-1`], 'the consumed pin leaves with its release');
});

test('a change to the published content is a different command', async () => {
  const f = world();
  await publishStagedPublication(f.ports, submission(), ctx);
  await publishStagedPublication(f.ports, { ...submission(),
    files: [staged('index.html', new TextEncoder().encode('<p>b</p>'))] }, ctx);
  const [first, second] = f.publications;
  assert.equal(first!.identity.internalKey, second!.identity.internalKey);
  assert.notEqual(first!.identity.commandHash, second!.identity.commandHash,
    'different content is a different command');
});

test('refuses a publication the caller does not own, before resolving content', async () => {
  const f = world();
  await assert.rejects(() => publishStagedPublication(f.ports, submission(), { ...ctx, actorId: 'other' }),
    (error: { status?: number }) => error.status === 403);
  assert.equal(f.publications.length, 0);
  assert.deepEqual(f.unpinned, []);
});
