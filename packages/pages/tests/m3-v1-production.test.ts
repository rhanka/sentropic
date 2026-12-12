import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { createHmacGrantSigner } from '@sentropic/artifacts/content/grants';
import { GRANT_COOKIE_NAME } from '@sentropic/artifacts/content/headers';
import pg from 'pg';
import { userKeyFor } from '../server/adapters/s3.ts';
import { createPagesServer } from '../server/app.ts';
import { startFakeIdp } from './fixtures/v0/oidc.ts';
import { client, rawBase, signIn, site } from './fixtures/v0/server-http.ts';
import { startStorage } from './fixtures/v0/storage-http.ts';

const artifactId = 'e3ac5ba5-8ee3-47a0-8f82-16ca40c85bbc';
const releaseId = 'b2c46f6c-1f4a-4a2b-9f36-3f1c2f5f9f11';
const scope = 'pages-preprod';
const secret = Buffer.alloc(32, 2);

test('the versioned S3 fixture serves suffix ranges from the end of the object', async (t) => {
  const storage = await startStorage(t);
  const key = 'suffix-test';
  const versionId = storage.store.seed(key, { contentType: 'text/plain', bytes: Buffer.from('0123456789') });
  const s3 = new S3Client({ endpoint: storage.endpoint, region: 'test', forcePathStyle: true,
    credentials: { accessKeyId: 'reader', secretAccessKey: 'reader-secret' } });
  t.after(() => s3.destroy());
  const result = await s3.send(new GetObjectCommand({ Bucket: 'pages', Key: key, VersionId: versionId, Range: 'bytes=-3' }));
  assert.equal(result.ContentRange, 'bytes 7-9/10');
  assert.equal(await result.Body?.transformToString(), '789');
});

test('v1 raw and favicon HTTP routes serve historical versions after storage overwrites', async (t) => {
  const idp = await startFakeIdp(t, site);
  const subjectId = userKeyFor(idp.issuer, 'account-42');
  const storage = await startStorage(t);
  const assets = [
    { path: 'index.html', mimeType: 'text/html', text: '<!doctype html><link rel="icon" href="/favicon.svg"><p>Published</p>' },
    { path: 'favicon.svg', mimeType: 'image/svg+xml', text: '<svg xmlns="http://www.w3.org/2000/svg">published</svg>' },
  ].map(({ path, mimeType, text }) => {
    const bytes = Buffer.from(text);
    const digest = createHash('sha256').update(bytes).digest('hex');
    const key = `artifacts/${scope}/blobs/sha256/${digest}`;
    const versionId = storage.store.seed(key, { contentType: mimeType, bytes });
    storage.store.seed(key, { contentType: mimeType, bytes: Buffer.alloc(bytes.length, 0x61) });
    return { path, mimeType, text, digest, key, size: bytes.length, versionId };
  });
  const manifest = JSON.stringify({ files: assets.map(({ path, mimeType, digest, size }) => ({ path, mimeType, digest, size })) });
  const sidecarKey = `artifacts/${scope}/releases/${releaseId}/versions.json`;
  const refs = Object.fromEntries(assets.map(({ path, digest, size, versionId }) => [path, {
    sha256: `sha256:${digest}`, byteLength: size, versionId,
  }]));
  storage.store.seed(sidecarKey, { contentType: 'application/json', bytes: Buffer.from(JSON.stringify({ releaseId, refs })) });

  // Exercise the real production ACL, publication, auth and S3 adapters, with
  // a fixed set of rows from an already completed import and reader consent.
  const createdAt = new Date('2026-12-11T00:00:00Z');
  t.mock.method(pg.Pool.prototype, 'query', async (sql: string, params: readonly unknown[]) => {
    let rows: unknown[];
    if (sql.includes('FROM pages_app.v0_import_completions')) rows = [{}];
    else if (sql.includes('FROM artifacts.artifact_current')) rows = params[0] === artifactId ? [{ release_id: releaseId }] : [];
    else if (sql.startsWith('SELECT * FROM artifacts.releases')) rows = params[0] === releaseId ? [{
      id: releaseId, artifact_id: artifactId, manifest, state: 'ready', created_at: createdAt,
    }] : [];
    else if (sql.startsWith('SELECT state FROM artifacts.releases')) rows = [{ state: 'ready' }];
    else if (sql.startsWith('SELECT lifecycle_state')) rows = [{ lifecycle_state: 'active' }];
    else if (sql.startsWith('SELECT owner_id')) rows = [{ owner_id: subjectId, storage_scope_id: scope,
      access_mode: 'restricted', lifecycle_state: 'active', created_at: createdAt, updated_at: null, metadata: null }];
    else if (sql.includes('FROM artifacts.artifact_access')) rows = [];
    else if (sql.startsWith('SELECT approved')) rows = [{ approved: params[1] === subjectId }];
    else if (sql.includes('FROM artifacts.reader_consents')) rows = [{ consent_id: artifactId, storage_scope_id: scope,
      reader_account_id: subjectId, artifact_id: artifactId, scope_id: 'pages.read', scope_version: '1',
      granted_at: createdAt, granted_via: 'reader_screen', revoked_at: null }];
    else if (sql.startsWith('SELECT 1 FROM pages_app.reader_sessions')) rows = [{}];
    else if (/^(INSERT INTO|DELETE FROM) pages_app\.reader_sessions/.test(sql)) rows = [];
    else throw new Error(`Unexpected v1 fixture query: ${sql}`);
    return { rows, rowCount: rows.length };
  });

  const server = createPagesServer({ env: {
    PUBLIC_URL: site, PAGES_RAW_BASE: rawBase, OIDC_ISSUER: idp.issuer, PAGES_ARTIFACTS: 'readonly',
    PAGES_V1_REQUIRE_RELEASE_PINS: 'on',
    DATABASE_URL: 'postgres://pages:pages@127.0.0.1:1/pages', PAGES_V0_IMPORT_DIGEST: 'cd'.repeat(32),
    PAGES_V0_IMPORT_COMPLETION_ID: artifactId, SESSION_ENCRYPTION_KEY: 'aa'.repeat(32),
    READER_TICKET_HMAC_KEY: secret.toString('hex'), PAGES_V1_S3_ENDPOINT: storage.endpoint,
    PAGES_V1_S3_REGION: 'test', PAGES_V1_S3_BUCKET: 'pages', PAGES_V1_S3_WRITER_ACCESS_KEY: 'writer',
    PAGES_V1_S3_WRITER_SECRET_KEY: 'writer-secret', PAGES_V1_S3_READER_ACCESS_KEY: 'reader',
    PAGES_V1_S3_READER_SECRET_KEY: 'reader-secret',
  } });
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const call = client(address.port);
  const session = await signIn(call, idp.authorize);
  const token = createHmacGrantSigner({ secret }).issue({ subjectId, artifactId, releaseId });
  const rawRequest = { host: `${releaseId}.${rawBase}`, headers: {
    Cookie: `${GRANT_COOKIE_NAME}=${token}`, 'sec-fetch-dest': 'iframe',
  } };
  const raw = await call('/index.html', rawRequest);
  assert.equal(raw.status, 200, `${raw.body} (storage requests: ${JSON.stringify(storage.requests)})`);
  assert.equal(raw.body, assets[0].text);
  const favicon = await call(`/api/artifacts_favicon?pageId=${releaseId}`, { headers: { Cookie: session } });
  assert.equal(favicon.status, 200);
  assert.equal(favicon.headers['content-type'], 'image/svg+xml');
  assert.equal(favicon.body, assets[1].text);
  const reads = storage.requests.filter(({ key }) => key.includes('/blobs/'));
  assert.deepEqual(reads.map(({ key, versionId, accessKey, op }) => [key, versionId, accessKey, op]), [
    [assets[0].key, assets[0].versionId, 'reader', 'GET'],
    [assets[0].key, assets[0].versionId, 'reader', 'GET'],
    [assets[1].key, assets[1].versionId, 'reader', 'GET'],
  ]);
  await storage.store.delete(sidecarKey);
  assert.equal((await call('/index.html', rawRequest)).status, 404);
  assert.equal(storage.requests.filter(({ key }) => key.includes('/blobs/')).length, reads.length);
});

