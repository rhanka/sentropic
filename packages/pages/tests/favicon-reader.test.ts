import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { evaluateAccess, type AccessAction, type ArtifactAcl, type SharingPolicyContext } from '@sentropic/artifacts/server/access';
import { MAX_PREFIX } from '../server/head-prefix.ts';
import type { SiteActor } from '../server/ports.ts';
import { createPagesReader } from '../server/v1/reader.ts';
import { principalOf } from '../server/v1/sharing.ts';

const artifactId = 'c0000000-0000-4000-8000-000000000001';
const releaseId = 'd0000000-0000-4000-8000-000000000001';
const site = 'https://pages.example.test';
const scope = 'pages-preprod';
const issuer = 'https://idp.example.test';
const actor = (sub: string): SiteActor => ({
  iss: issuer, sub, email: `${sub}@example.test`, name: sub, exp: 4_000_000_000, emailVerified: true, admin: false,
});
const owner = actor('owner');
const viewer = actor('viewer');
const second = actor('second');
const stranger = actor('stranger');
const svg = Buffer.from('<svg/>');
const index = Buffer.from(`<head><link rel="icon" href="/favicon.svg"></head><body>${'x'.repeat(3 * 1024 * 1024)}</body>`);
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const manifest = JSON.stringify({ files: [
  { path: 'index.html', mimeType: 'text/html', digest: digest(index), size: index.length },
  { path: 'favicon.svg', mimeType: 'image/svg+xml', digest: digest(svg), size: svg.length },
] });
const createdAt = '2026-12-01T00:00:00.000Z';

function fixture() {
  const blobs = new Map([[digest(index), index], [digest(svg), svg]]);
  const reads = { indexWhole: 0, iconWhole: 0, rangeBytes: 0, rangeCalls: 0 };
  let gate: Promise<void> | undefined;
  const blobStore = {
    async openBlobBody(key: string, range?: { start: number; endInclusive: number }) {
      const bytes = blobs.get(key.slice(-64))!;
      if (range) reads.rangeCalls++;
      else if (bytes === index) reads.indexWhole++;
      else reads.iconWhole++;
      if (gate) await gate;
      const part = range ? bytes.subarray(range.start, range.endInclusive + 1) : bytes;
      return { byteLength: bytes.length, cancel: async () => undefined, stream: (async function* () {
        if (range) reads.rangeBytes += part.length;
        yield part;
      })() };
    },
  };
  const acl: ArtifactAcl = { ownerId: principalOf(owner), storageScopeId: scope, isPublic: false,
    withdrawn: false, accessMode: 'restricted', grants: [viewer, second].map((reader) => ({ principalId: principalOf(reader), grant: 'read' })) };
  const consented = new Set([principalOf(viewer), principalOf(second)]);
  const pool = {
    async query(sql: string, params: unknown[]) {
      const readerId = params?.[1];
      if (sql.includes('reader_consents') && typeof readerId === 'string' && consented.has(readerId)) {
        return { rows: [{ consent_id: 'consent-1', storage_scope_id: scope, reader_account_id: readerId,
          artifact_id: artifactId, scope_id: 'pages.read', scope_version: '1', granted_at: new Date(),
          granted_via: 'reader_screen', revoked_at: null, revoked_by: null }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
    async connect() { throw new Error('transactions are not used here'); },
  };
  const reader = createPagesReader({
    pool: pool as never,
    storageScopeId: scope,
    directory: { describePrincipal: async () => undefined } as never,
    approved: async () => true,
    verifiedEmailMatches: async () => [],
    countLookup: async () => undefined,
    policyRevision: async () => 'test-policy',
    profileDigest: 'test-profile',
    content: {
      acls: { getArtifactAcl: async () => acl, putArtifactAcl: async () => undefined,
        listArtifactIds: async () => [artifactId] },
      publication: {
        getCurrent: async (id: string) => id === artifactId ? { releaseId, manifest, createdAt } : undefined,
        getRelease: async (id: string) => id === releaseId ? { artifactId, releaseId, manifest, createdAt } : undefined,
      } as never,
      lifecycle: {
        stateOf: async () => 'active',
        getReleaseState: async () => 'ready',
        canRead: (key: { state: string }, aclArg: ArtifactAcl, actorId: string, action: AccessAction,
          isApproved: (principalId: string) => boolean, policy?: SharingPolicyContext) =>
          key.state !== 'deleted' && key.state !== 'purged' && evaluateAccess(aclArg, actorId, action, isApproved, policy),
      } as never,
      blobs: blobStore,
    },
  } as never, site, Buffer.alloc(32, 7));
  return { reader, reads, consented, acl, setGate: (promise: Promise<void> | undefined) => { gate = promise; } };
}

const expected = { type: 'image/svg+xml', bytes: svg };

test('favicon reads only the head prefix of a large index.html, then serves the cache', async () => {
  const { reader, reads } = fixture();
  assert.deepEqual(await reader.favicon(artifactId, viewer), expected);
  assert.equal(reads.indexWhole, 0);
  assert.equal(reads.rangeBytes, MAX_PREFIX);
  assert.equal(reads.rangeCalls, 1);
  assert.equal(reads.iconWhole, 1);
  assert.deepEqual(await reader.favicon(artifactId, viewer), expected);
  assert.equal(reads.rangeCalls, 1);
  assert.equal(reads.iconWhole, 1);
});

test('a cached icon is never served without access', async () => {
  const { reader, reads, consented } = fixture();
  assert.deepEqual(await reader.favicon(artifactId, viewer), expected);
  const afterFirst = { ...reads };
  assert.equal(await reader.favicon(artifactId, stranger), undefined);
  consented.delete(principalOf(viewer));
  assert.equal(await reader.favicon(artifactId, viewer), undefined);
  assert.deepEqual(reads, afterFirst);
});

test('two simultaneous favicon requests for one release read index.html once', async () => {
  const { reader, reads, setGate } = fixture();
  let release!: () => void;
  setGate(new Promise<void>((resolve) => { release = resolve; }));
  const first = reader.favicon(artifactId, viewer);
  const second = reader.favicon(artifactId, viewer);
  for (let i = 0; i < 10 && reads.rangeCalls === 0; i++) await new Promise(setImmediate);
  for (let i = 0; i < 5; i++) await new Promise(setImmediate);
  assert.equal(reads.rangeCalls, 1);
  release();
  assert.deepEqual(await first, expected);
  assert.deepEqual(await second, expected);
  assert.equal(reads.rangeCalls, 1);
  assert.equal(reads.indexWhole, 0);
});

test('a reader who loses the page while another one loads the icon does not get it', async () => {
  const { reader, reads, acl, setGate } = fixture();
  let release!: () => void;
  setGate(new Promise<void>((resolve) => { release = resolve; }));
  const first = reader.favicon(artifactId, viewer);
  const joined = reader.favicon(artifactId, second);
  for (let i = 0; i < 50; i++) await new Promise(setImmediate);
  assert.equal(reads.rangeCalls, 1);
  acl.grants = [{ principalId: principalOf(viewer), grant: 'read' }];
  release();
  assert.deepEqual([await first, await joined], [expected, undefined]);
});
