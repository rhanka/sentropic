/**
 * M3 fix1 — publication persists verified references (review r1 BLOCKER):
 * every published blob is written through the versioned writer, and the
 * create-only sidecar of verified references exists before the release
 * becomes visible. A publication that cannot store its references publishes
 * nothing at all.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { createS3VersionedReferences } from '../src/adapters/s3-versioned.js';
import {
  parseVersionedReferenceDocument, type VerifiedBlobRef, type VersionedBlobReader,
} from '../src/content/versioned-ref.js';
import {
  createMemoryBlobStore, createMemoryStateStore, createPublicationService,
  type ReleaseReferencesStore,
} from '../src/server/publication.js';
import { createMemoryIntentStore } from '../src/server/object-intents.js';
import { createIdempotencyStore, createMemoryIdempotencyKv } from '../src/server/idempotency.js';

const SCOPE = 'scope-1';
const ARTIFACT = '11111111-1111-4111-8111-111111111111';
/** A second artifact in the same scope: the cutover marker is per scope. */
const ARTIFACT_SECOND = '22222222-2222-4222-8222-222222222222';
const FILES = [
  { path: 'index.html', mimeType: 'text/html', bytes: new TextEncoder().encode('<p>one</p>') },
  { path: 'app.js', mimeType: 'text/javascript', bytes: new TextEncoder().encode('two') },
];

const shaOf = (bytes: Uint8Array) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
const keyFor = (bytes: Uint8Array) => `artifacts/${SCOPE}/blobs/sha256/${shaOf(bytes).slice(7)}`;

function versionedWriter(order: string[] = []): BlobVersionStoreDouble {
  const written: string[] = [];
  return {
    versioning: true, written,
    async putVerifiedBlob(key: string, bytes: Uint8Array): Promise<VerifiedBlobRef> {
      written.push(key);
      order.push(`put:${key}`);
      return { key, versionId: `v-${written.length}`, sha256: shaOf(bytes), byteLength: bytes.byteLength };
    },
    async *openVersionStream(): AsyncIterable<Uint8Array> { throw new Error('write-only double'); },
  };
}
type BlobVersionStoreDouble = VersionedBlobReader & { versioning: true; written: string[];
  putVerifiedBlob(key: string, bytes: Uint8Array): Promise<VerifiedBlobRef> };

function service(overrides: { versions?: BlobVersionStoreDouble; references?: ReleaseReferencesStore } = {}) {
  const blobs = createMemoryBlobStore();
  const state = createMemoryStateStore();
  const published = createPublicationService({ state, blobs, intents: createMemoryIntentStore(),
    idempotency: createIdempotencyStore(createMemoryIdempotencyKv()),
    ...(overrides.versions === undefined ? {} : { versions: overrides.versions }),
    ...(overrides.references === undefined ? {} : { references: overrides.references }) });
  return { published, state, blobs };
}

const input = { ownerId: 'owner', storageScopeId: SCOPE, artifactId: ARTIFACT, profile: {}, files: FILES };

