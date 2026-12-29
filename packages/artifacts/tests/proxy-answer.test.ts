/** C9 — build a yes from today's headers: private names, drops, CSP input, refusals. */
import { describe, expect, it } from 'vitest';
import { proxyAnswerHeaders, type ProxyYesInput } from '../src/content/proxy-answer.js';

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
    const out = proxyAnswerHeaders(base({ headers: HTML, find: '<head>', replace: '<head><script></script>' }));
    expect([out['X-Object-Type'], out['X-Object-Find'], out['X-Object-Replace']]).toEqual(
      ['text/html; charset=utf-8', '<head>', '<head><script></script>']);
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
      base({ headers: HTML, find: 'x'.repeat(65), replace: 'y' }),
      base({ headers: HTML, find: ' <head>', replace: 'y' }),
      base({ headers: HTML, find: '<he\u0001ad>', replace: 'y' }),
      base({ headers: HTML, range: 'bytes=0-1', find: '<head>', replace: 'y' }),
    ];
    for (const input of bad) expect(() => proxyAnswerHeaders(input)).toThrow(/proxy yes refused/);
  });
});
