import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { connect } from 'node:net';
import { createServer, request, type IncomingMessage, type RequestListener } from 'node:http';
import { setImmediate as turn } from 'node:timers/promises';
import { startFakeIdp } from './fixtures/v0/oidc.ts';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { getRequestListener } from '@hono/node-server';
import { createClusterMeshPlugin, createClusterMeshRuntime } from '@sentropic/cluster-mesh';
import { createPagesServer, createPagesService, parsePagesOptions } from '../server/app.ts';
import { createPagesModule } from '../server/mesh.ts';
import { createFakeS3Fetch, FakeS3Store } from './fixtures/v0/s3.ts';
import { client, cookie, nonceName, rawBase, readPublishedPage, sameOrigin, signIn, site, streamPublish, testHtml } from './fixtures/v0/server-http.ts';

const env = {
  PUBLIC_URL: site, PAGES_RAW_BASE: rawBase, OIDC_ISSUER: 'https://issuer.example.test',
  S3_ENDPOINT: 'https://s3.example.test', S3_REGION: 'test', S3_BUCKET: 'pages', S3_PREFIX: 'preprod',
  S3_WRITER_ACCESS_KEY: 'writer', S3_READER_ACCESS_KEY: 'reader',
  S3_WRITER_SECRET_KEY: 'writer-test-secret', S3_READER_SECRET_KEY: 'reader-test-secret',
  SESSION_ENCRYPTION_KEY: '01'.repeat(32), READER_TICKET_HMAC_KEY: '02'.repeat(32),
};

function storage() {
  return createFakeS3Fetch(new FakeS3Store(), {
    endpoint: env.S3_ENDPOINT, bucket: 'pages', writerKey: 'writer', readerKey: 'reader',
  });
}

async function listen(t: TestContext, handler: RequestListener) {
  const server = createServer(handler).listen(0, '127.0.0.1');
  t.after(() => { server.close(); server.closeAllConnections(); });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return Object.assign(client(address.port), { port: address.port, server });
}

