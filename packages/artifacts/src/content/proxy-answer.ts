/**
 * Private files through nginx (contract `private-files/1`) — build and check a yes.
 * Type, cache rule and download name take private names because nginx copies
 * the six public names onto a refusal before the redirect and cannot remove
 * them. Length, ranges and the nosniff/referrer presets are dropped (nginx
 * writes its own); `expires` and `set-cookie` refuse the build. The CSP is
 * an input (`contentHeaders()` gives one only for HTML, SVG and PDF) and the
 * cache value is whitelisted: `no-store` or `private, max-age=N`, never public.
 */
import { isPageType } from './headers.js';

export interface ProxyYesInput {
  headers: Record<string, string>; // today's headers (contentHeaders plus handler extras), any case
  object: string; // signed path and query from signGet (C8)
  account: string; // 64 lower-case hex characters; the nginx account ceiling key
  csp: string; // effective CSP today: HTML policy, sandbox for SVG/PDF, else raw-host policy
  range?: string;
  gzip?: boolean;
  find?: string;
  replace?: string;
}
export interface ProxyYesAnswer { status: number; method: string; headers: Record<string, string>; }

/** Header lines of a yes, in bytes. nginx reads the whole head of the answer into one buffer of 16k; 1 KiB is left for the server's own lines. */
export const PROXY_YES_MAX_BYTES = 15 * 1024;
/** The yes is valid but too large for the proxy: the caller serves the file itself. */
export class ProxyYesTooLargeError extends Error {
  readonly code = 'proxy_yes_too_large';
  constructor(bytes: number) {
    super(`proxy yes refused: ${bytes} header bytes, above ${PROXY_YES_MAX_BYTES}`);
    this.name = 'ProxyYesTooLargeError';
  }
}

const REDIRECT = '@private_file_1';
const TEXT_REDIRECT = '@private_text_1';
const GZIP_TYPES = new Set(['text/html', 'text/css', 'text/javascript', 'application/javascript', 'application/json', 'image/svg+xml']);

export function isGzipFileType(type: string): boolean {
  return GZIP_TYPES.has(type.split(';', 1)[0].trim().toLowerCase());
}
const FORBIDDEN = ['content-type', 'cache-control', 'content-disposition', 'accept-ranges', 'expires', 'set-cookie'];
const CARRIED: ReadonlyArray<readonly [string, string]> = [['vary', 'Vary'], ['x-frame-options', 'X-Frame-Options'],
  ['cross-origin-resource-policy', 'Cross-Origin-Resource-Policy'], ['permissions-policy', 'Permissions-Policy']];
const OBJECT_PATTERN = /^\/[A-Za-z0-9._/-]+\?[A-Za-z0-9._~%&=+-]+$/;
const ACCOUNT_PATTERN = /^[0-9a-f]{64}$/;
const TYPE_PATTERN = /^[a-z]+\/[^|]+$/;
const RANGE_PATTERN = /^bytes=(\d+)-(\d+)$/;
const CACHE_PATTERN = /^(?:no-store|private(?:, max-age=\d+)?)$/;
const KNOWN_OBJECT = new Set(['x-object', 'x-object-contract', 'x-object-account', 'x-object-range', 'x-object-find', 'x-object-replace', 'x-object-type', 'x-object-cache', 'x-object-disposition']);

function fail(reason: string): never { throw new Error(`proxy yes refused: ${reason}`); }
function lowerHeaders(headers: Record<string, string>): Map<string, string> {
  const folded = new Map<string, string>();
  for (const [name, value] of Object.entries(headers)) {
    const key = name.toLowerCase();
    if (folded.has(key)) fail(`duplicate header ${key}`);
    folded.set(key, value);
  }
  return folded;
}
function parseRange(range: string): void {
  const found = RANGE_PATTERN.exec(range);
  if (found === null || !Number.isSafeInteger(Number(found[2])) || Number(found[1]) > Number(found[2])) fail(`invalid range ${range}`);
}

/** Values are latin1: one character, one byte. Four more per line: colon, space and line end. */
function assertSize(headers: Map<string, string>): void {
  let bytes = 0;
  for (const [name, value] of headers) bytes += name.length + value.length + 4;
  if (bytes > PROXY_YES_MAX_BYTES) throw new ProxyYesTooLargeError(bytes);
}

