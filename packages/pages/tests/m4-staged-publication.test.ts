import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { canonicalManifest, manifestDigest, parseManifest } from '@sentropic/artifacts/codecs';
import type { GuardedPublishInput } from '@sentropic/artifacts/server/publication';
import { publishStagedPublication } from '../server/v1/artifacts.ts';
import type { StagedPublisherPorts, StagedPublishInput } from '../server/v1/artifacts.ts';
import { canonicalSubmissionIdentity, stagedCommandIdentity } from '../server/v1/staged-command.ts';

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
  const byKey = new Map<string, StoredReceipt>();
  const unpinned: string[] = [];
  const completed: string[] = [];
  const ids = new Map<string, { releaseId: string; manifest: string }>();
  const state = { resolves: 0, retired: false };
  const ports: StagedPublisherPorts = {
    app: { preparePublicationContent: async (input) => {
      state.resolves += 1;
      if (state.retired) throw new Error('publication source retired');
      return {
        files: input.staged.length > 0
          ? input.staged.map(({ path, mimeType, staged }) => ({ path, mimeType, staged }))
          : [{ path: 'pixel.png', mimeType: 'image/png', bytes: Uint8Array.from([1, 2, 3]) }],
        origins: Object.fromEntries(input.assets.map((asset) => [asset.path as string, 'cas'])),
        uploadPins: input.staged.length > 0 ? [] : [{ digest: sha(Uint8Array.from([1, 2, 3])), uploadId: 'u-1' }],
      };
    } },
    store: { getArtifactAcl: async (id) => id === artifactId
      ? { ownerId: owner, storageScopeId: scope } : { ownerId: 'other', storageScopeId: scope } },
    refs: { unpin: async (digest, pinOwner) => { unpinned.push(`${digest}@${pinOwner}`); } },
    intents: { complete: async (intentId) => { completed.push(intentId); } },
    directory: { describePrincipal: async () => ({ userRef: 'user-ref-1' }) },
    filePublication: { replayFinalized: async (input) => {
      const existing = byKey.get(input.identity.internalKey);
      if (existing === undefined) return undefined;
      if (existing.commandHash !== input.identity.commandHash) {
        return { ok: false, failure: { kind: 'conflict', variant: 'command_conflict',
          commitState: 'not_committed', invocationId: input.invocationId ?? 'inv-1',
          operation: 'publish', phase: 'lock', publicCode: 'conflict', retriable: false } } as never;
      }
      return { ok: true as const, result: existing, invocationId: input.invocationId ?? 'inv-1',
        commitState: 'committed' as const, replayed: true };
    }, publishFinalized: async (input) => {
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
      byKey.set(input.identity.internalKey, stored);
      return committed(stored, false);
    } },
    urls: (id, releaseId) => ({ stableUrl: `https://${id}.pages.test/`,
      versionUrl: `https://${releaseId}.pages.test/` }),
    storageScopeId: scope, policyRevision: 'pages-artifacts.v2',
  };
  return { ports, publications, unpinned, completed, state };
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
  // R3: the replay is answered from the recorded outcome before resolution,
  // so the commit service publishes exactly once.
  assert.equal(f.publications.length, 1, 'a replay must not publish again');
  assert.equal(f.state.resolves, 1, 'a replay must not resolve its sources again');
  assert.deepEqual((second as { result: { body: { releaseId: string } } }).result.body.releaseId,
    (first as { result: { body: { releaseId: string } } }).result.body.releaseId,
    'a replay in M4 returns the release it already published');
  assert.deepEqual(f.unpinned, [`${sha(Uint8Array.from([1, 2, 3]))}@upload:u-1`],
    'the consumed pin leaves with its release, exactly once');
});

