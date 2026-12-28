import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { TestContext } from 'node:test';
import { test } from 'node:test';
import pg from 'pg';
import { userKeyFor } from '../server/adapters/s3.ts';
import { createPagesServer } from '../server/app.ts';
import { createCommentsPgDriver } from '../server/comments/driver.ts';
import { applyCommentsMigrations } from '../server/comments/migrate.ts';
import { ATTRIBUTION, BODY_CODEC } from '../server/comments/validate-d12.ts';
import { buildInstallScript } from '../server/v1/migrations/runner.ts';
import { importEmptyPreprod } from './fixtures/v0/empty-import.ts';
import { startFakeIdp } from './fixtures/v0/oidc.ts';
import { startStorage } from './fixtures/v0/storage-http.ts';
import { client, publishAndRead, readPublishedPage, sameOrigin, signIn, site, testHtml } from './fixtures/v0/server-http.ts';

const databaseUrl = process.env.DATABASE_URL;
const commentedHtml = testHtml.replace('<!doctype html>', '<!doctype html><script defer src="/_reader/agent.js"></script><script defer src="/_reader/selection.js"></script>');

async function start(t: TestContext, overrides: Record<string, string> = {}, shared?: {
  idp: Awaited<ReturnType<typeof startFakeIdp>>;
  storage: Awaited<ReturnType<typeof startStorage>>;
}) {
  const idp = shared?.idp ?? await startFakeIdp(t, site);
  const storage = shared?.storage ?? await startStorage(t);
  const env: Record<string, string | undefined> = { PUBLIC_URL: site, PAGES_RAW_BASE: new URL(site).host, OIDC_ISSUER: idp.issuer,
    S3_ENDPOINT: storage.endpoint, S3_REGION: 'test', S3_BUCKET: 'pages', S3_PREFIX: 'preprod',
    S3_WRITER_ACCESS_KEY: 'writer', S3_READER_ACCESS_KEY: 'reader', S3_WRITER_SECRET_KEY: 'writer-signing-test-value',
    S3_READER_SECRET_KEY: 'reader-signing-test-value',
    PAGES_V1_S3_ENDPOINT: storage.endpoint, PAGES_V1_S3_REGION: 'test', PAGES_V1_S3_BUCKET: 'pages',
    PAGES_V1_S3_WRITER_ACCESS_KEY: 'writer', PAGES_V1_S3_WRITER_SECRET_KEY: 'writer-secret',
    PAGES_V1_S3_READER_ACCESS_KEY: 'reader', PAGES_V1_S3_READER_SECRET_KEY: 'reader-secret',
    SESSION_ENCRYPTION_KEY: '01'.repeat(32),
    READER_TICKET_HMAC_KEY: '02'.repeat(32), ADMIN_EMAILS: 'admin@example.test', ...overrides };
  const server = createPagesServer({ env });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections();
  }));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return { call: client(address.port), idp, storage };
}

