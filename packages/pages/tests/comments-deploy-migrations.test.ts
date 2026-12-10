import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import pg from 'pg';
import { openPagesComments } from '../server/comments/comments.ts';
import { createCommentsPgDriver } from '../server/comments/driver.ts';
import { applyCommentsMigrations } from '../server/comments/migrate.ts';
import { ATTRIBUTION, BODY_CODEC } from '../server/comments/validate-d12.ts';
import { deleteConfirmationInstallScript } from '../server/v1/delete-confirmation.ts';
import { applyPagesArtifactsMigrations } from '../server/v1/migrations/artifacts.ts';
import { readReceipts, type HostSession } from '../server/v1/migrations/host-history.ts';
import { sha256Hex } from '../server/v1/migrations/runner.ts';
import { sharingReaderInstallScripts } from '../server/v1/migrations/sharing-reader.ts';
import { v0ImportInstallScript } from '../server/v1/migrations/v0-import.ts';

// A v1-deployed database (a restore of prod) never ran the comments host
// migrations: the v1 deploy path journals pages_app 0004..0009 plus the
// artifacts and artifact_host packages, but pages_app 0002_receipts and
// 0003_comments_layout were never recorded or applied. There is no
// migration_receipts table and no cluster_mesh schema, so the comments
// runtime used to fail every route with 42P01 (comments_unavailable).
// This witness builds exactly that state with the v1 migration modules and
// then drives the comments runtime through the same routes the mount serves:
// POST annotations, POST threads, GET threads, lifecycle close/reopen.

const requireNested = createRequire(new URL('../server/comments/package.json', import.meta.url).href);

const V1_LEDGER_ROWS = [
  'artifact_host/0001_activation.sql',
  'artifacts/0001_artifacts.sql',
  'artifacts/0002_lifecycle.sql',
  'artifacts/0003_coordinator.sql',
  'artifacts/0004_terminal_controls.sql',
  'artifacts/0005_metadata.sql',
  'artifacts/0006_sharing.sql',
  'artifacts/0007_uploads.sql',
  'artifacts/0008_reader_consent.sql',
  'artifacts/0009_upload_pages.sql',
  'artifacts/0014_db_blob_placement.sql',
  'pages_app/0004_artifacts_policy.sql',
  'pages_app/0005_delete_confirmations.sql',
  'pages_app/0006_sharing_reader.sql',
  'pages_app/0007_v0_import.sql',
  'pages_app/0008_cutover.sql',
  'pages_app/0009_cutover_identity.sql',
].sort();

// Build a database in the exact unhealed v1-deployed state through the real
// v1 modules the prepare job runs: applyPagesArtifactsMigrations plus the
// delete-confirmation, sharing-reader and v0-import install scripts
// (v0ImportInstallScript journals pages_app 0007..0009, the 0008/0009 cutover
// pair included). Deliberately NO applyCommentsMigrations and no 0002/0003
// journaling.
async function createUnhealedV1Database(adminUrl: string, name: string) {
  const { Pool } = requireNested('pg') as typeof import('pg');
  const admin = new Pool({ connectionString: adminUrl, max: 1, connectionTimeoutMillis: 2000 });
  try { await admin.query(`DROP DATABASE IF EXISTS ${name}`); await admin.query(`CREATE DATABASE ${name}`); }
  finally { await admin.end(); }
  const databaseUrl = new URL(`/${name}`, adminUrl).href;
  const db = new pg.Pool({ connectionString: databaseUrl, max: 2, connectionTimeoutMillis: 2000 });
  await applyPagesArtifactsMigrations(db);
  {
    const client = await db.connect();
    try {
      await client.query(deleteConfirmationInstallScript());
      for (const script of sharingReaderInstallScripts()) await client.query(script);
      await client.query(v0ImportInstallScript());
    } finally { client.release(); }
  }
  return { databaseUrl, db };
}

