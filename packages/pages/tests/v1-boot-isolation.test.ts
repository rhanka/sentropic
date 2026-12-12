import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { test, type TestContext } from 'node:test';
import pg from 'pg';
import { createPagesServer } from '../server/app.ts';
import { importEmptyPreprod } from './fixtures/v0/empty-import.ts';
import { startFakeIdp } from './fixtures/v0/oidc.ts';
import { client, rawBase, sameOrigin, signIn, site } from './fixtures/v0/server-http.ts';

const PAGE = 'e3ac5ba5-8ee3-47a0-8f82-16ca40c85bbc';
const LIST_XML = '<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">'
  + '<Name>pages</Name><Prefix>preprod/</Prefix><KeyCount>0</KeyCount>'
  + '<MaxKeys>1000</MaxKeys><IsTruncated>false</IsTruncated></ListBucketResult>';
const baseEnv = {
  PUBLIC_URL: site, PAGES_RAW_BASE: rawBase, OIDC_ISSUER: 'https://auth.sent-tech.ca',
  SESSION_ENCRYPTION_KEY: 'aa'.repeat(32), READER_TICKET_HMAC_KEY: 'ab'.repeat(32),
  DATABASE_URL: 'postgres://pages:pages@127.0.0.1:1/pages',
  PAGES_V0_IMPORT_DIGEST: 'cd'.repeat(32), PAGES_V0_IMPORT_COMPLETION_ID: PAGE,
};

async function boot(t: TestContext, env: Record<string, string>, legacyS3: boolean) {
  let s3Calls = 0;
  const s3Fetch = (async () => {
    s3Calls += 1;
    return new Response(LIST_XML, { status: 200, headers: { 'Content-Type': 'application/xml' } });
  }) as typeof fetch;
  const server = createPagesServer({ env: { ...baseEnv, ...env }, s3Fetch, log: () => undefined });
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return { call: client(address.port), s3Calls: () => s3Calls, legacyS3 };
}

test('fail-closed: PAGES_ARTIFACTS=on with an unreachable import DB answers 503 before dispatch', async (t) => {
  const { call, s3Calls } = await boot(t, {
    PAGES_ARTIFACTS: 'on',
    PAGES_V1_S3_ENDPOINT: 'http://127.0.0.1:1', PAGES_V1_S3_REGION: 'bhs', PAGES_V1_S3_BUCKET: 'pages',
    PAGES_V1_S3_WRITER_ACCESS_KEY: 'writer', PAGES_V1_S3_WRITER_SECRET_KEY: 'test-writer-secret',
    PAGES_V1_S3_READER_ACCESS_KEY: 'reader', PAGES_V1_S3_READER_SECRET_KEY: 'test-reader-secret',
  }, false);
  const health = await call('/healthz');
  assert.deepEqual([health.status, JSON.parse(health.body)], [200, { status: 'ok' }]);
  // Readiness is the v1 import gate (Postgres), not the v0 S3 listing.
  const ready = await call('/readyz');
  assert.deepEqual([ready.status, JSON.parse(ready.body)], [503, { code: 'storage_unavailable' }]);
  const gated = await call('/api/artifacts_list', { method: 'POST', body: '{}' });
  assert.deepEqual([gated.status, JSON.parse(gated.body)], [503, { code: 'storage_unavailable' }]);
  assert.equal(s3Calls(), 0);
});

test('control: PAGES_ARTIFACTS=legacy readiness reaches the v0 S3 store through s3Fetch', async (t) => {
  const { call, s3Calls } = await boot(t, {
    PAGES_ARTIFACTS: 'legacy',
    S3_ENDPOINT: 'http://127.0.0.1:1', S3_REGION: 'bhs', S3_BUCKET: 'pages', S3_PREFIX: 'preprod',
    S3_WRITER_ACCESS_KEY: 'writer', S3_WRITER_SECRET_KEY: 'test-writer-secret',
    S3_READER_ACCESS_KEY: 'reader', S3_READER_SECRET_KEY: 'test-reader-secret',
  }, true);
  const health = await call('/healthz');
  assert.equal(health.status, 200);
  await call('/readyz');
  assert.ok(s3Calls() >= 1, 'legacy readiness must list through the injected S3 fetch');
});

