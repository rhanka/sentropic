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

