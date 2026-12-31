// The two doors of one service: http.sock never gives a signed address, files.sock gives one for a file one may read.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, request, type IncomingMessage, type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import { createHmacGrantSigner } from '@sentropic/artifacts/content/grants';
import { assertProxyYes } from '@sentropic/artifacts/content/proxy-answer';
import pg from 'pg';
import { createPagesService, parsePagesOptions } from '../server/app.ts';
import { principalOf } from '../server/v1/sharing.ts';
import { artifactId, html, KiB, releaseId, sha256, type StoredFile, viewer } from './fixtures/counting-store.ts';

const siteHost = 'preprod.pages.sent-tech.ca';
const contentHost = `${artifactId}.${siteHost}`;
const data: StoredFile = { path: 'data.json', mimeType: 'application/json', bytes: Buffer.from('[1,2,3]') };
const page = html(8 * KiB);
const forbidden = ['content-type', 'cache-control', 'content-disposition', 'accept-ranges', 'expires', 'set-cookie'];
type Call = { path?: string; method?: string; host?: string | string[]; cookie?: string; headers?: Record<string, string> };
type Answer = { status: number; headers: IncomingMessage['headers']; body: string };

async function listen(t: TestContext, handler: RequestListener) {
  const server = createServer(handler);
  t.after(() => { server.close(); server.closeAllConnections(); });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  return (server.address() as AddressInfo).port;
}

/** The real service, over a local S3 and the rows its queries would find. */
async function doors(t: TestContext, files = [page, data]) {
  const s3 = await listen(t, (req, res) => {
    const { bytes } = files.find((file) => req.url!.includes(sha256(file.bytes)))!;
    const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '');
    const part = range ? bytes.subarray(+range[1], +range[2] + 1) : bytes;
    res.writeHead(range ? 206 : 200, { 'Content-Length': part.length,
      ...(range && { 'Content-Range': `bytes ${range[1]}-${range[2]}/${bytes.length}` }) }).end(part);
  });
  const principal = principalOf(viewer);
  const rows: [string, Record<string, unknown>][] = [
    ['v0_import_completions', {}], ['reader_consents', { consent_id: 'c', storage_scope_id: 'pages-preprod', reader_account_id: principal,
      artifact_id: artifactId, scope_id: 'pages.read', scope_version: '1', granted_at: new Date(0), granted_via: 'reader_screen',
      revoked_at: null, revoked_by: null }],
    ['artifact_principals', { approved: true }], ['artifact_access', { principal_id: principal, permission: 'read', created_at: new Date(0) }],
    ['artifact_current', { release_id: releaseId }],
    ['artifacts.releases', { id: releaseId, artifact_id: artifactId, state: 'ready', created_at: new Date(0),
      manifest: JSON.stringify({ files: files.map(({ path, mimeType, bytes }) => ({ path, mimeType, digest: sha256(bytes), size: bytes.length })) }) }],
    ['artifacts.artifacts', { owner_id: 'owner', storage_scope_id: 'pages-preprod', is_public: false, access_mode: 'restricted',
      lifecycle_state: 'active', binding_name: 'b', created_at: new Date(0), updated_at: null, metadata: null }]];
  const hooks: { gate?: Promise<void>; entered: number } = { entered: 0 };
  t.mock.method(pg.Pool.prototype, 'query', async (query: string | { text: string }, params?: unknown[]) => {
    const sql = typeof query === 'string' ? query : query.text;
    if (sql.includes('v0_import_completions')) { hooks.entered += 1; await hooks.gate; }
    // Only this page and this release exist; the identifier is a parameter of each query about them.
    const byId = /artifacts\.(?:releases|artifacts|artifact_current|artifact_access)/.test(sql);
    const known = !byId || params?.[0] === (sql.includes('artifacts.releases') ? releaseId : artifactId);
    const row = known && rows.find(([name]) => sql.includes(name))?.[1];
    return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
  });
  const service = createPagesService(parsePagesOptions({ PUBLIC_URL: `https://${siteHost}`, PAGES_RAW_BASE: siteHost,
    OIDC_ISSUER: 'https://issuer.example.test', PAGES_ARTIFACTS: 'on', DATABASE_URL: 'postgres://pages@127.0.0.1:1/pages',
    PAGES_V0_IMPORT_DIGEST: '0'.repeat(64), PAGES_V0_IMPORT_COMPLETION_ID: artifactId, SESSION_ENCRYPTION_KEY: '01'.repeat(32),
    READER_TICKET_HMAC_KEY: '02'.repeat(32), PAGES_V1_S3_ENDPOINT: `http://127.0.0.1:${s3}`, PAGES_V1_S3_REGION: 'test',
    PAGES_V1_S3_BUCKET: 'pages', PAGES_V1_S3_WRITER_ACCESS_KEY: 'writer', PAGES_V1_S3_WRITER_SECRET_KEY: 'writer',
    PAGES_V1_S3_READER_ACCESS_KEY: 'reader', PAGES_V1_S3_READER_SECRET_KEY: 'reader' }), { log() {} });
  t.after(() => service.close());
  const grant = createHmacGrantSigner({ secret: Buffer.alloc(32, 2) }).issue({ subjectId: principal, artifactId, releaseId });
  const caller = (port: number) => async ({ path = '/data.json', method = 'GET', host = contentHost,
    cookie = `__Host-artifacts_grant=${grant}`, headers }: Call = {}): Promise<Answer> => {
    const req = request({ port, path, method, agent: false, setHost: false,
      headers: [...[host].flat().flatMap((name) => ['Host', name]), ...Object.entries({ cookie, 'Sec-Fetch-Dest': 'iframe', ...headers }).flat()] });
    req.end();
    const [res] = await once(req, 'response') as [IncomingMessage];
    return { status: res.statusCode!, headers: res.headers, body: Buffer.concat(await res.toArray()).toString('latin1') };
  };
  assert.ok(service.files);
  return { service, hooks, http: caller(await listen(t, service.handler)), files: caller(await listen(t, service.files)) };
}

