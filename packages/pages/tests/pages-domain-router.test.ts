import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, IncomingMessage, request, type RequestListener } from 'node:http';
import { type AddressInfo, Socket } from 'node:net';
import { test, type TestContext } from 'node:test';
import pg from 'pg';
import { createPagesService, parsePagesOptions } from '../server/app.ts';
import { createRawRouter } from '../server/router.ts';
import { artifactId, releaseId, sha256, site } from './fixtures/counting-store.ts';
import { files, neutralFixture } from './fixtures/neutral-page.ts';

test('the separate origin serves only the public files and ignores the browser cookie', async () => {
  const { f, state } = neutralFixture();
  const separateBase = 'preprod.pages-sent-tech.ca';
  const router = createRawRouter(site, { artifactReader: f.reader, commentsEnabled: true, separateBase });
  const route = (target: string, { id = artifactId, base = separateBase, method = 'GET', dest = 'script', mode = 'no-cors' } = {}) => {
    const req = new IncomingMessage(new Socket());
    req.method = method;
    if (base === separateBase) Object.defineProperty(req.headers, 'cookie', { get() { throw new Error('cookie read'); } });
    req.headersDistinct = { 'sec-fetch-dest': [dest], 'sec-fetch-mode': [mode] };
    return router({ req, target, path: target.split('?', 1)[0], origin: `https://${id}.${base}` }, id);
  };
  const document = await route('/');
  assert.equal(document.status, 200);
  assert.deepEqual(Buffer.from(await document.arrayBuffer()), files[0].bytes);
  assert.match(document.headers.get('content-security-policy') ?? '', /frame-ancestors 'none'/);
  assert.equal(document.headers.get('set-cookie'), null);
  const head = await route('/', { method: 'HEAD' });
  assert.deepEqual([head.status, head.body], [200, null]);
  const worker = await route('/app.js', { dest: 'worker' });
  assert.deepEqual([worker.status, await worker.text()], [200, files[1].bytes.toString()]);
  for (const denied of [await route('/app.js', { dest: 'serviceworker' }), await route('/', { method: 'POST' }),
    await route('/_reader/nonce'), await route('/auth/login')]) {
    assert.deepEqual([denied.status, denied.headers.get('set-cookie'), denied.headers.get('location')], [404, null, null]);
  }
  const base = new URL(site).host;
  const old = await route('/guide/index.html?ref=link', { base, dest: 'document', mode: 'navigate' });
  assert.equal(old.status, 302);
  assert.equal(old.headers.get('location'), `https://${artifactId}.${separateBase}/guide/index.html?ref=link`);
  const asked = state.asked;
  for (const [dest, mode] of [['iframe', 'navigate'], ['script', 'no-cors'], ['image', 'no-cors']]) {
    const response = await route('/app.js', { base, dest, mode });
    assert.deepEqual([response.status, response.headers.get('location')], [404, null]);
  }
  assert.equal(state.asked, asked);

  const unknown = await route('/', { id: releaseId });
  state.visibility = undefined;
  const closed = await route('/');
  assert.deepEqual([closed.status, await closed.text()], [404, await unknown.text()]);
  state.visibility = 'public';
  assert.equal((await route('/')).status, 404);
});

test('only the version of the served file is reported, after a retry too, and never for a refusal', async () => {
  const { f, state } = neutralFixture();
  const separateBase = 'preprod.pages-sent-tech.ca', nextId = 'd0000000-0000-4000-8000-000000000002';
  const router = createRawRouter(site, { artifactReader: f.reader, commentsEnabled: true, separateBase });
  const read = async (path: string, { method = 'GET', range, base = separateBase }: { method?: string; range?: string; base?: string } = {}) => {
    const req = new IncomingMessage(new Socket());
    req.method = method;
    req.headers = { ...(range && { range }) };
    const reported: string[] = [];
    const { status } = await router({ req, target: path, path, origin: `https://${artifactId}.${base}`,
      served: (id) => reported.push(id) }, artifactId);
    return [status, ...reported];
  };
  assert.deepEqual(await read('/'), [200, releaseId]);
  assert.deepEqual(await read('/', { method: 'HEAD' }), [200, releaseId]);
  assert.deepEqual(await read('/app.js', { range: 'bytes=0-3' }), [206, releaseId]);
  assert.deepEqual(await read('/app.js', { range: 'bytes=9999-' }), [416]);
  assert.deepEqual(await read('/none.js'), [404]);
  assert.deepEqual(await read('/', { method: 'POST' }), [404]);
  assert.deepEqual(await read('/app.js', { base: new URL(site).host }), [404]);
  state.onAsk = () => { state.onAsk = () => {}; f.republish(nextId); };
  assert.deepEqual(await read('/'), [200, nextId]);
  state.fail = true;
  assert.deepEqual(await read('/'), [404]);
});

