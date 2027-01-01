import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { after, before, test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';
import { WebSocket } from 'ws';
import { PgSiteSessionRevocationStore } from '../src/auth/site-session-revocation.ts';
import { InMemoryControlStateStore } from '../src/server/control-state-store.ts';
import { recoveryPage } from './fixtures/migration-job-pg.ts';
import {
  createWitnessDatabase,
  dropWitnessDatabase,
  skip,
  type WitnessDatabase,
} from './fixtures/pg-database.ts';
import { liveRuntime, siteKeys } from './fixtures/live/runtime.ts';

/**
 * Durable logout revocation on a real PostgreSQL 17 (`make
 * test-remote-db`): the five reviewed SQL files applied in the Job's
 * order as the non-superuser migration login, then the restart and
 * two-instance cases booted through the production live composition.
 * Before this wiring the signed-out cookie opened again in a fresh
 * process (see `session-rollback.test.ts`); every case below fails
 * without the store.
 */

const sqlDir = new URL('../deploy/sql/', import.meta.url);
const readSql = (name: string): string => readFileSync(new URL(name, sqlDir), 'utf8');

let witness: WitnessDatabase;
let owner: string;
let auditOwner: string;
let app: string;
let writer: string;
let migration: string;
let boundRevocations: string;
let boundFiles: string[];

function bind(source: string): string {
  return source
    .replaceAll('remote_audit_writer', writer)
    .replaceAll('remote_app', app)
    .replaceAll('audit_owner', auditOwner)
    .replaceAll('remote_owner', owner);
}

async function asRole<T>(role: string, run: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: witness.urlFor(role) });
  await client.connect();
  try {
    return await run(client);
  } finally {
    await client.end();
  }
}

function expectDenied(error: unknown, capability: string): true {
  const failure = error as { code?: string; message?: string };
  assert.ok(failure instanceof Error);
  // 42501 is insufficient_privilege. Any other code means the statement
  // failed for an unrelated reason, which would not witness a grant.
  assert.equal(failure.code, '42501', capability + ' failed with ' + failure.code + ': ' + failure.message);
  return true;
}

/** The Job's apply order, as the migration login, on this file's roles. */
async function setup(): Promise<void> {
  owner = witness.role('remote_owner');
  auditOwner = witness.role('audit_owner');
  app = witness.role('remote_app');
  writer = witness.role('remote_audit_writer');
  migration = witness.role('remote_migration');
  await witness.ensureOwnerRole(owner);
  await witness.ensureOwnerRole(auditOwner);
  await witness.ensureLoginRole(app);
  await witness.ensureLoginRole(writer);
  await witness.ensureLoginRole(migration);
  await witness.inspect(async (admin) => {
    await admin.query(`grant ${owner} to ${migration}`);
    await admin.query(`grant ${auditOwner} to ${migration}`);
    await admin.query(`grant create on database ${witness.name} to ${migration}`);
  });
  boundRevocations = bind(readSql('session-revocations.sql'));
  boundFiles = [
    bind(readSql('step-up-schema.sql')),
    bind(readSql('audit-schema.sql')),
    bind(readSql('enrollment.sql')),
    bind(readSql('identity-tenancy.sql')),
    boundRevocations,
  ];
  await asRole(migration, async (client) => {
    for (const sql of boundFiles) await client.query(sql);
  });
}

before(async () => {
  if (skip) return;
  witness = await createWitnessDatabase('remote_revoke_pg');
  await setup();
});

after(async () => {
  if (skip) return;
  await dropWitnessDatabase(witness);
});

test('the revocation migration replays and matches the packaged shape', { skip }, async () => {
  // setup applied it once as the migration login; a Job retry replays it.
  await asRole(migration, async (client) => {
    await client.query(boundRevocations);
  });
  const columns = await witness.inspect(async (client) => (await client.query(
    `select column_name, data_type from information_schema.columns
      where table_schema = 'remote' and table_name = 'site_session_revocations'
      order by ordinal_position`,
  )).rows);
  assert.deepEqual(columns, [
    { column_name: 'site_session_id', data_type: 'text' },
    { column_name: 'expires_at_ms', data_type: 'bigint' },
  ], 'the packaged 001-site-session-revocations.sql shape, in the remote schema');
  const primaryKey = await witness.inspect(async (client) => (await client.query(
    `select a.attname
       from pg_index i
       join pg_class t on t.oid = i.indrelid
       join pg_namespace n on n.oid = t.relnamespace
       join pg_attribute a on a.attrelid = t.oid and a.attnum = any (i.indkey)
      where n.nspname = 'remote' and t.relname = 'site_session_revocations' and i.indisprimary`,
  )).rows.map((row) => row.attname));
  assert.deepEqual(primaryKey, ['site_session_id']);
  const indexes = await witness.inspect(async (client) => (await client.query(
    `select indexname from pg_indexes
      where schemaname = 'remote' and tablename = 'site_session_revocations'`,
  )).rows.map((row) => row.indexname));
  assert.ok(indexes.includes('site_session_revocations_expiry_idx'), 'the packaged expiry index exists');
});