describe('pinned publication', () => {
  it('writes every file through the versioned writer and stores its references first', async () => {
    const order: string[] = [];
    const versions = versionedWriter(order);
    const created: unknown[] = [];
    const references: ReleaseReferencesStore = {
      async create(document) { order.push('references'); created.push(document); return true; },
      async ensureCutover(cutoverAt) { order.push('cutover'); return cutoverAt; },
    };
    const { published, state } = service({ versions, references });
    const result = await published.publish(input);
    expect(order.filter((step) => step.startsWith('put:'))).toHaveLength(2);
    expect(order.at(-1)).toBe('references');
    expect((await state.getRelease(result.releaseId))?.state).toBe('ready');
    expect(versions.written).toEqual([keyFor(FILES[0].bytes), keyFor(FILES[1].bytes)]);
    expect(parseVersionedReferenceDocument(created[0])).toEqual({ releaseId: result.releaseId, refs: {
      'index.html': { versionId: 'v-1', sha256: shaOf(FILES[0].bytes), byteLength: FILES[0].bytes.byteLength },
      'app.js': { versionId: 'v-2', sha256: shaOf(FILES[1].bytes), byteLength: FILES[1].bytes.byteLength },
    } });
  });

  it('publishes no release when the references cannot be stored', async () => {
    const { published, state } = service({ versions: versionedWriter(), references: {
      async create() { throw new Error('sidecar unavailable'); },
      async ensureCutover(cutoverAt) { return cutoverAt; },
    } });
    await expect(published.publish(input)).rejects.toThrow(/sidecar/);
    expect(await state.getCurrentReleaseId(ARTIFACT)).toBeUndefined();
  });

  it('establishes the cutover before any pinned blob, once per process', async () => {
    const order: string[] = [];
    const markers: string[] = [];
    const references: ReleaseReferencesStore = {
      async create() { order.push('references'); return true; },
      async ensureCutover(cutoverAt) { markers.push(cutoverAt); order.push('cutover'); return cutoverAt; },
    };
    const { published } = service({ versions: versionedWriter(order), references });
    await published.publish(input);
    await published.publish({ ...input, idempotencyKey: 'second-release' });
    expect(markers).toHaveLength(1);
    expect(Number.isFinite(Date.parse(markers[0]))).toBe(true);
    expect(order.slice(0, 4)).toEqual(['cutover', `put:${keyFor(FILES[0].bytes)}`, `put:${keyFor(FILES[1].bytes)}`,
      'references']);
    expect(order.slice(4)).toEqual([`put:${keyFor(FILES[0].bytes)}`, `put:${keyFor(FILES[1].bytes)}`, 'references']);
  });

  it('clamps a skewed publication to the authoritative cutover and seals pinned evidence in the manifest', async () => {
    // Another process recorded a boundary ahead of this host clock first:
    // the returned instant is authoritative, never this release's own time.
    const authoritative = '2027-06-01T00:00:00.000Z';
    const references: ReleaseReferencesStore = {
      async create() { return true; },
      async ensureCutover() { return authoritative; },
    };
    const { published, state } = service({ versions: versionedWriter(), references });
    const result = await published.publish(input);
    const release = await state.getRelease(result.releaseId);
    expect(release?.createdAt).toBe(authoritative);
    expect(JSON.parse(release!.manifest).publicationMode).toBe('pinned');
  });

  it('keeps concurrent first publications at or after the recorded cutover', async () => {
    // Two processes race their first pinned publication into one storage scope:
    // the marker is create-only, so the winner records its own instant and the
    // loser reads that winner's instant back. The two publications overlap in
    // time and carry different clocks, which is what makes the loser's
    // read-back (not a constant, not its own clock) the authoritative boundary:
    // neither release may then be classified historical.
    const winnerMs = Date.parse('2027-06-01T00:00:00.000Z');
    const loserMs = Date.parse('2027-01-01T00:00:00.000Z');
    let recorded: string | undefined;
    let calls = 0;
    let winnerEntered!: () => void;
    const winnerInside = new Promise<void>((resolve) => { winnerEntered = resolve; });
    let releaseWinner!: () => void;
    const winnerHeld = new Promise<void>((resolve) => { releaseWinner = resolve; });
    const references: ReleaseReferencesStore = {
      async create() { return true; },
      async ensureCutover(cutoverAt) {
        calls += 1;
        if (calls === 1) {
          // The winner records its own instant, then stays inside the marker
          // write until the loser has already asked for the boundary.
          recorded = cutoverAt;
          winnerEntered();
          await winnerHeld;
          return recorded;
        }
        return recorded!;
      },
    };
    const first = service({ versions: versionedWriter(), references });
    const second = service({ versions: versionedWriter(), references });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(winnerMs);
    try {
      const winner = first.published.publish(input);
      await winnerInside;
      clock.mockReturnValue(loserMs);
      const loser = second.published.publish({ ...input, artifactId: ARTIFACT_SECOND, idempotencyKey: 'concurrent-second' });
      releaseWinner();
      const [a, b] = await Promise.all([winner, loser]);
      expect(recorded).toBe(new Date(winnerMs).toISOString());
      const winnerRelease = await first.state.getRelease(a.releaseId);
      const loserRelease = await second.state.getRelease(b.releaseId);
      // The winner publishes at its own instant; the loser's earlier clock is
      // clamped up to the winner's boundary, never below it.
      expect(winnerRelease!.createdAt).toBe(recorded);
      expect(loserRelease!.createdAt).toBe(recorded);
    } finally {
      clock.mockRestore();
    }
  });

  it('refuses a configuration with only half of the pinned stores', () => {
    const base = { state: createMemoryStateStore(), blobs: createMemoryBlobStore(), intents: createMemoryIntentStore() };
    expect(() => createPublicationService({ ...base, versions: versionedWriter() })).toThrow(/references/);
    expect(() => createPublicationService({ ...base, references: { create: async () => true } })).toThrow(/versioned/);
  });

  it('compensates the sidecar when the current-pointer race is lost', async () => {
    const state = createMemoryStateStore();
    const losing = { ...state, compareAndSwapCurrent: async () => false };
    const created: string[] = [];
    const deleted: string[] = [];
    const references: ReleaseReferencesStore & { deleted: string[] } = {
      deleted,
      async create(document) { created.push(document.releaseId); return true; },
      async delete(releaseId) { deleted.push(releaseId); },
      async ensureCutover(cutoverAt) { return cutoverAt; },
    };
    const published = createPublicationService({ state: losing, blobs: createMemoryBlobStore(),
      intents: createMemoryIntentStore(), versions: versionedWriter(), references });
    await expect(published.publish(input)).rejects.toThrow(/conflict/);
    expect(created).toHaveLength(1);
    expect(deleted).toEqual(created);
    expect(await state.getCurrentReleaseId(ARTIFACT)).toBeUndefined();
  });
});

