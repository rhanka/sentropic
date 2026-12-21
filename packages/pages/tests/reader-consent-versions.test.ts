import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import pg from 'pg';
import { userKeyFor } from '../server/adapters/s3.ts';
import type { SiteActor } from '../server/ports.ts';
import { openPagesArtifacts } from '../server/v1/artifacts.ts';
import { createPagesReader, readerScope, readerScopeVersion } from '../server/v1/reader.ts';
import { principalOf } from '../server/v1/sharing.ts';
import { importEmptyPreprod } from './fixtures/v0/empty-import.ts';
import { rawBase, site } from './fixtures/v0/server-http.ts';

const databaseUrl = process.env.DATABASE_URL;
const storageScopeId = 'pages-preprod';
const secret = Buffer.alloc(32, 2);
const issuer = 'https://idp.example.test';
const artifactId = 'c0000000-0000-4000-8000-000000000001';
const siblingId = 'c0000000-0000-4000-8000-000000000002';
const releaseA = 'd0000000-0000-4000-8000-000000000001';
const releaseB = 'd0000000-0000-4000-8000-000000000002';
const siblingRelease = 'd0000000-0000-4000-8000-000000000003';

async function fixture(t: TestContext) {
  const db = new URL(databaseUrl!);
  const databases = new pg.Pool({ connectionString: db.href });
  const name = 'rc_' + randomUUID().replaceAll('-', '');
  await databases.query(`CREATE DATABASE ${name}`);
  db.pathname = '/' + name;
  const pool = new pg.Pool({ connectionString: db.href });
  const importEnv = await importEmptyPreprod(pool);
  const artifacts = openPagesArtifacts({
    PAGES_ARTIFACTS: 'on', DATABASE_URL: db.href, ...importEnv, PUBLIC_URL: site, PAGES_RAW_BASE: rawBase,
    PAGES_SESSION_DATABASE_URL: db.href, OIDC_ISSUER: issuer,
    PAGES_V1_S3_ENDPOINT: 'http://127.0.0.1:9', PAGES_V1_S3_REGION: 'test', PAGES_V1_S3_BUCKET: 'pages',
    PAGES_V1_S3_WRITER_ACCESS_KEY: 'writer', PAGES_V1_S3_READER_ACCESS_KEY: 'reader',
    PAGES_V1_S3_WRITER_SECRET_KEY: 'writer-signing-test-value', PAGES_V1_S3_READER_SECRET_KEY: 'reader-signing-test-value',
    READER_TICKET_HMAC_KEY: secret.toString('hex'),
  });
  assert.ok(artifacts);
  await artifacts.ready();
  const actor = (sub: string): SiteActor => ({
    iss: issuer, sub, email: `${sub}@example.test`, name: sub, exp: Date.now() / 1000 + 3600, emailVerified: true, admin: false,
  });
  const owner = actor('owner');
  const viewer = actor('viewer');
  const other = actor('other');
  for (const a of [owner, viewer, other]) {
    await pool.query(
      `INSERT INTO pages_app.artifact_principals (storage_scope_id, actor_id, display_name, email, approved)
       VALUES ($1,$2,$3,$4,true) ON CONFLICT DO NOTHING`,
      [storageScopeId, userKeyFor(a.iss, a.sub), a.name, a.email]);
  }
  t.after(async () => {
    try {
      await artifacts.close();
      await pool.end();
      // Pool shutdown can resolve while PostgreSQL is still closing its sessions.
      // A normal drop lets those sessions disconnect without terminating them.
      await databases.query(`DROP DATABASE ${name}`);
    } finally {
      await databases.end();
    }
  });
  const seed = async (id: string, releaseId: string, title: string, current: boolean) => {
    await pool.query(
      `INSERT INTO artifacts.artifacts (id,storage_scope_id,owner_id,binding_name,metadata)
       VALUES ($1,$2,$3,$4,$5)`,
      [id, storageScopeId, principalOf(owner), title, JSON.stringify({ title })]);
    const manifest = JSON.stringify({ files: [{ path: 'index.html', mimeType: 'text/html', digest: 'x'.repeat(64), size: 1 }] });
    await pool.query('INSERT INTO artifacts.releases (id,artifact_id,manifest,manifest_digest) VALUES ($1,$2,$3,$4)',
      [releaseId, id, manifest, createHash('sha256').update(manifest).digest('hex')]);
    if (current) await pool.query('INSERT INTO artifacts.artifact_current (artifact_id,release_id) VALUES ($1,$2)', [id, releaseId]);
  };
  await seed(artifactId, releaseA, 'Page', true);
  await seed(siblingId, siblingRelease, 'Sibling', true);
  // Nominative read grants for the two readers (the Pages scopes stay restricted).
  for (const a of [viewer, other]) {
    await pool.query('INSERT INTO artifacts.artifact_access (artifact_id,principal_id,permission) VALUES ($1,$2,$3)',
      [artifactId, principalOf(a), 'read']);
    await pool.query('INSERT INTO artifacts.artifact_access (artifact_id,principal_id,permission) VALUES ($1,$2,$3)',
      [siblingId, principalOf(a), 'read']);
  }
  const reader = createPagesReader(artifacts.readerHost, site, secret);
  return { pool, reader, owner, viewer, other };
}

