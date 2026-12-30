// Shared by the bench: a client that keeps raw header lines, and what DESIGN.md sections 2 and 4 promise, written apart from nginx.
// Bodies and header values are latin1 strings: one character, one byte.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';

export const SOCKET = '/state/sock/files.sock';
export const CONTRACT = JSON.parse(fs.readFileSync(new URL('../contract-vectors.json', import.meta.url), 'utf8'));
export const lower = (s) => s.replace(/[A-Z]/g, (c) => c.toLowerCase()); // nginx folds ASCII letters only
const free = ['date', 'connection']; // must be there once; the value is not part of the promise

/** The answer the application gives for a vector. */
export function answerOf(v) {
  if (v.answer) return { method: v.method ?? 'GET', ...v.answer };
  const headers = { ...CONTRACT.yes[v.yes ?? 'file'], ...v.set };
  for (const name of v.drop ?? []) delete headers[name];
  return { method: v.method ?? 'GET', status: v.status ?? 200, headers, body: v.body ?? '' };
}

/** One request on its own connection. direct: to the application's socket instead of nginx. */
export function ask(path, { method = 'GET', headers = {}, body, direct = false, port = 8082 } = {}) {
  return new Promise((resolve) => {
    const parts = [];
    const done = (res, error) => {
      const raw = res?.rawHeaders ?? [], names = raw.filter((_, i) => i % 2 === 0), values = raw.filter((_, i) => i % 2);
      resolve({
        status: res?.statusCode ?? 0, error, complete: res?.complete ?? false, body: Buffer.concat(parts).toString('latin1'),
        headers: Object.fromEntries(names.map((name, i) => [name, values[i]])),
        lines: names.map((name, i) => `${name.toLowerCase()}: ${free.includes(name.toLowerCase()) ? '*' : values[i]}`).sort(),
      });
    };
    const to = direct ? { socketPath: SOCKET } : { host: 'nginx', port };
    const req = http.request({ ...to, path, method, headers, agent: false }, (res) => {
      res.on('data', (part) => parts.push(part)).on('end', () => done(res)).on('error', (e) => done(res, e.code));
    });
    req.on('error', (e) => done(undefined, e.code)).end(body);
  });
}

export function same(got, expected) {
  assert.equal(got.status, expected.status);
  assert.deepEqual(got.lines, expected.lines);
  assert.ok(got.body === expected.body, `body: ${got.body.length} bytes received, ${expected.body.length} expected`);
  assert.ok(got.complete, 'the answer ended normally');
}

// Contract header on the left, visitor header on the right.
const SHOWN = [['X-Object-Type', 'content-type'], ['X-Object-Cache', 'cache-control'], ['X-Object-Disposition', 'content-disposition'],
  ...['Content-Security-Policy', 'Vary', 'X-Frame-Options', 'Cross-Origin-Resource-Policy', 'Permissions-Policy'].map((n) => [n, n.toLowerCase()])];

/** What a visitor receives for a yes, from its headers and the object's bytes. */
export function served(yes, object) {
  const lines = ['connection: *', 'date: *', 'server: nginx', 'referrer-policy: no-referrer', 'x-content-type-options: nosniff'];
  for (const [name, shown] of SHOWN) if (yes[name] !== undefined) lines.push(`${shown}: ${yes[name]}`);
  const find = yes['X-Object-Find'];
  if (find) {
    const at = lower(object).indexOf(lower(find));
    const body = object.slice(0, at) + yes['X-Object-Replace'] + object.slice(at + find.length);
    return { status: 200, lines: [...lines, 'transfer-encoding: chunked'].sort(), body };
  }
  const [from, to] = yes['X-Object-Range']?.match(/\d+/g) ?? [], body = from ? object.slice(+from, +to + 1) : object;
  if (from) lines.push(`content-range: bytes ${from}-${+from + body.length - 1}/${object.length}`);
  return { status: from ? 206 : 200, lines: [...lines, 'accept-ranges: bytes', `content-length: ${body.length}`].sort(), body };
}

/** What a visitor receives for a no: the application's answer without any X-Object* header, and nginx's own Server line. */
export const unchanged = ({ status, headers, body }) => ({ status, body, lines: ['connection: *', 'date: *', 'server: nginx',
  ...Object.entries({ 'Content-Length': Buffer.byteLength(body), ...headers }).filter(([name]) => !name.startsWith('X-Object')).map(([name, value]) => `${name.toLowerCase()}: ${value}`)].sort() });

export const REFUSAL = {
  status: 503, body: '{"code":"storage_unavailable"}',
  lines: ['cache-control: no-store', 'connection: *', 'content-length: 30', 'content-type: application/json',
    "content-security-policy: default-src 'none'; frame-ancestors 'none'; base-uri 'none'", 'cross-origin-resource-policy: same-origin',
    'date: *', 'permissions-policy: publickey-credentials-get=(), publickey-credentials-create=()', 'referrer-policy: no-referrer',
    'retry-after: 5', 'server: nginx', 'x-content-type-options: nosniff'].sort(),
};

/** Asks the application directly, then through nginx, and compares the second answer with what the contract makes of the first. */
export async function through(path, object, options) {
  const told = await ask(path, { ...options, direct: true }), got = await ask(path, options);
  const yes = told.headers['X-Accel-Redirect'] !== undefined;
  same(got, yes ? served(told.headers, object) : { ...told, lines: [...told.lines, 'server: nginx'].sort() });
  return got;
}
