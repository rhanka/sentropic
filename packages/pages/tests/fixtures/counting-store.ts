import { createHash } from 'node:crypto';
import { IncomingMessage } from 'node:http';
import { Socket } from 'node:net';
import { Readable } from 'node:stream';
import { S3Client } from '@aws-sdk/client-s3';
import { createS3BlobStore } from '@sentropic/artifacts/adapters/s3';
import { createS3DownloadSigner } from '@sentropic/artifacts/adapters/s3-downloads';
import { createHmacGrantSigner } from '@sentropic/artifacts/content/grants';
import { evaluateAccess, type AccessAction, type ArtifactAcl, type SharingPolicyContext } from '@sentropic/artifacts/server/access';
import type { FilesReport } from '../../server/app.ts';
import type { SiteActor } from '../../server/ports.ts';
import { readerLinkScript } from '../../server/reader-links.ts';
import { readerHeaderScript } from '../../server/reader-header-script.ts';
import { readerAgentTag } from '../../server/reader-agent-payload.ts';
import { createRawRouter, errorFor } from '../../server/router.ts';
import { createPagesReader, type PagesReaderOptions } from '../../server/v1/reader.ts';
import { principalOf } from '../../server/v1/sharing.ts';

export const KiB = 1024;
export const MiB = 1024 * KiB;
export const artifactId = 'c0000000-0000-4000-8000-000000000001';
export const releaseId = 'd0000000-0000-4000-8000-000000000001';
export const site = 'https://pages.example.test';
export const origin = `https://${artifactId}.pages.example.test`;
export const viewer: SiteActor = { iss: 'https://idp.example.test', sub: 'viewer', email: 'viewer@example.test',
  name: 'viewer', exp: 4_000_000_000, emailVerified: true, admin: false };
/** A second account with the same rights. */
export const other: SiteActor = { ...viewer, sub: 'other', email: 'other@example.test', name: 'other' };
const scope = 'pages-preprod';
const secret = Buffer.alloc(32, 7);

/** The real signer: it computes an address without a request. */
export const { signGet } = createS3DownloadSigner({ bucket: 'pages', storageScopeId: scope, storeHost: 's3.example.test',
  client: new S3Client({ endpoint: 'https://s3.example.test', region: 'test', forcePathStyle: true,
    credentials: { accessKeyId: 'reader', secretAccessKey: 'reader' } }) });

/** What the server adds to a page with comments enabled. */
export const tag = readerLinkScript(site) + readerAgentTag + readerHeaderScript(site);
const top = '<!doctype html><head>';
export const html = (size: number, sent?: (bytes: Buffer) => Buffer): StoredFile => {
  const bytes = Buffer.alloc(size, '<p>published text</p>\n');
  bytes.write(`${top}<title>t</title></head><body>`);
  return { path: 'index.html', mimeType: 'text/html', bytes, sent: sent?.(bytes) };
};
export const sha256 = (...parts: Uint8Array[]) => {
  const hash = createHash('sha256');
  for (const part of parts) hash.update(part);
  return hash.digest('hex');
};
export const tagged = (bytes: Buffer) => sha256(bytes.subarray(0, top.length), Buffer.from(tag), bytes.subarray(top.length));

/** What a reader receives when comments are off, with scripts only for HTML. */
export const served = ({ path, bytes }: Pick<StoredFile, 'path' | 'bytes'>) => path !== 'index.html' ? bytes :
  Buffer.concat([bytes.subarray(0, top.length), Buffer.from(readerLinkScript(site) + readerHeaderScript(site)), bytes.subarray(top.length)]);

/** A page of 120 files, the limit of a release. */
export const manyFiles = () => [html(4 * KiB), ...Array.from({ length: 119 }, (_, i): StoredFile =>
  ({ path: `${i}.json`, mimeType: 'application/json', bytes: Buffer.from(`[${i}]`) }))];

/** One file as the body a fake reader returns. */
export const streamOf = (bytes: Uint8Array) => (async function* () { yield bytes; })();