test('a stray UPDATE privilege on the revocation table makes replay fail', { skip }, async () => {
  const stray = witness.role('revoke_stray');
  await witness.ensureOwnerRole(stray);
  try {
    await asRole(migration, (client) =>
      client.query(`grant update on remote.site_session_revocations to ${stray}`));
    await assert.rejects(
      asRole(migration, (client) => client.query(boundRevocations)),
      new RegExp(`unexpected privilege on remote\\.site_session_revocations for ${stray}`, 'u'),
    );
  } finally {
    await witness.inspect((client) =>
      client.query(`revoke all on remote.site_session_revocations from ${stray}`));
    await witness.dropRole(stray);
  }
  await asRole(migration, (client) => client.query(boundRevocations));
});

test('least-privilege grants: the application reads and writes revocations but cannot delete', { skip }, async () => {
  const store = new PgSiteSessionRevocationStore({ connectionString: witness.urlFor(app) });
  try {
    assert.equal(await store.schemaCompatible(), true);
    await store.revoke('sess-grants', Date.now() + 3_600_000);
    assert.equal(await store.isRevoked('sess-grants'), true);
    assert.equal(await store.isRevoked('sess-absent'), false);
  } finally {
    await store.close();
  }
  // A fresh store instance (a restart at store level) still sees the row:
  // the adapter's unqualified statements resolve through the pool's
  // search_path even though the application DSN carries none.
  const restarted = new PgSiteSessionRevocationStore({ connectionString: witness.urlFor(app) });
  try {
    assert.equal(await restarted.isRevoked('sess-grants'), true, 'the revocation is durable');
    await restarted.purgeExpired(Date.now());
    assert.equal(await restarted.isRevoked('sess-grants'), true, 'purge keeps the unexpired row');
  } finally {
    await restarted.close();
  }

  const privileges = ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE'];
  const matrix = async (role: string) => witness.inspect(async (client) => (await client.query(
    'select priv, has_table_privilege($1, \'remote.site_session_revocations\', priv) as allowed '
      + 'from unnest($2::text[]) as priv',
    [role, privileges],
  )).rows);
  assert.deepEqual(await matrix(app), [
    { priv: 'SELECT', allowed: true },
    { priv: 'INSERT', allowed: true },
    { priv: 'UPDATE', allowed: false },
    { priv: 'DELETE', allowed: false },
    { priv: 'TRUNCATE', allowed: false },
  ], 'runtime role: SELECT and INSERT only');
  assert.deepEqual(await matrix(writer), privileges.map((priv) => ({ priv, allowed: false })),
    'the audit writer holds nothing on the revocation table');
  const execute = await witness.inspect(async (client) => (await client.query(
    `select has_function_privilege($1, 'remote.remote_purge_expired_session_revocations(bigint)', 'EXECUTE') as app_ok,
            has_function_privilege($2, 'remote.remote_purge_expired_session_revocations(bigint)', 'EXECUTE') as writer_ok`,
    [app, writer],
  )).rows[0]);
  assert.deepEqual(execute, { app_ok: true, writer_ok: false },
    'only the application role may execute the owner purge function');

  await assert.rejects(
    asRole(app, (client) => client.query('update remote.site_session_revocations set expires_at_ms = 0')),
    (error) => expectDenied(error, 'application UPDATE'),
  );
  await assert.rejects(
    asRole(app, (client) => client.query("delete from remote.site_session_revocations where site_session_id = 'sess-grants'")),
    (error) => expectDenied(error, 'application DELETE'),
  );
  await assert.rejects(
    asRole(app, (client) => client.query('truncate remote.site_session_revocations')),
    (error) => expectDenied(error, 'application TRUNCATE'),
  );
  await assert.rejects(
    asRole(writer, (client) => client.query('select site_session_id from remote.site_session_revocations limit 1')),
    (error) => expectDenied(error, 'writer SELECT'),
  );
  await assert.rejects(
    asRole(writer, (client) => client.query("insert into remote.site_session_revocations values ('sess-writer', 1)")),
    (error) => expectDenied(error, 'writer INSERT'),
  );
  await witness.inspect((client) =>
    client.query("delete from remote.site_session_revocations where site_session_id = 'sess-grants'"));
});

