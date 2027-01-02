import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { createPostgresArtifactStore } from '@sentropic/artifacts/adapters/postgres';
import { parseManifest } from '@sentropic/artifacts/codecs';
import pg from 'pg';
import { createSiteStore, userKeyFor } from '../server/adapters/s3.ts';
import { createPagesServer } from '../server/app.ts';
import type { PageMetadata } from '../server/ports.ts';
import { importV0Pages, prepareV0Import } from '../server/v1/import-v0/import.ts';
import { inventoryV0Pages, sha256 } from '../server/v1/import-v0/inventory.ts';
import { readerScope, readerScopeVersion } from '../server/v1/reader.ts';
import { openPagesBrowser } from './fixtures/v0/browser.ts';
import { seedV0Page } from './fixtures/v0/page.ts';
import { startFakeIdp } from './fixtures/v0/oidc.ts';
import { createFakeS3Fetch, FakeS3Store } from './fixtures/v0/s3.ts';
import { startStorage } from './fixtures/v0/storage-http.ts';
import { client, readPublishedPage, sameOrigin, signIn, site } from './fixtures/v0/server-http.ts';

const prefix = 'copy/preprod';
const pageId = '07e9e61a-9916-41b2-bc02-20d1f9d5b44c';
const emptyGrantsPage = '11e9e61a-9916-41b2-bc02-20d1f9d5b44c';
const releaseA = 'c46ae967-2269-41df-9d9e-91e7d60631e1';
const releaseB = '047357cb-7d4d-4bff-b8d3-8b1feb7dd1f7';
const releaseC = '047357cb-7d4d-4bff-b8d3-8b1feb7dd1f8';
const viewerGrant = '47001904-ff78-4b60-81fe-f8d5a9c30b43';
const commenterGrant = '47001904-ff78-4b60-81fe-f8d5a9c30b44';
const pendingGrant = '47001904-ff78-4b60-81fe-f8d5a9c30b45';
const issuer = 'https://identity.example.test';
const ownerId = userKeyFor(issuer, 'owner');
const viewer = userKeyFor(issuer, 'viewer');
const commenter = userKeyFor(issuer, 'commenter');
const futureReader = userKeyFor(issuer, 'future');
const viewerRef = '437d728a-8957-495e-8221-f374aa563655';
const address = 'future@example.test';
const createdAt = '2026-11-01T13:00:00.000Z';
const publishedB = '2026-11-04T13:00:00.000Z';
const expires = 4_000_000_000_000;
const title = 'Titre de la page '.repeat(12);
const pageRoot = `${prefix}/pages/${pageId}`;

function file(path: string, mime: string, text: string) {
  const bytes = Buffer.from(text);
  return { path, mime, size: bytes.length, bytes };
}

async function fixture(sourceIssuer = issuer) {
  const ownerId = userKeyFor(sourceIssuer, 'owner');
  const viewer = userKeyFor(sourceIssuer, 'viewer');
  const commenter = userKeyFor(sourceIssuer, 'commenter');
  const futureReader = userKeyFor(sourceIssuer, 'future');
  const store = new FakeS3Store();
  const endpoint = 'https://local-s3.example.test';
  const fetchFn = createFakeS3Fetch(store, { endpoint, bucket: 'pages', writerKey: 'writer', readerKey: 'reader' });
  const source = createSiteStore({ endpoint, bucket: 'pages', region: 'test', prefix,
    accessKey: 'reader', secretKey: 'test-secret', fetchFn });
  const a = file('index.html', 'text/html', '<title>A</title>');
  const b = file('index.html', 'text/html', '<title>B</title><link rel="icon" href="/favicon.svg">');
  const icon = file('favicon.svg', 'image/svg+xml', '<svg xmlns="http://www.w3.org/2000/svg"/>');
  const page = (id: string, releaseId: string, files: typeof a[]): PageMetadata => ({
    id, releaseId, title: id === pageId ? title : title + 'suite', createdAt,
    ownerIss: sourceIssuer, ownerSub: 'owner', ownerEmail: 'owner@example.test',
    ownerName: 'Owner', files: files.map(({ bytes: _bytes, ...entry }) => entry),
  });
  await seedV0Page(store, prefix, page(pageId, releaseA, [a]), [a]);
  await seedV0Page(store, prefix, page(pageId, releaseB, [b, icon]), [b, icon]);
  await seedV0Page(store, prefix, page(emptyGrantsPage, releaseC, [a]), [a]);
  const put = (key: string, value: object) =>
    store.put(key, { contentType: 'application/json', bytes: Buffer.from(JSON.stringify(value)) });
  const audit = { createdAt: Date.parse(createdAt), grantedBy: ownerId };
  await put(`${pageRoot}/access/${viewerGrant}.json`, { ...audit, grantedVia: 'directory', principalId: viewer, grant: 'read', role: 'viewer' });
  await put(`${pageRoot}/access/${commenterGrant}.json`, { principalId: commenter, grant: 'read' });
  await put(`${pageRoot}/access/${pendingGrant}.json`, { ...audit, grantedVia: 'email',
    email: address, expiresAt: expires, role: 'commenter' });
  await put(`${prefix}/pending-access/${sha256(address)}/${pageId}/${pendingGrant}`, {});
  await put(`${prefix}/directory/${viewer}.json`, { iss: sourceIssuer, sub: 'viewer', userRef: viewerRef,
    displayName: 'Lecteur', email: 'reader@example.test', verifiedEmailAt: Date.parse(createdAt) });
  await put(`${pageRoot}/consents/${releaseA}/${viewer}.json`, {});
  await put(`${pageRoot}/consents/${releaseB}/${futureReader}.json`, {});
  await put(`${pageRoot}/consents/${releaseC}/${viewer}.json`, {}); // Wrong page for this release.
  await put(`${pageRoot}/comments/ignored.json`, {});
  store.ops.length = 0;
  const history = {
    [releaseA]: { publishedAt: createdAt, source: 'versioned metadata A and verified objects',
      files: { 'index.html': sha256(a.bytes) } },
    [releaseB]: { publishedAt: publishedB, parentReleaseId: releaseA, source: 'publish receipt B and verified objects',
      files: { 'index.html': sha256(b.bytes), 'favicon.svg': sha256(icon.bytes) } },
  };
  return { source, store, fetchFn, history, a, b, icon, put };
}