export type StoredFile = { path: string; mimeType: string; bytes: Buffer;
  /** What S3 really sends under the length and the digest of `bytes`. */
  sent?: Buffer };

/**
 * An S3 client that counts: bytes taken from it, bytes taken in one event-loop
 * turn, bodies still open. The package's own S3 adapter reads through it.
 */
export function countingS3(files: StoredFile[]) {
  const objects = new Map(files.map((file) => [sha256(file.bytes), file]));
  const counts = { open: 0, peak: 0, opened: 0, taken: 0, maxTurn: 0, ranges: [] as (string | undefined)[] };
  const hooks: { onOpen?: () => void; onTake?: () => void; fail?: Error; failRead?: Error; gate?: Promise<void>; stall?: boolean;
    /** Holds each read of a body already open. */ gateRead?: Promise<void>;
    /** Fails the next database query of the reader. */ failQuery?: Error } = {};
  let turn = 0;
  const take = (bytes: number) => {
    if (!turn) setImmediate(() => { turn = 0; });
    turn += bytes;
    counts.taken += bytes;
    counts.maxTurn = Math.max(counts.maxTurn, turn);
    hooks.onTake?.();
  };
  const client = { async send({ input }: { input: { Key: string; Range?: string } }) {
    counts.ranges.push(input.Range);
    if (hooks.gate) await hooks.gate;
    if (hooks.fail) throw hooks.fail;
    const file = objects.get(input.Key.slice(-64));
    if (!file) throw Object.assign(new Error('missing'), { name: 'NoSuchKey' });
    const size = file.bytes.length;
    const [start, end] = input.Range ? input.Range.slice('bytes='.length).split('-').map(Number) : [0, size - 1];
    const source = file.sent ?? file.bytes;
    const slice = input.Range ? source.subarray(start, end + 1) : source;
    let at = 0;
    const give = () => {
      if (body.destroyed) return;
      if (hooks.failRead) { body.destroy(hooks.failRead); return; }
      const part = slice.subarray(at, at + 64 * KiB);
      at += part.length;
      if (!part.length) { body.push(null); return; }
      take(part.length);
      body.push(part);
    };
    const body = new Readable({
      highWaterMark: 64 * KiB,
      read() {
        if (hooks.stall) return;
        if (hooks.gateRead) void hooks.gateRead.then(give);
        else give();
      },
      destroy(error, done) { counts.open -= 1; done(error); },
    });
    counts.open += 1;
    counts.peak = Math.max(counts.peak, counts.open);
    counts.opened += 1;
    hooks.onOpen?.();
    return {
      Body: Object.assign(body, { transformToByteArray: async () => Buffer.concat(await body.toArray()) }),
      ContentLength: end - start + 1,
      ...(input.Range && { ContentRange: `bytes ${start}-${end}/${size}` }),
      $metadata: { httpStatusCode: input.Range ? 206 : 200 },
    };
  } };
  return { counts, hooks, blobs: createS3BlobStore({ client: client as never, bucket: 'pages' }) };
}