async function purgeIds(): Promise<string[]> {
  return witness.inspect(async (client) => (await client.query(
    `select site_session_id from remote.site_session_revocations
      where site_session_id like 'sess-purge-%' order by site_session_id`,
  )).rows.map((row) => row.site_session_id));
}

test('purge removes only revocations past the skewed cutoff and never unexpired rows', { skip }, async () => {
  const store = new PgSiteSessionRevocationStore({ connectionString: witness.urlFor(app) });
  const now = Date.now();
  try {
    await store.revoke('sess-purge-past', now - 60_000);
    await store.revoke('sess-purge-recent', now - 2_000);
    await store.revoke('sess-purge-future', now + 3_600_000);
    await asRole(app, (client) => client.query('select remote.remote_purge_expired_session_revocations(null)'));
    assert.deepEqual(await purgeIds(), ['sess-purge-future', 'sess-purge-past', 'sess-purge-recent'],
      'a null cutoff does not purge any row');
    await store.purgeExpired(now);
    assert.deepEqual(await purgeIds(), ['sess-purge-future', 'sess-purge-recent'],
      'the row inside the five-second skew bound survives this purge');
    const farFuture = now + 10 * 365 * 24 * 3_600_000;
    await store.purgeExpired(farFuture);
    assert.deepEqual(await purgeIds(), ['sess-purge-future', 'sess-purge-recent'],
      'the database clock also preserves the skew window');
    await witness.inspect((client) => client.query(
      "update remote.site_session_revocations set expires_at_ms = $1 where site_session_id = 'sess-purge-recent'",
      [now - 60_000],
    ));
    await store.purgeExpired(farFuture);
    assert.deepEqual(await purgeIds(), ['sess-purge-future']);
  } finally {
    await store.close();
    await witness.inspect((client) =>
      client.query("delete from remote.site_session_revocations where site_session_id like 'sess-purge-%'"));
  }
});

async function probeSocket(port: number, headers: Record<string, string>, deadline: number): Promise<number> {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws/v1`, { headers });
  try {
    return await new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('No WebSocket admission result')), deadline - Date.now());
      const done = (status: number) => { clearTimeout(timer); resolve(status); };
      socket.on('message', (data) => {
        try {
          if ((JSON.parse(String(data)) as { t?: string }).t === 'conn.state') done(101);
        } catch { /* not a frame */ }
      });
      socket.on('unexpected-response', (_request, response) => {
        response.resume();
        done(response.statusCode ?? 0);
      });
      socket.on('error', (error) => { clearTimeout(timer); reject(error); });
    });
  } finally {
    socket.terminate();
  }
}

/** Allow the pending broker claim to finish before checking the auth verdict. */
async function socketStatus(port: number, headers: Record<string, string>): Promise<number> {
  const deadline = Date.now() + 2_500;
  while (Date.now() < deadline) {
    const status = await probeSocket(port, headers, deadline);
    if (status !== 503) return status;
    await sleep(25);
  }
  return 503;
}

/** Polls the session probe until the pending startup gate opens. */
async function sessionStatus(live: { request(path: string): Promise<Response> }): Promise<number> {
  let status = 0;
  for (const until = Date.now() + 10_000; Date.now() < until;) {
    status = (await live.request('/auth/session')).status;
    if (status !== 503) return status;
    await sleep(100);
  }
  return status;
}

const uiEnv = { REMOTE_UI_DIST_DIR: 'src/ui/shell' };

async function startPeer(t: TestContext, database: { app: string; writer: string },
  keys: ReturnType<typeof siteKeys>, headers: Record<string, string>, stepUpLocation?: string) {
  const child = fork(new URL('./fixtures/live/revocation-peer.ts', import.meta.url), { execArgv: [] });
  const exit = once(child, 'exit');
  t.after(async () => {
    if (child.connected) child.disconnect();
    const deadline = setTimeout(() => child.kill('SIGKILL'), 5_000);
    try {
      assert.equal((await exit)[0], 0, 'the peer shut down cleanly');
    } finally {
      clearTimeout(deadline);
    }
  });
  const message = once(child, 'message', { signal: AbortSignal.timeout(12_000) });
  child.send({
    env: uiEnv, database, cookie: headers.cookie, stepUpLocation, sessionKey: keys.sessionKey,
    privateKey: keys.privateKey.export({ type: 'pkcs8', format: 'pem' }),
  });
  const [{ publicPort, stepUpCallback }] = await message;
  return {
    publicPort, stepUpCallback,
    request: (path: string, init?: RequestInit) => fetch(`http://127.0.0.1:${publicPort}${path}`, {
      ...init, redirect: 'manual', headers: { ...headers, ...init?.headers },
    }),
  };
}

