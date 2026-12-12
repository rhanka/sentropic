import { createHash, createHmac } from 'node:crypto';
import type { PageSummary } from '../../core/src/ports/pages.ts';
import type {
  BlobRange,
  PageMetadata,
  PinnedReleaseReaderPort,
  ReleaseFileStream,
  ReleaseReaderPort,
  SiteActor,
  SiteObjectStorePort,
  StoredObject,
} from '../ports.ts';

// Pure-Node SigV4 S3 clients for an OVH S3-compatible bucket.
//
// Two identities share one bucket layout under a tier prefix (`preprod`
// or `prod`): a WRITER used by the site for publishing, and a READER used
// by raw to serve release files. Raw release bytes always go through the
// reader key. The site checks nominations with the writer-backed store.
//
// Key layout (all keys are relative to the bucket):
// - `<prefix>/pages/<page-id>/releases/<release-id>/files/<path>` release bytes
// - `<prefix>/pages/<page-id>/meta.json` page metadata (written after files)
// - `<prefix>/users/<user-key>/pages/<page-id>.json` owner index (written last)
// - `<prefix>/pages/<page-id>/comments/<iso-ts>-<comment-id>.json` comments
// - `<prefix>/pages/<page-id>/access/<grant-id>.json` nominative grants
//
// `user-key` is lowercase hex `sha256(iss + "\0" + sub)`.

export const S3_LIST_LIMIT = 1000;
const S3_LIST_PAGE_CAP = 100;

const textEncoder = new TextEncoder();