const cutoverBody = (text: string): AsyncIterable<Uint8Array> => (async function* () {
  yield new TextEncoder().encode(text);
})();

describe('createS3VersionedReferences', () => {
  it('writes the sidecar create-only under the scope layout', async () => {
    const sent: Array<{ input: { Key: string; IfNoneMatch?: string } }> = [];
    const client = { async send(command: unknown) { sent.push(command as never); return {}; } };
    const store = createS3VersionedReferences({ client: client as never, bucket: 'b', scopeId: SCOPE });
    expect(await store.create({ releaseId: 'r1', refs: {} })).toBe(true);
    expect(sent[0].input.Key).toBe(`artifacts/${SCOPE}/releases/r1/versions.json`);
    expect(sent[0].input.IfNoneMatch).toBe('*');
  });

  it('never replaces an existing sidecar', async () => {
    const failing = { async send() { throw Object.assign(new Error('exists'), { name: 'PreconditionFailed' }); } };
    const store = createS3VersionedReferences({ client: failing as never, bucket: 'b', scopeId: SCOPE });
    expect(await store.create({ releaseId: 'r1', refs: {} })).toBe(false);
  });

  it('deletes a sidecar by its release key when compensating', async () => {
    const sent: Array<{ constructor: { name: string }; input: { Key: string } }> = [];
    const client = { async send(command: unknown) { sent.push(command as never); return {}; } };
    const store = createS3VersionedReferences({ client: client as never, bucket: 'b', scopeId: SCOPE });
    await store.delete!('r1');
    expect(sent).toHaveLength(1);
    expect(sent[0].constructor.name).toBe('DeleteObjectCommand');
    expect(sent[0].input.Key).toBe(`artifacts/${SCOPE}/releases/r1/versions.json`);
  });

  it('records the cutover marker create-only under the scope layout', async () => {
    const sent: Array<{ input: { Key: string; IfNoneMatch?: string; Body?: Uint8Array } }> = [];
    const client = { async send(command: unknown) { sent.push(command as never); return {}; } };
    const store = createS3VersionedReferences({ client: client as never, bucket: 'b', scopeId: SCOPE });
    await expect(store.ensureCutover('2026-06-01T00:00:00.000Z')).resolves.toBe('2026-06-01T00:00:00.000Z');
    expect(sent[0].input.Key).toBe(`artifacts/${SCOPE}/pin-cutover.json`);
    expect(sent[0].input.IfNoneMatch).toBe('*');
    expect(JSON.parse(new TextDecoder().decode(sent[0].input.Body))).toEqual({ cutoverAt: '2026-06-01T00:00:00.000Z' });
    // The first marker wins and is returned authoritative: a later publish
    // observes the recorded boundary instead of its own clock.
    const existing = { async send(command: { constructor: { name: string } }) {
      if (command.constructor.name === 'PutObjectCommand') {
        throw Object.assign(new Error('exists'), { name: 'PreconditionFailed' });
      }
      return { Body: cutoverBody('{"cutoverAt":"2026-06-01T00:00:00.000Z"}') };
    } };
    await expect(createS3VersionedReferences({ client: existing as never, bucket: 'b', scopeId: SCOPE })
      .ensureCutover('2027-01-01T00:00:00.000Z')).resolves.toBe('2026-06-01T00:00:00.000Z');
  });

  it('reads the recorded cutover marker and answers undefined only when it is absent', async () => {
    const found = { async send() { return { Body: cutoverBody('{"cutoverAt":"2026-06-01T00:00:00.000Z"}') }; } };
    expect(await createS3VersionedReferences({ client: found as never, bucket: 'b', scopeId: SCOPE }).readCutover())
      .toEqual({ cutoverAt: '2026-06-01T00:00:00.000Z' });
    const missing = { async send() { throw Object.assign(new Error('absent'), { name: 'NoSuchKey' }); } };
    expect(await createS3VersionedReferences({ client: missing as never, bucket: 'b', scopeId: SCOPE }).readCutover())
      .toBeUndefined();
  });

  it('reads the stored document and answers undefined only when it is absent', async () => {
    const found = { async send() { return { Body: { transformToString: async () => '{"releaseId":"r1","refs":{}}' } }; } };
    expect(await createS3VersionedReferences({ client: found as never, bucket: 'b', scopeId: SCOPE }).read('r1'))
      .toEqual({ releaseId: 'r1', refs: {} });
    const missing = { async send() { throw Object.assign(new Error('absent'), { name: 'NoSuchKey' }); } };
    expect(await createS3VersionedReferences({ client: missing as never, bucket: 'b', scopeId: SCOPE }).read('r1'))
      .toBeUndefined();
  });

  it('bounds the cutover marker read to one capped range', async () => {
    // N12 — the marker is bucket-trusted control metadata of about 40 bytes,
    // never user content. Asking for one explicit byte range keeps an
    // accidentally oversized object from being pulled into memory whole.
    const sent: Array<{ input: { Key: string; Range?: string } }> = [];
    const client = { async send(command: unknown) {
      sent.push(command as never);
      return { ContentLength: 40, Body: cutoverBody('{"cutoverAt":"2026-06-01T00:00:00.000Z"}') };
    } };
    await createS3VersionedReferences({ client: client as never, bucket: 'b', scopeId: SCOPE }).readCutover();
    expect(sent[0].input.Key).toBe(`artifacts/${SCOPE}/pin-cutover.json`);
    const range = /^bytes=0-(\d+)$/.exec(sent[0].input.Range ?? '');
    expect(range, `cutover read range ${String(sent[0].input.Range)}`).not.toBeNull();
    expect(Number(range![1])).toBeLessThanOrEqual(64 * 1024);
  });

  it('refuses an oversized cutover marker without materializing its body', async () => {
    const materialized: number[] = [];
    const oversized = { async send() { return {
      ContentLength: 8 * 1024 * 1024,
      Body: { [Symbol.asyncIterator]: () => ({
        async next() { materialized.push(1); return { done: false as const, value: new Uint8Array(1024) }; },
        async return() { return { done: true as const, value: undefined }; },
      }) },
    }; } };
    await expect(createS3VersionedReferences({ client: oversized as never, bucket: 'b', scopeId: SCOPE }).readCutover())
      .rejects.toThrow(/size cap/);
    expect(materialized).toEqual([]);
  });
});