test('v0 inventory should report original pages, every release and restricted grants with only list and get', async () => {
  const { source, store, fetchFn, a } = await fixture();
  const manifest = await inventoryV0Pages(source, prefix);
  assert.deepEqual(manifest, await inventoryV0Pages(source, prefix));
  assert.deepEqual(manifest.issues, []);
  assert.deepEqual(manifest.pages.map(({ meta }) => meta.id), [pageId, emptyGrantsPage]);
  assert.deepEqual(manifest.pages[0].releases.map(({ id }) => id), [releaseB, releaseA]);
  assert.equal(manifest.pages[0].releases[1].files[0].sha256, sha256(a.bytes));
  assert.equal(manifest.pages[0].meta.releaseId, releaseB);
  assert.equal(manifest.pages[0].ownerId, ownerId);
  assert.deepEqual(manifest.pages[0].grants.map(({ id, role, kind }) => [id, role, kind]),
    [[viewerGrant, 'viewer', 'bound'], [commenterGrant, 'commenter', 'bound'], [pendingGrant, 'commenter', 'pending']]);
  assert.equal(manifest.directory[0].userRef, viewerRef);
  assert.deepEqual(new Set(fetchFn.requests.map(({ accessKey }) => accessKey)), new Set(['reader']));
  assert.deepEqual(new Set(store.ops.map(({ op }) => op)), new Set(['list', 'get']));

  await store.delete(`${prefix}/pending-access/${sha256(address)}/${pageId}/${pendingGrant}`);
  const incomplete = await inventoryV0Pages(source, prefix);
  assert.deepEqual(incomplete.issues, [`Missing pending pointer for grant ${pendingGrant}`]);
});

const databaseUrl = process.env.DATABASE_URL;
test('PostgreSQL import should retain links, pinned bytes, order and ACLs, with no writes on dry run or replay', {
  skip: !databaseUrl && 'needs the pinned Pages PostgreSQL runner',
}, async (t) => {
  const admin = new pg.Pool({ connectionString: databaseUrl });
  try { await admin.query('CREATE DATABASE pages_pa4'); } finally { await admin.end(); }
  const pool = new pg.Pool({ connectionString: new URL('/pages_pa4', databaseUrl).href });
  t.after(() => pool.end());
  assert.match((await pool.query('SHOW server_version')).rows[0].server_version, /^17\./);
  await prepareV0Import(pool);
  await prepareV0Import(pool);

  const { source, history, a, b, icon } = await fixture();
  const manifest = await inventoryV0Pages(source, prefix);
  const options = { pool, scope: 'pages-preprod' as const, source, prefix, manifest, history };
  const tables = ['artifacts.storage_scopes', 'pages_app.artifact_policy', 'pages_app.artifact_principals', 'artifacts.artifacts',
    'artifacts.artifact_current', 'artifacts.releases', 'artifacts.blobs', 'artifacts.blob_ref_holders', 'artifacts.artifact_access',
    'pages_app.access_roles', 'pages_app.invitations', 'pages_app.access_audit', 'artifacts.reader_consents',
    'artifacts.reader_consent_events', 'pages_app.v0_imports', 'pages_app.v0_import_completions'];
  const snapshot = () => Promise.all(tables.map(async (table) => (await pool.query(
    `SELECT to_jsonb(r) AS row, r.xmin::text FROM ${table} r ORDER BY to_jsonb(r)`)).rows));
  const objects = new Map<string, Uint8Array>();
  let writes = 0;
  let failPut = false;
  const blobs = {
    async getBlob(key: string) { return objects.get(key); },
    async putBlob(key: string, bytes: Uint8Array) {
      writes++;
      if (failPut) throw new Error('fixture storage write failed');
      assert.equal(objects.has(key), false);
      objects.set(key, Uint8Array.from(bytes));
    },
  };
  const result = (status: string) => [pageId, emptyGrantsPage].map((pageId) => ({ pageId, status }));
  const empty = await snapshot();
  assert.equal(empty.flat().length, 0);
  assert.deepEqual(await importV0Pages({ ...options, dryRun: true }), result('planned'));
  assert.deepEqual(await snapshot(), empty);
  await assert.rejects(importV0Pages({ ...options, history: {}, dryRun: false, blobs }), /Publication evidence required/);
  await assert.rejects(importV0Pages({ ...options, manifest: { ...manifest, pages: [] }, dryRun: false, blobs }),
    /inventory differs/);
  assert.deepEqual(await snapshot(), empty);
  assert.equal(writes, 0);

  failPut = true;
  await assert.rejects(importV0Pages({ ...options, dryRun: false, blobs }), /fixture storage write failed/);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM artifacts.artifacts')).rows[0].n, 0);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM artifacts.blob_ref_holders')).rows[0].n, 0);
  // A directory row from an earlier importer must recover its source timestamp on retry.
  await pool.query('UPDATE pages_app.artifact_principals SET verified_email_at=NULL WHERE actor_id=$1', [viewer]);
  failPut = false;
  const applied = await importV0Pages({ ...options, dryRun: false, blobs });
  assert.ok('completion' in applied);
  assert.deepEqual(applied.pages, result('imported'));
  assert.equal(objects.size, 3);
  const store = createPostgresArtifactStore(pool);
  const acl = await store.getArtifactAcl(pageId);
  assert.equal(acl?.ownerId, ownerId);
  assert.equal(acl?.bindingName, `v0/${pageId}`);
  assert.equal(acl?.accessMode, 'restricted');
  assert.equal(acl?.title, title.slice(0, 160));
  const stableLink = new URL(`/p/${pageId}`, 'https://preprod.pages.example.test');
  assert.equal(await store.getCurrentReleaseId(stableLink.pathname.split('/')[2]), releaseB);
  assert.equal(await store.getCurrentReleaseId(emptyGrantsPage), releaseC);
  const versions = await store.listReleases(pageId);
  assert.deepEqual(versions.map(({ releaseId, parentReleaseId, createdAt }) => [releaseId, parentReleaseId, createdAt]),
    [[releaseA, null, createdAt], [releaseB, releaseA, publishedB]]);
  for (const [release, expectedFiles] of [[versions[0], [a]], [versions[1], [b, icon]]] as const) {
    const sealed = parseManifest(release.manifest);
    assert.equal(sealed.digest, release.manifestDigest);
    assert.equal(sealed.artifactId, pageId);
    for (const expected of expectedFiles) {
      const entry = (sealed.files as { path: string; digest: string }[]).find(({ path }) => path === expected.path);
      const contentKey = `artifacts/pages-preprod/blobs/sha256/${entry?.digest.slice('sha256:'.length)}`;
      assert.deepEqual(Buffer.from(objects.get(contentKey)!), expected.bytes);
    }
  }
  assert.deepEqual(acl?.grants.map(({ principalId, grant }) => [principalId, grant]).sort(),
    [[viewer, 'read'], [commenter, 'read']].sort());
  assert.deepEqual((await pool.query('SELECT grant_id, role FROM pages_app.access_roles ORDER BY grant_id')).rows,
    [{ grant_id: viewerGrant, role: 'viewer' }, { grant_id: commenterGrant, role: 'commenter' }]);
  assert.deepEqual((await pool.query('SELECT * FROM pages_app.invitations')).rows, [{ artifact_id: pageId,
    grant_id: pendingGrant, email: address, grantor_id: ownerId, role: 'commenter', expires_at: new Date(expires) }]);
  assert.deepEqual((await pool.query('SELECT user_ref, display_name, verified_email_at FROM pages_app.artifact_principals WHERE actor_id=$1',
    [viewer])).rows, [{ user_ref: viewerRef, display_name: 'Lecteur', verified_email_at: new Date(createdAt) }]);
  assert.deepEqual((await pool.query('SELECT actor_id, email FROM pages_app.artifact_principals WHERE actor_id != $1 ORDER BY actor_id',
    [viewer])).rows, [ownerId, commenter].sort().map((actor_id) => ({ actor_id, email: '' })));
  assert.deepEqual((await pool.query('SELECT reader_account_id, artifact_id, scope_id, scope_version FROM artifacts.reader_consents')).rows,
    [{ reader_account_id: viewer, artifact_id: pageId, scope_id: readerScope, scope_version: readerScopeVersion }]);
  const { rows: [journal] } = await pool.query('SELECT display_title, releases, grant_audit FROM pages_app.v0_imports WHERE artifact_id=$1', [pageId]);
  assert.equal(journal.display_title, title);
  assert.deepEqual(journal.releases.map(({ digest }: { digest: string }) => digest), versions.map(({ manifestDigest }) => manifestDigest));
  assert.equal(journal.grant_audit[0].grantedVia, 'directory');

  const committed = await snapshot();
  const committedWrites = writes;
  assert.deepEqual(await importV0Pages({ ...options, dryRun: false, blobs }),
    { pages: result('skipped'), completion: applied.completion });
  assert.deepEqual(await importV0Pages({ ...options, dryRun: true }), result('skipped'));
  assert.deepEqual(await snapshot(), committed);
  assert.equal(writes, committedWrites);
  await pool.query("UPDATE pages_app.access_roles SET role='commenter' WHERE grant_id=$1", [viewerGrant]);
  await assert.rejects(importV0Pages({ ...options, dryRun: false, blobs }), /Destination import conflict/);
  assert.equal(writes, committedWrites);
});