const isYes = ({ headers }: Answer) => Object.keys(headers).some((name) => /^x-(?:accel|object)/.test(name));

test('the signed-file door selects gzip only for accepted whole text files', async (t) => {
  const asset = { ...data, bytes: Buffer.alloc(2 * KiB, '[]') };
  const { files } = await doors(t, [page, asset]);
  const gzip = { 'accept-encoding': 'gzip' };
  for (const path of ['/data.json', '/index.html']) {
    const compressed = await files({ path, headers: gzip });
    assert.equal(compressed.headers['x-accel-redirect'], '@private_text_1');
    assert.match(compressed.headers.vary ?? '', /(?:^|, )Accept-Encoding(?:,|$)/);
    const head = await files({ path, headers: gzip, method: 'HEAD' });
    assert.deepEqual([head.headers['content-encoding'], head.headers['content-length'], head.body], ['gzip', undefined, '']);
    const identity = await files({ path, headers: { 'accept-encoding': 'gzip;q=0' } });
    assert.equal(identity.headers['x-accel-redirect'], '@private_file_1');
    assert.equal(identity.headers.vary, compressed.headers.vary);
  }
  const range = await files({ headers: { ...gzip, range: 'bytes=0-3' } });
  assert.equal(range.headers['x-accel-redirect'], '@private_file_1');
  assert.equal(range.headers['x-object-range'], 'bytes=0-3');
});

test('one table of requests through both doors: an address only for a file one may read, at the door of nginx', async (t) => {
  const { http, files } = await doors(t);
  const forged = { 'X-Accel-Redirect': '@private_file_1', 'X-Object': '/pages/x?y=1', 'X-Object-Contract': '1',
    'X-Forwarded-Host': contentHost, Forwarded: `host=${contentHost}` };
  const yes: Call[] = [{}, { path: '/index.html' }, { headers: { range: 'bytes=0-1' } }, { headers: forged }];
  for (const call of yes) {
    const [today, door] = [await http(call), await files(call)];
    assert.ok(!isYes(today) && (today.status === 200 || today.status === 206) && today.body.length > 0);
    assert.equal(today.headers['cache-control'], 'no-store');
    assertProxyYes({ status: door.status, method: 'GET', headers: Object.fromEntries(Object.entries(door.headers).map(([k, v]) => [k, String(v)])) });
    assert.deepEqual([door.status, door.body, forbidden.filter((name) => name in door.headers)], [200, '', []]);
    assert.equal(door.headers.vary, today.headers.vary);
    assert.equal(door.headers['permissions-policy'], today.headers['permissions-policy']);
    assert.equal(door.headers['content-security-policy'], today.headers['content-security-policy']);
  }
  const no: Call[] = [{ method: 'HEAD' }, { method: 'POST' }, { path: '/none.json' }, { cookie: '' }, { cookie: '__Host-artifacts_grant=x' },
    { path: '/_reader/bridge' }, { path: '/_reader/agent.js' }, { path: '/_reader/none' }, { path: '/.instance/worker-ready' },
    { host: 'unknown.test' }, { host: 'unknown.test', headers: forged }, { host: [contentHost, contentHost] },
    { headers: { 'Service-Worker': 'script' } }, { headers: { 'Sec-Fetch-Dest': 'document' } }, { headers: { range: 'bytes=99-' } }];
  for (const call of no) {
    const [today, door] = [await http(call), await files(call)];
    for (const answer of [today, door]) { assert.ok(!isYes(answer)); delete answer.headers.date; }
    assert.deepEqual(door, today, JSON.stringify(call));
  }
  for (const path of ['/', '/healthz', '/readyz', '/auth/login', `/p/${artifactId}`]) {
    const door = await files({ host: siteHost, path });
    assert.deepEqual([door.status, door.body, door.headers['cache-control']], [404, '{"code":"not_found"}', 'no-store'], path);
  }
  assert.equal((await http({ host: siteHost, path: '/healthz' })).status, 200);
});

test('at the door of nginx, 32 requests of one page work at once and the others wait their turn', async (t) => {
  const { files, hooks, service } = await doors(t);
  let release!: () => void;
  hooks.gate = new Promise((resolve) => { release = resolve; });
  const answers = Array.from({ length: 40 }, () => files());
  for (let i = 0; i < 400 && hooks.entered < 32; i++) await new Promise((resolve) => setTimeout(resolve, 5));
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(hooks.entered, 32);
  release();
  assert.ok((await Promise.all(answers)).every((answer) => answer.status === 200 && isYes(answer)));
  assert.equal(hooks.entered, 40);
  service.stop();
  assert.equal((await files()).status, 503);
});