test('a replay after its sources retired returns the recorded outcome', async () => {
  const f = world();
  const first = await publishStagedPublication(f.ports, submission(), ctx);
  assert.equal(first.ok, true);
  f.state.retired = true;
  const second = await publishStagedPublication(f.ports, submission(), ctx);
  assert.equal(second.ok, true, 'a replay must not depend on retired sources');
  assert.equal(f.state.resolves, 1, 'the retired source was never resolved again');
  assert.deepEqual((second as { result: { body: { releaseId: string } } }).result.body.releaseId,
    (first as { result: { body: { releaseId: string } } }).result.body.releaseId);
});

test('the same key with a changed submission is refused before resolution', async () => {
  const f = world();
  await publishStagedPublication(f.ports, submission(), ctx);
  const changed = await publishStagedPublication(f.ports, { ...submission(),
    files: [staged('index.html', new TextEncoder().encode('<p>b</p>'))] }, ctx);
  assert.equal(changed.ok, false, 'a changed command under the same key must be refused');
  assert.equal(f.publications.length, 1, 'the changed submission never reaches the commit service');
  assert.equal(f.state.resolves, 1, 'the changed submission is refused before resolution');
});

test('the canonical identity binds the submission, not the resolved bytes', () => {
  const base = { storageScopeId: scope, actorId: owner, operation: 'publish_bundle_v2',
    artifactId, idempotencyKey: 'key-1', expectedCurrentReleaseId: 'release-0',
    profile: {}, metadata: { title: 'Page' } };
  const files = [{ path: 'index.html', mimeType: 'text/html',
    digest: sha(new TextEncoder().encode('<p>a</p>')), byteLength: 8 }];
  const stagedOnly = canonicalSubmissionIdentity({ ...base, files });
  assert.deepEqual(stagedOnly, stagedCommandIdentity({ ...base, files }),
    'a staged-only submission is the same command on the browser surface');
  const asset = { path: 'pixel.png', digest: sha(Uint8Array.from([1, 2, 3])), size: 3,
    mimeType: 'image/png' };
  const withAsset = canonicalSubmissionIdentity({ ...base, files, assets: [asset] });
  assert.equal(withAsset.internalKey, stagedOnly.internalKey);
  assert.notEqual(withAsset.commandHash, stagedOnly.commandHash,
    'an added asset changes the canonical submission');
  const reordered = canonicalSubmissionIdentity({ ...base, files, assets: [{ ...asset }] });
  assert.equal(reordered.commandHash, withAsset.commandHash,
    'asset key order does not change the command');
  const changedAsset = canonicalSubmissionIdentity({ ...base, files,
    assets: [{ ...asset, digest: sha(Uint8Array.from([4, 5, 6])) }] });
  assert.notEqual(changedAsset.commandHash, withAsset.commandHash,
    'a changed asset digest is a different command under the same key');
  const withEdits = canonicalSubmissionIdentity({ ...base, files: [],
    edits: [{ path: 'index.html', oldStr: '<p>a</p>', newStr: '<p>b</p>' }] });
  assert.notEqual(withEdits.commandHash, stagedOnly.commandHash,
    'an edit set is a different canonical submission than the staged file');
});

test('the canonical identity does not depend on JSON property order anywhere (N7)', () => {
  const digest = sha(Uint8Array.from([1, 2, 3]));
  const base = { storageScopeId: scope, actorId: owner, operation: 'publish_bundle_v2',
    artifactId, idempotencyKey: 'key-1', expectedCurrentReleaseId: 'release-0',
    profile: { b: { d: 4, c: 3 }, a: 1 },
    metadata: { title: 'Page', extra: { y: 2, x: 1 } } };
  const first = canonicalSubmissionIdentity({ ...base,
    assets: [{ path: 'pixel.png', digest, size: 3, mimeType: 'image/png', attrs: { w: 1, h: 2 } }] });
  // Every component written with genuinely reordered properties, including
  // nested objects — not a spread, which would preserve the original order.
  const reordered = canonicalSubmissionIdentity({ storageScopeId: scope, actorId: owner,
    operation: 'publish_bundle_v2', artifactId, idempotencyKey: 'key-1',
    expectedCurrentReleaseId: 'release-0',
    profile: { a: 1, b: { c: 3, d: 4 } },
    metadata: { extra: { x: 1, y: 2 }, title: 'Page' },
    assets: [{ attrs: { h: 2, w: 1 }, mimeType: 'image/png', size: 3, digest, path: 'pixel.png' }] });
  assert.equal(reordered.commandHash, first.commandHash,
    'profile, metadata and asset property order must not change the command');
  assert.equal(reordered.internalKey, first.internalKey);
});

