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
};

export class FakeS3Store implements SiteObjectStorePort {
  readonly objects = new Map<string, StoredObject>();
  readonly ops: Array<{ op: 'get' | 'head' | 'put' | 'delete' | 'list'; key: string }> = [];
  /** Exact-key PUT failures remaining (interrupted publishes, index retries). */
  readonly putFailures = new Map<string, number>();
  failAllPuts: Error | null = null;

  failNextPut(key: string, times = 1): void {
    this.putFailures.set(key, (this.putFailures.get(key) ?? 0) + times);
  }

  async get(key: string): Promise<StoredObject | null> {
    this.ops.push({ op: 'get', key });
    const found = this.objects.get(key);
    return found ? { contentType: found.contentType, bytes: found.bytes.slice() } : null;
  }

  async head(key: string): Promise<{ contentType: string; size: number } | null> {
    this.ops.push({ op: 'head', key });
    const found = this.objects.get(key);
    return found ? { contentType: found.contentType, size: found.bytes.length } : null;
  }

  async put(key: string, object: StoredObject): Promise<void> {
    this.ops.push({ op: 'put', key });
    if (this.failAllPuts) throw this.failAllPuts;
    const remaining = this.putFailures.get(key) ?? 0;
    if (remaining > 0) {
      this.putFailures.set(key, remaining - 1);
      throw new Error(`FakeS3 PUT ${key}: injected failure.`);
    }
    this.objects.set(key, { contentType: object.contentType, bytes: object.bytes.slice() });
  }

  async delete(key: string): Promise<void> {
    this.ops.push({ op: 'delete', key });
    this.objects.delete(key);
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
    const isList = method === 'GET' && url.searchParams.get('list-type') === '2';
    const op: FakeS3Op = isList ? 'LIST' : (method as FakeS3Op);
    const recordKey = isList ? (url.searchParams.get('prefix') ?? '') : key;
    requests.push({ op, key: recordKey, accessKey: credential });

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
      try {
        await fake.put(key, {
          contentType: headers.get('content-type') ?? 'application/octet-stream',
          bytes: body,
        });
      } catch {
        return new Response('SlowDown', { status: 503 });
      }
      return new Response(null, { status: 200 });
    }
    if (method === 'HEAD') {
      const found = await fake.head(key);
      if (!found) return new Response('NoSuchKey', { status: 404 });
      return new Response(null, {
        headers: { 'content-type': found.contentType, 'content-length': String(found.size) },
      });
    }
    if (method === 'GET') {
      const found = await fake.get(key);
      if (!found) return new Response('NoSuchKey', { status: 404 });
      // As S3 does: the length is always announced, and a range is answered as one.
      const size = found.bytes.length;
      const range = /^bytes=(\d+)-(\d+)$/.exec(headers.get('range') ?? '');
      if (!range) {
        return new Response(new Uint8Array(found.bytes), {
          headers: { 'content-type': found.contentType, 'content-length': String(size) },
        });
      }
      const [start, end] = [Number(range[1]), Math.min(Number(range[2]), size - 1)];
      if (start > end) return new Response('InvalidRange', { status: 416 });
      return new Response(new Uint8Array(found.bytes.subarray(start, end + 1)), { status: 206, headers: {
        'content-type': found.contentType, 'content-length': String(end - start + 1), 'content-range': `bytes ${start}-${end}/${size}`,
      } });
    }
    return new Response('NotImplemented', { status: 501 });
  }) as typeof fetch & { requests: FakeS3Request[] };
  fetchFn.requests = requests;
  return fetchFn;
};
