import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Agent, request, type IncomingMessage } from 'node:http';
import { test, type TestContext } from 'node:test';
import { createPagesServer } from '../server/app.ts';
import { startFakeIdp } from './fixtures/v0/oidc.ts';
import { createFakeS3Fetch, FakeS3Store } from './fixtures/v0/s3.ts';
import { client, sameOrigin, signIn, site, streamPublish } from './fixtures/v0/server-http.ts';

const rawBase = 'preprod.pages.sent-tech.ca';

async function start(t: TestContext) {
  const idp = await startFakeIdp(t, site);
  const storage = new FakeS3Store();
  const s3 = createFakeS3Fetch(storage, {
    endpoint: 'https://s3.example.test', bucket: 'pages', writerKey: 'writer', readerKey: 'reader',
  });
  const env: Record<string, string | undefined> = {
    PUBLIC_URL: site, PAGES_RAW_BASE: rawBase, OIDC_ISSUER: idp.issuer,
    S3_ENDPOINT: 'https://s3.example.test', S3_REGION: 'test', S3_BUCKET: 'pages', S3_PREFIX: 'preprod',
    S3_WRITER_ACCESS_KEY: 'writer', S3_READER_ACCESS_KEY: 'reader',
    S3_WRITER_SECRET_KEY: 'writer-signing-test-value', S3_READER_SECRET_KEY: 'reader-signing-test-value',
    SESSION_ENCRYPTION_KEY: '01'.repeat(32), READER_TICKET_HMAC_KEY: '02'.repeat(32),
    ADMIN_EMAILS: 'admin@example.test',
  };
  const server = createPagesServer({ env, log: () => undefined, s3Fetch: s3 });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>((resolve, reject) => {
    if (!server.listening) return resolve();
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections();
  }));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return { call: client(address.port), idp, port: address.port, server };
}

test('should publish a large body for a verified session and refuse large bodies without cutting the upload', { timeout: 20_000 }, async (t) => {
  const { call, idp, port } = await start(t);
  const padding = Buffer.alloc(64 * 1024, 0x61);
  const chunks = [Buffer.from('<!doctype html><html><title>Large</title><!--'), ...Array<Buffer>(7).fill(padding)];
  const login = (sub: string, emailVerified: boolean) => signIn(call, (url) => idp.authorize(url, {
    claims: { sub, email: sub + '@example.test', name: sub, email_verified: emailVerified },
  }));
  const owner = await login('owner', true);
  const published = await streamPublish(port, { ...sameOrigin(site), Cookie: owner }, chunks);
  assert.equal(published.status, 201, published.body);
  assert.match(JSON.parse(published.body).artifactId, /^[0-9a-f-]{36}$/);

  // A valid session whose account may not publish is still refused, but only
  // after the whole body was consumed: the refusal arrives as readable JSON.
  const unverified = await login('unverified', false);
  assert.equal((await call('/auth/me', { headers: { Cookie: unverified } })).status, 200);
  const refused = await streamPublish(port, { ...sameOrigin(site), Cookie: unverified }, chunks);
  assert.equal(refused.status, 403);
  assert.deepEqual(JSON.parse(refused.body), { code: 'forbidden' });

  // Cross-origin mutations stay refused (CSRF posture unchanged), also after
  // the body was drained instead of cutting the connection.
  const crossOrigin = {
    Origin: 'https://studio.example.test', 'Sec-Fetch-Site': 'same-site', Cookie: owner,
  };
  const forged = await streamPublish(port, crossOrigin, chunks);
  assert.equal(forged.status, 403);
  assert.deepEqual(JSON.parse(forged.body), { code: 'origin_forbidden' });

  // Anonymous callers are refused before the server buffers anything for them:
  // an over-limit length still reads as 401, and only a session learns the cap.
  const anonymous = await streamPublish(port, sameOrigin(site), chunks);
  assert.deepEqual([anonymous.status, JSON.parse(anonymous.body)], [401, { code: 'unauthorized' }]);
  const oversized = (headers: Record<string, string>) => call('/upload/publish?title=Large', {
    method: 'POST', headers: { ...sameOrigin(site), 'Content-Type': 'text/html', 'Content-Length': 64 * 1024 * 1024 + 1, ...headers },
    body: [Buffer.alloc(1024)],
  });
  assert.equal((await oversized({})).status, 401);
  assert.equal((await oversized({ Cookie: owner })).status, 413);
});

// An anonymous publish of undeclared length: the server only learns its size by draining it.
const chunkedPublish = (port: number) => request({
  hostname: '127.0.0.1', port, path: '/upload/publish?title=Large', method: 'POST', agent: false,
  headers: { Host: rawBase, 'Content-Type': 'text/html', ...sameOrigin(site) },
});

test('should stop draining a chunked body at the limit and still answer the refusal', { timeout: 20_000 }, async (t) => {
  const { port } = await start(t);
  const req = chunkedPublish(port);
  t.after(() => req.destroy());
  const answered = once(req, 'response') as Promise<[IncomingMessage]>;
  const mebibyte = Buffer.alloc(1024 * 1024, 0x61);
  for (let sent = 0; sent < 64; sent++) if (!req.write(mebibyte)) await once(req, 'drain');
  // One byte over the limit, and the body never ends: only the cutoff can answer.
  req.write('a');
  const [res] = await answered;
  assert.equal(res.statusCode, 401);
  assert.equal(res.headers.connection, 'close');
  assert.deepEqual(JSON.parse(Buffer.concat(await res.toArray()).toString()), { code: 'unauthorized' });
});

test('should serve the next request after a client aborts a refused upload', { timeout: 20_000 }, async (t) => {
  const { call, port, server } = await start(t);
  const received = once(server, 'request') as Promise<[IncomingMessage]>;
  const req = chunkedPublish(port);
  req.on('error', () => undefined);
  req.write(Buffer.alloc(64 * 1024, 0x61));
  const [incoming] = await received;
  // Not once(): it would reject on the abort error this test provokes.
  const closed = new Promise((resolve) => { incoming.on('close', resolve); });
  req.destroy();
  await closed;
  assert.equal(incoming.complete, false);
  assert.equal((await call('/healthz')).status, 200);
});

test('should keep the connection usable after a drained refusal', { timeout: 20_000 }, async (t) => {
  const { call, idp, port } = await start(t);
  const owner = await signIn(call, (url) => idp.authorize(url, { claims: { sub: 'owner', email: 'owner@example.test' } }));
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  t.after(() => agent.destroy());
  const chunks = Array<Buffer>(8).fill(Buffer.alloc(64 * 1024, 0x61));
  const refused = await streamPublish(port, sameOrigin(site), chunks, { agent });
  assert.equal(refused.status, 401);
  assert.notEqual(refused.headers.connection, 'close');
  const published = await streamPublish(port, { ...sameOrigin(site), Cookie: owner }, chunks, { agent });
  assert.equal(published.status, 201, published.body);
  assert.equal(published.reusedSocket, true);
});