test('import without configuration installs no listener, signal handler or timer', () => {
  const script = `
    import assert from 'node:assert/strict';
    import { Server, Socket } from 'node:net';
    import timers from 'node:timers';
    import { syncBuiltinESMExports } from 'node:module';
    const turn = timers.setImmediate;
    const resources = () => process.getActiveResourcesInfo().filter(name => !name.startsWith('FSReq')).sort();
    void process.stdout;
    void process.stderr;
    const active = resources();
    const signals = ['SIGTERM', 'SIGINT'];
    const counts = () => signals.map(name => process.listenerCount(name));
    const before = counts();
    const unexpected = () => assert.fail('import started a timer or listener');
    Server.prototype.listen = Socket.prototype.connect = unexpected;
    for (const name of ['setTimeout', 'setInterval', 'setImmediate']) globalThis[name] = timers[name] = unexpected;
    syncBuiltinESMExports();
    const keys = new Set(['PUBLIC_URL', 'DATABASE_URL', 'SESSION_TTL_HOURS', 'SESSION_ENCRYPTION_KEY',
      'PREVIOUS_SESSION_ENCRYPTION_KEY', 'COMMENTS_CURSOR_KEY', 'READER_TICKET_HMAC_KEY', 'ADMIN_EMAILS']);
    process.env = new Proxy(process.env, { get(target, key) {
      if (keys.has(key) || /^(PAGES_|OIDC_|S3_)/.test(String(key))) assert.fail('read ' + key);
      return target[key];
    } });
    const app = await import(${JSON.stringify(new URL('../server/app.ts', import.meta.url).href)});
    await import(${JSON.stringify(new URL('../server/mesh.ts', import.meta.url).href)});
    assert.equal(typeof app.createPagesService, 'function');
    assert.deepEqual(counts(), before);
    await new Promise(resolve => turn(resolve));
    assert.deepEqual(resources(), active);
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], { env: {}, encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout, '');
});

test('the standalone entry exits safely on invalid configuration', () => {
  const child = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', fileURLToPath(new URL('../shell/svelte/serve.ts', import.meta.url))], {
    env: { ...env, SESSION_ENCRYPTION_KEY: 'private-value' }, encoding: 'utf8',
  });
  assert.equal(child.status, 1);
  assert.equal(child.stdout, '');
  assert.equal(child.stderr.trim(), 'Pages could not start with the supplied configuration');
});

test('two services isolate hosts, storage, readiness and shutdown', async (t) => {
  const host = 'pages.sent-tech.ca';
  const left = storage(), right = storage();
  const first = createPagesService(parsePagesOptions(env), { s3Fetch: left });
  const second = createPagesService(parsePagesOptions({
    ...env, PUBLIC_URL: 'https://' + host, PAGES_RAW_BASE: host, S3_PREFIX: 'prod',
  }), { s3Fetch: right });
  t.after(() => first.close());
  t.after(() => second.close());
  const a = await listen(t, first.handler), b = await listen(t, second.handler);
  assert.equal((await a('/healthz', { host })).status, 404);
  assert.equal((await b('/healthz')).status, 404);
  assert.equal((await a('/readyz')).status, 200);
  assert.equal(await second.ready(), true);
  assert.deepEqual(left.requests.map(r => r.key), ['preprod/pages/.readiness/']);
  assert.deepEqual(right.requests.map(r => r.key), ['prod/pages/.readiness/']);
  await first.close();
  assert.equal(await first.ready(), false);
  assert.equal((await b('/readyz', { host })).status, 200);
  assert.equal(env.S3_WRITER_SECRET_KEY, 'writer-test-secret');
});

test('concurrent and subsequent close calls wait for the same in-flight request', async (t) => {
  const s3 = storage();
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const service = createPagesService(parsePagesOptions(env), { s3Fetch: async (input, init) => {
    entered();
    await gate;
    return s3(input, init);
  } });
  t.after(release);
  const call = await listen(t, service.handler);
  const response = call('/readyz');
  await Promise.race([started, response.then(() => assert.fail('probe did not reach storage'))]);
  service.stop();
  assert.equal(await service.ready(), false);
  const refused = await call('/healthz');
  assert.equal(refused.status, 503);
  assert.deepEqual(JSON.parse(refused.body), { code: 'storage_unavailable' });
  assert.equal(refused.headers.connection, 'close');
  assert.equal(refused.headers['cache-control'], 'no-store');
  assert.equal(refused.headers['referrer-policy'], 'no-referrer');
  assert.equal(refused.headers['x-content-type-options'], 'nosniff');
  assert.match(String(refused.headers['permissions-policy']), /publickey-credentials-get/);
  assert.ok(refused.headers['content-security-policy']);
  assert.equal((await call('/', { host: 'unknown.test' })).status, 404);
  const closing = service.close();
  assert.equal(service.close(), closing);
  let closed = false;
  void closing.then(() => { closed = true; });
  const raw = await call('/_reader/nonce', { host: randomUUID() + '.' + rawBase });
  assert.equal(raw.status, 503);
  assert.equal(raw.headers.vary, 'Service-Worker, Sec-Fetch-Dest');
  assert.ok(String(raw.headers['content-security-policy']).endsWith('frame-ancestors ' + site));
  assert.equal(raw.headers['set-cookie'], undefined);
  assert.equal((await call('/readyz')).status, 503);
  assert.equal(closed, false);
  release();
  assert.equal((await response).status, 200);
  await closing;
  assert.equal(service.close(), closing);
  assert.equal(s3.requests.length, 1);
});

async function mesh(t: TestContext, issuer = env.OIDC_ISSUER, mode = 'legacy') {
  const pages = createPagesModule(parsePagesOptions({ ...env, OIDC_ISSUER: issuer, PAGES_ARTIFACTS: mode }), { s3Fetch: storage() });
  t.after(() => pages.close());
  const runtime = createClusterMeshRuntime({
    generationId: 'pages-test', config: { capacity: { poolSize: 1 } },
    context: { async verify() { throw new Error('unexpected verification'); } },
    registration: { async authorize() { return { ok: false, reason: 'missing_registration' } as const; } },
    receipts: { async append() {} },
  });
  const plugin = createClusterMeshPlugin({ runtime, namespaces: [pages.namespace], mounts: pages.mounts });
  return listen(t, getRequestListener(plugin.fetch));
}

test('the root mesh mount passes native site and UUID requests through unchanged', async (t) => {
  const call = await mesh(t);
  assert.equal((await call('/healthz')).body, '{"status":"ok"}');
  assert.equal((await call('/pages/healthz')).status, 404);
  assert.equal((await call('/healthz', { host: rawBase + ':443' })).status, 404);
  const host = randomUUID() + '.' + rawBase;
  const nonce = await call('/_reader/nonce', { host });
  assert.match(nonce.headers['set-cookie']?.[0] ?? '', /^__Host-artifacts_nonce_[0-9a-f]{16}=/);
  const raw = await call('/_reader/bridge', { host });
  assert.equal(raw.status, 200);
  assert.ok(String(raw.headers['content-security-policy']).endsWith('frame-ancestors ' + site));
  assert.equal(raw.headers.vary, 'Service-Worker, Sec-Fetch-Dest');
});

test('mesh HEAD preserves the raw redirect, security headers and empty body', async (t) => {
  const call = await mesh(t, env.OIDC_ISSUER, 'off');
  const id = randomUUID();
  const head = await call('/', { method: 'HEAD', host: id + '.' + rawBase });
  assert.equal(head.status, 302);
  assert.equal(head.headers.location, site + '/p/' + id);
  assert.equal(head.headers.vary, 'Service-Worker, Sec-Fetch-Dest');
  assert.equal(head.body, '');
});

test('mesh streams signed uploads, drains anonymous bodies and closes on 413', async (t) => {
  const idp = await startFakeIdp(t, site);
  const call = await mesh(t, idp.issuer);
  const session = await signIn(call, idp.authorize);
  const headers = { ...sameOrigin(site), Cookie: session };
  const chunks = [Buffer.from(testHtml), Buffer.alloc(65536, 32), Buffer.from('<p>last chunk</p>')];
  const published = await streamPublish(call.port, headers, chunks);
  assert.equal(published.status, 201, published.body);
  await readPublishedPage(call, session, JSON.parse(published.body).artifactId, {
    expectedHtml: Buffer.concat(chunks).toString(), grantConsent: true, documentStatus: 403,
  });
  assert.equal((await streamPublish(call.port, sameOrigin(site), chunks)).status, 401);
  const refused = await call('/upload/publish?title=Large', {
    method: 'POST', headers: { ...headers, 'Content-Type': 'text/html', 'Content-Length': 64 * 1024 * 1024 + 1 },
    body: Buffer.alloc(1024),
  });
  assert.equal(refused.status, 413);
  assert.equal(refused.headers.connection, 'close');
  assert.equal(JSON.parse(refused.body).code, 'body_too_large');
});

test('aborting a mesh upload releases the body reader and its large upload slot', { timeout: 10000 }, async (t) => {
  const idp = await startFakeIdp(t, site);
  const call = await mesh(t, idp.issuer);
  const headers = { ...sameOrigin(site), Cookie: await signIn(call, idp.authorize) };
  const received = once(call.server, 'request') as Promise<[IncomingMessage]>;
  const req = request({ hostname: '127.0.0.1', port: call.port, path: '/upload/publish?title=Interrupted', method: 'POST',
    headers: { ...headers, Host: rawBase, 'Content-Type': 'text/html', 'Content-Length': 2 * 1024 * 1024 } });
  req.on('error', () => undefined);
  t.after(() => { req.destroy(); });
  req.write(testHtml);
  const [incoming] = await received;
  while (!incoming.listenerCount('readable') && !incoming.destroyed) await turn();
  assert.equal(incoming.destroyed, false);
  const closed = new Promise<void>(resolve => incoming.once('close', resolve));
  const busy = await call('/upload/publish?title=Busy', { method: 'POST',
    headers: { ...headers, 'Content-Type': 'text/html' }, body: Buffer.alloc(1024 * 1024 + 1, 32) });
  assert.equal(busy.status, 503);
  assert.equal(JSON.parse(busy.body).code, 'upload_busy');
  req.destroy();
  await closed;
  assert.equal(incoming.aborted, true);
  const next = await streamPublish(call.port, headers, [Buffer.from(testHtml), Buffer.alloc(1024 * 1024, 32)]);
  assert.equal(next.status, 201, next.body);
});

test('two services sharing a host, reader key and storage isolate sessions and single-use tickets', async (t) => {
  const idp = await startFakeIdp(t, site);
  const s3Fetch = storage();
  const start = (key: string) => {
    const service = createPagesService(parsePagesOptions({ ...env, OIDC_ISSUER: idp.issuer, SESSION_ENCRYPTION_KEY: key }), { s3Fetch });
    t.after(() => service.close());
    return listen(t, service.handler);
  };
  const a = await start(env.SESSION_ENCRYPTION_KEY), b = await start('03'.repeat(32));
  const session = await signIn(a, idp.authorize);
  const headers = { ...sameOrigin(site), Cookie: session };
  assert.equal((await a('/auth/me', { headers })).status, 200);
  assert.equal((await b('/auth/me', { headers })).status, 401);
  const published = await a('/upload/publish?title=Test', {
    method: 'POST', headers: { ...headers, 'Content-Type': 'text/html' }, body: testHtml,
  });
  assert.equal(published.status, 201, published.body);
  const { artifactId } = JSON.parse(published.body);
  const { post, releaseId, host } = await readPublishedPage(a, session, artifactId, { grantConsent: true, documentStatus: 403 });
  const targetOrigin = 'https://' + host;
  const nonce = await a('/_reader/nonce', { host });
  const ticket = await post('/reader-activation', {
    artifactId, releaseId, targetOrigin, channel: 'stable', nonce: JSON.parse(nonce.body).nonce,
  });
  assert.equal(ticket.status, 200);
  const redeem = (call: typeof a) => call('/_reader/activate', {
    host, method: 'POST', headers: { ...sameOrigin(targetOrigin), Cookie: cookie(nonce.headers, nonceName),
      'Content-Type': 'application/json', 'X-Artifact-Activation': '1' }, body: ticket.body,
  });
  assert.equal((await redeem(b)).status, 404);
  assert.equal((await redeem(a)).status, 204);
  assert.equal((await redeem(a)).status, 404);
});

test('standalone still routes a second request on an active socket during server.close', { timeout: 5000 }, async (t) => {
  const s3 = storage();
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const server = createPagesServer({ env: { ...env }, s3Fetch: async (input, init) => {
    entered();
    await gate;
    return s3(input, init);
  } }).listen(0, '127.0.0.1');
  t.after(() => { release(); server.close(); server.closeAllConnections(); });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const socket = connect(address.port, '127.0.0.1');
  t.after(() => { socket.destroy(); });
  let data = '';
  socket.setEncoding('utf8').on('data', chunk => { data += chunk; });
  const ended = once(socket, 'end');
  socket.write('GET /readyz HTTP/1.1\r\nHost: ' + rawBase + '\r\n\r\n');
  await started;
  server.close();
  const received = once(server, 'request');
  socket.write('GET /healthz HTTP/1.1\r\nHost: ' + rawBase + '\r\nConnection: close\r\n\r\n');
  await received;
  release();
  await ended;
  assert.equal(data.match(/HTTP\/1\.1 200/g)?.length, 2);
  assert.match(data, /"status":"ok"/);
});