const rfc3986Encode = (value: string): string =>
  encodeURIComponent(value).replace(/[!'()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);

const sha256Hex = (data: Uint8Array | string): string => createHash('sha256').update(data).digest('hex');

const toBytes = (data: Uint8Array | string | null | undefined): Uint8Array => {
  if (data == null) return new Uint8Array(0);
  if (typeof data === 'string') return textEncoder.encode(data);
  return data;
};

export type S3Credentials = { accessKey: string; secretKey: string };

export type S3Config = {
  endpoint: string;
  region: string;
  bucket: string;
  /** Tier prefix, e.g. `preprod` or `prod`. */
  prefix: string;
  writer: S3Credentials;
  reader: S3Credentials;
};

export type SignedS3Request = {
  url: string;
  headers: Record<string, string>;
  payloadHash: string;
  authorization: string;
};

const formatAmzDate = (date: Date): string =>
  date.toISOString().replace(/[-:]|\.\d{3}/g, '');

/**
 * Sign one S3 request with SigV4 (header auth, `s3` service). The query is
 * supplied as explicit pairs so canonical encoding never round-trips
 * through URL parsing. Extra headers join the signed set; `content-type`
 * and friends stay unsigned.
 */
export function signS3Request(input: {
  method: string;
  /** Base URL without a query string. */
  url: string | URL;
  query?: ReadonlyArray<readonly [string, string]>;
  region: string;
  accessKey: string;
  secretKey: string;
  payload?: Uint8Array | string | null;
  headers?: Record<string, string>;
  amzDate?: string;
}): SignedS3Request {
  const base = String(input.url);
  if (base.includes('?')) throw new Error('signS3Request takes the query separately, not in the URL.');
  const url = new URL(base);
  const body = toBytes(input.payload);
  const payloadHash = sha256Hex(body);
  const amzDate = input.amzDate ?? formatAmzDate(new Date());
  const values: Record<string, string> = {
    host: url.host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
  };
  for (const [name, value] of Object.entries(input.headers ?? {})) {
    values[name.toLowerCase().trim()] = String(value).trim().replace(/\s+/g, ' ');
  }
  const signedNames = Object.keys(values).sort();
  const pairs = (input.query ?? []).map(([k, v]) => `${rfc3986Encode(k)}=${rfc3986Encode(v)}`).sort();
  const canonicalQuery = pairs.join('&');
  const canonicalPath = url.pathname.split('/').map((segment) => {
    try {
      return rfc3986Encode(decodeURIComponent(segment));
    } catch {
      return rfc3986Encode(segment);
    }
  }).join('/');
  const canonicalHeaders = signedNames.map((name) => `${name}:${values[name]}\n`).join('');
  const canonicalRequest = [
    input.method.toUpperCase(), canonicalPath, canonicalQuery,
    canonicalHeaders, signedNames.join(';'), payloadHash,
  ].join('\n');
  const dateStamp = amzDate.slice(0, 8);
  const scope = `${dateStamp}/${input.region}/s3/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n');
  const hmac = (key: Uint8Array | string, data: string): Uint8Array =>
    createHmac('sha256', key).update(data).digest();
  const signingKey = hmac(
    hmac(hmac(hmac(`AWS4${input.secretKey}`, dateStamp), input.region), 's3'), 'aws4_request',
  );
  const signature = createHmac('sha256', signingKey).update(stringToSign).digest('hex');
  const authorization =
    `AWS4-HMAC-SHA256 Credential=${input.accessKey}/${scope}, ` +
    `SignedHeaders=${signedNames.join(';')}, Signature=${signature}`;
  return {
    url: canonicalQuery ? `${base}?${canonicalQuery}` : base,
    headers: { ...values, authorization },
    payloadHash,
    authorization,
  };
}

export type FetchFn = typeof fetch;

export type S3RetryOptions = {
  /** Maximum attempts in total per request (default: 4). */
  attempts?: number;
  /** Delay function between attempts (default: setTimeout). */
  sleep?: (ms: number) => Promise<void>;
};

export type S3StoreConfig = {
  endpoint: string;
  region: string;
  bucket: string;
  /** Tier prefix, e.g. `preprod` or `prod`. */
  prefix: string;
  accessKey: string;
  secretKey: string;
  fetchFn?: FetchFn;
  retry?: S3RetryOptions;
  /** Clock used for SigV4 request timestamps (default: current time). */
  now?: () => Date;
};

type RetryPolicy = {
  attempts: number;
  sleep: (ms: number) => Promise<void>;
};

type ResolvedStoreConfig = Required<Omit<S3StoreConfig, 'fetchFn' | 'retry' | 'now'>> & {
  prefix: string;
  fetchFn: FetchFn;
  retry: RetryPolicy;
  now: () => Date;
};

const DEFAULT_RETRY_ATTEMPTS = 4;
const RETRY_BASE_DELAY_MS = 200;
const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504]);
const RETRYABLE_ERROR_CODES = new Set([
  'ECONNRESET',
  'ETIMEDOUT',
  'ECONNREFUSED',
  'ECONNABORTED',
  'EPIPE',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'EAI_AGAIN',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_CLOSED',
  'UND_ERR_DESTROYED',
]);

const RETRYABLE_SOCKET_MESSAGE = /\b(socket hang up|other side closed)\b/i;

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

const retryDelayMs = (attempt: number): number => {
  // Exponential backoff caps of 200 ms, 400 ms, 800 ms with full jitter.
  const cap = RETRY_BASE_DELAY_MS * 2 ** attempt;
  return Math.min(cap, Math.floor(Math.random() * (cap + 1)));
};

const classifyErrorNode = (node: unknown): 'abort' | 'retry' | 'next' => {
  if (typeof node !== 'object' || node === null) return 'next';
  const record = node as { name?: unknown; code?: unknown; message?: unknown; cause?: unknown };
  if (record.name === 'AbortError' || record.code === 'ABORT_ERR' || record.code === 'UND_ERR_ABORTED') {
    return 'abort';
  }
  if (node instanceof TypeError) {
    if (record.cause == null) {
      return typeof node.message === 'string' && /^fetch failed\b/i.test(node.message) ? 'retry' : 'next';
    }
    return 'next';
  }
  if (record.name === 'TimeoutError' || record.name === 'SocketError') return 'retry';
  if (typeof record.code === 'string' && RETRYABLE_ERROR_CODES.has(record.code)) return 'retry';
  if (record.code == null && typeof record.message === 'string' && RETRYABLE_SOCKET_MESSAGE.test(record.message)) {
    return 'retry';
  }
  return 'next';
};

const isRetryableFetchError = (error: unknown): boolean => {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current != null; depth += 1) {
    const decision = classifyErrorNode(current);
    if (decision === 'abort') return false;
    if (decision === 'retry') return true;
    current = typeof current === 'object' ? (current as { cause?: unknown }).cause : undefined;
  }
  return false;
};

export const normalizeTierPrefix = (prefix: string): string => prefix.split('/').filter(Boolean).join('/');

const normalizePrefix = normalizeTierPrefix;

const checkStoreConfig = (config: S3StoreConfig): ResolvedStoreConfig => {
  const endpoint = config.endpoint.replace(/\/+$/, '');
  const prefix = normalizePrefix(config.prefix);
  if (!endpoint || !/^https?:\/\//.test(endpoint)) throw new Error('S3 endpoint must be an http(s) URL.');
  if (!config.region) throw new Error('S3 region is required.');
  if (!config.bucket || config.bucket.includes('/')) throw new Error('S3 bucket is required.');
  if (!prefix) throw new Error('S3 tier prefix is required.');
  if (!config.accessKey || !config.secretKey) throw new Error('S3 credentials are required.');
  const attempts = config.retry?.attempts ?? DEFAULT_RETRY_ATTEMPTS;
  if (!Number.isSafeInteger(attempts) || attempts < 1) {
    throw new Error('S3 retry attempts must be a positive integer.');
  }
  return {
    endpoint,
    region: config.region,
    bucket: config.bucket,
    prefix,
    accessKey: config.accessKey,
    secretKey: config.secretKey,
    fetchFn: config.fetchFn ?? fetch,
    retry: {
      attempts,
      sleep: config.retry?.sleep ?? defaultSleep,
    },
    now: config.now ?? (() => new Date()),
  };
};

const keyUrl = (config: { endpoint: string; bucket: string }, key: string): string =>
  `${config.endpoint}/${config.bucket}/${key.split('/').map(rfc3986Encode).join('/')}`;

const s3Error = async (method: string, key: string, res: Response): Promise<never> => {
  const text = await res.text().catch(() => '');
  throw new Error(`S3 ${method} ${key}: HTTP ${res.status}${text ? ` ${text.slice(0, 200)}` : ''}`);
};

/** Lowercase hex `sha256(iss + "\0" + sub)`; safe to embed in S3 keys. */
const nulSeparator = String.fromCharCode(0);

export const userKeyFor = (iss: string, sub: string): string =>
  sha256Hex(iss + nulSeparator + sub);

export const pagePrefix = (prefix: string, pageId: string): string => `${prefix}/pages/${pageId}`;

export const releasePrefix = (prefix: string, pageId: string, releaseId: string): string =>
  `${pagePrefix(prefix, pageId)}/releases/${releaseId}`;

export const releaseFileKey = (prefix: string, pageId: string, releaseId: string, path: string): string =>
  `${releasePrefix(prefix, pageId, releaseId)}/files/${path}`;

export const pageMetaKey = (prefix: string, pageId: string): string => `${pagePrefix(prefix, pageId)}/meta.json`;

export const userPagesPrefix = (prefix: string, userKey: string): string => `${prefix}/users/${userKey}/pages`;

export const userPageKey = (prefix: string, userKey: string, pageId: string): string =>
  `${userPagesPrefix(prefix, userKey)}/${pageId}.json`;

export const commentsPrefix = (prefix: string, pageId: string): string =>
  `${pagePrefix(prefix, pageId)}/comments`;

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

/** Page, release and comment ids travel inside key segments, so they stay slash-free. */
export const assertSafeId = (kind: string, value: string): void => {
  if (!SAFE_ID.test(value)) throw new Error(`${kind} is outside the S3 key layout.`);
};

const hasControlChars = (value: string): boolean => {
  for (const part of value) {
    const code = part.codePointAt(0) ?? 0;
    if (code < 32 || code === 127) return true;
  }
  return false;
};

const assertSafeRelPath = (value: string): void => {
  if (!value || value.startsWith('/') || value.includes('\\')) {
    throw new Error('Release file path is outside the S3 key layout.');
  }
  for (const segment of value.split('/')) {
    if (!segment || segment === '.' || segment === '..' || segment.includes(':') || /[%?#]/.test(segment) ||
      hasControlChars(segment)) {
      throw new Error('Release file path is outside the S3 key layout.');
    }
  }
};

export type StoreErrorCode =
  | 'page_not_found'
  | 'page_corrupt'
  | 'forbidden'
  | 'page_limit';

export const codedError = (code: StoreErrorCode | string, message: string): Error & { code: string } =>
  Object.assign(new Error(message), { code });

const unescapeXml = (value: string): string => value
  .replace(/&(amp|lt|gt|quot|apos);/g, (_, name: string) =>
    ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" })[name] ?? _)
  .replace(/&#(\d+);/g, (_, digits: string) => String.fromCodePoint(Number(digits)))
  .replace(/&#x([0-9a-fA-F]+);/g, (_, digits: string) => String.fromCodePoint(parseInt(digits, 16)));

const parseListXml = (xml: string): { keys: string[]; truncated: boolean; nextToken: string | null } => {
  const keys: string[] = [];
  for (const match of xml.matchAll(/<Key>([\s\S]*?)<\/Key>/g)) keys.push(unescapeXml(match[1]));
  const truncated = /<IsTruncated>\s*true\s*<\/IsTruncated>/.test(xml);
  const token = xml.match(/<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/);
  return { keys, truncated, nextToken: token ? unescapeXml(token[1]) : null };
};

const signedFetch = async <T = undefined>(
  config: ResolvedStoreConfig,
  method: string,
  key: string,
  query: ReadonlyArray<readonly [string, string]> | undefined,
  body: Uint8Array | null,
  contentType: string | null,
  read?: (res: Response) => Promise<T>,
  extraHeaders?: Record<string, string>,
): Promise<{ res: Response; value: T | undefined }> => {
  const baseUrl = keyUrl(config, key);
  const { attempts, sleep } = config.retry;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    // Re-sign every attempt so x-amz-date and the SigV4 signature stay fresh.
    const { url, headers } = signS3Request({
      method,
      url: baseUrl,
      query,
      region: config.region,
      accessKey: config.accessKey,
      secretKey: config.secretKey,
      payload: body,
      headers: extraHeaders,
      amzDate: formatAmzDate(config.now()),
    });
    const hasMoreAttempts = attempt + 1 < attempts;
    try {
      const res = await config.fetchFn(url, {
        method,
        headers: { ...headers, ...(contentType ? { 'content-type': contentType } : {}) },
        body: (body ?? undefined) as BodyInit | undefined,
      });
      if (hasMoreAttempts && RETRYABLE_STATUSES.has(res.status)) {
        // Drain/cancel discarded retry responses so sockets are not leaked.
        try {
          await res.body?.cancel();
        } catch {}
      } else {
        const value = read && res.ok ? await read(res) : undefined;
        return { res, value };
      }
    } catch (error) {
      if (!hasMoreAttempts || !isRetryableFetchError(error)) {
        throw error;
      }
    }
    await sleep(retryDelayMs(attempt));
  }
  throw new Error('Unreachable S3 retry loop.');
};

/** Streams the response body through SHA-256: a stored object is never buffered to verify it. */
const digestOfResponse = async (res: Response): Promise<string> => {
  const hash = createHash('sha256');
  const reader = res.body?.getReader();
  if (reader) {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      hash.update(value);
    }
  }
  return `sha256:${hash.digest('hex')}`;
};

const STREAM_CHUNK_BYTES = 64 * 1024;

/**
 * Re-slices one object body into bounded chunks, one read in flight, cancel on
 * early exit. `limit` caps what a ranged read may ever yield, so an upstream
 * that streams past the requested span never reaches the caller.
 */
function splitBody(body: ReadableStream<Uint8Array> | null, limit?: number): AsyncIterable<Uint8Array> {
  const reader = body?.getReader();
  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    await reader?.cancel().catch(() => undefined);
    reader?.releaseLock();
  }
  async function* chunks(): AsyncGenerator<Uint8Array> {
    let served = 0;
    try {
      while (!closed && (limit === undefined || served < limit)) {
        const chunk = await reader?.read();
        if (closed) return;
        if (!chunk || chunk.done) {
          if (limit !== undefined) {
            throw codedError('pinned_range_incomplete', `S3 GET returned ${served} of ${limit} requested bytes.`);
          }
          return;
        }
        const { value } = chunk;
        const room = limit === undefined ? value.byteLength : Math.min(value.byteLength, limit - served);
        for (let offset = 0; offset < room; offset += STREAM_CHUNK_BYTES) {
          yield value.subarray(offset, Math.min(offset + STREAM_CHUNK_BYTES, room));
        }
        served += room;
      }
    } finally {
      await close();
    }
  }
  const stream = chunks();
  return { [Symbol.asyncIterator]: () => ({
    next: () => stream.next(),
    async return() {
      await close();
      return stream.return(undefined);
    },
  }) };
}

/** A header-declared byte length; absent, blank or non-numeric values declare none. */
function declaredLength(value: string | null): number | undefined {
  const text = value?.trim() ?? '';
  if (!/^\d+$/.test(text)) return undefined;
  const length = Number(text);
  return Number.isSafeInteger(length) ? length : undefined;
}

/**
 * The verified total length of one pinned object. A ranged request is only
 * served from a partial response whose Content-Range names exactly the bytes
 * asked for; a whole request only from a complete response that carries its
 * length. Every other answer is refused instead of being served as if it were
 * the requested bytes.
 */
async function verifiedLength(res: Response, key: string, range: BlobRange | undefined): Promise<number> {
  const refuse = async (detail: string): Promise<never> => {
    await res.body?.cancel().catch(() => undefined);
    throw codedError('pinned_range_unverified', `S3 GET ${key}: ${detail}.`);
  };
  if (range === undefined) {
    if (res.status !== 200) return refuse(`whole-version read answered ${res.status}`);
    const length = declaredLength(res.headers.get('content-length'));
    return length === undefined ? refuse('response carries no content length') : length;
  }
  if (res.status !== 206) return refuse(`ranged read answered ${res.status} instead of a partial response`);
  const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(res.headers.get('content-range')?.trim() ?? '');
  if (!match) return refuse('partial response carries no verified Content-Range');
  const [start, end, total] = [Number(match[1]), Number(match[2]), Number(match[3])];
  if (![start, end, total].every(Number.isSafeInteger)) {
    return refuse(`Content-Range ${match[1]}-${match[2]}/${match[3]} carries a length that is not a safe integer`);
  }
  if (start !== range.start || end !== range.endInclusive) {
    return refuse(`Content-Range ${match[1]}-${match[2]} does not match bytes ${range.start}-${range.endInclusive}`);
  }
  const lengthHeader = res.headers.get('content-length');
  if (lengthHeader !== null) {
    const declared = declaredLength(lengthHeader);
    if (declared === undefined) return refuse('partial response carries an invalid Content-Length');
    if (declared !== end - start + 1) {
      return refuse(`Content-Length ${declared} does not match the ${end - start + 1} bytes of the requested span`);
    }
  }
  return total > end ? total : refuse(`Content-Range total ${total} cannot contain the requested span`);
}

/** How much of a 200 answer is inspected for an embedded error or its result. */
const OPERATION_ANSWER_BYTES = 32 * 1024;

/**
 * Reads at most `limit` bytes of a response body as text, then releases the
 * reader: the rest of the answer is cancelled so no socket outlives the call.
 * The bound is hard — a chunk that straddles it is cut, never kept whole, so
 * the inspection cannot be stretched by the answer's own buffering.
 */
async function readBoundedText(res: Response, limit: number): Promise<{ text: string; truncated: boolean }> {
  const reader = res.body?.getReader();
  if (reader === undefined) return { text: '', truncated: false };
  const decoder = new TextDecoder();
  let text = '';
  let total = 0;
  try {
    while (total < limit) {
      const { done, value } = await reader.read();
      if (done === true) return { text: text + decoder.decode(), truncated: false };
      const room = Math.min(value.byteLength, limit - total);
      text += decoder.decode(value.subarray(0, room), { stream: true });
      total += room;
      if (room < value.byteLength) return { text: text + decoder.decode(), truncated: true };
    }
    // The bound is reached exactly: the answer may still hold the rest of its
    // document, so the caller is told the head was cut rather than complete.
    return { text: text + decoder.decode(), truncated: !(await reader.read()).done };
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

/**
 * M4 wiring — S3 answers a server-side copy or a multipart completion with
 * `200 OK` and an `<Error>` document when the operation failed (design r2
 * §4.4). The status alone does not prove the object was written, and neither
 * does an answer that stops before its result document ends: the bounded head
 * must carry the operation's own complete result, so a truncated or partial
 * answer is refused instead of being read as success.
 */
async function assertOperationResult(operation: string, key: string, res: Response, root: string): Promise<void> {
  const { text, truncated } = await readBoundedText(res, OPERATION_ANSWER_BYTES);
  if (text.includes('<Error>')) {
    const code = /<Code>([\s\S]*?)<\/Code>/.exec(text)?.[1];
    const message = /<Message>([\s\S]*?)<\/Message>/.exec(text)?.[1];
    throw codedError('s3_embedded_error', `S3 ${operation} ${key}: ${
      code === undefined ? 'an embedded error document' : unescapeXml(code)
    }: ${message === undefined ? 'no message' : unescapeXml(message)}.`);
  }
  const complete = new RegExp(`<${root}(?:\\s[^>]*)?/>|<${root}(?:\\s[^>]*)?>[\\s\\S]*</${root}>`).test(text);
  if (!complete) {
    throw codedError('s3_incomplete_answer',
      `S3 ${operation} ${key}: the answer carries no complete <${root}> document${truncated ? ' within its bound' : ''}.`);
  }
}

export type PinnedSiteStore = SiteObjectStorePort & { putPinned: NonNullable<SiteObjectStorePort['putPinned']> };
export type PinnedReleaseReader = PinnedReleaseReaderPort;

/** Writer-backed object store: `GET/HEAD/PUT/DELETE` plus prefix-scoped `LIST`. */
export function createSiteStore(raw: S3StoreConfig): PinnedSiteStore {
  const config = checkStoreConfig(raw);
  const scoped = (prefix: string): string => {
    if (!prefix) throw new Error('S3 list needs a nonempty prefix.');
    return prefix.startsWith(`${config.prefix}/`) ? prefix : `${config.prefix}/${prefix}`;
  };
  return {
    async get(key: string): Promise<StoredObject | null> {
      const { res, value } = await signedFetch(
        config,
        'GET',
        key,
        undefined,
        null,
        null,
        async (response): Promise<StoredObject> => ({
          contentType: response.headers.get('content-type') ?? 'application/octet-stream',
          bytes: new Uint8Array(await response.arrayBuffer()),
        }),
      );
      if (res.status === 404) return null;
      if (!res.ok) await s3Error('GET', key, res);
      return value as StoredObject;
    },
    async head(key: string): Promise<{ contentType: string; size: number } | null> {
      const { res } = await signedFetch(config, 'HEAD', key, undefined, null, null);
      if (res.status === 404) return null;
      if (!res.ok) await s3Error('HEAD', key, res);
      const size = Number(res.headers.get('content-length'));
      if (!Number.isSafeInteger(size) || size < 0) throw new Error(`S3 HEAD ${key}: bad content-length.`);
      return { contentType: res.headers.get('content-type') ?? 'application/octet-stream', size };
    },
    async put(key: string, object: StoredObject): Promise<void> {
      const { res } = await signedFetch(config, 'PUT', key, undefined, object.bytes, object.contentType);
      if (!res.ok) await s3Error('PUT', key, res);
    },
    async putPinned(key: string, object: StoredObject): Promise<{ versionId: string; sha256: string; byteLength: number }> {
      const { res } = await signedFetch(config, 'PUT', key, undefined, object.bytes, object.contentType);
      if (!res.ok) await s3Error('PUT', key, res);
      const versionId = res.headers.get('x-amz-version-id');
      if (!versionId) throw new Error(`S3 PUT ${key}: bucket versioning is required for pinned publications.`);
      const expected = `sha256:${sha256Hex(object.bytes)}`;
      // Read the captured version back: the publication is only pinned once the stored bytes match.
      const readBack = await signedFetch(config, 'GET', key, [['versionId', versionId]], null, null, digestOfResponse);
      if (!readBack.res.ok) await s3Error('GET', key, readBack.res);
      if (readBack.value !== expected) {
        throw new Error(`S3 PUT ${key}: stored digest ${readBack.value} != ${expected} for version ${versionId}.`);
      }
      return { versionId, sha256: expected, byteLength: object.bytes.byteLength };
    },
    async copyPinned(input: { sourceKey: string; sourceVersionId: string; destKey: string;
      contentType?: string }): Promise<{ versionId: string }> {
      const copySource = `/${config.bucket}/${input.sourceKey.split('/').map((segment) => encodeURIComponent(segment)).join('/')}?versionId=${encodeURIComponent(input.sourceVersionId)}`;
      // A copy keeps the source metadata by default, which would file every
      // finalised release under the staging object's type. The validated
      // release file names the destination type, so the metadata is replaced.
      const headers: Record<string, string> = { 'x-amz-copy-source': copySource };
      if (input.contentType !== undefined) headers['x-amz-metadata-directive'] = 'REPLACE';
      const { res } = await signedFetch(config, 'PUT', input.destKey, undefined, null,
        input.contentType ?? null, undefined, headers);
      if (!res.ok) await s3Error('COPY', input.destKey, res);
      await assertOperationResult('COPY', input.destKey, res, 'CopyObjectResult');
      // M14: the copy answer is the only operation-bound identity. Reading the
      // version back with a HEAD would name whatever version the key carries
      // now — a concurrent write included — and the withdrawal of a failed
      // attempt would then remove the wrong bytes.
      const versionId = res.headers.get('x-amz-version-id');
      if (!versionId || versionId === 'null') {
        throw new Error(`S3 COPY ${input.destKey}: the answer names no version; ` +
          'bucket versioning is required for staged publications.');
      }
      return { versionId };
    },
    async openPinned(key: string, versionId: string) {
      const { res } = await signedFetch(config, 'GET', key, [['versionId', versionId]], null, null);
      if (res.status === 404) return null;
      if (!res.ok) await s3Error('GET', key, res);
      const total = await verifiedLength(res, key, undefined);
      return {
        contentType: res.headers.get('content-type') ?? 'application/octet-stream',
        size: total,
        stream: splitBody(res.body),
      };
    },
    async delete(key: string): Promise<void> {
      const { res } = await signedFetch(config, 'DELETE', key, undefined, null, null);
      if (res.status === 404) return;
      if (!res.ok) await s3Error('DELETE', key, res);
    },
    async deleteVersion(key: string, versionId: string): Promise<void> {
      // A versioned delete marks the key, which would hide — and leave in
      // place — every earlier version behind the key. Removing the exact
      // version is the only way to withdraw a copy this attempt made.
      if (!versionId) throw new Error(`S3 DELETE ${key}: a version identity is required.`);
      const { res } = await signedFetch(config, 'DELETE', key, [['versionId', versionId]], null, null);
      if (res.status === 404) return;
      if (!res.ok) await s3Error('DELETE', key, res);
    },
    async list(prefix: string): Promise<string[]> {
      const full = scoped(prefix);
      const keys: string[] = [];
      let token: string | null = null;
      for (let page = 0; page < S3_LIST_PAGE_CAP; page += 1) {
        const query: Array<readonly [string, string]> = [
          ['list-type', '2'],
          ['prefix', full],
          ['max-keys', String(S3_LIST_LIMIT)],
          ...(token ? [['continuation-token', token] as const] : []),
        ];
        const { res, value } = await signedFetch(
          config,
          'GET',
          '',
          query,
          null,
          null,
          (response) => response.text(),
        );
        if (!res.ok) await s3Error('LIST', full, res);
        const parsed = parseListXml(value ?? '');
        for (const key of parsed.keys) {
          // Belt and braces: never leak keys outside the requested scope.
          if (key.startsWith(full)) keys.push(key);
        }
        if (!parsed.truncated) return keys;
        if (!parsed.nextToken || parsed.nextToken === token) throw new Error(`S3 LIST ${full}: invalid pagination token.`);
        token = parsed.nextToken;
      }
      throw new Error(`S3 LIST ${full}: too many pages.`);
    },
  };
}

const escapeXmlText = (value: string): string =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * M4 wiring — remote staging over the same signed-fetch transport (design r2
 * §4.4/§4.5): one multipart upload per staged object, parts appended in
 * order, the sealed version captured at completion, and version-pinned range
 * reads for ZIP random access. Nothing here buffers a whole object.
 */
export function createS3StagingPort(raw: S3StoreConfig): import('./staging.ts').StagingPort {
  const config = checkStoreConfig(raw);
  /**
   * The version a write captured, as its own answer names it (M14). A HEAD of
   * the key would attribute whatever version the key carries now to this
   * attempt, which is not an identity a withdrawal may act on.
   */
  const versionOf = (key: string, operation: string, header: string | null): string => {
    if (!header || header === 'null') {
      throw new Error(`S3 ${operation} ${key}: the answer names no version; ` +
        'bucket versioning is required for staged publications.');
    }
    return header;
  };
  return {
    async open({ key, contentType }) {
      let uploadId: string | undefined;
      let settled = false;
      const parts: Array<{ partNumber: number; etag: string }> = [];
      const ensure = async (): Promise<string> => {
        if (uploadId !== undefined) return uploadId;
        const { res, value } = await signedFetch(config, 'POST', key, [['uploads', '']], null, contentType,
          (response) => response.text());
        if (!res.ok) await s3Error('POST', key, res);
        const match = /<UploadId>([\s\S]*?)<\/UploadId>/.exec(value ?? '');
        if (!match) throw new Error(`S3 multipart initiate ${key}: no UploadId returned.`);
        uploadId = unescapeXml(match[1]);
        return uploadId;
      };
      return {
        async append(chunk) {
          const id = await ensure();
          const partNumber = parts.length + 1;
          const { res } = await signedFetch(config, 'PUT', key,
            [['partNumber', String(partNumber)], ['uploadId', id]], chunk, null);
          if (!res.ok) await s3Error('PUT', key, res);
          const etag = res.headers.get('etag');
          if (!etag) throw new Error(`S3 UploadPart ${key}#${partNumber}: missing ETag.`);
          parts.push({ partNumber, etag });
        },
        async commit() {
          if (parts.length === 0) {
            const { res } = await signedFetch(config, 'PUT', key, undefined, new Uint8Array(0), contentType);
            if (!res.ok) await s3Error('PUT', key, res);
            settled = true;
            return { versionId: versionOf(key, 'PUT', res.headers.get('x-amz-version-id')) };
          }
          const id = await ensure();
          const body = textEncoder.encode('<?xml version="1.0" encoding="UTF-8"?>' +
            `<CompleteMultipartUpload>${parts.map((part) =>
              `<Part><PartNumber>${part.partNumber}</PartNumber><ETag>${escapeXmlText(part.etag)}</ETag></Part>`).join('')}</CompleteMultipartUpload>`);
          const { res } = await signedFetch(config, 'POST', key, [['uploadId', id]], body, 'application/xml');
          if (!res.ok) await s3Error('POST', key, res);
          // A completion can answer 200 and still report a failed assembly, and
          // one that stops before its result document ends proves nothing, so
          // the complete answer is inspected before the attempt is sealed.
          await assertOperationResult('POST', key, res, 'CompleteMultipartUploadResult');
          settled = true;
          return { versionId: versionOf(key, 'multipart completion', res.headers.get('x-amz-version-id')) };
        },
        async abort() {
          if (settled || uploadId === undefined) return;
          settled = true;
          await signedFetch(config, 'DELETE', key, [['uploadId', uploadId]], null, null).catch(() => undefined);
        },
      };
    },
    async openSealed({ key, versionId }) {
      const { res } = await signedFetch(config, 'GET', key, [['versionId', versionId]], null, null);
      if (!res.ok) await s3Error('GET', key, res);
      await verifiedLength(res, key, undefined);
      return splitBody(res.body);
    },
    async openRange({ key, versionId, start, endInclusive }) {
      const range = { start, endInclusive };
      const { res } = await signedFetch(config, 'GET', key, [['versionId', versionId]], null, null, undefined,
        { range: `bytes=${start}-${endInclusive}` });
      if (!res.ok) await s3Error('GET', key, res);
      await verifiedLength(res, key, range);
      return { byteLength: endInclusive - start + 1, stream: splitBody(res.body, endInclusive - start + 1) };
    },
    async discard({ key, versionId }) {
      const { res } = await signedFetch(config, 'DELETE', key,
        versionId === undefined ? undefined : [['versionId', versionId]], null, null);
      if (res.status === 404) return;
      if (!res.ok) await s3Error('DELETE', key, res);
    },
  };
}