// The unhealed v1 state: the exact 17-row ledger of the live databases (cross-
// checked against the captured ledgers when present), no receipts table and
// no cluster_mesh schemas.
async function assertUnhealedV1State(db: pg.Pool) {
  const ledger = await db.query<{ package: string; filename: string }>(
    'SELECT package, filename FROM pages_app.schema_migrations');
  const ledgerRows = ledger.rows.map((row) => `${row.package}/${row.filename}`).sort();
  assert.deepEqual(ledgerRows, V1_LEDGER_ROWS);
  for (const tier of ['preprod', 'prod']) {
    const ledgerFile = new URL(`../../../.h2a/ledgers/${tier}-ledger.txt`, import.meta.url);
    if (!existsSync(ledgerFile)) continue;
    const captured = readFileSync(ledgerFile, 'utf8').trim().split('\n')
      .map((line) => line.replace('|', '/')).sort();
    assert.deepEqual(ledgerRows, captured, `${tier} ledger drifted from the witness fixture`);
  }
  const receiptsTable = await db.query<{ present: boolean }>(
    "SELECT to_regclass('pages_app.migration_receipts') IS NOT NULL AS present");
  assert.equal(receiptsTable.rows[0].present, false, 'v1 deploy never created the receipts table');
  const meshSchemas = await db.query(
    "SELECT schema_name FROM information_schema.schemata WHERE schema_name LIKE 'cluster_mesh%'");
  assert.equal(meshSchemas.rows.length, 0, 'v1 deploy never created the cluster_mesh schemas');
}

const witnessPorts = { capabilities: { check: async () => true }, resolver: { resolve: async () => 'exact' as const },
  decisions: { resolve: async () => null } };
const witnessEnv = (databaseUrl: string) =>
  ({ PAGES_COMMENTS: 'on', DATABASE_URL: databaseUrl, COMMENTS_CURSOR_KEY: '03'.repeat(32) });