test('control: legacy readiness fails when the injected S3 fetch throws (tripwire is live)', async (t) => {
  let calls = 0;
  const s3Fetch = (async () => {
    calls += 1;
    throw new Error('legacy S3 tripwire');
  }) as typeof fetch;
  const server = createPagesServer({ env: { ...baseEnv,
    PAGES_ARTIFACTS: 'legacy',
    S3_ENDPOINT: 'http://127.0.0.1:1', S3_REGION: 'bhs', S3_BUCKET: 'pages', S3_PREFIX: 'preprod',
    S3_WRITER_ACCESS_KEY: 'writer', S3_WRITER_SECRET_KEY: 'test-writer-secret',
    S3_READER_ACCESS_KEY: 'reader', S3_READER_SECRET_KEY: 'test-reader-secret',
  }, s3Fetch, log: () => undefined });
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const ready = await client(address.port)('/readyz');
  assert.deepEqual([ready.status, JSON.parse(ready.body)], [503, { code: 'storage_unavailable' }]);
  assert.ok(calls >= 1, 'legacy readiness must reach the injected S3 fetch');
});

// Healthy-boot tripwire (review fix 4): with a reachable import DB the v1
// import gate passes, so requests actually dispatch. The legacy S3 fetch is
// poisoned to throw on any use; the control above proves the spy is live.
const testDatabaseUrl = process.env.DATABASE_URL;