/** Writer staging port from the environment (the copy's secrets are scrubbed). */
export function createS3StagingPortFromEnv(
  env: Record<string, string | undefined> = process.env,
  fetchFn?: FetchFn,
  retry?: S3RetryOptions,
): import('./staging.ts').StagingPort {
  const required = ['S3_ENDPOINT', 'S3_REGION', 'S3_BUCKET', 'S3_PREFIX', 'S3_WRITER_ACCESS_KEY', 'S3_WRITER_SECRET_KEY'];
  const missing = required.filter((name) => !env[name]);
  if (missing.length > 0) throw new Error(`Missing S3 configuration: ${missing.join(', ')}.`);
  const port = createS3StagingPort({
    endpoint: env.S3_ENDPOINT as string, region: env.S3_REGION as string, bucket: env.S3_BUCKET as string,
    prefix: env.S3_PREFIX as string, accessKey: env.S3_WRITER_ACCESS_KEY as string,
    secretKey: env.S3_WRITER_SECRET_KEY as string, fetchFn, retry,
  });
  delete env.S3_WRITER_SECRET_KEY;
  return port;
}

/**
 * Reader-backed release file access for raw. Only `GetObject` under the
 * tier `<prefix>/pages/{page}/releases/{release}/files/…`, signed with the
 * reader key.
 */