test('comments runtime heals a v1-deployed database missing the host migrations',
  { skip: process.env.DATABASE_URL ? false : 'needs DATABASE_URL' }, async (t) => {
    const url = process.env.DATABASE_URL!;
    const { databaseUrl, db } = await createUnhealedV1Database(url, 'pages_comments_v1');
    t.after(() => db.end());
    await assertUnhealedV1State(db);

    // Opening the comments runtime on that state used to reject with 42P01.
    const comments = openPagesComments(witnessEnv(databaseUrl), witnessPorts, { clock: { now: () => 1717000000123 } });
    t.after(comments.close);
    const opened = comments.opened;
    assert.ok(opened, 'enabled comments must retain the opened runtime');
    const runtime = await opened;
    const principalId = 'a'.repeat(64);
    const scope = { tenantId: 'pages-preprod', workspaceId: `personal:${principalId}` };
    const artifactId = randomUUID();
    const releaseId = randomUUID();
    const resource = { scope, namespace: 'artifacts', kind: 'artifact', id: artifactId };
    const source = { variant: 'observed', sourceVersion: releaseId, evidence: 'reader-consent' };
    const grant = { token: `pages:test:${artifactId}`, moduleId: 'comments', scope, principalId,
      operations: ['read', 'write'], issuer: 'pages', authorityRevision: '1', policyRevision: '1',
      moduleAuthority: null, lifetime: { kind: 'invocation', invocationId: artifactId } } as const;
    await runtime.storageRoot.bindNew(grant);
    const call = (method: string, path: string, body?: unknown) =>
      runtime.fetch(grant, new Request(`http://pages.test${path}`, { method,
        headers: body === undefined ? undefined : { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body) }));

    // POST /annotations and POST /threads used to answer 503 comments_unavailable.
    const annotationId = randomUUID();
    const annotation = await call('POST', '/annotations', { scope, idempotencyKey: annotationId, decisionRef: '',
      expected: { kind: 'creation', aggregateVersion: 0 }, content: { annotationId, primary: { resource, source },
        secondary: [], visualAnchors: [{ anchor: { kind: 'ui', resource, source, surfaceKey: 's1', renderVersion: releaseId },
          frame: { width: 800, height: 600, digest: 'd' }, shape: { kind: 'box', x: 0, y: 0, width: 1, height: 1 }, shapeId: 'pick' }],
        body: { text: 'pin', codec: BODY_CODEC }, provenance: { attribution: ATTRIBUTION } } });
    const annotationBody = await annotation.text();
    assert.equal(annotation.status, 200, annotationBody);
    const threadId = randomUUID();
    const thread = await call('POST', '/threads', { scope, idempotencyKey: threadId, decisionRef: '',
      expected: { kind: 'creation', aggregateVersion: 0 }, content: { threadId, trigger: 'initial-registration',
        primary: { resource, source }, annotationId, provenance: { attribution: ATTRIBUTION } } });
    const threadBody = await thread.text();
    assert.equal(thread.status, 200, threadBody);
    assert.equal((JSON.parse(threadBody) as { kind: string }).kind, 'thread-structure-revision');

    // GET threads listings are served, not 503.
    const listed = await call('GET', `/threads/by-resource?namespace=artifacts&kind=artifact&id=${artifactId}`);
    const listedBody = await listed.text();
    assert.equal(listed.status, 200, listedBody);
    const records = (JSON.parse(listedBody) as { records: Array<{ kind: string }> }).records;
    assert.deepEqual(records.map((record) => record.kind).sort(), ['annotation-revision', 'thread-structure-revision']);
    const commentsList = await call('GET', `/threads/${threadId}/comments`);
    const commentsListBody = await commentsList.text();
    assert.equal(commentsList.status, 200, commentsListBody);

    // Lifecycle close (archive) then reopen (restore).
    const lifecycle = (body: unknown) => call('POST', `/threads/${threadId}/lifecycle`, body);
    const closed = await lifecycle({ scope, objectKind: 'thread', objectId: threadId, action: 'archive', archiveKind: 'shared',
      reason: null, decisionRef: '', idempotencyKey: 'close-1', expected: { kind: 'creation', aggregateVersion: 0 } });
    const closedBody = await closed.text();
    assert.equal(closed.status, 200, closedBody);
    const closedJson = JSON.parse(closedBody) as { action: string; hash: string };
    assert.equal(closedJson.action, 'archive');
    const reopened = await lifecycle({ scope, objectKind: 'thread', objectId: threadId, action: 'restore', archiveKind: null,
      reason: null, decisionRef: '', idempotencyKey: 'reopen-1',
      expected: { kind: 'revision', revisionHash: closedJson.hash } });
    const reopenedBody = await reopened.text();
    assert.equal(reopened.status, 200, reopenedBody);
    assert.equal((JSON.parse(reopenedBody) as { action: string }).action, 'restore');

    // Idempotence: a second migration run on the same database writes nothing
    // new, and the host migrations stay recorded exactly once.
    const { driver, close } = createCommentsPgDriver(databaseUrl);
    try {
      const count = (): Promise<number> => driver.transaction(
        { isolation: 'serializable', readOnly: true, deadlineMs: 10000 },
        (session) => readReceipts(session as unknown as HostSession).then((rows) => rows.length),
      );
      const before = await count();
      assert.ok(before > 0);
      await applyCommentsMigrations(driver);
      assert.equal(await count(), before);
      const hostRows = await db.query<{ filename: string; sha256: string }>(
        `SELECT filename, sha256 FROM pages_app.schema_migrations WHERE package = 'pages_app'
         AND filename IN ('0002_receipts.sql', '0003_comments_layout.sql') ORDER BY filename`);
      assert.equal(hostRows.rows.length, 2);
      for (const row of hostRows.rows) {
        const sql = readFileSync(new URL(`../server/v1/migrations/${row.filename}`, import.meta.url), 'utf8');
        assert.equal(row.sha256, sha256Hex(sql));
      }
    } finally { await close(); }
  });