test('reader consent is keyed on the pages.read scope version and survives releases',
  { skip: !databaseUrl && 'Run test-pages-db' }, async (t) => {
    const { pool, reader, owner, viewer, other } = await fixture(t);
    const viewerId = principalOf(viewer);
    const otherId = principalOf(other);

    // No consent yet: the gate refuses the reader.
    assert.equal((await reader.evaluateGate(artifactId, viewerId)).allowed, false);
    assert.equal((await reader.gate(artifactId, viewer))?.consentRequired, true);

    // Consent given on release A.
    assert.equal(await reader.grant(artifactId, releaseA, viewer), 'granted');
    assert.equal((await reader.evaluateGate(artifactId, viewerId)).allowed, true);
    assert.equal((await reader.gate(artifactId, viewer))?.consentRequired, false);
    const rows = await pool.query<{ scope_id: string; scope_version: string }>(
      'SELECT scope_id, scope_version FROM artifacts.reader_consents WHERE reader_account_id=$1 AND artifact_id=$2 AND revoked_at IS NULL',
      [viewerId, artifactId]);
    assert.deepEqual(rows.rows, [{ scope_id: readerScope, scope_version: readerScopeVersion }]);

    // A new release B of the same artifact: the consent still holds, no new screen.
    await pool.query('INSERT INTO artifacts.releases (id,artifact_id,manifest,manifest_digest) VALUES ($1,$2,$3,$4)',
      [releaseB, artifactId, '{}', createHash('sha256').update('{}').digest('hex')]);
    await pool.query('UPDATE artifacts.artifact_current SET release_id=$2 WHERE artifact_id=$1', [artifactId, releaseB]);
    assert.equal((await reader.gate(artifactId, viewer))?.releaseId, releaseB);
    assert.equal((await reader.gate(artifactId, viewer))?.consentRequired, false);
    assert.equal((await reader.evaluateGate(artifactId, viewerId)).allowed, true);

    // A different artifact still requires its own consent.
    assert.equal((await reader.evaluateGate(siblingId, viewerId)).allowed, false);
    assert.equal((await reader.gate(siblingId, viewer))?.consentRequired, true);
    assert.equal(await reader.grant(siblingId, siblingRelease, viewer), 'granted');
    assert.equal((await reader.evaluateGate(siblingId, viewerId)).allowed, true);

    // Another reader still needs their own consent.
    assert.equal((await reader.evaluateGate(artifactId, otherId)).allowed, false);
    assert.equal((await reader.gate(artifactId, other))?.consentRequired, true);

    // Revocation still works and is scoped to the artifact.
    assert.equal(await reader.revoke(artifactId, viewer), true);
    assert.equal((await reader.evaluateGate(artifactId, viewerId)).allowed, false);
    assert.equal((await reader.gate(artifactId, viewer))?.consentRequired, true);
    assert.equal((await reader.evaluateGate(siblingId, viewerId)).allowed, true);
    const revoked = await pool.query('SELECT count(*)::int AS n FROM artifacts.reader_consents WHERE reader_account_id=$1 AND artifact_id=$2 AND revoked_at IS NOT NULL',
      [viewerId, artifactId]);
    assert.equal(revoked.rows[0]?.n, 1);

    // Re-grant after revoke mints a fresh row and works again on the new release.
    assert.equal(await reader.grant(artifactId, releaseB, viewer), 'granted');
    assert.equal((await reader.evaluateGate(artifactId, viewerId)).allowed, true);
    assert.equal((await reader.gate(artifactId, viewer))?.consentRequired, false);

    // The owner is never exempt: no author bypass was added.
    assert.equal((await reader.evaluateGate(artifactId, principalOf(owner))).allowed, false);
  });

test('v1 grant distinguishes unknown pages, unready releases and foreign releases',
  { skip: !databaseUrl && 'Run test-pages-db' }, async (t) => {
    // M1 witness at the service boundary: each non-granted outcome has its
    // own result (the router maps them to distinct status+code pairs, pinned
    // in reader-grant-codes.test.ts).
    const { pool, reader, viewer } = await fixture(t);
    const unknown = 'c0000000-0000-4000-8000-000000000009';
    assert.equal(await reader.grant(unknown, releaseA, viewer), 'page_not_found');
    // A release committed to a different artifact is a mismatch, even though
    // it is ready.
    assert.equal(await reader.grant(artifactId, siblingRelease, viewer), 'release_mismatch');
    // An artifact whose current release is not ready yet is not visible.
    const pendingArtifact = 'c0000000-0000-4000-8000-000000000004';
    const pendingRelease = 'd0000000-0000-4000-8000-000000000004';
    await pool.query(
      `INSERT INTO artifacts.artifacts (id,storage_scope_id,owner_id,binding_name,metadata)
       VALUES ($1,$2,$3,$4,$5)`,
      [pendingArtifact, storageScopeId, principalOf(viewer), 'pending', JSON.stringify({ title: 'Pending' })]);
    const manifest = JSON.stringify({ files: [] });
    await pool.query('INSERT INTO artifacts.releases (id,artifact_id,manifest,manifest_digest) VALUES ($1,$2,$3,$4)',
      [pendingRelease, pendingArtifact, manifest, createHash('sha256').update(manifest).digest('hex')]);
    await pool.query(`UPDATE artifacts.releases SET state='retired' WHERE id=$1`, [pendingRelease]);
    await pool.query('INSERT INTO artifacts.artifact_current (artifact_id,release_id) VALUES ($1,$2)',
      [pendingArtifact, pendingRelease]);
    assert.equal(await reader.grant(pendingArtifact, pendingRelease, viewer), 'release_not_visible');
  });