export function createReleaseReader(raw: S3StoreConfig): PinnedReleaseReader {
  const writer = createSiteStore(raw);
  const config = checkStoreConfig(raw);
  const prefix = normalizePrefix(raw.prefix);
  if (!prefix) throw new Error('S3 tier prefix is required.');
  return {
    async getFile(pageId: string, releaseId: string, path: string): Promise<StoredObject | null> {
      assertSafeId('page id', pageId);
      assertSafeId('release id', releaseId);
      assertSafeRelPath(path);
      return writer.get(releaseFileKey(prefix, pageId, releaseId, path));
    },
    async openFile(pageId: string, releaseId: string, path: string, input: { versionId: string;
      range?: { start: number; endInclusive: number } }): Promise<ReleaseFileStream | null> {
      assertSafeId('page id', pageId);
      assertSafeId('release id', releaseId);
      assertSafeRelPath(path);
      if (!input.versionId) throw new Error('S3 release read: a pinned version identity is required.');
      const key = releaseFileKey(prefix, pageId, releaseId, path);
      const { range } = input;
      const { res } = await signedFetch(config, 'GET', key, [['versionId', input.versionId]], null, null, undefined,
        range ? { range: `bytes=${range.start}-${range.endInclusive}` } : undefined);
      if (res.status === 404) {
        throw codedError('pinned_version_missing', `S3 GET ${key}: pinned version ${input.versionId} is missing.`);
      }
      if (!res.ok) await s3Error('GET', key, res);
      const total = await verifiedLength(res, key, range);
      return {
        contentType: res.headers.get('content-type') ?? 'application/octet-stream',
        size: total,
        versionId: input.versionId,
        stream: splitBody(res.body, range === undefined ? undefined : range.endInclusive - range.start + 1),
      };
    },
  };
}