// Two pods first-opening the same UNHEALED v1 database at once: under
// serializable isolation the loser's snapshot predates the winner's commit,
// so without a retry its ledger insert hits the (package, filename) unique
// key or a serialization failure and its open rejects. Both opens must
// resolve, and the host migrations must be journaled exactly once.
test('two pods opening an unhealed v1 database at once both heal it exactly once',
  { skip: process.env.DATABASE_URL ? false : 'needs DATABASE_URL' }, async (t) => {
    const url = process.env.DATABASE_URL!;
    const { databaseUrl, db } = await createUnhealedV1Database(url, 'pages_comments_v1_race');
    t.after(() => db.end());
    await assertUnhealedV1State(db);

    const first = openPagesComments(witnessEnv(databaseUrl), witnessPorts, { clock: { now: () => 1717000000123 } });
    const second = openPagesComments(witnessEnv(databaseUrl), witnessPorts, { clock: { now: () => 1717000000123 } });
    try {
      const [one, two] = await Promise.all([first.opened, second.opened]);
      assert.ok(one && two);
      assert.ok(one.storageRoot && two.storageRoot);
    } finally { await first.close(); await second.close(); }

    const hostRows = await db.query<{ filename: string }>(
      `SELECT filename FROM pages_app.schema_migrations WHERE package = 'pages_app'
       AND filename IN ('0002_receipts.sql', '0003_comments_layout.sql') ORDER BY filename`);
    assert.deepEqual(hostRows.rows.map((row) => row.filename), ['0002_receipts.sql', '0003_comments_layout.sql']);
    const receipts = await db.query<{ count: string }>(
      'SELECT count(*)::int AS count FROM pages_app.migration_receipts');
    assert.equal(Number(receipts.rows[0].count), 15);
    const meshSchemas = await db.query(
      "SELECT schema_name FROM information_schema.schemata WHERE schema_name LIKE 'cluster_mesh%' ORDER BY 1");
    assert.deepEqual(meshSchemas.rows.map((row) => row.schema_name), ['cluster_mesh', 'cluster_mesh_outbox']);
  });

