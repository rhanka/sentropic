import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { createPagesServer } from '../server/app.ts';
import { buildInstallScript } from '../server/v1/migrations/runner.ts';
import { importEmptyPreprod } from './fixtures/v0/empty-import.ts';
import { startFakeIdp } from './fixtures/v0/oidc.ts';
import { client, cookie, publishAndRead, rawBase, sameOrigin, signIn, site, testHtml } from './fixtures/v0/server-http.ts';
import { startStorage } from './fixtures/v0/storage-http.ts';

const databaseUrl = process.env.DATABASE_URL;
const live = { skip: !databaseUrl && 'Run test-pages-db' };

// Each pool of the real server loses a connection while a request uses it. An 'error' event
// without a listener is an uncaught exception: it stops Pages, and it fails these tests.
async function fixture(t: TestContext, name: string) {
  const maintenance = new pg.Pool({ connectionString: databaseUrl });
  try {
    await maintenance.query(`DROP DATABASE IF EXISTS ${name}`);
    await maintenance.query(`CREATE DATABASE ${name}`);
  } finally {
    await maintenance.end();
  }
  const url = (application: string) => {
    const target = new URL('/' + name, databaseUrl);
    target.searchParams.set('application_name', application);
    return target.href;
  };
  const db = new pg.Pool({ connectionString: url('test') });
  t.after(() => db.end());
  const entries = ['0001_ledger.sql', '0002_receipts.sql', '0003_comments_layout.sql'].map((filename) =>
    ({ filename, sql: readFileSync(new URL(`../server/v1/migrations/${filename}`, import.meta.url), 'utf8') }));
  await db.query(entries[0].sql);
  await db.query(buildInstallScript('pages_app', entries));
  const importEnv = await importEmptyPreprod(db);
  const idp = await startFakeIdp(t, site);
  const storage = await startStorage(t);
  const server = createPagesServer({ log: () => undefined, env: {
    PUBLIC_URL: site, PAGES_RAW_BASE: rawBase, OIDC_ISSUER: idp.issuer, PAGES_ARTIFACTS: 'on', PAGES_COMMENTS: 'on',
    PAGES_V1_S3_ENDPOINT: storage.endpoint, PAGES_V1_S3_REGION: 'test', PAGES_V1_S3_BUCKET: 'pages',
    PAGES_V1_S3_WRITER_ACCESS_KEY: 'writer', PAGES_V1_S3_WRITER_SECRET_KEY: 'writer-secret',
    PAGES_V1_S3_READER_ACCESS_KEY: 'reader', PAGES_V1_S3_READER_SECRET_KEY: 'reader-secret',
    SESSION_ENCRYPTION_KEY: '01'.repeat(32), READER_TICKET_HMAC_KEY: '02'.repeat(32), COMMENTS_CURSOR_KEY: '03'.repeat(32),
    ADMIN_EMAILS: 'admin@example.test', ...importEnv,
    // Two addresses of one database: the session registry gets its own pool.
    DATABASE_URL: url('pages-content'), PAGES_SESSION_DATABASE_URL: url('pages-session'),
  } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections();
  }));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const call = client(address.port);
  const session = await signIn(call, (login) => idp.authorize(login, {
    claims: { sub: 'owner', name: 'owner', email: 'owner@example.test' },
  }));
  const publish = () => call('/upload/publish?title=Page', {
    method: 'POST', headers: { ...sameOrigin(site), Cookie: session, 'Content-Type': 'text/html' }, body: '<h1>Page</h1>',
  });

  // Hold the tables, end every connection that waits for them, then let go. The answer must
  // come back: the HTTP client gives up after 5 s.
  async function cut<T>(tables: string, request: () => Promise<T>) {
    const holder = await db.connect();
    try {
      await holder.query('BEGIN');
      await holder.query(`LOCK TABLE ${tables} IN ACCESS EXCLUSIVE MODE`);
      const answer = request();
      answer.catch(() => undefined);
      const ended: string[] = [];
      for (let i = 0; i < 150 && !ended.length; i += 1) {
        await delay(20);
        const { rows } = await db.query(`SELECT application_name, pg_terminate_backend(pid) FROM pg_stat_activity
          WHERE datname=current_database() AND wait_event_type='Lock'`);
        ended.push(...rows.map((row) => row.application_name));
      }
      await holder.query('ROLLBACK');
      return { ended, answer: await answer };
    } finally {
      holder.release();
    }
  }
  return { db, call, session, publish, cut, idp };
}