export type S3Clients = {
  /** Writer-backed store for the site (publish, index, sharing). */
  writer: SiteObjectStorePort;
  /** Reader-backed release access for raw: pinned versions only. */
  reader: PinnedReleaseReaderPort;
  prefix: string;
};

/** Build both closures from an explicit config (tests pass a fake fetch here). */
export function createS3Clients(config: S3Config, fetchFn?: FetchFn, retry?: S3RetryOptions): S3Clients {
  const prefix = normalizePrefix(config.prefix);
  const base = { endpoint: config.endpoint, region: config.region, bucket: config.bucket, prefix };
  return {
    writer: createSiteStore({ ...base, accessKey: config.writer.accessKey, secretKey: config.writer.secretKey, fetchFn, retry }),
    reader: createReleaseReader({ ...base, accessKey: config.reader.accessKey, secretKey: config.reader.secretKey, fetchFn, retry }),
    prefix,
  };
}

const S3_ENV_VARS = [
  'S3_ENDPOINT',
  'S3_REGION',
  'S3_BUCKET',
  'S3_PREFIX',
  'S3_WRITER_ACCESS_KEY',
  'S3_WRITER_SECRET_KEY',
  'S3_READER_ACCESS_KEY',
  'S3_READER_SECRET_KEY',
] as const;

