// Real Pages with its data in PostgreSQL and MinIO, its two sockets as in the pod, and the host relay on 8081. nginx is on 8082.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import http from 'node:http';
import { CreateBucketCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { createHmacGrantSigner } from '@sentropic/artifacts/content/grants';
import pg from 'pg';
import { createRelay } from '../../../../apps/instance/relay.ts';
import { serveWorker } from '../../../../apps/instance/worker.ts';
import { createPagesService, parsePagesOptions } from '../../server/app.ts';
import { openPagesArtifacts } from '../../server/v1/artifacts.ts';
import { deployEntries } from '../../server/v1/migrations/deploy.ts';
import { buildInstallScript } from '../../server/v1/migrations/runner.ts';
import { createPublicPages } from '../../server/v1/public-pages.ts';
import { rulesRevision } from '../../server/v1/public-rules.ts';
import { createPagesReader } from '../../server/v1/reader.ts';
import { createPagesSharing, principalOf } from '../../server/v1/sharing.ts';
import { importEmptyPreprod } from '../fixtures/v0/empty-import.ts';

export const siteHost = 'preprod.pages.sent-tech.ca';
export const artifactId = randomUUID();
export const contentHost = `${artifactId}.${siteHost}`;
const site = `https://${siteHost}`, issuer = 'https://auth.sent-tech.ca', scope = 'pages-preprod', releaseId = randomUUID();
const secret = Buffer.alloc(32, 2), minio = { accessKeyId: 'minioadmin', secretAccessKey: 'minioadmin' };
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const person = (sub) => ({ iss: issuer, sub, email: `${sub}@example.test`, name: sub, emailVerified: true, admin: false,
  exp: Math.floor(Date.now() / 1000) + 3600 });
const owner = person('owner');
export const viewer = person('viewer'), leaver = person('leaver');

/** files: [{ path, mimeType, bytes, stored? }]; `stored` is what the store holds instead of the published bytes. */
export async function start(t, files) {
  const db = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  t.after(() => db.end());
  const s3 = new S3Client({ endpoint: 'https://minio:9000', region: 'us-east-1', forcePathStyle: true, credentials: minio });
  t.after(() => s3.destroy());
  await s3.send(new CreateBucketCommand({ Bucket: 'pages' }));
  const env = { ...await importEmptyPreprod(db), PUBLIC_URL: site, PAGES_RAW_BASE: siteHost, PAGES_PUBLIC_BASE: siteHost,
    OIDC_ISSUER: issuer, PAGES_ARTIFACTS: 'on',
    DATABASE_URL: process.env.DATABASE_URL, SESSION_ENCRYPTION_KEY: '01'.repeat(32), READER_TICKET_HMAC_KEY: secret.toString('hex'),
    PAGES_V1_S3_ENDPOINT: 'https://minio:9000', PAGES_V1_S3_REGION: 'us-east-1', PAGES_V1_S3_BUCKET: 'pages',
    PAGES_V1_S3_WRITER_ACCESS_KEY: minio.accessKeyId, PAGES_V1_S3_WRITER_SECRET_KEY: minio.secretAccessKey,
    PAGES_V1_S3_READER_ACCESS_KEY: minio.accessKeyId, PAGES_V1_S3_READER_SECRET_KEY: minio.secretAccessKey };
  await db.query(buildInstallScript('pages_app', deployEntries));
  const host = openPagesArtifacts(env);
  t.after(() => host.close());
  await host.ready();
  const publicPages = createPublicPages({ pool: db, storageScopeId: scope, site, base: siteHost, content: host.readerHost.content });
  for (const { bytes, stored = bytes } of files)
    await s3.send(new PutObjectCommand({ Bucket: 'pages', Key: `artifacts/${scope}/blobs/sha256/${sha256(bytes)}`, Body: stored }));
  const manifest = JSON.stringify({ files: files.map(({ path, mimeType, bytes }) => ({ path, mimeType, digest: sha256(bytes), size: bytes.length })) });
  await db.query('INSERT INTO artifacts.artifacts (id,storage_scope_id,owner_id,binding_name,metadata) VALUES ($1,$2,$3,$4,$5)',
    [artifactId, scope, principalOf(owner), 'page', JSON.stringify({ title: 'Page' })]);
  await db.query('INSERT INTO artifacts.releases (id,artifact_id,manifest,manifest_digest) VALUES ($1,$2,$3,$4)',
    [releaseId, artifactId, manifest, sha256(manifest)]);
  await db.query('INSERT INTO artifacts.artifact_current (artifact_id,release_id) VALUES ($1,$2)', [artifactId, releaseId]);
  // Stand in for a completed public check. The files below exercise delivery, including damaged and oversized blobs.
  await db.query(`INSERT INTO pages_app.public_checks (release_id, artifact_id, verdict, rules) VALUES ($1,$2,'ok',$3)`,
    [releaseId, artifactId, rulesRevision]);
  const sharing = createPagesSharing(host.readerHost), reader = createPagesReader(host.readerHost, site, secret);
  const grants = new Map();
  await host.recordSignIn(owner);
  for (const one of [viewer, leaver]) {
    await host.recordSignIn(one);
    const { status, grantId } = await sharing.invite(artifactId, owner, { email: one.email, role: 'viewer' }, 'site');
    assert.equal(status, 'access_given');
    assert.ok(grantId);
    grants.set(principalOf(one), grantId);
    assert.equal(await reader.grant(artifactId, releaseId, one), 'granted');
  }

  const reports = [];
  const service = createPagesService(parsePagesOptions(env), { log() {}, report: (event) => reports.push(event) });
  const worker = await serveWorker({ socketPath: '/state/sock/http.sock', service });
  t.after(() => worker.close());
  // The values of apps/instance/examples/production.json.
  const relay = createRelay({ socketPath: '/state/sock/http.sock', connections: 64, bufferKiB: 32 });
  const server = http.createServer(relay.handler);
  t.after(async () => { await relay.close(); server.close(); server.closeAllConnections(); });
  await once(server.listen(8081, '127.0.0.1'), 'listening');
  return { reports, setVisibility: (visibility) => publicPages.setVisibility(artifactId, owner, visibility, 'site'), async withdraw(one) {
    const grantId = grants.get(principalOf(one));
    assert.ok(grantId, 'the fixture granted access to this reader');
    await sharing.change(artifactId, owner, { revoke: grantId });
  } };
}

const signer = createHmacGrantSigner({ secret });
export const cookieOf = (one) => `__Host-artifacts_grant=${signer.issue({ subjectId: principalOf(one), artifactId, releaseId })}`;

/** Opens a request on its own connection: 8081 is the present door, 8082 is nginx. */
export async function open(port, { path = '/data.json', method = 'GET', host = contentHost, cookie = cookieOf(viewer), headers } = {}) {
  const req = http.request({ host: port === 8082 ? 'nginx' : '127.0.0.1', port, path, method, agent: false, setHost: false,
    headers: [...[host].flat().flatMap((name) => ['Host', name]), ...Object.entries({ Cookie: cookie, 'Sec-Fetch-Dest': 'iframe', ...headers }).flat()] });
  req.end();
  const [res] = await once(req, 'response');
  return res;
}
export async function ask(port, call) {
  const res = await open(port, call);
  return { status: res.statusCode, headers: res.headers, body: Buffer.concat(await res.toArray()) };
}