test('restart: a signed-out cookie is refused for HTTP, WebSocket, step-up and control writes', { skip }, async (t) => {
  const keys = siteKeys();
  const database = { app: witness.urlFor(app), writer: witness.urlFor(writer) };
  const first = await liveRuntime(t, uiEnv, database, {
    controlStateStore: new InMemoryControlStateStore({
      initial: { brokerGeneration: 1, bootId: 'boot-test', runState: 'running', stateGeneration: 1 },
    }),
  }, keys);
  const cookieHeader = first.headers().cookie;
  assert.ok(cookieHeader, 'sign-in left a session cookie');
  assert.equal(await socketStatus(first.publicPort, first.headers()), 101,
    'control: the cookie admits a socket before sign-out');
  assert.equal((await first.request('/api/v1/kill', { method: 'POST' })).status, 200);
  const page = await recoveryPage(t, first, 'reactivate');
  const { startTicket } = await page.start();
  const stepUp = await first.request('/auth/step-up/start', {
    method: 'POST', body: new URLSearchParams({ startTicket }),
  });
  assert.equal(stepUp.status, 303, 'control: the live cookie starts a step-up');
  const pendingHeaders = first.headers();
  assert.equal((await first.request('/auth/logout', { method: 'POST' })).status, 303);
  await first.stop();

  const second = await startPeer(t, database, keys, pendingHeaders, stepUp.headers.get('location')!);
  assert.equal(await sessionStatus(second), 401, 'HTTP session read refused after restart');
  assert.equal((await second.request('/')).status, 302, 'the shell redirects to login after restart');
  assert.equal(await socketStatus(second.publicPort, pendingHeaders), 401,
    'a new WebSocket is refused after restart');
  assert.ok(second.stepUpCallback);
  const stepUpResult = await second.request(second.stepUpCallback);
  assert.equal(stepUpResult.status, 401, 'the pending step-up cannot complete after restart');
  assert.match(await stepUpResult.text(), /unauthenticated/u);
  const kill = await second.request('/api/v1/kill', {
    method: 'POST',
    headers: { 'Idempotency-Key': 'kill-after-restart-1' },
  });
  assert.equal(kill.status, 401, 'a control write is refused after restart');
});

test('two instances on one database: the peer refuses the cookie once the first instance signs out', { skip }, async (t) => {
  const keys = siteKeys();
  const database = { app: witness.urlFor(app), writer: witness.urlFor(writer) };
  const first = await liveRuntime(t, uiEnv, database, {}, keys);
  const headers = first.headers();
  assert.ok(headers.cookie, 'sign-in left a session cookie');
  const second = await startPeer(t, database, keys, headers);

  assert.equal(await sessionStatus(second), 200, 'control: the peer admits the cookie while it stands');
  assert.equal(await socketStatus(second.publicPort, headers), 101,
    'control: the peer admits a socket while the session stands');

  assert.equal((await first.request('/auth/logout', { method: 'POST' })).status, 303);

  assert.equal(await sessionStatus(second), 401, 'the peer refuses HTTP reads after the peer sign-out');
  assert.equal(await socketStatus(second.publicPort, headers), 401,
    'the peer refuses new WebSockets after the peer sign-out');
});

test('without the table the server starts with data closed, then serves once the table arrives', { skip }, async (t) => {
  const database = { app: witness.urlFor(app), writer: witness.urlFor(writer) };
  const restore = () => witness.inspect((client) =>
    client.query('alter table if exists remote.revocations_absent rename to site_session_revocations'));
  await witness.inspect((client) =>
    client.query('alter table remote.site_session_revocations rename to revocations_absent'));
  try {
    const live = await liveRuntime(t, uiEnv, database);
    assert.equal((await live.request('/')).status, 200, 'the page opens');
    const unverified = await live.request('/auth/session');
    assert.equal(unverified.status, 200);
    assert.equal((await unverified.json()).verified, false);
    assert.equal((await live.request('/api/v1/chat/sessions/s1/bootstrap')).status, 503);
    assert.equal(await probeSocket(live.publicPort, live.headers(), Date.now() + 2_500), 503);

    await restore();
    const verified = await live.request('/auth/session');
    assert.equal(verified.status, 200);
    assert.equal(Object.hasOwn(await verified.json(), 'verified'), false, 'the same process verifies the session');
    assert.equal(await socketStatus(live.publicPort, live.headers()), 101);
    assert.equal((await live.request('/auth/logout', { method: 'POST' })).status, 303);
  } finally {
    await restore();
  }
});