test('an own domain serves approved public and neutral files without cookie or application access', async () => {
  const { f, state } = neutralFixture();
  let holder: string | undefined = artifactId;
  const router = createRawRouter(site, { artifactReader: f.reader, commentsEnabled: true });
  function visit(path: string, method = 'GET', serviceWorker = false) {
    const req = new IncomingMessage(new Socket());
    req.method = method;
    req.headers = {};
    for (const name of ['cookie', 'authorization']) {
      Object.defineProperty(req.headers, name, { get() { throw new Error(name + ' read'); } });
    }
    req.headersDistinct = serviceWorker ? { 'service-worker': ['script'] } : {};
    return router({ req, target: path, path, origin: 'https://www.example.com' }, artifactId, () => holder === artifactId);
  }
  for (const visibility of ['neutral', 'public'] as const) {
    state.visibility = visibility;
    const response = await visit('/');
    assert.equal(response.status, 200);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), files[0].bytes);
    assert.match(response.headers.get('content-security-policy') ?? '', /frame-ancestors 'none'/);
    assert.equal(response.headers.get('x-robots-tag'), null);
    assert.equal(response.headers.get('set-cookie'), null);
  }
  const head = await visit('/', 'HEAD');
  assert.deepEqual([head.status, head.body], [200, null]);
  for (const path of ['/_reader/nonce', '/auth/login', '/api/v1/mcp/apps/pages', '/mcp', '/p/' + artifactId, '/healthz']) {
    assert.equal((await visit(path)).status, 404, path);
  }
  const worker = await visit('/app.js', 'GET', true);
  assert.deepEqual([worker.status, worker.headers.get('clear-site-data')], [404, '"storage"']);
  assert.equal((await visit('/app.js', 'POST', true)).headers.get('clear-site-data'), null);
  assert.equal((await visit('/', 'POST')).status, 404);
  state.visibility = undefined;
  assert.equal((await visit('/')).status, 404);
  state.visibility = 'neutral';
  for (const next of [releaseId, undefined]) {
    holder = artifactId;
    state.onAsk = () => { holder = next; };
    assert.equal((await visit('/')).status, 404);
  }
});

async function listen(t: TestContext, handler: RequestListener) {
  const server = createServer(handler);
  t.after(() => { server.close(); server.closeAllConnections(); });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  return (server.address() as AddressInfo).port;
}