/** The real raw router and v1 reader over a counted S3, with fake rights a test can withdraw. */
export function rawFixture(files: StoredFile[], { commentsEnabled = true, sourceMs, blobs, downloads, publicPage }:
  { commentsEnabled?: boolean; sourceMs?: number; blobs?: ReturnType<typeof createS3BlobStore>;
    downloads?: { max?: number; perAccount?: number; queue?: number; waitMs?: number; heldBytes?: number };
    publicPage?: PagesReaderOptions['publicPage'] } = {}) {
  const s3 = countingS3(files);
  const principal = principalOf(viewer);
  const consented = new Set([principal, principalOf(other)]);
  const queries: string[] = [];
  const reports: FilesReport[] = [];
  let wholeReads = 0;
  const manifestOf = (listed: StoredFile[]) => JSON.stringify({ files: listed.map(({ path, mimeType, bytes }) =>
    ({ path, mimeType, digest: sha256(bytes), size: bytes.length })) });
  const release = { artifactId, releaseId, manifest: manifestOf(files), createdAt: '2026-12-01T00:00:00.000Z' };
  let current = release;
  const acl: ArtifactAcl = { ownerId: 'owner', storageScopeId: scope, isPublic: false, withdrawn: false,
    accessMode: 'restricted', grants: [viewer, other].map((actor) => ({ principalId: principalOf(actor), grant: 'read' })) };
  const state = { artifact: 'active', release: 'ready' };
  const pool = { async query(sql: string, params: unknown[]) {
    queries.push(sql);
    const failure = s3.hooks.failQuery;
    s3.hooks.failQuery = undefined;
    if (failure) throw failure;
    const id = params?.[1];
    if (!sql.includes('reader_consents') || typeof id !== 'string' || !consented.has(id)) return { rows: [], rowCount: 0 };
    return { rows: [{ consent_id: 'consent-1', storage_scope_id: scope, reader_account_id: id, artifact_id: artifactId,
      scope_id: 'pages.read', scope_version: '1', granted_at: new Date(0), granted_via: 'reader_screen',
      revoked_at: null, revoked_by: null }], rowCount: 1 };
  } };
  const reader = createPagesReader({
    report: (event: FilesReport) => { reports.push(event); }, downloads, publicPage, pool, storageScopeId: scope,
    approved: async () => true, policyRevision: async () => 'test-policy', profileDigest: 'test-profile',
    content: {
      acls: { getArtifactAcl: async () => acl },
      publication: {
        getCurrent: async (id: string) => id === artifactId ? current : undefined,
        getRelease: async (id: string) => [release, current].find((known) => known.releaseId === id),
      },
      lifecycle: {
        stateOf: async () => state.artifact, getReleaseState: async () => state.release,
        canRead: (_key: unknown, rights: ArtifactAcl, id: string, action: AccessAction,
          approved: (principalId: string) => boolean, policy?: SharingPolicyContext) =>
          evaluateAccess(rights, id, action, approved, policy),
      },
      blobs: { ...(blobs ?? s3.blobs), getBlob: (key: string) => { wholeReads += 1; return s3.blobs.getBlob(key); } },
    },
  } as never, site, secret);
  const router = createRawRouter(site, { artifactReader: reader, commentsEnabled, sourceMs });
  const cookieOf = (actor: SiteActor) =>
    `__Host-artifacts_grant=${createHmacGrantSigner({ secret }).issue({ subjectId: principalOf(actor), artifactId, releaseId })}`;
  const cookie = cookieOf(viewer);
  const route = (req: IncomingMessage, path: string, id = artifactId, signer?: typeof signGet) =>
    router({ req, target: path, path, origin: origin.replace(artifactId, id), signGet: signer }, id).catch(errorFor);
  return {
    ...s3, reader, route, cookie, queries, reports, wholeReads: () => wholeReads, withdraw: () => consented.delete(principal),
    restore: () => consented.add(principal),
    unshare: () => { acl.grants = []; }, takeDown: () => { state.artifact = 'withdrawn'; },
    republish: (id = 'd0000000-0000-4000-8000-000000000002', listed = files) => {
      current = { ...release, releaseId: id, manifest: manifestOf(listed) };
    },
    current: () => current.releaseId,
    /** `door`: through the files socket, which can sign. */
    get(path: string, { method = 'GET', range, socket = new Socket(), as, door }:
      { method?: string; range?: string; socket?: Socket; as?: SiteActor; door?: boolean } = {}) {
      const req = new IncomingMessage(socket);
      req.method = method;
      req.headers = { cookie: as ? cookieOf(as) : cookie, ...(range && { range }) };
      req.headersDistinct = { 'sec-fetch-dest': ['iframe'] };
      return route(req, path, artifactId, door ? signGet : undefined);
    },
  };
}