/** Check one candidate answer against contract `private-files/1`; throws when refused. */
export function assertProxyYes(answer: ProxyYesAnswer): void {
  const headers = lowerHeaders(answer.headers);
  for (const name of FORBIDDEN) if (headers.has(name)) fail(`carries ${name}`);
  if (answer.status !== 200) fail(`status ${answer.status}`);
  if (answer.method !== 'GET') fail(`method ${answer.method}`);
  const need = (name: string, pattern?: RegExp): string => {
    const value = headers.get(name);
    if (value === undefined || value === '' || (pattern !== undefined && !pattern.test(value))) fail(`missing or invalid ${name}`);
    return value;
  };
  const redirect = headers.get('x-accel-redirect');
  if (redirect !== REDIRECT && redirect !== TEXT_REDIRECT) fail('missing or wrong x-accel-redirect');
  need('x-object-contract', /^1$/);
  need('x-object', OBJECT_PATTERN);
  need('x-object-account', ACCOUNT_PATTERN);
  const type = need('x-object-type', TYPE_PATTERN);
  need('x-object-cache', CACHE_PATTERN);
  need('content-security-policy', /^[^|]+$/);
  for (const key of headers.keys()) if (key.startsWith('x-object') && !KNOWN_OBJECT.has(key)) fail(`unknown header ${key}`);
  for (const [key, value] of headers) if (/[^\t\x20-\x7e\x80-\xff]/.test(value)) fail(`invalid character in ${key}`);
  const range = headers.get('x-object-range');
  if (range !== undefined) parseRange(range);
  if (redirect === TEXT_REDIRECT && (range !== undefined || !isGzipFileType(type))) fail('gzip requires a whole text file');
  const find = headers.get('x-object-find');
  const isHtml = isPageType(type);
  if (find === undefined) {
    if (headers.has('x-object-replace')) fail('replace without find');
    if (isHtml) fail('html without find');
    return assertSize(headers);
  }
  const bytes = Buffer.byteLength(find, 'latin1');
  if (bytes < 1 || bytes > 64 || /[\u0000-\u001f\u007f]/.test(find) || find.startsWith(' ') || find.endsWith(' ')) fail('find outside 1 to 64 bytes, or with a control or edge space');
  if (!headers.get('x-object-replace')) fail('find without replace');
  if (!isHtml) fail('find for a non-html type');
  if (range !== undefined) fail('range for html');
  assertSize(headers);
}

/** Build a yes from today's headers; throws instead of emitting an invalid one. */
export function proxyAnswerHeaders(input: ProxyYesInput): Record<string, string> {
  const source = lowerHeaders(input.headers);
  for (const name of ['expires', 'set-cookie']) if (source.has(name)) fail(`cannot carry ${name} privately`);
  const need = (name: string): string => {
    const value = source.get(name);
    if (value === undefined || value === '') fail(`missing ${name}`);
    return value;
  };
  const type = need('content-type');
  const isHtml = isPageType(type);
  const sourceCsp = source.get('content-security-policy');
  if (!isHtml && sourceCsp !== undefined && sourceCsp !== input.csp) fail('source content policy differs from the given policy');
  const headers: Record<string, string> = {
    'X-Accel-Redirect': input.gzip ? TEXT_REDIRECT : REDIRECT, 'X-Object-Contract': '1', 'X-Object': input.object,
    'X-Object-Account': input.account, 'X-Object-Type': type, 'X-Object-Cache': need('cache-control'),
    'Content-Security-Policy': input.csp,
  };
  const disposition = source.get('content-disposition');
  if (disposition !== undefined) headers['X-Object-Disposition'] = disposition;
  if (input.range !== undefined) headers['X-Object-Range'] = input.range;
  if (input.find !== undefined) headers['X-Object-Find'] = input.find;
  if (input.replace !== undefined) headers['X-Object-Replace'] = input.replace;
  for (const [lower, shown] of CARRIED) {
    if (lower === 'x-frame-options' && isHtml) continue;
    const value = source.get(lower);
    if (value !== undefined) headers[shown] = value;
  }
  assertProxyYes({ status: 200, method: 'GET', headers });
  return headers;
}