test('thread lifecycle open/close/reopen and per-block anchoring on the v1 mount (#1141)',
  { skip: !databaseUrl && 'Run test-pages-db' }, async (t) => {
    const url = process.env.DATABASE_URL!;
    const { Pool } = createRequire(new URL('../package.json', import.meta.url).href)('pg') as typeof import('pg');
    const admin = new Pool({ connectionString: url });
    try { await admin.query('DROP DATABASE IF EXISTS pages_lifecycle'); await admin.query('CREATE DATABASE pages_lifecycle'); }
    finally { await admin.end(); }
    const databaseUrl2 = new URL('/pages_lifecycle', url).href;
    const db = new Pool({ connectionString: databaseUrl2 });
    t.after(() => db.end());
    const entries = ['0001_ledger.sql', '0002_receipts.sql', '0003_comments_layout.sql'].map((filename) =>
      ({ filename, sql: readFileSync(new URL(`../server/v1/migrations/${filename}`, import.meta.url), 'utf8') }));
    await db.query(entries[0].sql);
    await db.query(buildInstallScript('pages_app', entries));
    const { driver, close } = createCommentsPgDriver(databaseUrl2);
    try { await applyCommentsMigrations(driver); } finally { await close(); }
    const importEnv = await importEmptyPreprod(db);
    const { call, idp } = await start(t, {
      PAGES_ARTIFACTS: 'on', PAGES_COMMENTS: 'on', DATABASE_URL: databaseUrl2, ...importEnv, COMMENTS_CURSOR_KEY: '03'.repeat(32),
    });
    const sign = (sub: string) => signIn(call, (u) => idp.authorize(u, { claims: { sub, name: sub, email: `${sub}@example.test` } }));
    const owner = await sign('owner');
    const commenter = await sign('commenter');
    const plain = await sign('plain');
    const outsider = await sign('outsider');

    const { artifactId, releaseId, post } = await publishAndRead(call, owner, testHtml, commentedHtml);
    const mount = `/api/comments/${artifactId}`;
    const ownerPrincipal = userKeyFor(idp.issuer, 'owner');
    const scope = { tenantId: 'pages-preprod', workspaceId: `personal:${ownerPrincipal}` };
    const resource = { scope, namespace: 'artifacts', kind: 'artifact', id: artifactId };
    const source = { variant: 'observed', sourceVersion: releaseId, evidence: 'reader-consent' };
    const json = (cookie: string) => ({ ...sameOrigin(site), Cookie: cookie, 'Content-Type': 'application/json' });
    const send = (path: string, cookie: string, body: object) => call(path, { method: 'POST', headers: json(cookie), body: JSON.stringify(body) });

    // Give the commenter and the plain reader access; the outsider gets none.
    assert.equal((await post('/api/artifacts_set_access', { pageId: artifactId, email: 'commenter@example.test', role: 'commenter' })).status, 204);
    assert.equal((await post('/api/artifacts_set_access', { pageId: artifactId, email: 'plain@example.test', role: 'viewer' })).status, 204);
    await readPublishedPage(call, commenter, artifactId, { grantConsent: true, expectedHtml: commentedHtml });
    await readPublishedPage(call, plain, artifactId, { grantConsent: true, expectedHtml: commentedHtml });

    // B2: create an annotation anchored on a block of the published HTML.
    const annotationId = randomUUID();
    const blockKey = 'block-42';
    const annotation = {
      annotationId, primary: { resource, source }, secondary: [],
      visualAnchors: [{ anchor: { kind: 'ui', resource, source, surfaceKey: blockKey, renderVersion: releaseId },
        frame: { width: 800, height: 600, digest: 'd' }, shape: { kind: 'box', x: 0, y: 0, width: 100000, height: 100000 }, shapeId: 'pick' }],
      body: { text: 'pin', codec: BODY_CODEC }, provenance: { attribution: ATTRIBUTION },
    };
    assert.equal((await send(`${mount}/annotations`, owner, {
      scope, content: annotation, decisionRef: '', expected: { kind: 'creation', aggregateVersion: 0 }, idempotencyKey: annotationId,
    })).status, 200);
    // The stored annotation is returned with its block anchor intact.
    const readAnnotation = await call(`${mount}/annotations/${annotationId}`, { headers: { Cookie: owner } });
    assert.equal(readAnnotation.status, 200, readAnnotation.body);
    const annotationRecord = JSON.parse(readAnnotation.body);
    assert.equal(annotationRecord.kind, 'annotation-revision');
    assert.equal(annotationRecord.visualAnchors[0].anchor.surfaceKey, blockKey);
    assert.equal(annotationRecord.visualAnchors[0].anchor.renderVersion, releaseId);
    assert.deepEqual(annotationRecord.visualAnchors[0].anchor.resource, resource);

    // Open a thread pinned to that annotation.
    const threadId = randomUUID();
    const thread = { threadId, trigger: 'initial-registration', annotationId, primary: { resource, source }, provenance: { attribution: ATTRIBUTION } };
    const created = await send(`${mount}/threads`, owner, {
      scope, content: thread, decisionRef: '', expected: { kind: 'creation', aggregateVersion: 0 }, idempotencyKey: threadId,
    });
    assert.equal(created.status, 200, created.body);
    assert.equal(JSON.parse(created.body).kind, 'thread-structure-revision');

    // B1: close (archive) the thread, then reopen (restore) it.
    const lifecycle = (cookie: string, body: object) => send(`${mount}/threads/${threadId}/lifecycle`, cookie, body);
    const closeResponse = await lifecycle(owner, { scope, objectKind: 'thread', objectId: threadId, action: 'archive', archiveKind: 'shared',
      reason: null, decisionRef: '', idempotencyKey: 'close-1', expected: { kind: 'creation', aggregateVersion: 0 } });
    assert.equal(closeResponse.status, 200, closeResponse.body);
    const closed = JSON.parse(closeResponse.body);
    assert.deepEqual([closed.action, closed.objectKind, closed.objectId], ['archive', 'thread', threadId]);
    // A repeated close with the stale expected head conflicts: the chain advanced.
    const stale = await lifecycle(owner, { scope, objectKind: 'thread', objectId: threadId, action: 'archive', archiveKind: 'shared',
      reason: null, decisionRef: '', idempotencyKey: 'close-2', expected: { kind: 'creation', aggregateVersion: 0 } });
    assert.equal(stale.status, 409, stale.body);
    // Reopen with the archive event's hash.
    const reopen = await lifecycle(owner, { scope, objectKind: 'thread', objectId: threadId, action: 'restore', archiveKind: null,
      reason: null, decisionRef: '', idempotencyKey: 'reopen-1', expected: { kind: 'revision', revisionHash: closed.hash } });
    assert.equal(reopen.status, 200, reopen.body);
    const reopened = JSON.parse(reopen.body);
    assert.equal(reopened.action, 'restore');
    // The thread is open again: it can be closed once more on the new head.
    const reclose = await lifecycle(commenter, { scope, objectKind: 'thread', objectId: threadId, action: 'archive', archiveKind: 'shared',
      reason: null, decisionRef: '', idempotencyKey: 'close-3', expected: { kind: 'revision', revisionHash: reopened.hash } });
    assert.equal(reclose.status, 200, reclose.body);

    // Authorization: a commenter may close/reopen; a plain viewer may not; outsiders and anonymous get nothing.
    const asCommenter = await lifecycle(commenter, { scope, objectKind: 'thread', objectId: threadId, action: 'restore', archiveKind: null,
      reason: null, decisionRef: '', idempotencyKey: 'reopen-2', expected: { kind: 'revision', revisionHash: JSON.parse(reclose.body).hash } });
    assert.equal(asCommenter.status, 200, asCommenter.body);
    const asPlain = await lifecycle(plain, { scope, objectKind: 'thread', objectId: threadId, action: 'archive', archiveKind: 'shared',
      reason: null, decisionRef: '', idempotencyKey: 'close-plain', expected: { kind: 'creation', aggregateVersion: 0 } });
    assert.equal(asPlain.status, 403, asPlain.body);
    assert.equal((await lifecycle(outsider, { scope, objectKind: 'thread', objectId: threadId, action: 'archive', archiveKind: 'shared',
      reason: null, decisionRef: '', idempotencyKey: 'close-out', expected: { kind: 'creation', aggregateVersion: 0 } })).status, 404);
    assert.equal((await call(`${mount}/threads/${threadId}/lifecycle`, { method: 'POST', headers: json(''), body: '{}' })).status, 401);
    // Irreversible actions are not exposed by the Pages mount.
    assert.equal((await lifecycle(owner, { scope, objectKind: 'thread', objectId: threadId, action: 'tombstone', archiveKind: null,
      reason: null, decisionRef: '', idempotencyKey: 'tomb-1', expected: { kind: 'revision', revisionHash: JSON.parse(asCommenter.body).hash } })).status, 400);
    // Malformed lifecycle envelopes are rejected before the runtime.
    assert.equal((await lifecycle(owner, { scope, objectKind: 'thread', objectId: threadId, action: 'archive' })).status, 400);

    // Thread reads through the v1 mount are served by the 0.4.0 runtime (CP3a listings).
    const byResource = `?namespace=artifacts&kind=artifact&id=${artifactId}`;
    const listed = await call(`${mount}/threads/by-resource${byResource}`, { headers: { Cookie: owner } });
    assert.equal(listed.status, 200, listed.body);
    assert.ok((JSON.parse(listed.body) as { records: unknown[] }).records.some((r) => (r as { kind: string }).kind === 'thread-structure-revision'));
    assert.equal((await call(`${mount}/threads/by-resource`, { headers: { Cookie: owner } })).status, 400);
    for (const tail of [`/threads/${threadId}`, `/threads/${threadId}/comments`]) {
      const response = await call(mount + tail, { headers: { Cookie: owner } });
      assert.equal(response.status, 200, response.body);
    }

    // PR #53 B1: the lifecycle chain reads back per thread, so list() can
    // reconstruct the closed flag and the head hash after a reload.
    const chainOf = `${mount}/threads/${threadId}/lifecycle`;
    const chain = await call(chainOf, { headers: { Cookie: owner } });
    assert.equal(chain.status, 200, chain.body);
    const events = JSON.parse(chain.body) as { records: Array<{ action: string; hash: string }> };
    assert.deepEqual(events.records.map((event) => event.action), ['archive', 'restore', 'archive', 'restore']);
    assert.ok(events.records.every((event) => typeof event.hash === 'string' && event.hash.length > 0));
    // A consented viewer may read the chain; anonymous and outsiders may not.
    assert.equal((await call(chainOf, { headers: { Cookie: plain } })).status, 200);
    assert.equal((await call(chainOf)).status, 401);
    assert.equal((await call(chainOf, { headers: { Cookie: outsider } })).status, 404);
    // Non-paged query keys are refused at the mount.
    assert.equal((await call(`${chainOf}?extra=1`, { headers: { Cookie: owner } })).status, 400);
    assert.equal((await call(`${chainOf}?limit=nope`, { headers: { Cookie: owner } })).status, 400);
    // R2-M1: a forged cursor answers 400 invalid-request through the mount's
    // fault contract, not 500 internal_error through the app router.
    assert.equal((await call(`${chainOf}?cursor=forged`, { headers: { Cookie: owner } })).status, 400);
    // R3-M1: out-of-range limits fail closed as 400, not 503: the mount
    // forwards the digit string and the runtime read bounds check refuses
    // it with invalid-command, which the mount maps like invalid-request.
    assert.equal((await call(`${chainOf}?limit=0`, { headers: { Cookie: owner } })).status, 400);
    assert.equal((await call(`${chainOf}?limit=101`, { headers: { Cookie: owner } })).status, 400);
    // R2-N4: duplicated paging keys are refused like on the listing gate.
    assert.equal((await call(`${chainOf}?limit=100&limit=100`, { headers: { Cookie: owner } })).status, 400);
    assert.equal((await call(`${chainOf}?cursor=a&cursor=b`, { headers: { Cookie: owner } })).status, 400);

    // R3-M1: a sibling page's thread stays denied through this mount — with
    // no bytes, and as 403 rather than 503. The refusal is thrown inside
    // services.targets (before the handler's own 403 branches can run), so
    // the mount catch maps the denied code.
    const second = await publishAndRead(call, owner, testHtml, commentedHtml);
    const mount2 = `/api/comments/${second.artifactId}`;
    const resource2 = { scope, namespace: 'artifacts', kind: 'artifact', id: second.artifactId };
    const source2 = { variant: 'observed', sourceVersion: second.releaseId, evidence: 'reader-consent' };
    const annotationId2 = randomUUID();
    assert.equal((await send(`${mount2}/annotations`, owner, {
      scope, content: { annotationId: annotationId2, primary: { resource: resource2, source: source2 }, secondary: [],
        visualAnchors: [{ anchor: { kind: 'ui', resource: resource2, source: source2, surfaceKey: blockKey, renderVersion: second.releaseId },
          frame: { width: 800, height: 600, digest: 'd' }, shape: { kind: 'box', x: 0, y: 0, width: 100000, height: 100000 }, shapeId: 'pick' }],
        body: { text: 'pin', codec: BODY_CODEC }, provenance: { attribution: ATTRIBUTION } },
      decisionRef: '', expected: { kind: 'creation', aggregateVersion: 0 }, idempotencyKey: annotationId2,
    })).status, 200);
    const threadId2 = randomUUID();
    const created2 = await send(`${mount2}/threads`, owner, {
      scope, content: { threadId: threadId2, trigger: 'initial-registration', annotationId: annotationId2,
        primary: { resource: resource2, source: source2 }, provenance: { attribution: ATTRIBUTION } },
      decisionRef: '', expected: { kind: 'creation', aggregateVersion: 0 }, idempotencyKey: threadId2,
    });
    assert.equal(created2.status, 200, created2.body);
    // R3-N3: a fresh thread with no lifecycle events yet reads as an empty
    // chain (200 { records: [], nextCursor: null }), so list() can render
    // its pin — pinned here at the API level, not just end-to-end.
    const fresh2 = await call(`${mount2}/threads/${threadId2}/lifecycle`, { headers: { Cookie: owner } });
    assert.equal(fresh2.status, 200, fresh2.body);
    assert.deepEqual(JSON.parse(fresh2.body), { records: [], nextCursor: null });
    const sibling = await call(`${mount}/threads/${threadId2}/lifecycle`, { headers: { Cookie: owner } });
    assert.equal(sibling.status, 403, sibling.body);
  });