test('the version header leaves only the ordinary door of a service that asks for it', async (t) => {
  const separateBase = 'preprod.pages-sent-tech.ca';
  const file = files[1];
  const s3 = await listen(t, (_, res) => { res.end(file.bytes); });
  const own = 'www.example.com';
  const held = { name: own, target: 'page:' + artifactId, state: 'active', seen: [] };
  const rows: [string, Record<string, unknown>?][] = [['v0_import_completions', {}], ['FROM pages_app.domains', held],
    ['pages_app.public_pages v', { artifactId, releaseId, ownerId: 'owner', visibility: 'neutral' }],
    ['artifact_principals', { approved: true }], ['artifact_current', { release_id: releaseId }],
    ['artifacts.releases', { id: releaseId, artifact_id: artifactId, state: 'ready', created_at: new Date(0),
      manifest: JSON.stringify({ files: [{ path: file.path, mimeType: file.mimeType, digest: sha256(file.bytes), size: file.bytes.length }] }) }],
    ['artifacts.artifacts', { owner_id: 'owner', storage_scope_id: 'pages-preprod', is_public: false, access_mode: 'restricted',
      lifecycle_state: 'active', binding_name: 'b', created_at: new Date(0), updated_at: null, metadata: null }]];
  const deadlines = new Set<number | undefined>();
  t.mock.method(pg.Pool.prototype, 'query', async (query: string | { text: string; query_timeout?: number }, params?: unknown[]) => {
    const sql = typeof query === 'string' ? query : query.text;
    const [name, found] = rows.find(([name]) => sql.includes(name)) ?? [];
    if (name === 'pages_app.public_pages v') deadlines.add(typeof query === 'string' ? undefined : query.query_timeout);
    // A version is found by its own identifier, everything else by that of the page.
    const known = !name?.startsWith('artifact') || name === 'artifact_principals' ||
      params?.[0] === (name === 'artifacts.releases' ? releaseId : artifactId);
    const row = known ? found : undefined;
    return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
  });
  const host = 'preprod.pages.sent-tech.ca';
  const env = { PUBLIC_URL: `https://${host}`, PAGES_RAW_BASE: host, PAGES_PUBLIC_BASE: separateBase, PAGES_REPORT_CONTACT: 'report@example.test',
    OIDC_ISSUER: 'https://issuer.example.test', PAGES_ARTIFACTS: 'on', DATABASE_URL: 'postgres://pages@127.0.0.1:1/pages',
    PAGES_V0_IMPORT_DIGEST: '0'.repeat(64), PAGES_V0_IMPORT_COMPLETION_ID: artifactId, SESSION_ENCRYPTION_KEY: '01'.repeat(32),
    READER_TICKET_HMAC_KEY: '02'.repeat(32), PAGES_V1_S3_ENDPOINT: `http://127.0.0.1:${s3}`, PAGES_V1_S3_REGION: 'test',
    PAGES_V1_S3_BUCKET: 'pages', PAGES_V1_S3_WRITER_ACCESS_KEY: 'writer', PAGES_V1_S3_WRITER_SECRET_KEY: 'writer',
    PAGES_V1_S3_READER_ACCESS_KEY: 'reader', PAGES_V1_S3_READER_SECRET_KEY: 'reader' };
  for (const reportRead of [undefined, true]) {
    const service = createPagesService({ ...parsePagesOptions(env), reportRead, publicReadTimeoutMs: reportRead ? 1500 : undefined }, { log() {} });
    t.after(() => service.close());
    const read = async (handler: RequestListener, path: string, base = separateBase) => {
      const call = request({ port: await listen(t, handler), path, agent: false, headers: { Host: `${artifactId}.${base}` } }).end();
      const [res] = await once(call, 'response') as [IncomingMessage];
      await res.resume().toArray();
      return [res.statusCode, res.headers['x-pages-read-release']];
    };
    assert.deepEqual(await read(service.handler, '/app.js'), [200, reportRead && releaseId]);
    assert.deepEqual(await read(service.handler, '/none.js'), [404, undefined]);
    assert.deepEqual(await read(service.handler, '/app.js', host), [404, undefined]);
    assert.equal((await read(service.files!, '/app.js'))[1], undefined);
    assert.deepEqual([...deadlines], [reportRead ? 1500 : undefined]);
    deadlines.clear();
  }

  const policy = { refusedDomains: [], accepts: () => true };
  const service = createPagesService(parsePagesOptions({ ...env, PAGES_OWN_DOMAINS: 'pages-domains-preprod' }, policy), { log() {} });
  t.after(() => service.close());
  const port = await listen(t, service.handler);
  const visit = async (name: string, path = '/app.js') => {
    const call = request({ port, path, agent: false, headers: { Host: name, 'X-Forwarded-Host': own } }).end();
    const [res] = await once(call, 'response') as [IncomingMessage];
    await res.resume().toArray();
    return res;
  };
  const open = await visit(own);
  assert.equal(open.statusCode, 200);
  assert.equal(open.headers.vary, 'Service-Worker, Sec-Fetch-Dest');
  const csp = open.headers['content-security-policy'];
  assert.ok(typeof csp === 'string');
  assert.match(csp, /frame-ancestors 'none'/);
  assert.deepEqual([open.headers['set-cookie'], open.headers['x-robots-tag']], [undefined, undefined]);
  for (const name of ['other.example.com', 'WWW.example.com', own + '.', own + ':443']) {
    assert.equal((await visit(name)).statusCode, 404, name);
  }
  assert.equal((await visit(own, '/auth/login')).statusCode, 404);
  rows.find(([name]) => name === 'pages_app.public_pages v')![1] = undefined;
  assert.equal((await visit(own)).statusCode, 404);
});