// Grant contract witness: a runtime role WITHOUT CREATE on the database or on
// schema pages_app must fail the heal with a clear, logged 42501 — 503 with
// the SQLSTATE as cause — and leave no partial state (the transaction rolls
// back atomically). The role keeps USAGE + SELECT,INSERT on the ledger so the
// failure is precisely at the first CREATE.
test('a runtime role without CREATE fails the heal clearly and writes nothing',
  { skip: process.env.DATABASE_URL ? false : 'needs DATABASE_URL' }, async (t) => {
    const url = process.env.DATABASE_URL!;
    const { databaseUrl, db } = await createUnhealedV1Database(url, 'pages_comments_nocreate');
    t.after(() => db.end());
    await assertUnhealedV1State(db);

    const { Pool } = requireNested('pg') as typeof import('pg');
    const admin = new Pool({ connectionString: url, max: 1, connectionTimeoutMillis: 2000 });
    t.after(async () => {
      const cleanup = new Pool({ connectionString: databaseUrl, max: 1, connectionTimeoutMillis: 2000 });
      try { await cleanup.query('DROP OWNED BY pages_comments_limited'); } catch { /* best effort */ }
      finally { await cleanup.end(); }
      await admin.query('DROP ROLE IF EXISTS pages_comments_limited').catch(() => undefined);
      await admin.end();
    });
    await admin.query('DROP ROLE IF EXISTS pages_comments_limited');
    await admin.query("CREATE ROLE pages_comments_limited LOGIN PASSWORD 'pages'");
    await admin.query('GRANT CONNECT ON DATABASE pages_comments_nocreate TO pages_comments_limited');
    {
      const grants = new Pool({ connectionString: databaseUrl, max: 1, connectionTimeoutMillis: 2000 });
      try {
        await grants.query('GRANT USAGE ON SCHEMA pages_app TO pages_comments_limited');
        await grants.query('GRANT SELECT, INSERT ON pages_app.schema_migrations TO pages_comments_limited');
      } finally { await grants.end(); }
    }

    const limitedUrl = new URL(databaseUrl);
    limitedUrl.username = 'pages_comments_limited';
    limitedUrl.password = 'pages';
    const artifactId = randomUUID();
    const annotationId = randomUUID();
    const path = `/api/comments/${artifactId}/annotations/${annotationId}`;
    const principalId = 'a'.repeat(64);
    const scope = { tenantId: 'pages-preprod', workspaceId: `personal:${principalId}` };
    const page = {
      scope, resource: { scope, namespace: 'artifacts', kind: 'artifact', id: artifactId },
      principal: principalId, consented: true, canComment: true, pageId: artifactId, releaseId: randomUUID(),
      withContext: async <T>(run: () => Promise<T>) => run(),
    };
    const authority = { open: async () => page, labels: async () => ({}) };
    const comments = openPagesComments(witnessEnv(limitedUrl.href), witnessPorts,
      { clock: { now: () => 1717000000123 }, authority });
    t.after(comments.close);
    const opened = comments.opened;
    assert.ok(opened, 'enabled comments must retain the opened runtime');
    await assert.rejects(opened, (error: unknown) => (error as { code?: string }).code === '42501');

    // Through the mount, the failure is a 503 carrying the specific cause and
    // a structured log line — never a message, body or token.
    const logged: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => { logged.push(args.map((arg) => String(arg)).join(' ')); };
    let response: Response | undefined;
    try {
      const req = { method: 'GET', headers: {} } as unknown as IncomingMessage;
      response = await comments.route({ req, origin: 'http://pages.test', target: path, path }, 'test-actor' as never);
    } finally { console.error = originalError; }
    assert.ok(response);
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { code: 'comments_unavailable', cause: '42501' });
    const loggedFailure = logged.map((line) => { try { return JSON.parse(line) as Record<string, unknown>; } catch { return null; } })
      .find((entry) => entry !== null && entry.event === 'comments_route_error');
    assert.ok(loggedFailure, 'the heal failure must be logged as a structured event');
    assert.equal(loggedFailure.errorCode, '42501');

    // No partial state: the heal rolled back atomically.
    await assertUnhealedV1State(db);
  });

// A read-only instance never heals: pointed at an unhealed database its open
// rejects and it writes no DDL; pointed at a pre-healed database it serves.
test('a read-only runtime never heals and serves from a pre-healed database',
  { skip: process.env.DATABASE_URL ? false : 'needs DATABASE_URL' }, async (t) => {
    const url = process.env.DATABASE_URL!;
    const { databaseUrl, db } = await createUnhealedV1Database(url, 'pages_comments_readonly');
    t.after(() => db.end());
    await assertUnhealedV1State(db);

    const readOnly = openPagesComments(witnessEnv(databaseUrl), witnessPorts,
      { readOnly: true, clock: { now: () => 1717000000123 } });
    t.after(readOnly.close);
    // The storage open reads the missing receipts table (42P01, wrapped by
    // the storage layer with its sqlState preserved).
    const readonlyOpened = readOnly.opened;
    assert.ok(readonlyOpened, 'enabled comments must retain the opened runtime');
    await assert.rejects(readonlyOpened, (error: unknown) => {
      const failure = error as { code?: string; sqlState?: string };
      return failure.code === '42P01' || failure.sqlState === '42P01';
    });
    await assertUnhealedV1State(db);

    const { driver, close } = createCommentsPgDriver(databaseUrl);
    try { await applyCommentsMigrations(driver); } finally { await close(); }
    const again = openPagesComments(witnessEnv(databaseUrl), witnessPorts,
      { readOnly: true, clock: { now: () => 1717000000123 } });
    t.after(again.close);
    const runtime = await again.opened;
    assert.ok(runtime);
    assert.ok(runtime.storageRoot);
  });