test('content pool: a sharing request that loses its connection gets an error and the next one works', live, async (t) => {
  const { call, session, publish, cut } = await fixture(t, 'pages_loss_sharing');
  const { artifactId } = JSON.parse((await publish()).body);
  const list = () => call(`/api/artifacts_list_access?pageId=${artifactId}`, { headers: { Cookie: session } });
  const { ended, answer } = await cut('pages_app.access_roles', list);
  assert.deepEqual(ended, ['pages-content']);
  assert.deepEqual([answer.status, JSON.parse(answer.body)], [500, { code: 'internal_error' }]);
  assert.equal((await list()).status, 200);
});

test('content pool: a publish that loses its connection gets an error and the next one works', live, async (t) => {
  const { publish, cut } = await fixture(t, 'pages_loss_publish');
  const { ended, answer } = await cut('artifacts.releases', publish);
  assert.deepEqual(ended, ['pages-content']);
  assert.ok(answer.status >= 500, `${answer.status} ${answer.body}`);
  assert.equal((await publish()).status, 201);
});

test('content pool: a sign-in that loses its connection gets an error and the next one works', live, async (t) => {
  const { call, cut, idp } = await fixture(t, 'pages_loss_sign_in');
  const authorize = (login: URL) => idp.authorize(login, {
    claims: { sub: 'visitor', name: 'Visitor', email: 'visitor@example.test' },
  });
  const login = await call('/auth/login');
  const callback = await authorize(new URL(login.headers.location!));
  const { ended, answer } = await cut('pages_app.artifact_principals', () => call(callback.pathname + callback.search, {
    headers: { Cookie: cookie(login.headers, '__Host-pages_preauth') },
  }));
  assert.deepEqual(ended, ['pages-content']);
  assert.ok(answer.status >= 500, String(answer.status));
  assert.doesNotMatch(answer.body, /idle|terminat|queryable|postgres/i);
  assert.ok(await signIn(call, authorize));
  assert.equal((await call('/readyz')).status, 200);
});

test('session pool: a sign-out that loses its connection gets an error and the next one works', live, async (t) => {
  const { call, session, cut } = await fixture(t, 'pages_loss_session');
  const logout = () => call('/auth/logout', { method: 'POST', headers: { ...sameOrigin(site), Cookie: session } });
  const { ended, answer } = await cut('pages_app.reader_sessions', logout);
  assert.deepEqual(ended, ['pages-session']);
  assert.deepEqual([answer.status, JSON.parse(answer.body)], [503, { code: 'storage_unavailable' }]);
  assert.equal((await logout()).status, 200);
});

test('comments pool: a listing that loses its connection gets an error and the next one works', live, async (t) => {
  const { db, call, session, cut } = await fixture(t, 'pages_loss_comments');
  const { artifactId } = await publishAndRead(call, session, testHtml,
    testHtml.replace('<!doctype html>', '<!doctype html><script defer src="/_reader/agent.js"></script><script defer src="/_reader/selection.js"></script>'));
  const list = () => call(`/api/comments/${artifactId}/threads/by-resource?namespace=artifacts&kind=artifact&id=${artifactId}`,
    { headers: { Cookie: session } });
  assert.equal((await list()).status, 200);
  const { rows: [{ tables }] } = await db.query(`SELECT string_agg(format('%I.%I', schemaname, tablename), ', ') AS tables
    FROM pg_tables WHERE schemaname='cluster_mesh'`);
  const { ended, answer } = await cut(tables, list);
  assert.deepEqual(ended, ['pages-content']);
  assert.equal(answer.status, 503, answer.body);
  assert.equal((await list()).status, 200);
});
