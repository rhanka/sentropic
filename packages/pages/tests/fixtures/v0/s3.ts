import { createHash } from 'node:crypto';
import type { SiteObjectStorePort, StoredObject } from '../../../server/ports.ts';

// Local fake S3 for V0-3 tests. No network: an in-memory object store plus
// a `fetch`-shaped transport that speaks just enough S3 (signed PUT / GET /
// HEAD / DELETE and prefix `ListObjectsV2`) to exercise the real SigV4
// clients, including which identity key each call uses.

export type FakeS3Op = 'GET' | 'HEAD' | 'PUT' | 'DELETE' | 'LIST';

export type FakeS3Request = {
  op: FakeS3Op;
  /** Full object key (or the requested list prefix for LIST). */
  key: string;
  /** Access key id from the `Authorization: Credential=…` scope. */
  accessKey: string;
  /** Immutable version requested by a versioned read, `null` for the latest object. */
  versionId: string | null;
  /** Raw HTTP Range header, `null` when the call asked for the whole object. */
  range: string | null;
};

export class FakeS3Store implements SiteObjectStorePort {
  /** The current (latest) object per key, which an unversioned read answers. */
  readonly objects = new Map<string, StoredObject>();
  /** Every immutable version the bucket stamped, per key. */
  readonly versions = new Map<string, Map<string, StoredObject>>();
  readonly ops: Array<{ op: 'get' | 'head' | 'put' | 'delete' | 'list'; key: string }> = [];
  /** Exact-key PUT failures remaining (interrupted publishes, index retries). */
  readonly putFailures = new Map<string, number>();
  failAllPuts: Error | null = null;
  private captures = 0;
  private latestVersion = new Map<string, string>();

  failNextPut(key: string, times = 1): void {
    this.putFailures.set(key, (this.putFailures.get(key) ?? 0) + times);
  }

  /**
   * Seeds one immutable version into a bucket that stamps versions, exactly
   * like an accepted write: the seeded bytes become the latest object and stay
   * readable under `versionId` after a newer version overwrites the key.
   */
  seed(key: string, object: StoredObject, versionId = `version-${++this.captures}`): string {
    this.objects.set(key, { contentType: object.contentType, bytes: object.bytes.slice() });
    const stored = { contentType: object.contentType, bytes: object.bytes.slice() };
    const byVersion = this.versions.get(key) ?? new Map<string, StoredObject>();
    byVersion.set(versionId, stored);
    this.versions.set(key, byVersion);
    this.latestVersion.set(key, versionId);
    return versionId;
  }

  /** The version id the bucket stamped on the last write to this key. */
  lastVersionOf(key: string): string | undefined {
    return this.latestVersion.get(key);
  }

  async get(key: string, versionId?: string): Promise<StoredObject | null> {
    this.ops.push({ op: 'get', key });
    const found = this.lookup(key, versionId);
    return found ? { contentType: found.contentType, bytes: found.bytes.slice() } : null;
  }

  async head(key: string, versionId?: string): Promise<{ contentType: string; size: number } | null> {
    this.ops.push({ op: 'head', key });
    const found = this.lookup(key, versionId);
    return found ? { contentType: found.contentType, size: found.bytes.length } : null;
  }

  private lookup(key: string, versionId?: string): StoredObject | undefined {
    return versionId === undefined ? this.objects.get(key) : this.versions.get(key)?.get(versionId);
  }

  async put(key: string, object: StoredObject): Promise<void> {
    this.ops.push({ op: 'put', key });
    if (this.failAllPuts) throw this.failAllPuts;
    const remaining = this.putFailures.get(key) ?? 0;
    if (remaining > 0) {
      this.putFailures.set(key, remaining - 1);
      throw new Error(`FakeS3 PUT ${key}: injected failure.`);
    }
    this.seed(key, object);
  }

  async delete(key: string): Promise<void> {
    this.ops.push({ op: 'delete', key });
    this.objects.delete(key);
    this.versions.delete(key);
    this.latestVersion.delete(key);
  }

  async list(prefix: string): Promise<string[]> {
    this.ops.push({ op: 'list', key: prefix });
    if (!prefix) throw new Error('S3 list needs a nonempty prefix.');
    return [...this.objects.keys()].filter((key) => key.startsWith(prefix)).sort();
  }
}

const escapeXml = (value: string): string => value
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&apos;');

const bodyBytes = (body: unknown): Uint8Array => {
  if (body == null) return new Uint8Array(0);
  if (typeof body === 'string') return new TextEncoder().encode(body);
  if (body instanceof Uint8Array) return body;
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  throw new Error('FakeS3 cannot read this request body.');
};

/**
 * A `fetch` replacement backed by `fake`. It verifies the SigV4 framing
 * (Authorization scope, signed headers, payload hash) and records which
 * identity key each operation used, so tests can assert raw reads use the
 * reader key only. Writes with anything but the writer key get `403`.
 */