function registerBootCleanup(t: TestContext) {
  const cleanups: Array<() => Promise<unknown>> = [];
  t.after(async () => {
    const errors: unknown[] = [];
    for (const cleanup of cleanups.reverse()) {
      try {
        await cleanup();
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length) throw new AggregateError(errors, 'Could not release Pages boot test resources');
  });
  return (cleanup: () => Promise<unknown>) => cleanups.push(cleanup);
}

async function bootDatabase(onCleanup: ReturnType<typeof registerBootCleanup>, prefix: 'pb1' | 'pb2') {
  assert.ok(testDatabaseUrl);
  const admin = new pg.Pool({ connectionString: testDatabaseUrl });
  onCleanup(() => admin.end());
  const name = `${prefix}_${randomUUID().replaceAll('-', '')}`;
  await admin.query(`CREATE DATABASE ${name}`);
  onCleanup(() => admin.query(`DROP DATABASE ${name}`));
  const dbUrl = new URL('/' + name, testDatabaseUrl).href;
  const pool = new pg.Pool({ connectionString: dbUrl });
  onCleanup(() => pool.end());
  return { dbUrl, pool };
}

function closeServer(server: ReturnType<typeof createPagesServer>) {
  return new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

async function healthyBoot(t: TestContext, mode: 'on' | 'readonly') {
  const onCleanup = registerBootCleanup(t);
  const { dbUrl, pool } = await bootDatabase(onCleanup, 'pb1');
  const importEnv = await importEmptyPreprod(pool);
  let legacyCalls = 0;
  const s3Fetch = (async () => {
    legacyCalls += 1;
    throw new Error('legacy S3 tripwire');
  }) as typeof fetch;
  const server = createPagesServer({ env: { ...baseEnv, DATABASE_URL: dbUrl, ...importEnv,
    PAGES_ARTIFACTS: mode,
    PAGES_V1_S3_ENDPOINT: 'http://127.0.0.1:1', PAGES_V1_S3_REGION: 'bhs', PAGES_V1_S3_BUCKET: 'pages',
    PAGES_V1_S3_WRITER_ACCESS_KEY: 'writer', PAGES_V1_S3_WRITER_SECRET_KEY: 'test-writer-secret',
    PAGES_V1_S3_READER_ACCESS_KEY: 'reader', PAGES_V1_S3_READER_SECRET_KEY: 'test-reader-secret',
    S3_ENDPOINT: 'http://127.0.0.1:1', S3_REGION: 'bhs', S3_BUCKET: 'pages', S3_PREFIX: 'preprod',
    S3_WRITER_ACCESS_KEY: 'writer', S3_WRITER_SECRET_KEY: 'test-writer-secret',
    S3_READER_ACCESS_KEY: 'reader', S3_READER_SECRET_KEY: 'test-reader-secret',
  }, s3Fetch, log: () => undefined });
  onCleanup(() => closeServer(server));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return { call: client(address.port), legacyCalls: () => legacyCalls };
}

async function probeHealthyBoot(call: ReturnType<typeof client>, legacyCalls: () => number) {
  const health = await call('/healthz');
  assert.deepEqual([health.status, JSON.parse(health.body)], [200, { status: 'ok' }]);
  const ready = await call('/readyz');
  assert.deepEqual([ready.status, JSON.parse(ready.body)], [200, { status: 'ready' }]);
  const listed = await call('/api/artifacts_list', {
    method: 'POST', headers: { ...sameOrigin(site), 'Content-Type': 'application/json' }, body: '{}',
  });
  assert.deepEqual([listed.status, listed.body.includes('storage_unavailable')], [401, false]);
  const gate = await call(`/reader-gate?pageId=${PAGE}`);
  assert.deepEqual([gate.status, JSON.parse(gate.body)], [401, { code: 'unauthorized' }]);
  const favicon = await call(`/api/artifacts_favicon?pageId=${PAGE}`);
  assert.deepEqual([favicon.status, JSON.parse(favicon.body)], [401, { code: 'unauthorized' }]);
  const comments = await call(`/api/comments/${PAGE}/threads`, {
    method: 'POST', headers: { ...sameOrigin(site), 'Content-Type': 'application/json' }, body: '{}',
  });
  assert.deepEqual([comments.status, JSON.parse(comments.body)], [404, { code: 'not_found' }]);
  const rawHost = `${PAGE}.${rawBase}`;
  const nonce = await call('/_reader/nonce', { host: rawHost });
  assert.equal(nonce.status, 200);
  assert.equal(typeof JSON.parse(nonce.body).nonce, 'string');
  const raw = await call('/index.html', { host: rawHost });
  assert.deepEqual([raw.status, JSON.parse(raw.body)], [404, { code: 'not_found' }]);
  assert.equal(legacyCalls(), 0, 'v0 S3 store must not be reached on a healthy v1 boot');
}

test('healthy PAGES_ARTIFACTS=on boot dispatches v1 routes and never reaches the v0 S3 store', {
  skip: !testDatabaseUrl && 'Run test-pages-db',
}, async (t) => {
  const { call, legacyCalls } = await healthyBoot(t, 'on');
  await probeHealthyBoot(call, legacyCalls);
});

test('healthy PAGES_ARTIFACTS=readonly boot dispatches v1 routes and never reaches the v0 S3 store', {
  skip: !testDatabaseUrl && 'Run test-pages-db',
}, async (t) => {
  const { call, legacyCalls } = await healthyBoot(t, 'readonly');
  await probeHealthyBoot(call, legacyCalls);
});

// Authenticated dispatch through actual application construction (review fix
// 5): the guards above probe an anonymous boot, so they prove the routing
// table, not that a signed-in request reaches v1. These tests authenticate
// against the fake IdP and drive v1 routes through the real createPagesServer
// in both modes. The legacy S3 configuration is *omitted* instead of poisoned:
// createS3ClientsFromEnv throws on any missing variable, so a healthy boot
// without it is an observable lifecycle counter proving the legacy adapters
// were never constructed; the control at the end proves that tripwire fires
// when the legacy branch is the selected one.
async function authenticatedBoot(t: TestContext, mode: 'on' | 'readonly', importPreprod = importEmptyPreprod) {
  const onCleanup = registerBootCleanup(t);
  const { dbUrl, pool } = await bootDatabase(onCleanup, 'pb2');
  const importEnv = await importPreprod(pool);
  const idp = await startFakeIdp(t, site);
  let legacyCalls = 0;
  const s3Fetch = (async () => {
    legacyCalls += 1;
    throw new Error('legacy S3 tripwire');
  }) as typeof fetch;
  const server = createPagesServer({ env: {
    PUBLIC_URL: site, PAGES_RAW_BASE: rawBase, OIDC_ISSUER: idp.issuer,
    SESSION_ENCRYPTION_KEY: 'aa'.repeat(32), READER_TICKET_HMAC_KEY: 'ab'.repeat(32),
    DATABASE_URL: dbUrl, ...importEnv,
    PAGES_ARTIFACTS: mode,
    PAGES_V1_S3_ENDPOINT: 'http://127.0.0.1:1', PAGES_V1_S3_REGION: 'bhs', PAGES_V1_S3_BUCKET: 'pages',
    PAGES_V1_S3_WRITER_ACCESS_KEY: 'writer', PAGES_V1_S3_WRITER_SECRET_KEY: 'test-writer-secret',
    PAGES_V1_S3_READER_ACCESS_KEY: 'reader', PAGES_V1_S3_READER_SECRET_KEY: 'test-reader-secret',
  }, s3Fetch, log: () => undefined });
  onCleanup(() => closeServer(server));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const call = client(address.port);
  const session = await signIn(call, (url) => idp.authorize(url, { claims: { sub: 'owner', email: 'owner@example.test' } }));
  return { call, session, legacyCalls: () => legacyCalls };
}

async function probeAuthenticatedV1(t: TestContext, mode: 'on' | 'readonly') {
  const { call, session, legacyCalls } = await authenticatedBoot(t, mode);
  const headers = { Cookie: session };
  const me = await call('/auth/me', { headers });
  assert.deepEqual([me.status, JSON.parse(me.body).artifacts, JSON.parse(me.body).readOnly], [200, true, mode === 'readonly']);
  // A 401 would mean the session never reached a handler; the codes below are
  // emitted by the v1 ports themselves, so they prove the v1 dispatcher served
  // the request. `/api/pages` is registered by the v1 block only, the empty
  // import holds no page for the sharing and reader ports, and this boot has no
  // S3_* configuration at all, so no legacy adapter can exist to answer instead.
  const sharing = await call(`/api/artifacts_list_access?pageId=${PAGE}`, { headers });
  assert.deepEqual([sharing.status, JSON.parse(sharing.body)], [404, { code: 'page_not_found' }]);
  const owned = await call('/api/pages', { headers });
  assert.deepEqual([owned.status, JSON.parse(owned.body)], [200, []]);
  const gate = await call(`/reader-gate?pageId=${PAGE}`, { headers });
  assert.deepEqual([gate.status, JSON.parse(gate.body)], [404, { code: 'not_found' }]);
  assert.equal(legacyCalls(), 0, 'no legacy adapter may run for an authenticated v1 request');
}

test('authenticated PAGES_ARTIFACTS=on dispatch reaches v1 without constructing a legacy adapter', {
  skip: !testDatabaseUrl && 'Run test-pages-db',
}, async (t) => {
  await probeAuthenticatedV1(t, 'on');
});

test('authenticated PAGES_ARTIFACTS=readonly dispatch reaches v1 without constructing a legacy adapter', {
  skip: !testDatabaseUrl && 'Run test-pages-db',
}, async (t) => {
  await probeAuthenticatedV1(t, 'readonly');
});

test('a failed authenticated import releases the pool and drops the test database', {
  skip: !testDatabaseUrl && 'Run test-pages-db',
}, async (t) => {
  let imported: { pool: pg.Pool; name: string } | undefined;
  await t.test('fail after the new database is reachable', async (setup) => {
    await assert.rejects(authenticatedBoot(setup, 'on', async (pool) => {
      const { rows } = await pool.query<{ name: string }>('SELECT current_database() AS name');
      imported = { pool, name: rows[0].name };
      throw new Error('import tripwire');
    }), /import tripwire/);
  });
  assert.ok(imported);
  assert.ok(testDatabaseUrl);
  const admin = new pg.Pool({ connectionString: testDatabaseUrl });
  try {
    const result = await admin.query('SELECT datname FROM pg_database WHERE datname = $1', [imported.name]);
    assert.deepEqual(result.rows, []);
    await assert.rejects(imported.pool.query('SELECT 1'), /Cannot use a pool after calling end/);
  } finally {
    await admin.end();
  }
});

test('control: the missing-S3 construction tripwire fires when the legacy branch is selected', () => {
  // Same shape as authenticatedBoot without any S3_* variable: v1 boots, legacy
  // cannot be constructed at all. That is only a proof if this control fails.
  assert.throws(() => createPagesServer({ env: {
    PUBLIC_URL: site, PAGES_RAW_BASE: rawBase, OIDC_ISSUER: 'https://auth.sent-tech.ca',
    SESSION_ENCRYPTION_KEY: 'aa'.repeat(32), READER_TICKET_HMAC_KEY: 'ab'.repeat(32),
    PAGES_ARTIFACTS: 'legacy',
  }, s3Fetch: (async () => new Response(null)) as typeof fetch, log: () => undefined }), /Missing S3 configuration/);
});

