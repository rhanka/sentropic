/** C9 — build a yes from today's headers: private names, drops, CSP input, refusals. */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { assertProxyYes, PROXY_YES_MAX_BYTES, proxyAnswerHeaders, ProxyYesTooLargeError, type ProxyYesAnswer, type ProxyYesInput } from '../src/content/proxy-answer.js';

const OBJECT = `/benchbucket/artifacts/scope-a/blobs/sha256/${'a'.repeat(64)}?X-Amz-Signature=00`;
const HEADERS = { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': '20', 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, max-age=60',
  'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', Vary: 'Service-Worker, Sec-Fetch-Dest', 'X-Frame-Options': 'DENY',
  'Cross-Origin-Resource-Policy': 'same-origin', 'Permissions-Policy': 'publickey-credentials-get=()' };
const HTML = { ...HEADERS, 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' };
const base = (patch: Partial<ProxyYesInput> = {}): ProxyYesInput => ({ headers: HEADERS, object: OBJECT, account: 'a'.repeat(64), csp: 'sandbox', ...patch });

describe('proxyAnswerHeaders', () => {
  it('renames type and cache, drops length and ranges, carries allowed names, uses the CSP input', () => {
    expect(proxyAnswerHeaders(base())).toEqual({
      'X-Accel-Redirect': '@private_file_1', 'X-Object-Contract': '1', 'X-Object': OBJECT,
      'X-Object-Account': 'a'.repeat(64), 'X-Object-Type': 'text/plain; charset=utf-8',
      'X-Object-Cache': 'private, max-age=60', 'Content-Security-Policy': 'sandbox',
      Vary: 'Service-Worker, Sec-Fetch-Dest', 'X-Frame-Options': 'DENY',
      'Cross-Origin-Resource-Policy': 'same-origin', 'Permissions-Policy': 'publickey-credentials-get=()' });
  });
  it('builds a page yes with find and replace', () => {
    const out = proxyAnswerHeaders(base({ headers: { ...HTML, 'Content-Security-Policy': 'html-source' },
      find: '<head>', replace: '<head><script></script>' }));
    expect([out['X-Object-Type'], out['X-Object-Find'], out['X-Object-Replace']]).toEqual(
      ['text/html; charset=utf-8', '<head>', '<head><script></script>']);
    expect(out['Content-Security-Policy']).toBe('sandbox');
    expect(out['X-Frame-Options']).toBeUndefined();
  });
  it('refuses every broken build instead of emitting a yes', () => {
    const bad: ProxyYesInput[] = [
      base({ headers: { ...HEADERS, Expires: 'Thu, 01 Jan 2099 00:00:00 GMT' } }),
      base({ headers: { ...HEADERS, 'Set-Cookie': 'a=b' } }),
      base({ headers: { ...HEADERS, 'Cache-Control': 'public, max-age=60' } }),
      base({ headers: { ...HEADERS, 'Cache-Control': '"no-store"' } }),
      base({ csp: '' }), base({ account: 'A'.repeat(64) }),
      base({ object: 'https://s3.example.test/benchbucket/x?y=1' }),
      base({ headers: { ...HEADERS, 'Content-Type': 'text/html; charset=utf-8' } }),
      base({ find: '<head>', replace: '<head>x' }), base({ range: 'bytes=5-2' }),
      base({ range: 'bytes=9007199254740993-9007199254740992' }),
      base({ headers: HTML, find: 'x'.repeat(65), replace: 'y' }),
      base({ headers: HTML, find: ' <head>', replace: 'y' }),
      base({ headers: HTML, find: '<he\u0001ad>', replace: 'y' }),
      base({ headers: HTML, range: 'bytes=0-1', find: '<head>', replace: 'y' }),
      base({ headers: { ...HEADERS, 'Content-Disposition': 'attachment; filename="f\r\n.txt"' } }),
      base({ headers: { ...HEADERS, 'Content-Type': 'text/plain\r\nInjected: x' } }),
      base({ csp: "sandbox | default-src 'none'" }),
      base({ headers: { ...HEADERS, 'Content-Type': 'image/svg+xml', 'Content-Security-Policy': 'svg-source' }, csp: 'other' }),
      base({ headers: { ...HEADERS, 'Content-Type': 'application/pdf', 'Content-Security-Policy': 'pdf-source' }, csp: 'other' }),
      base({ headers: { ...HEADERS, 'Content-Security-Policy': 'plain-source' }, csp: 'other' }),
    ];
    for (const input of bad) expect(() => proxyAnswerHeaders(input)).toThrow(/proxy yes refused/);
  });
  it('uses the text location only for a whole eligible file', () => {
    const input = base({ headers: { ...HEADERS, 'Content-Type': 'text/css' }, gzip: true });
    expect(proxyAnswerHeaders(input)['X-Accel-Redirect']).toBe('@private_text_1');
    expect(() => proxyAnswerHeaders({ ...input, range: 'bytes=0-4' })).toThrow(/whole text file/);
    expect(() => proxyAnswerHeaders(base({ gzip: true }))).toThrow(/whole text file/);
  });
  it('bounds the header lines below the buffer of nginx, with an error of its own', () => {
    const conf = readFileSync(new URL('../nginx/private-files.conf', import.meta.url), 'utf8');
    expect(PROXY_YES_MAX_BYTES).toBeLessThanOrEqual((Number(/proxy_buffer_size (\d+)k;/.exec(conf)?.[1]) - 1) * 1024);
    const page = (replace: string) => base({ headers: HTML, find: '<head>', replace });
    const size = Object.entries(proxyAnswerHeaders(page('x'))).reduce((sum, [name, value]) => sum + name.length + value.length + 4, 0);
    const room = PROXY_YES_MAX_BYTES - size + 1;
    expect(proxyAnswerHeaders(page('x'.repeat(room)))['X-Object-Replace']).toHaveLength(room);
    for (const input of [page('x'.repeat(room + 1)), base({ csp: 'x'.repeat(PROXY_YES_MAX_BYTES) })]) {
      expect(() => proxyAnswerHeaders(input)).toThrow(ProxyYesTooLargeError);
    }
  });
  it('renames a download name, carries a range, and emits no public name', () => {
    const out = proxyAnswerHeaders(base({ range: 'bytes=0-4',
      headers: { ...HEADERS, 'Content-Disposition': 'attachment; filename="f.txt"' } }));
    expect(out['X-Object-Disposition']).toBe('attachment; filename="f.txt"');
    expect(out['X-Object-Range']).toBe('bytes=0-4');
    const pub = ['content-type', 'cache-control', 'content-disposition', 'accept-ranges', 'expires', 'set-cookie'];
    expect(Object.keys(out).some((name) => pub.includes(name.toLowerCase()))).toBe(false);
  });
});

interface ContractVector { id: string; expect: string; yes?: string; set?: Record<string, string>; drop?: string[];
  status?: number; method?: string; answer?: { status: number; headers: Record<string, string> }; }
interface ContractFile { yes: Record<string, Record<string, string>>; vectors: ContractVector[]; }

describe('contract vectors and weakened forms', () => {
  const contract = JSON.parse(readFileSync(new URL('../nginx/contract-vectors.json', import.meta.url), 'utf8')) as ContractFile;
  const answerOf = (v: ContractVector): ProxyYesAnswer => {
    if (v.answer) return { status: v.answer.status, method: v.method ?? 'GET', headers: v.answer.headers };
    const headers = { ...contract.yes[v.yes ?? 'file'], ...v.set };
    for (const name of v.drop ?? []) delete headers[name];
    return { status: v.status ?? 200, method: v.method ?? 'GET', headers };
  };
  it('checks every vector: file yeses pass, refused and unchanged answers throw', () => {
    expect(contract.vectors).toHaveLength(52);
    for (const vector of contract.vectors) {
      if (vector.expect === 'file') assertProxyYes(answerOf(vector));
      else expect(() => assertProxyYes(answerOf(vector)), vector.id).toThrow();
    }
  });
  // Kept replacement for the bench claim whose script was not kept: generated weakened forms, all refused.
  it('refuses at least 27 generated weakened forms', () => {
    const yes = contract.yes.file;
    const weakened: ProxyYesAnswer[] = [];
    for (const name of ['Content-Type', 'Cache-Control', 'Content-Disposition', 'Accept-Ranges', 'Expires', 'Set-Cookie'])
      weakened.push({ status: 200, method: 'GET', headers: { ...yes, [name]: 'public, max-age=60' } });
    for (const name of ['X-Accel-Redirect', 'X-Object-Contract', 'X-Object', 'X-Object-Account', 'X-Object-Type', 'X-Object-Cache', 'Content-Security-Policy']) {
      const headers = { ...yes };
      delete headers[name];
      weakened.push({ status: 200, method: 'GET', headers });
    }
    const wrongValues: ReadonlyArray<readonly [string, string]> = [['X-Object-Contract', '2'], ['X-Accel-Redirect', '@private_file_2'],
      ['X-Object-Account', 'abc123'], ['X-Object-Account', 'A'.repeat(64)], ['X-Object-Account', 'g'.repeat(64)],
      ['X-Object', 'https://minio/benchbucket/file.txt?X-Amz-Signature=00'], ['X-Object', '/benchbucket/my file.txt?X-Amz-Signature=00'],
      ['X-Object', '/benchbucket/my%20file.txt?X-Amz-Signature=00'], ['X-Object', '/benchbucket/file.txt'],
      ['X-Object-Cache', '"no-store"'], ['X-Object-Cache', 'public, max-age=60'], ['X-Object-Cache', ''],
      ['X-Object-Type', 'textplain'], ['X-Object-Range', 'bytes=abc-def'], ['X-Object-Range', 'bytes=5-2']];
    for (const [name, value] of wrongValues) weakened.push({ status: 200, method: 'GET', headers: { ...yes, [name]: value } });
    for (const status of [201, 404, 500]) weakened.push({ status, method: 'GET', headers: yes });
    for (const method of ['HEAD', 'POST']) weakened.push({ status: 200, method, headers: yes });
    expect(weakened.length).toBeGreaterThanOrEqual(27);
    for (const answer of weakened) expect(() => assertProxyYes(answer)).toThrow();
  });
});