test('preserves own __proto__ members in canonicalSubmissionIdentity (D4)', () => {
  const withProto = (json: string) => JSON.parse(json) as Record<string, unknown>;
  const base = { storageScopeId: scope, actorId: owner, operation: 'publish_bundle_v2',
    artifactId, idempotencyKey: 'key-proto', expectedCurrentReleaseId: 'release-0' };
  const plain = canonicalSubmissionIdentity({ ...base,
    profile: { a: 1 }, metadata: { title: 'Page' },
    assets: [{ path: 'pixel.png', digest: sha(Uint8Array.from([1])), size: 1, mimeType: 'image/png' }] });
  const protoFirst = canonicalSubmissionIdentity({ ...base,
    profile: withProto('{"__proto__":{"z":2,"a":1},"a":1}'),
    metadata: withProto('{"__proto__":{"y":2},"title":"Page"}'),
    assets: [withProto(`{"__proto__":{"k":1},"path":"pixel.png","digest":"${sha(Uint8Array.from([1]))}","size":1,"mimeType":"image/png"}`)] });
  const protoReordered = canonicalSubmissionIdentity({ ...base,
    profile: withProto('{"a":1,"__proto__":{"a":1,"z":2}}'),
    metadata: withProto('{"title":"Page","__proto__":{"y":2}}'),
    assets: [withProto(`{"mimeType":"image/png","size":1,"digest":"${sha(Uint8Array.from([1]))}","path":"pixel.png","__proto__":{"k":1}}`)] });
  assert.notEqual(protoFirst.commandHash, plain.commandHash,
    'own __proto__ members must not be dropped from the canonical command hash');
  assert.equal(protoReordered.commandHash, protoFirst.commandHash,
    'reordering properties including own __proto__ must preserve the canonical command hash');
});

test('a recorded pre-M4 receipt shape is not matched by the canonical identity (N7)', () => {
  const input = { storageScopeId: scope, actorId: owner, operation: 'publish',
    artifactId, idempotencyKey: 'key-legacy', expectedCurrentReleaseId: 'release-0',
    profile: { b: 1, a: 2 }, metadata: { title: 'Page' },
    files: [{ path: 'index.html', mimeType: 'text/html',
      digest: sha(new TextEncoder().encode('<p>a</p>')), byteLength: 8 }] };
  // The pre-M4 encoding, replicated: the command hash over the raw,
  // order-preserving JSON of the expected release, profile, metadata and
  // file tuples. A receipt recorded under that shape must never replay as
  // the canonical submission (M2 ruling).
  const legacyEntries = input.files.map(({ path, mimeType, digest, byteLength }) =>
    ['file', path, mimeType, digest, byteLength]);
  const legacyHash = createHash('sha256')
    .update(JSON.stringify([input.expectedCurrentReleaseId, input.profile, input.metadata, legacyEntries]))
    .digest('hex');
  assert.notEqual(canonicalSubmissionIdentity(input).commandHash, legacyHash,
    'a pre-M4 receipt must not be matched as the same command');
});

test('refuses a publication the caller does not own, before resolving content', async () => {
  const f = world();
  await assert.rejects(() => publishStagedPublication(f.ports, submission(), { ...ctx, actorId: 'other' }),
    (error: { status?: number }) => error.status === 403);
  assert.equal(f.publications.length, 0);
  assert.deepEqual(f.unpinned, []);
});