/**
 * Build both closures from the environment, then scrub the injected
 * secret values out of `process.env` immediately.
 */
export function createS3ClientsFromEnv(
  env: Record<string, string | undefined> = process.env,
  fetchFn?: FetchFn,
  retry?: S3RetryOptions,
): S3Clients {
  const missing = S3_ENV_VARS.filter((name) => !env[name]);
  if (missing.length > 0) throw new Error(`Missing S3 configuration: ${missing.join(', ')}.`);
  const clients = createS3Clients({
    endpoint: env.S3_ENDPOINT as string,
    region: env.S3_REGION as string,
    bucket: env.S3_BUCKET as string,
    prefix: env.S3_PREFIX as string,
    writer: { accessKey: env.S3_WRITER_ACCESS_KEY as string, secretKey: env.S3_WRITER_SECRET_KEY as string },
    reader: { accessKey: env.S3_READER_ACCESS_KEY as string, secretKey: env.S3_READER_SECRET_KEY as string },
  }, fetchFn, retry);
  delete env.S3_WRITER_SECRET_KEY;
  delete env.S3_READER_SECRET_KEY;
  return clients;
}

export type PageStoreOptions = {
  prefix: string;
  /** Maximum published pages per user; the first over-limit publish throws. */
  maxPagesPerUser?: number;
  /** Total PUT attempts for meta.json and the user index (default: 1; store.put handles transient retries). */
  indexRetries?: number;
};