// N4 — compatibility is decided by the recorded cutover, never by sidecar
// absence alone: a historical release stays readable through a bounded,
// range-capped stream, and a release published after the cutover fails closed
// once its references are gone.
test('v1 raw delivery streams historical releases and refuses unpinned current ones', async (t) => {
  const idp = await startFakeIdp(t, site);
  const subjectId = userKeyFor(idp.issuer, 'account-42');
  const storage = await startStorage(t);
  const legacyText = '<!doctype html><p>historical release</p>';
  const legacyBytes = Buffer.from(legacyText);
  const legacyDigest = createHash('sha256').update(legacyBytes).digest('hex');
  const legacyKey = `artifacts/${scope}/blobs/sha256/${legacyDigest}`;
  storage.store.seed(legacyKey, { contentType: 'text/html', bytes: legacyBytes });
  const currentText = '<!doctype html><p>release after the cutover</p>';
  const currentBytes = Buffer.from(currentText);
  const currentDigest = createHash('sha256').update(currentBytes).digest('hex');
  const currentKey = `artifacts/${scope}/blobs/sha256/${currentDigest}`;
  storage.store.seed(currentKey, { contentType: 'text/html', bytes: currentBytes });
  const cutoverAt = '2026-06-01T00:00:00.000Z';
  const markerKey = `artifacts/${scope}/pin-cutover.json`;
  storage.store.seed(markerKey, { contentType: 'application/json', bytes: Buffer.from(JSON.stringify({ cutoverAt })) });
  const manifestFor = (digest: string, size: number) =>
    JSON.stringify({ files: [{ path: 'index.html', mimeType: 'text/html', digest: `sha256:${digest}`, size }] });
  const historicalReleaseId = '8d1b9f0e-5a63-4a1d-9f2e-4f1a8b0c7d31';
  const createdAt = new Date('2026-01-01T00:00:00Z');
  t.mock.method(pg.Pool.prototype, 'query', async (sql: string, params: readonly unknown[]) => {
    let rows: unknown[];
    const releases = new Map<string, { manifest: string; created_at: Date }>([
      [historicalReleaseId, { manifest: manifestFor(legacyDigest, legacyBytes.length), created_at: createdAt }],
      [releaseId, { manifest: manifestFor(currentDigest, currentBytes.length), created_at: new Date('2026-12-11T00:00:00Z') }],
    ]);
    if (sql.includes('FROM pages_app.v0_import_completions')) rows = [{}];
    else if (sql.includes('FROM artifacts.artifact_current')) rows = params[0] === artifactId ? [{ release_id: releaseId }] : [];
    else if (sql.startsWith('SELECT * FROM artifacts.releases')) {
      const found = releases.get(String(params[0]));
      rows = found === undefined ? [] : [{ id: params[0], artifact_id: artifactId, manifest: found.manifest,
        state: 'ready', created_at: found.created_at }];
    } else if (sql.startsWith('SELECT state FROM artifacts.releases')) rows = [{ state: 'ready' }];
    else if (sql.startsWith('SELECT lifecycle_state')) rows = [{ lifecycle_state: 'active' }];
    else if (sql.startsWith('SELECT owner_id')) rows = [{ owner_id: subjectId, storage_scope_id: scope,
      access_mode: 'restricted', lifecycle_state: 'active', created_at: createdAt, updated_at: null, metadata: null }];
    else if (sql.includes('FROM artifacts.artifact_access')) rows = [];
    else if (sql.startsWith('SELECT approved')) rows = [{ approved: params[1] === subjectId }];
    else if (sql.includes('FROM artifacts.reader_consents')) rows = [{ consent_id: artifactId, storage_scope_id: scope,
      reader_account_id: subjectId, artifact_id: artifactId, scope_id: 'pages.read', scope_version: '1',
      granted_at: createdAt, granted_via: 'reader_screen', revoked_at: null }];
    else if (sql.startsWith('SELECT 1 FROM pages_app.reader_sessions')) rows = [{}];
    else if (/^(INSERT INTO|DELETE FROM) pages_app\.reader_sessions/.test(sql)) rows = [];
    else throw new Error(`Unexpected v1 fixture query: ${sql}`);
    return { rows, rowCount: rows.length };
  });

  const server = createPagesServer({ env: {
    PUBLIC_URL: site, PAGES_RAW_BASE: rawBase, OIDC_ISSUER: idp.issuer, PAGES_ARTIFACTS: 'readonly',
    DATABASE_URL: 'postgres://pages:pages@127.0.0.1:1/pages', PAGES_V0_IMPORT_DIGEST: 'cd'.repeat(32),
    PAGES_V0_IMPORT_COMPLETION_ID: artifactId, SESSION_ENCRYPTION_KEY: 'aa'.repeat(32),
    READER_TICKET_HMAC_KEY: secret.toString('hex'), PAGES_V1_S3_ENDPOINT: storage.endpoint,
    PAGES_V1_S3_REGION: 'test', PAGES_V1_S3_BUCKET: 'pages', PAGES_V1_S3_WRITER_ACCESS_KEY: 'writer',
    PAGES_V1_S3_WRITER_SECRET_KEY: 'writer-secret', PAGES_V1_S3_READER_ACCESS_KEY: 'reader',
    PAGES_V1_S3_READER_SECRET_KEY: 'reader-secret',
  } });
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const call = client(address.port);
  const grants = createHmacGrantSigner({ secret });
  const historical = await call('/index.html', { host: `${historicalReleaseId}.${rawBase}`, headers: {
    Cookie: `${GRANT_COOKIE_NAME}=${grants.issue({ subjectId, artifactId, releaseId: historicalReleaseId })}`,
    Range: 'bytes=0-3',
  } });
  assert.equal(historical.status, 206, `${historical.body} (storage requests: ${JSON.stringify(storage.requests)})`);
  assert.equal(historical.headers['content-range'], `bytes 0-3/${legacyBytes.length}`);
  assert.equal(historical.body, legacyText.slice(0, 4));
  // The compatibility read is one range-capped unversioned GET: the whole
  // object is never fetched for a four-byte range.
  assert.deepEqual(storage.requests.filter(({ op, key }) => op === 'GET' && key === legacyKey)
    .map(({ range, versionId, accessKey }) => [range, versionId, accessKey]), [['bytes=0-3', null, 'reader']]);
  const blocked = await call('/index.html', { host: `${artifactId}.${rawBase}`, headers: {
    Cookie: `${GRANT_COOKIE_NAME}=${grants.issue({ subjectId, artifactId, releaseId })}` } });
  assert.equal(blocked.status, 404);
  assert.equal(storage.requests.filter(({ op, key }) => op === 'GET' && key === currentKey).length, 0);
  assert.equal(storage.requests.filter(({ op, key }) => op === 'GET' && key === markerKey).length, 1);
});