export const createFakeS3Fetch = (
  fake: FakeS3Store,
  options: { endpoint: string; bucket: string; writerKey: string; readerKey: string },
): typeof fetch & { requests: FakeS3Request[] } => {
  const requests: FakeS3Request[] = [];
  const endpoint = options.endpoint.replace(/\/+$/, '');
  // A versioned bucket: every accepted write becomes an immutable version, and
  // a read with `versionId` answers those exact bytes even after a newer write
  // replaced the key, which is what a pinned release depends on.

  // M4 wiring fake: multipart staging sessions and server-side copies, so
  // the staged publication path runs end to end over this transport.
  const multiparts = new Map<string, { key: string; contentType: string; parts: Map<number, Uint8Array> }>();
  let multipartSeq = 0;
  const parseCopySource = (value: string): { key: string; versionId: string } | undefined => {
    const [pathPart, queryPart] = value.replace(/^\//, '').split('?', 2);
    const segments = pathPart.split('/').map((segment) => decodeURIComponent(segment));
    const versionId = new URLSearchParams(queryPart ?? '').get('versionId');
    if (segments[0] !== options.bucket || !versionId) return undefined;
    return { key: segments.slice(1).join('/'), versionId };
  };

  const fetchFn = (async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    if (`${url.protocol}//${url.host}` !== endpoint) {
      return new Response('UnknownEndpoint', { status: 400 });
    }
    const segments = url.pathname.split('/').filter((segment) => segment !== '');
    const bucket = segments[0];
    if (bucket !== options.bucket) return new Response('NoSuchBucket', { status: 404 });
    const key = segments.slice(1).map((segment) => decodeURIComponent(segment)).join('/');
    const headers = new Headers(init?.headers);
    const authorization = headers.get('authorization') ?? '';
    const credential = authorization.match(/Credential=([^/,]+)\//)?.[1] ?? '';
    const scope = authorization.match(/Credential=[^/]+\/([^,]+),/)?.[1] ?? '';
    if (!authorization.startsWith('AWS4-HMAC-SHA256 ') || !credential || !scope) {
      return new Response('MissingAuthentication', { status: 403 });
    }
    if (credential !== options.writerKey && credential !== options.readerKey) {
      return new Response('AccessDenied', { status: 403 });
    }
    if (!/^[0-9]{8}\/[^/]+\/s3\/aws4_request$/.test(scope)) {
      return new Response('BadScope', { status: 403 });
    }
    const signedHeaders = authorization.match(/SignedHeaders=([^,]+),/)?.[1] ?? '';
    for (const required of ['host', 'x-amz-content-sha256', 'x-amz-date']) {
      if (!signedHeaders.split(';').includes(required)) return new Response('UnsignedHeader', { status: 403 });
    }
    const body = bodyBytes(init?.body);
    const payloadHash = headers.get('x-amz-content-sha256') ?? '';
    if (payloadHash !== createHash('sha256').update(body).digest('hex')) {
      return new Response('PayloadHashMismatch', { status: 400 });
    }
    const method = (init?.method ?? 'GET').toUpperCase();
    if (credential !== options.writerKey && (method === 'POST' || url.searchParams.has('partNumber') || url.searchParams.has('uploadId'))) {
      return new Response('AccessDenied', { status: 403 });
    }
    if (method === 'POST' && url.searchParams.has('uploads')) {
      const uploadId = `multipart-${++multipartSeq}`;
      multiparts.set(uploadId, { key, contentType: headers.get('content-type') ?? 'application/octet-stream', parts: new Map() });
      return new Response('<?xml version="1.0" encoding="UTF-8"?>' +
        '<InitiateMultipartUploadResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">' +
        `<Bucket>${escapeXml(options.bucket)}</Bucket><Key>${escapeXml(key)}</Key><UploadId>${uploadId}</UploadId>` +
        '</InitiateMultipartUploadResult>', { headers: { 'content-type': 'application/xml' } });
    }
    const uploadIdParam = url.searchParams.get('uploadId');
    if (method === 'PUT' && uploadIdParam && url.searchParams.has('partNumber')) {
      const session = multiparts.get(uploadIdParam);
      if (!session) return new Response('<Error><Code>NoSuchUpload</Code></Error>', { status: 404, headers: { 'content-type': 'application/xml' } });
      const partNumber = Number(url.searchParams.get('partNumber'));
      session.parts.set(partNumber, new Uint8Array(body));
      return new Response(null, { status: 200, headers: { etag: `"part-${partNumber}"` } });
    }
    if (method === 'POST' && uploadIdParam) {
      const session = multiparts.get(uploadIdParam);
      if (!session) return new Response('<Error><Code>NoSuchUpload</Code></Error>', { status: 404, headers: { 'content-type': 'application/xml' } });
      const text = new TextDecoder().decode(body);
      const numbers = [...text.matchAll(/<PartNumber>(\d+)<\/PartNumber>/g)].map((match) => Number(match[1]));
      const assembled = Buffer.concat(numbers.map((n) => Buffer.from(session.parts.get(n) ?? new Uint8Array(0))));
      multiparts.delete(uploadIdParam);
      fake.seed(session.key, { contentType: session.contentType, bytes: new Uint8Array(assembled) });
      return new Response('<?xml version="1.0" encoding="UTF-8"?>' +
        '<CompleteMultipartUploadResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">' +
        `<Bucket>${escapeXml(options.bucket)}</Bucket><Key>${escapeXml(session.key)}</Key><ETag>"complete"</ETag>` +
        '</CompleteMultipartUploadResult>', { headers: { 'content-type': 'application/xml',
          'x-amz-version-id': fake.lastVersionOf(session.key) ?? '' } });
    }
    if (method === 'DELETE' && uploadIdParam) {
      multiparts.delete(uploadIdParam);
      return new Response(null, { status: 204 });
    }
    const isList = method === 'GET' && url.searchParams.get('list-type') === '2';
    const op: FakeS3Op = isList ? 'LIST' : (method as FakeS3Op);
    const recordKey = isList ? (url.searchParams.get('prefix') ?? '') : key;
    requests.push({ op, key: recordKey, accessKey: credential, versionId: url.searchParams.get('versionId'),
      range: headers.get('range') });

    if (isList) {
      const listed = await fake.list(recordKey);
      const xml = '<?xml version="1.0" encoding="UTF-8"?>' +
        '<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">' +
        listed.map((name) => `<Contents><Key>${escapeXml(name)}</Key></Contents>`).join('') +
        '<IsTruncated>false</IsTruncated></ListBucketResult>';
      return new Response(xml, { headers: { 'content-type': 'application/xml' } });
    }
    if (method === 'PUT' || method === 'DELETE') {
      if (credential !== options.writerKey) return new Response('AccessDenied', { status: 403 });
      if (method === 'DELETE') {
        await fake.delete(key);
        return new Response(null, { status: 204 });
      }
      const copySource = headers.get('x-amz-copy-source');
      if (copySource) {
        const parsed = parseCopySource(copySource);
        const found = parsed ? fake.versions.get(parsed.key)?.get(parsed.versionId) : undefined;
        if (!parsed || !found) {
          return new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404, headers: { 'content-type': 'application/xml' } });
        }
        fake.seed(key, { contentType: found.contentType, bytes: found.bytes });
        return new Response('<?xml version="1.0" encoding="UTF-8"?>' +
          '<CopyObjectResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><ETag>"copy"</ETag>' +
          '<LastModified>2026-01-01T00:00:00.000Z</LastModified></CopyObjectResult>',
        { headers: { 'content-type': 'application/xml', 'x-amz-version-id': fake.lastVersionOf(key) ?? '' } });
      }
      if (headers.get('if-none-match') === '*' && fake.objects.has(key)) {
        return new Response('<Error><Code>PreconditionFailed</Code></Error>', {
          status: 412, headers: { 'content-type': 'application/xml' },
        });
      }
      try {
        await fake.put(key, {
          contentType: headers.get('content-type') ?? 'application/octet-stream',
          bytes: body,
        });
      } catch {
        return new Response('SlowDown', { status: 503 });
      }
      // The captured version is what a pinned publication reads back and serves.
      const stamped = fake.lastVersionOf(key);
      if (stamped === undefined) return new Response('SlowDown', { status: 503 });
      return new Response(null, { status: 200, headers: { 'x-amz-version-id': stamped } });
    }
    const versionId = url.searchParams.get('versionId') ?? undefined;
    if (method === 'HEAD') {
      const found = await fake.head(key, versionId);
      if (!found) return new Response('NoSuchKey', { status: 404 });
      return new Response(null, {
        headers: { 'content-type': found.contentType, 'content-length': String(found.size),
          'x-amz-version-id': versionId ?? fake.lastVersionOf(key) ?? 'null' },
      });
    }
    if (method === 'GET') {
      const found = await fake.get(key, versionId);
      if (!found) return new Response('NoSuchKey', { status: 404 });
      const total = found.bytes.length;
      const range = headers.get('range');
      const headersOut: Record<string, string> = {
        'content-type': found.contentType,
        'accept-ranges': 'bytes',
      };
      if (range === null) {
        return new Response(new Uint8Array(found.bytes), {
          headers: { ...headersOut, 'content-length': String(total) },
        });
      }
      const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
      const suffix = match?.[1] === '' ? Number(match[2]) : undefined;
      const start = suffix === undefined ? Number(match?.[1]) : Math.max(0, total - suffix);
      const end = suffix !== undefined || match?.[2] === '' ? total - 1 : Number(match?.[2]);
      if ((suffix !== undefined && (!Number.isSafeInteger(suffix) || suffix <= 0)) ||
        !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= total) {
        return new Response('InvalidRange', {
          status: 416,
          headers: { ...headersOut, 'content-range': `bytes */${total}` },
        });
      }
      const last = Math.min(end, total - 1);
      return new Response(new Uint8Array(found.bytes.slice(start, last + 1)), {
        status: 206,
        headers: {
          ...headersOut,
          'content-range': `bytes ${start}-${last}/${total}`,
          'content-length': String(last - start + 1),
        },
      });
    }
    return new Response('NotImplemented', { status: 501 });
  }) as typeof fetch & { requests: FakeS3Request[] };
  fetchFn.requests = requests;
  return fetchFn;
};