const retryPut = async (attempts: number, fn: () => Promise<void>): Promise<void> => {
  let last: unknown = null;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      await fn();
      return;
    } catch (error) {
      last = error;
    }
  }
  throw last;
};

const isSummary = (value: unknown): value is PageSummary => {
  if (typeof value !== 'object' || value === null) return false;
  const row = value as Record<string, unknown>;
  return typeof row.id === 'string' && typeof row.title === 'string' && typeof row.createdAt === 'string';
};

/**
 * Page publication over a writer store. Release objects go up first, then
 * `meta.json`, then the owner index — a failed file upload leaves the
 * published release intact. Per-user locks serialize concurrent publishes
 * from this single container so user caps hold under concurrency.
 */
export function createPageStore(store: SiteObjectStorePort, options: PageStoreOptions): import('../ports.ts').PageStorePort {
  const prefix = normalizePrefix(options.prefix);
  if (!prefix) throw new Error('Page store needs a tier prefix.');
  const maxPages = options.maxPagesPerUser ?? 50;
  const attempts = Math.max(1, options.indexRetries ?? 1);
  const userLocks = new Map<string, Promise<void>>();
  const pageLocks = new Map<string, Promise<void>>();

  const withLock = async <T>(locks: Map<string, Promise<void>>, key: string, fn: () => Promise<T>): Promise<T> => {
    const previous = locks.get(key) ?? Promise.resolve();
    let release: () => void = () => {};
    const current = new Promise<void>((resolve) => { release = resolve; });
    const tail = previous.then(() => current);
    locks.set(key, tail);
    await previous;
    try {
      return await fn();
    } finally {
      if (locks.get(key) === tail) locks.delete(key);
      release();
    }
  };

  const jsonPut = (key: string, value: unknown): Promise<void> =>
    retryPut(attempts, () => store.put(key, {
      contentType: 'application/json',
      bytes: textEncoder.encode(JSON.stringify(value)),
    }));

  const readSummary = async (key: string): Promise<PageSummary | null> => {
    const found = await store.get(key);
    if (!found) return null;
    try {
      const parsed: unknown = JSON.parse(new TextDecoder().decode(found.bytes));
      return isSummary(parsed) ? parsed : null;
    } catch {
      return null;
    }
  };

  const getPage = async (pageId: string): Promise<PageMetadata | null> => {
    assertSafeId('page id', pageId);
    const found = await store.get(pageMetaKey(prefix, pageId));
    if (!found) return null;
    try {
      const page = JSON.parse(new TextDecoder().decode(found.bytes)) as PageMetadata | null;
      if (typeof page?.ownerIss !== 'string' || typeof page.ownerSub !== 'string') throw new Error('Missing page owner');
      return page;
    } catch {
      throw codedError('page_corrupt', `Page ${pageId} metadata is corrupt.`);
    }
  };

  return {
    getPage,
    async publishPage(page: PageMetadata, files: readonly import('../ports.ts').StagedReleaseFile[]): Promise<void> {
      assertSafeId('page id', page.id);
      assertSafeId('release id', page.releaseId);
      const ownerKey = userKeyFor(page.ownerIss, page.ownerSub);
      await withLock(pageLocks, page.id, () => withLock(userLocks, ownerKey, async () => {
        const existing = await getPage(page.id);
        if (existing && (existing.ownerIss !== page.ownerIss || existing.ownerSub !== page.ownerSub)) {
          throw codedError('forbidden', 'Only the owner can publish to this page.');
        }
        // TEMPORARY (owner 30/11): interim page versioning, to be removed when Pages migrates to the cluster-mesh artifacts brick — see sentropic .tmp/cm-capitalize/OWNER-VERBATIM.md
        // Same-id republication under a new release id overwrites meta.json only after the new release files exist.
        const keys = files.map((file) => {
          assertSafeRelPath(file.path);
          return releaseFileKey(prefix, page.id, page.releaseId, file.path);
        });
        const indexKey = userPageKey(prefix, ownerKey, page.id);
        if (!await store.get(indexKey)) {
          const owned = await store.list(`${userPagesPrefix(prefix, ownerKey)}/`);
          if (owned.length >= maxPages) {
            throw codedError('page_limit', `This account can publish up to ${maxPages} pages.`);
          }
        }
        // M4 wiring — finalize each staged version: copy the exact staged
        // version to its release key, then verify the destination version by
        // one streaming digest pass against the staged reference. One file at
        // a time; the metadata commit runs inside the same attempt, so a failure
        // withdraws every copy made so far until meta.json references them.
        const copyPinned = store.copyPinned?.bind(store);
        const openPinned = store.openPinned?.bind(store);
        const deleteVersion = store.deleteVersion?.bind(store);
        if (copyPinned === undefined || openPinned === undefined || deleteVersion === undefined) {
          throw new Error('Page store cannot finalize staged publications.');
        }
        for (const file of files) {
          if (!/^sha256:[0-9a-f]{64}$/.test(file.staged.sha256) || file.staged.byteLength !== file.size ||
            !file.staged.versionId || !file.staged.key) {
            throw new Error(`Staged file ${file.path} carries an unverifiable reference.`);
          }
        }
        const pins = new Map<string, { sha256: string; versionId: string }>();
        const copied: Array<{ key: string; versionId: string }> = [];
        // M12: the metadata commit belongs to the same attempt as the copies.
        // Until meta.json is committed nothing references them, so a failed
        // commit must withdraw them; once it is committed the release does
        // reference them, and withdrawing would be the destructive choice.
        let metadataCommitted = false;
        try {
          for (const [index, file] of files.entries()) {
            const { versionId } = await copyPinned({
              sourceKey: file.staged.key, sourceVersionId: file.staged.versionId, destKey: keys[index],
              contentType: file.mime,
            });
            copied.push({ key: keys[index], versionId });
            const dest = await openPinned(keys[index], versionId);
            if (dest === null) throw new Error(`Finalized file ${file.path} version ${versionId} is missing.`);
            const hash = createHash('sha256');
            let length = 0;
            for await (const chunk of dest.stream) {
              hash.update(chunk);
              length += chunk.byteLength;
            }
            if (length !== file.staged.byteLength || `sha256:${hash.digest('hex')}` !== file.staged.sha256) {
              throw new Error(`Finalized file ${file.path} does not match its staged digest.`);
            }
            pins.set(file.path, { sha256: file.staged.sha256, versionId });
          }
          await jsonPut(pageMetaKey(prefix, page.id), pins.size === 0 ? page : {
            ...page,
            files: page.files.map((asset) => {
              const pin = pins.get(asset.path);
              return pin ? { ...asset, sha256: pin.sha256, versionId: pin.versionId } : asset;
            }),
          });
          metadataCommitted = true;
          const summary: PageSummary = { id: page.id, title: page.title, createdAt: page.createdAt };
          await jsonPut(indexKey, summary);
        } catch (failure) {
          if (!metadataCommitted) {
            // Withdraw the exact copies this attempt made. Deleting the keys
            // would only mark them, leaving the failed copies live and hiding
            // whatever version was there before.
            await Promise.allSettled(copied.map((copy) => deleteVersion(copy.key, copy.versionId)));
          }
          throw failure;
        }
      }));
    },
    async listPages(actor: SiteActor): Promise<PageSummary[]> {
      const found = await store.list(`${userPagesPrefix(prefix, userKeyFor(actor.iss, actor.sub))}/`);
      const settled = await Promise.allSettled(
        found.filter((key) => key.endsWith('.json')).map((key) => readSummary(key)),
      );
      return settled
        .flatMap((result) => result.status === 'fulfilled' && result.value ? [result.value] : [])
        .sort((a, b) => a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : 1);
    },
    async listAllPages(admin: SiteActor): Promise<PageSummary[]> {
      if (!admin.admin) throw codedError('forbidden', 'Admin access is required to list all pages.');
      const found = await store.list(`${prefix}/users/`);
      const settled = await Promise.allSettled(
        found.filter((key) => /\/pages\/[^/]+\.json$/.test(key)).map((key) => readSummary(key)),
      );
      return settled
        .flatMap((result) => result.status === 'fulfilled' && result.value ? [result.value] : [])
        .sort((a, b) => a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : 1);
    },
    async deletePage(pageId: string, actor: SiteActor): Promise<void> {
      await withLock(pageLocks, pageId, async () => {
        const meta = await getPage(pageId);
        if (!meta) throw codedError('page_not_found', `Page ${pageId} was not found.`);
        const owner = actor.iss === meta.ownerIss && actor.sub === meta.ownerSub;
        if (!actor.admin && !owner) throw codedError('forbidden', 'Only the owner or an admin can delete this page.');
        const ownerKey = userKeyFor(meta.ownerIss, meta.ownerSub);
        await withLock(userLocks, ownerKey, async () => {
          const metaKey = pageMetaKey(prefix, pageId);
          const keys = await store.list(`${pagePrefix(prefix, pageId)}/`);
          const commentsDir = commentsPrefix(prefix, pageId) + '/';
          const settled = await Promise.allSettled(keys.filter((key) => key !== metaKey && !key.startsWith(commentsDir)).map((key) => store.delete(key)));
          const failed = settled.find((result) => result.status === 'rejected');
          if (failed) throw failed.reason;
          // Keep metadata until the end so a retry can still find and authorize the page.
          await store.delete(userPageKey(prefix, ownerKey, pageId));
          await store.delete(metaKey);
        });
      });
    },
  };
}