test('switches imported links, grants, versions, creation and MCP together, and rolls back to frozen v0 reads', {
  skip: !databaseUrl && 'needs the pinned Pages PostgreSQL runner',
}, async (t) => {
  const admin = new pg.Pool({ connectionString: databaseUrl });
  try { await admin.query('CREATE DATABASE pages_pa4_cutover'); } finally { await admin.end(); }
  const url = new URL('/pages_pa4_cutover', databaseUrl).href;
  let pool = new pg.Pool({ connectionString: url });
  t.after(() => pool.end());
  assert.match((await pool.query('SHOW server_version')).rows[0].server_version, /^17\./);

  const idp = await startFakeIdp(t, site);
  const { source, store, history, a, b, icon, put } = await fixture(idp.issuer);
  const ownerKey = userKeyFor(idp.issuer, 'owner');
  const viewerKey = userKeyFor(idp.issuer, 'viewer');
  const formerKey = userKeyFor(idp.issuer, 'former-holder');
  const staleEmail = 'recycled@example.test';
  const staleDate = new Date(Date.now() - 31 * 86_400_000);
  await put(prefix + '/directory/' + formerKey + '.json', {
    iss: idp.issuer, sub: 'former-holder', displayName: 'Former holder', email: staleEmail,
    userRef: randomUUID(), verifiedEmailAt: staleDate.getTime(),
  });
  for (const principalId of [ownerKey, viewerKey]) {
    await put(pageRoot + '/consents/' + releaseB + '/' + principalId + '.json', {});
  }
  const expiredId = randomUUID();
  const expiredEmail = 'expired@example.test';
  const expiredGrant = `${pageRoot}/access/${expiredId}.json`;
  const expiredPointer = `${prefix}/pending-access/${sha256(expiredEmail)}/${pageId}/${expiredId}`;
  await put(expiredGrant, { email: expiredEmail, role: 'viewer', expiresAt: Date.now() - 1000,
    createdAt: Date.parse(createdAt), grantedBy: ownerKey, grantedVia: 'email' });
  await put(expiredPointer, {});

  const storage = await startStorage(t, store, { bucket: 'legacy-source', writerKey: 'legacy-metadata', readerKey: 'legacy-raw' });
  const target = await startStorage(t, new FakeS3Store(), { bucket: 'v1-target', writerKey: 'artifact-writer', readerKey: 'artifact-reader' });

  let importDigest = '0'.repeat(64);
  let completionId: string = randomUUID();
  async function start(mode: 'off' | 'readonly' | 'on', readyStatus = 200, tier = site,
    destination = url, approvedId = completionId, sessionRegistry: string | null = destination) {
    const tierHost = new URL(tier).host;
    const server = createPagesServer({ log: () => {}, env: {
      PAGES_ARTIFACTS: mode, PUBLIC_URL: tier, PAGES_RAW_BASE: tierHost, OIDC_ISSUER: idp.issuer, DATABASE_URL: destination,
      ...(sessionRegistry === null ? {} : { PAGES_SESSION_DATABASE_URL: sessionRegistry }),
      PAGES_V0_IMPORT_DIGEST: importDigest, PAGES_V0_IMPORT_COMPLETION_ID: approvedId,
      ADMIN_EMAILS: 'admin@example.test', PAGES_ARTIFACTS_BROWSER_UPLOAD: 'off',
      S3_ENDPOINT: storage.endpoint, S3_REGION: 'test', S3_BUCKET: 'legacy-source', S3_PREFIX: prefix,
      S3_WRITER_ACCESS_KEY: 'legacy-metadata', S3_WRITER_SECRET_KEY: 'legacy-writer-secret',
      S3_READER_ACCESS_KEY: 'legacy-raw', S3_READER_SECRET_KEY: 'legacy-reader-secret',
      PAGES_V1_S3_ENDPOINT: target.endpoint, PAGES_V1_S3_REGION: 'test', PAGES_V1_S3_BUCKET: 'v1-target',
      PAGES_V1_S3_WRITER_ACCESS_KEY: 'artifact-writer', PAGES_V1_S3_WRITER_SECRET_KEY: 'artifact-writer-secret',
      PAGES_V1_S3_READER_ACCESS_KEY: 'artifact-reader', PAGES_V1_S3_READER_SECRET_KEY: 'artifact-reader-secret',
      READER_TICKET_HMAC_KEY: '02'.repeat(32), SESSION_ENCRYPTION_KEY: '01'.repeat(32),
    } }).listen(0, '127.0.0.1');
    const stop = () => new Promise<void>((resolve, reject) => {
      if (!server.listening) return resolve();
      server.close((error) => error ? reject(error) : resolve());
      server.closeAllConnections();
    });
    t.after(stop);
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const call = client(address.port);
    assert.equal((await call('/healthz', { host: tierHost })).status, 200);
    assert.equal((await call('/readyz', { host: tierHost })).status, readyStatus);
    if (readyStatus !== 200) {
      assert.equal((await call('/p/' + pageId, { host: tierHost })).status, 503);
      assert.equal((await call('/upload/publish', { host: tierHost, method: 'POST' })).status, 503);
    }
    return Object.assign(call, { port: address.port, stop });
  }

  const login = (call: ReturnType<typeof client>, sub: string, email = sub + '@example.test') =>
    signIn(call, (url) => idp.authorize(url, { claims: { sub, email, name: sub } }), '/p/' + pageId);
  const post = (call: ReturnType<typeof client>, session: string, path: string, body: object) => call(path, {
    method: 'POST', headers: { ...sameOrigin(site), Cookie: session, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const get = (call: ReturnType<typeof client>, session: string, path: string) => call(path, { headers: { Cookie: session } });
  const sessionId = (cookie: string) => createHash('sha256').update(cookie.split('=')[1]).digest('hex');
  const token = await idp.accessToken({ sub: 'owner', email: 'owner@example.test', email_verified: true,
    aud: site + '/api/v1/mcp/apps/pages', scope: 'pages:artifacts:read pages:artifacts:write' });
  const mcp = (call: ReturnType<typeof client>, method: string, params: object = {}) => call('/api/v1/mcp/apps/pages', {
    method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  function checkVersions(output: { versions: Array<{ releaseId: string; isCurrent: boolean }> }) {
    assert.deepEqual(output.versions.map(({ releaseId, isCurrent }) => [releaseId, isCurrent]),
      [[releaseB, true], [releaseA, false]]);
  }
  async function versions(call: ReturnType<typeof client>, session: string) {
    const args = { artifactId: pageId };
    const browser = await post(call, session, '/api/artifacts_list_versions', args);
    assert.equal(browser.status, 200, browser.body);
    checkVersions(JSON.parse(browser.body).output);
    const rpc = await mcp(call, 'tools/call', { name: 'artifacts_list_versions', arguments: args });
    assert.equal(rpc.status, 200, rpc.body);
    checkVersions(JSON.parse(rpc.body).result.structuredContent.output);
  }

  for (const mode of ['readonly', 'on'] as const) await (await start(mode, 503)).stop();
  assert.equal((await pool.query("SELECT to_regnamespace('artifacts') AS schema")).rows[0].schema, null);
  assert.equal((await pool.query("SELECT to_regnamespace('pages_app') AS schema")).rows[0].schema, null);
  await prepareV0Import(pool);
  const manifest = await inventoryV0Pages(source, prefix);
  let interrupt = true;
  const blobs = {
    async getBlob(key: string) {
      if (interrupt && (await pool.query('SELECT 1 FROM pages_app.v0_imports WHERE artifact_id=$1', [pageId])).rowCount) {
        throw new Error('simulated interruption after first page');
      }
      return (await target.store.get(key))?.bytes;
    },
    putBlob: (key: string, bytes: Uint8Array) => target.store.put(key, { bytes, contentType: 'application/octet-stream' }),
  };
  const options = { pool, scope: 'pages-preprod' as const, source, prefix, manifest, history, blobs, dryRun: false as const };
  await assert.rejects(importV0Pages(options), /simulated interruption after first page/);
  assert.equal((await pool.query('SELECT 1 FROM pages_app.v0_imports')).rowCount, 1);
  assert.equal((await pool.query('SELECT 1 FROM pages_app.v0_import_completions')).rowCount, 0);
  for (const mode of ['readonly', 'on'] as const) await (await start(mode, 503)).stop();
  interrupt = false;
  const applied = await importV0Pages(options);
  assert.ok('completion' in applied);
  ({ manifestDigest: importDigest, completionId } = applied.completion);
  const { rows: [completion] } = await pool.query('SELECT * FROM pages_app.v0_import_completions');
  assert.equal(completion.storage_scope_id, 'pages-preprod');
  assert.equal(completion.page_count, 2);
  assert.match(importDigest, /^[0-9a-f]{64}$/);
  assert.equal(completion.completion_id, completionId);

  // Copy the approved final snapshot before any sessions exist.
  await pool.end();
  pool = new pg.Pool({ connectionString: url });
  const restoreAdmin = new pg.Pool({ connectionString: databaseUrl });
  try {
    await restoreAdmin.query('CREATE DATABASE pages_pa4_restore TEMPLATE pages_pa4_cutover');
    await restoreAdmin.query('CREATE DATABASE pages_pa4_rehearsal');
  } finally { await restoreAdmin.end(); }
  const restoreUrl = new URL('/pages_pa4_restore', databaseUrl).href;
  const rehearsalUrl = new URL('/pages_pa4_rehearsal', databaseUrl).href;
  const rehearsal = new pg.Pool({ connectionString: rehearsalUrl });
  t.after(() => rehearsal.end());
  await prepareV0Import(rehearsal);
  const rehearsed = await importV0Pages({ ...options, pool: rehearsal });
  assert.ok('completion' in rehearsed);
  assert.equal(rehearsed.completion.manifestDigest, importDigest);
  assert.notEqual(rehearsed.completion.completionId, completionId);
  const rehearsalCall = await start('on', 200, site, rehearsalUrl, rehearsed.completion.completionId);
  const rehearsalOwner = await login(rehearsalCall, 'owner');
  const rehearsalEdition = await rehearsalCall('/upload/publish?' + new URLSearchParams({
    pageId, expectedCurrentReleaseId: releaseB,
  }), {
    method: 'POST', headers: { ...sameOrigin(site), Cookie: rehearsalOwner, 'Content-Type': 'text/html' },
    body: '<h1>Rehearsal edition</h1>',
  });
  assert.equal(rehearsalEdition.status, 201, rehearsalEdition.body);
  assert.equal((await rehearsal.query('SELECT manifest_digest FROM pages_app.v0_import_completions')).rows[0].manifest_digest, importDigest);
  assert.notEqual(await createPostgresArtifactStore(rehearsal).getCurrentReleaseId(pageId), releaseB);
  assert.equal(await createPostgresArtifactStore(pool).getCurrentReleaseId(pageId), releaseB);
  for (const mode of ['readonly', 'on'] as const) {
    const rejected = await start(mode, 503, site, rehearsalUrl);
    const logout = await post(rejected, rehearsalOwner, '/auth/logout', {});
    assert.equal(logout.status, 503);
    assert.equal(logout.headers['set-cookie'], undefined);
    const restored = await start(mode, 200, site, restoreUrl);
    const restoredOwner = await login(restored, 'owner');
    assert.equal(JSON.parse((await get(restored, restoredOwner, '/reader-gate?pageId=' + pageId)).body).releaseId, releaseB);
    await restored.stop();
  }
  assert.equal((await get(rehearsalCall, rehearsalOwner, '/auth/me')).status, 200);

  await t.test('logout on a writable snapshot requires revocation on the issuing registry', async (t) => {
    const beforeSnapshot = await start('readonly', 200, site, restoreUrl);
    const sessions = [await login(beforeSnapshot, 'owner'), await login(beforeSnapshot, 'viewer')];
    await beforeSnapshot.stop();
    const snapshotAdmin = new pg.Pool({ connectionString: databaseUrl });
    try {
      await snapshotAdmin.query('CREATE DATABASE pages_pa4_session_restore TEMPLATE pages_pa4_restore');
    } finally {
      await snapshotAdmin.end();
    }
    const snapshotUrl = new URL('/pages_pa4_session_restore', databaseUrl).href;
    const unavailableRegistry = new URL('/pages_pa4_unavailable_registry', databaseUrl).href;
    const snapshot = new pg.Pool({ connectionString: snapshotUrl });
    t.after(() => snapshot.end());
    assert.equal((await snapshot.query('SHOW transaction_read_only')).rows[0].transaction_read_only, 'off');
    const issuer = await start('readonly', 200, site, restoreUrl);
    const restored = await start('readonly', 200, site, snapshotUrl, completionId, restoreUrl);
    for (const [mode, session] of [['on', sessions[0]], ['off', sessions[1]]] as const) {
      assert.equal((await snapshot.query(`SELECT 1 FROM pages_app.reader_sessions
        WHERE storage_scope_id='pages-preprod' AND session_id=$1 AND revoked_at IS NULL`, [sessionId(session)])).rowCount, 1);
      for (const registry of [null, '']) {
        const unconfigured = await start(mode, 200, site, snapshotUrl, completionId, registry);
        const failed = await post(unconfigured, session, '/auth/logout', {});
        assert.equal(failed.status, 503, `${mode} logout requires an explicitly configured registry`);
        assert.equal(failed.headers['set-cookie'], undefined);
      }
      const unavailable = await start(mode, 200, site, snapshotUrl, completionId, unavailableRegistry);
      const failed = await post(unavailable, session, '/auth/logout', {});
      assert.equal(failed.status, 503, `${mode} logout requires the issuing registry`);
      assert.equal(failed.headers['set-cookie'], undefined);
      assert.equal((await get(issuer, session, '/auth/me')).status, 200);
      assert.equal((await get(restored, session, '/auth/me')).status, 200);

      const rollback = await start(mode, 200, site, snapshotUrl, completionId, restoreUrl);
      const retried = await post(rollback, session, '/auth/logout', {});
      assert.equal(retried.status, 200, retried.body);
      assert.match(retried.headers['set-cookie']?.[0] ?? '', /__Host-pages_session=;.*Max-Age=0/);
      assert.equal((await get(issuer, session, '/auth/me')).status, 401);
      assert.equal((await get(restored, session, '/auth/me')).status, 401);
    }
  });

  await start('readonly', 503, 'https://pages.sent-tech.ca');
  await start('on', 503, 'https://pages.sent-tech.ca');

  // The correct run still needs the approved digest and journal.
  await pool.query('UPDATE pages_app.v0_import_completions SET manifest_digest=$1', ['e'.repeat(64)]);
  const frozen = await start('readonly', 503);
  const active = await start('on', 503);
  const assertAdmission = async (status: number) => {
    for (const call of [frozen, active]) {
      assert.equal((await call('/healthz')).status, 200);
      assert.equal((await call('/readyz')).status, status);
      assert.equal((await call('/')).status, status);
      assert.equal((await call('/_reader/bridge', { host: `${pageId}.${new URL(site).host}` })).status, status);
    }
  };
  await assertAdmission(503);
  await pool.query('UPDATE pages_app.v0_import_completions SET manifest_digest=$1', [importDigest]);
  await assertAdmission(200);
  await pool.query('DELETE FROM pages_app.v0_import_completions');
  await assertAdmission(503);
  await pool.query(`INSERT INTO pages_app.v0_import_completions
    (storage_scope_id, manifest_digest, page_count, completion_id, completed_at) VALUES ($1,$2,$3,$4,$5)`,
  [completion.storage_scope_id, completion.manifest_digest, completion.page_count, completion.completion_id, completion.completed_at]);
  await assertAdmission(200);

  store.ops.length = 0;

  const frozenOwner = await login(frozen, 'owner');
  const frozenViewer = await login(frozen, 'viewer');
  const frozenCommenter = await login(frozen, 'commenter');
  const frozenPending = await login(frozen, 'future');
  assert.equal(JSON.parse((await get(frozen, frozenOwner, '/auth/me')).body).readOnly, true);
  await versions(frozen, frozenOwner);
  const gate = await get(frozen, frozenOwner, '/reader-gate?pageId=' + pageId);
  assert.equal(gate.status, 200, gate.body);
  assert.deepEqual(JSON.parse(gate.body).page, { title, author: 'Owner', createdAt, canDelete: true });
  const pinned = await readPublishedPage(frozen, frozenViewer, pageId, {
    selector: releaseA, channel: 'pinned', expectedHtml: a.bytes.toString(),
  });
  assert.equal(pinned.releaseId, releaseA);
  assert.equal((await get(frozen, frozenViewer, '/p/' + pageId + '?releaseId=' + releaseA)).headers.location, '/p/' + releaseA);
  assert.equal((await get(frozen, frozenPending, '/p/' + pageId)).status, 404);
  assert.equal((await get(frozen, frozenCommenter, '/p/' + pageId)).status, 200);
  assert.equal((await pool.query('SELECT 1 FROM pages_app.artifact_principals WHERE actor_id=$1',
    [userKeyFor(idp.issuer, 'future')])).rowCount, 0);
  const access = '/api/artifacts_list_access?pageId=' + pageId;
  assert.equal((await get(frozen, frozenOwner, access)).status, 200);
  assert.equal((await get(frozen, frozenViewer, access)).status, 404);
  for (const path of ['/api/artifacts_ensure', '/api/artifacts_create_upload_page', '/api/artifacts_publish_bundle_v2',
    '/api/artifacts_revert', '/api/artifacts_delete', '/api/artifacts_set_access', '/reader-consents/grant',
    '/reader-consents/revoke', '/admin/pages/delete', '/upload/publish?title=Frozen',
    '/api/v1/artifacts/upload/' + randomUUID() + '/files', '/api/v1/artifacts/control/delete-confirmations/' + randomUUID()]) {
    const response = await post(frozen, frozenOwner, path, { artifactId: pageId });
    assert.deepEqual([response.status, JSON.parse(response.body).code], [503, 'pages_read_only'], path);
  }
  for (const path of ['/api/v1/artifacts/upload/' + randomUUID(),
    '/api/v1/artifacts/control/delete-confirmations/' + randomUUID()]) {
    assert.equal((await get(frozen, frozenOwner, path)).status, 503);
  }
  const listed = await mcp(frozen, 'tools/list');
  assert.ok(!JSON.parse(listed.body).result.tools.some(({ name }: { name: string }) => name === 'artifacts_publish_bundle_v2'));
  assert.equal((await mcp(frozen, 'tools/call', { name: 'artifacts_set_access', arguments: {} })).status, 503);

  const ownerSession = await login(active, 'owner');
  const viewerSession = await login(active, 'viewer');
  const commenterSession = await login(active, 'commenter');
  const outsider = await login(active, 'outsider');
  const adminSession = await login(active, 'admin');
  assert.equal((await get(active, frozenPending, '/auth/me')).status, 401);
  const pendingPage = await get(active, frozenPending, '/p/' + pageId);
  assert.equal(pendingPage.status, 302);
  assert.match(pendingPage.headers.location!, /^\/auth\/login\?/);
  const invited = await login(active, 'future');
  assert.equal((await get(active, invited, '/p/' + pageId)).status, 200);
  assert.equal((await pool.query('SELECT role FROM pages_app.access_roles WHERE grant_id=$1',
    [pendingGrant])).rows[0]?.role, 'commenter');
  assert.equal(JSON.parse((await get(active, ownerSession, '/auth/me')).body).browserUpload, false);
  assert.equal((await post(active, ownerSession, '/api/artifacts_create_upload_page', { artifactId: pageId })).status, 503);
  assert.equal((await get(active, ownerSession, '/api/v1/artifacts/upload/' + randomUUID())).status, 503);
  const lists = [
    await get(active, ownerSession, '/api/pages'),
    await get(active, adminSession, '/admin/pages'),
  ];
  for (const list of lists) {
    assert.equal(list.status, 200);
    assert.deepEqual(JSON.parse(list.body).map(({ title }: { title: string }) => title), [title, title + 'suite']);
  }
  assert.equal((await get(active, adminSession, '/p/' + pageId)).status, 404);
  assert.equal((await get(active, adminSession, access)).status, 200);
  assert.equal((await post(active, adminSession, '/api/artifacts_set_access', { pageId, grantId: pendingGrant, role: 'viewer' })).status, 204);
  assert.equal((await post(active, adminSession, '/api/artifacts_set_access', { pageId, grantId: pendingGrant, role: 'commenter' })).status, 403);
  assert.equal((await post(active, adminSession, '/api/artifacts_set_access', { pageId, email: 'someone@example.test' })).status, 403);
  assert.equal((await post(active, adminSession, '/api/artifacts_set_access', { pageId, revoke: pendingGrant })).status, 204);
  assert.deepEqual((await pool.query('SELECT action FROM pages_app.access_audit WHERE actor_id=$1 AND grant_id=$2 ORDER BY id',
    [userKeyFor(idp.issuer, 'admin'), pendingGrant])).rows, [{ action: 'viewer' }, { action: 'revoke' }]);
  assert.equal((await get(active, invited, '/p/' + pageId)).status, 404);

  assert.equal((await pool.query('SELECT verified_email_at FROM pages_app.artifact_principals WHERE actor_id=$1',
    [formerKey])).rows[0].verified_email_at.getTime(), staleDate.getTime());
  assert.equal((await post(active, ownerSession, '/api/artifacts_set_access', { pageId, email: staleEmail, role: 'viewer' })).status, 204);
  assert.equal((await pool.query('SELECT 1 FROM pages_app.invitations WHERE artifact_id=$1 AND email=$2', [pageId, staleEmail])).rowCount, 1);
  assert.equal((await pool.query('SELECT 1 FROM pages_app.access_roles WHERE principal_id=$1', [formerKey])).rowCount, 0);
  const recycled = await login(active, 'new-holder', staleEmail);
  assert.equal((await get(active, recycled, '/p/' + pageId)).status, 200);
  await login(active, 'former-holder', 'former@example.test');
  assert.equal((await pool.query('SELECT email FROM pages_app.artifact_principals WHERE actor_id=$1',
    [formerKey])).rows[0].email, 'former@example.test');
  await signIn(active, (url) => idp.authorize(url, {
    claims: { sub: 'former-holder', email: 'former@example.test', email_verified: false },
  }));
  assert.deepEqual((await pool.query('SELECT email, verified_email_at FROM pages_app.artifact_principals WHERE actor_id=$1',
    [formerKey])).rows[0], { email: '', verified_email_at: null });
  await versions(active, ownerSession);
  assert.equal((await get(active, outsider, '/p/' + pageId)).status, 404);
  const current = await readPublishedPage(active, viewerSession, pageId, { expectedHtml: b.bytes.toString() });
  assert.equal(current.releaseId, releaseB);
  const faviconPath = '/api/artifacts_favicon?pageId=' + pageId;
  const defaultIcon = await get(active, commenterSession, faviconPath);
  assert.equal(defaultIcon.status, 200, defaultIcon.body);
  assert.equal(defaultIcon.headers['content-type'], 'image/x-icon');
  const favicon = await get(active, viewerSession, faviconPath);
  assert.equal(favicon.body, icon.bytes.toString());
  assert.equal(favicon.headers['content-type'], 'image/svg+xml');
  assert.equal((await post(active, ownerSession, '/api/artifacts_set_access', { pageId, revoke: viewerGrant })).status, 204);
  assert.equal((await get(active, viewerSession, '/p/' + pageId)).status, 404);
  assert.equal((await active('/index.html', { host: current.host, method: 'HEAD', headers: { Cookie: current.grant } })).status, 404);
  const publish = (file: Buffer, mime: string, key = randomUUID(), selector = '') => active('/upload/publish?title=New' + selector, {
    method: 'POST', headers: { ...sameOrigin(site), Cookie: ownerSession, 'Content-Type': mime, 'Idempotency-Key': key },
    body: file,
  });
  const htmlKey = randomUUID();
  const html = await publish(a.bytes, a.mime, htmlKey);
  assert.equal(html.status, 201, html.body);
  assert.deepEqual(JSON.parse((await publish(a.bytes, a.mime, htmlKey)).body), JSON.parse(html.body));
  assert.equal((await publish(b.bytes, b.mime, htmlKey)).status, 409);
  const zip = await readFile(new URL('./fixtures/v0/album.zip', import.meta.url));
  const archive = await publish(zip, 'application/zip');
  assert.equal(archive.status, 201, archive.body);
  const newArtifactId = JSON.parse(archive.body).artifactId as string;
  const metadata = await get(active, ownerSession, '/api/artifacts_get?artifactId=' + newArtifactId);
  const archiveHead = JSON.parse(metadata.body).output.currentReleaseId;
  const assets = await post(active, ownerSession, '/api/artifacts_list_assets', { artifactId: newArtifactId, releaseId: archiveHead });
  assert.equal(assets.status, 200, assets.body);
  assert.ok(JSON.parse(assets.body).output.assets.some(({ path }: { path: string }) => path === 'index.html'));
  assert.equal((await publish(b.bytes, b.mime, undefined, '&pageId=' + pageId)).status, 400);
  const versionKey = randomUUID();
  const edition = '&pageId=' + pageId + '&expectedCurrentReleaseId=' + releaseB;
  const next = await publish(a.bytes, a.mime, versionKey, edition);
  assert.equal(next.status, 201, next.body);
  assert.equal(JSON.parse(next.body).artifactId, pageId);
  assert.equal((await publish(a.bytes, a.mime, versionKey, edition)).status, 201);
  assert.equal((await publish(b.bytes, b.mime, randomUUID(), edition)).status, 409);
  const nextGate = JSON.parse((await get(active, ownerSession, '/reader-gate?pageId=' + pageId)).body);
  assert.notEqual(nextGate.releaseId, releaseB);
  assert.equal(nextGate.page.title, 'New');

  await t.test('the Versions dialog publishes HTML and ZIP to the same page while browser upload is gated', async (t) => {
    const page = await openPagesBrowser(t, active.port, ownerSession);
    await page.goto(site);
    const entry = page.getByRole('listitem').filter({ has: page.locator(`a[href="/p/${pageId}"]`) });
    const dialog = page.getByRole('dialog', { name: 'Page versions' });
    let head: string = nextGate.releaseId;
    for (const [name, mimeType, buffer] of [['edition.html', a.mime, a.bytes], ['edition.zip', 'application/zip', zip]] as const) {
      await entry.getByRole('button', { name: 'Versions' }).click();
      const uploader = dialog.getByLabel('HTML or ZIP file');
      await uploader.setInputFiles({ name, mimeType, buffer });
      assert.equal(await dialog.getByRole('button', { name: 'Replace', exact: true }).count(), 0);
      const publication = page.waitForResponse((response) => response.request().method() === 'POST' &&
        new URL(response.url()).pathname === '/upload/publish');
      await dialog.getByRole('button', { name: 'Publish', exact: true }).click();
      const response = await publication;
      assert.equal(response.status(), 201, await response.text());
      assert.equal(new URL(response.url()).searchParams.get('expectedCurrentReleaseId'), head);
      assert.deepEqual(await response.json(), { artifactId: pageId, url: `${site}/p/${pageId}` });
      await dialog.waitFor({ state: 'hidden' });
      const { releaseId } = JSON.parse((await get(active, ownerSession, '/reader-gate?pageId=' + pageId)).body);
      assert.notEqual(releaseId, head);
      head = releaseId;
    }
  });
  assert.ok(!store.ops.some(({ key }) => key.startsWith(prefix + '/')), 'v1 never reads or mutates the frozen v0 prefix');
  assert.deepEqual(new Set(target.requests.map(({ accessKey }) => accessKey)), new Set(['artifact-writer', 'artifact-reader']));

  assert.equal((await post(active, viewerSession, '/auth/logout', {})).status, 200);
  assert.equal((await get(active, viewerSession, '/auth/me')).status, 401);
  // A request routed to the incoming mode must revoke the exact session in the issuing mode.
  const registered = async (cookie: string) => (await pool.query(
    'SELECT 1 FROM pages_app.reader_sessions WHERE storage_scope_id=$1 AND session_id=$2 AND revoked_at IS NULL',
    ['pages-preprod', sessionId(cookie)],
  )).rowCount;
  assert.equal(await registered(frozenOwner), 1);
  assert.equal((await get(frozen, frozenOwner, '/auth/me')).status, 200);
  // This restore has the approved completion, but predates the issuing session.
  for (const mode of ['on', 'off'] as const) {
    const stale = await start(mode, 200, site, restoreUrl);
    const logout = await post(stale, frozenOwner, '/auth/logout', {});
    assert.equal(logout.status, 503);
    assert.equal(logout.headers['set-cookie'], undefined);
    assert.equal((await get(frozen, frozenOwner, '/auth/me')).status, 200);
  }
  assert.equal((await post(active, frozenOwner, '/auth/logout', {})).status, 200);
  assert.equal((await post(active, frozenOwner, '/auth/logout', {})).status, 200);
  assert.equal(await registered(frozenOwner), 0);
  assert.equal((await get(frozen, frozenOwner, '/auth/me')).status, 401);
  t.mock.method(store, 'put', async () => { throw new Error('Frozen source credential cannot put'); });
  t.mock.method(store, 'delete', async () => { throw new Error('Frozen source credential cannot delete'); });
  store.ops.length = 0;
  const targetRequests = target.requests.length;
  const rollback = await start('off');
  assert.equal((await get(rollback, viewerSession, '/auth/me')).status, 401);
  assert.equal((await get(rollback, ownerSession, '/auth/me')).status, 401);
  assert.equal(await registered(frozenViewer), 1);
  const crossModeLogout = await post(rollback, frozenViewer, '/auth/logout', {});
  assert.equal(crossModeLogout.status, 200);
  assert.match(crossModeLogout.headers['set-cookie']?.[0] ?? '', /__Host-pages_session=;.*Max-Age=0/);
  assert.equal(await registered(frozenViewer), 0);
  assert.equal((await get(frozen, frozenViewer, '/auth/me')).status, 401);
  assert.equal((await get(await start('readonly'), frozenViewer, '/auth/me')).status, 401);
  const rollbackOwner = await login(rollback, 'owner');
  const rollbackViewer = await login(rollback, 'viewer');
  const rollbackOutsider = await login(rollback, 'outsider');
  const restored = await readPublishedPage(rollback, rollbackViewer, pageId, { expectedHtml: b.bytes.toString() });
  assert.equal(restored.releaseId, releaseB);
  for (const method of ['GET', 'HEAD']) {
    const rawRoot = await rollback('/', { host: restored.host, method, headers: { 'Sec-Fetch-Dest': 'document' } });
    assert.equal(rawRoot.status, 302);
    assert.equal(rawRoot.headers.location, `${site}/p/${pageId}`);
  }
  const anonymousShell = await rollback('/p/' + pageId);
  assert.equal(anonymousShell.status, 302);
  assert.equal(new URL(anonymousShell.headers.location!, site).searchParams.get('return_to'), '/p/' + pageId);
  const accessList = await get(rollback, rollbackOwner, access);
  assert.equal(accessList.status, 200, accessList.body);
  assert.ok(JSON.parse(accessList.body).some(({ grantId }: { grantId: string }) => grantId === viewerGrant));
  assert.ok(JSON.parse(accessList.body).every(({ grantId }: { grantId: string }) => grantId !== expiredId));
  assert.ok(store.objects.has(expiredGrant));
  assert.ok(store.objects.has(expiredPointer));
  assert.equal((await get(rollback, rollbackOutsider, '/p/' + pageId)).status, 404);
  assert.equal((await get(rollback, rollbackOwner, '/p/' + newArtifactId)).status, 404);
  assert.equal((await get(rollback, rollbackOwner, '/p/' + releaseA)).status, 404);
  assert.equal((await mcp(rollback, 'tools/list')).status, 404);
  assert.equal((await post(rollback, ownerSession, '/upload/publish?title=Frozen', {})).status, 503);
  assert.equal((await post(rollback, ownerSession, '/api/artifacts_set_access', { pageId, revoke: viewerGrant })).status, 503);
  assert.ok(store.ops.length > 0 && store.ops.every(({ op, key }) =>
    ['get', 'head', 'list'].includes(op) && key.startsWith(prefix + '/')));
  assert.deepEqual(new Set(storage.requests.map(({ accessKey }) => accessKey)), new Set(['legacy-metadata', 'legacy-raw']));
  assert.equal(target.requests.length, targetRequests);
});
