import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { userKeyFor } from '../server/adapters/s3.ts';
import { createPagesArtifactRoutes } from '../server/v1/artifact-routes.ts';
import { importEmptyPreprod } from './fixtures/v0/empty-import.ts';
import { sameOrigin, site } from './fixtures/v0/server-http.ts';

const testDatabaseUrl = process.env.DATABASE_URL;

test('the standalone Pages installation pins artifacts to the sibling workspace', () => {
  const read = (path: string) => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
  const dependency = '@sentropic/artifacts';
  assert.equal(read('../package.json').dependencies[dependency], 'file:../artifacts');
  const locked = read('../package-lock.json').packages[`node_modules/${dependency}`];
  assert.equal(locked.resolved, 'file:../artifacts');
  // N5: the lock must resolve the workspace version that carries the pinned
  // streaming contract; agreement alone would also bless an older install.
  assert.equal(locked.version, '0.2.31');
  assert.equal(locked.version, read('../node_modules/@sentropic/artifacts/package.json').version);
});

test('Pages installs the artifacts database twice and commits a replayable S3 publication receipt', {
  skip: !testDatabaseUrl && 'needs the pinned Pages PostgreSQL runner',
}, async (t) => {
  const { openPagesArtifacts } = await import('../server/v1/artifacts.ts');
  const { Pool } = createRequire(new URL('../server/comments/package.json', import.meta.url))('pg') as
    typeof import('../server/comments/node_modules/@types/pg/index.d.ts');
  const admin = new Pool({ connectionString: testDatabaseUrl });
  try {
    await admin.query('CREATE DATABASE pages_pa1');
  } finally {
    await admin.end();
  }
  const databaseUrl = new URL('/pages_pa1', testDatabaseUrl).href;
  const db = new Pool({ connectionString: databaseUrl });
  t.after(() => db.end());
  const importEnv = await importEmptyPreprod(db);
  await importEmptyPreprod(db);

  const objects = new Map<string, Buffer>();
  const writes: string[] = [];
  const reads: string[] = [];
  let beforeWrite: (() => Promise<unknown>) | undefined;
  const s3 = createServer(async (req, res) => {
    const key = new URL(req.url!, 'http://storage').pathname;
    if (req.method === 'PUT') {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      objects.set(key, Buffer.concat(chunks));
      writes.push(key);
      await beforeWrite?.();
      res.setHeader('x-amz-version-id', 'v1').end();
    } else if (req.method === 'GET' && objects.has(key)) {
      reads.push(req.headers.authorization ?? '');
      res.end(objects.get(key));
    } else {
      res.writeHead(404, { 'Content-Type': 'application/xml' }).end('<Error><Code>NoSuchKey</Code></Error>');
    }
  }).listen(0, '127.0.0.1');
  t.after(() => { s3.close(); });
  await once(s3, 'listening');
  const address = s3.address();
  assert.ok(address && typeof address !== 'string');

  const env = {
    PAGES_ARTIFACTS: 'on', DATABASE_URL: databaseUrl, ...importEnv,
    PUBLIC_URL: 'https://preprod.pages.sent-tech.ca', OIDC_ISSUER: 'https://auth.sent-tech.ca',
    PAGES_MAX_PAGES_PER_USER: '1',
    READER_TICKET_HMAC_KEY: 'ab'.repeat(32),
    PAGES_V1_S3_ENDPOINT: `http://127.0.0.1:${address.port}`, PAGES_V1_S3_REGION: 'bhs', PAGES_V1_S3_BUCKET: 'pages',
    PAGES_V1_S3_WRITER_ACCESS_KEY: 'writer', PAGES_V1_S3_WRITER_SECRET_KEY: 'test-writer-secret',
    PAGES_V1_S3_READER_ACCESS_KEY: 'reader', PAGES_V1_S3_READER_SECRET_KEY: 'test-reader-secret',
  };
  assert.equal(openPagesArtifacts({ ...env, PAGES_ARTIFACTS: undefined }), undefined);
  const open = async () => {
    const host = openPagesArtifacts(env);
    assert.ok(host);
    t.after(() => host.close());
    await host.ready();
    return host;
  };
  const journal = async () => (await db.query(`SELECT filename, sha256, applied_at FROM pages_app.schema_migrations
    WHERE package = 'artifacts' ORDER BY filename`)).rows;
  const host = await open();
  const firstInstall = await journal();
  assert.equal(firstInstall.length, 11);
  assert.equal(firstInstall.at(-1)?.filename, '0015_stage_blob_intents.sql');
  // E1 — the production Pages schema must accept the `stage-blob` intent kind
  // the staged edit path records before staging; only 0015 widens the CHECK.
  const stagedIntentId = randomUUID();
  await db.query(`INSERT INTO artifacts.object_intents (id, kind, payload)
    VALUES ($1, 'stage-blob', $2::jsonb)`, [stagedIntentId, JSON.stringify({ artifactId: 'probe' })]);
  const recordedIntent = await db.query(
    'SELECT kind, state FROM artifacts.object_intents WHERE id = $1', [stagedIntentId]);
  assert.deepEqual(recordedIntent.rows[0], { kind: 'stage-blob', state: 'pending' });
  await db.query('DELETE FROM artifacts.object_intents WHERE id = $1', [stagedIntentId]);
  const restarted = await open();
  assert.deepEqual(await journal(), firstInstall);

  const actor = {
    iss: env.OIDC_ISSUER, sub: 'lot-one-owner', name: 'Owner', email: 'owner@example.test', emailVerified: true,
    exp: Math.floor(Date.now() / 1000) + 600, admin: false,
    scopes: ['pages:artifacts:read', 'pages:artifacts:write'],
  };
  const ensure = { method: 'POST', path: '/ensure', body: { bindingName: 'first-page', idempotencyKey: 'ensure-first' } };
  assert.equal((await host.handle(ensure, actor)).status, 403);
  await host.recordSignIn(actor);
  assert.equal((await host.handle(ensure, { ...actor, scopes: ['pages:artifacts:read'] })).status, 403);
  const ensuredTogether = await Promise.all([host.handle(ensure, actor), restarted.handle({
    ...ensure, body: { bindingName: 'second-page', idempotencyKey: 'ensure-second' },
  }, actor)]);
  assert.deepEqual(ensuredTogether.map(({ status }) => status).sort(), [201, 409], JSON.stringify(ensuredTogether));
  const ensured = ensuredTogether.find(({ status }) => status === 201)!;
  const { artifactId } = (ensured.body as { output: { artifactId: string } }).output;
  for (const principalId of ['sentropic:public', 'sentropic:platform', userKeyFor(actor.iss, actor.sub)]) {
    const sharing = await host.handle({ method: 'POST', path: '/set_access',
      body: { artifactId, action: 'grant', principalId, idempotencyKey: 'deny-wide' } }, actor);
    assert.equal(sharing.status, 403);
  }
  const publish = { method: 'POST', path: '/publish', body: {
    artifactId, idempotencyKey: 'first-release', expectedCurrentReleaseId: null,
    files: [{ path: 'index.html', mimeType: 'text/html', text: '<!doctype html><title>First release</title>' }],
  } };
  const published = await host.handle(publish, actor);
  assert.equal(published.status, 201, JSON.stringify(published.body));
  const { output, commitState, replayed } = published.body as {
    output: { releaseId: string; stableUrl: string; versionUrl: string }; commitState: string; replayed: boolean;
  };
  assert.equal(commitState, 'committed');
  assert.equal(replayed, false);
  assert.match(output.releaseId, /^[a-f0-9-]{36}$/);
  assert.equal(output.stableUrl, `https://${artifactId}.preprod.pages.sent-tech.ca/`);
  assert.equal(output.versionUrl, `https://${output.releaseId}.preprod.pages.sent-tech.ca/`);
  assert.equal(writes.length, 3);
  // N4: pinned publication establishes its authoritative cutover before the
  // first pinned blob, so no pinned release can predate the boundary.
  assert.equal(writes[0], '/pages/artifacts/pages-preprod/pin-cutover.json');
  assert.match(JSON.parse(objects.get(writes[0])!.toString()).cutoverAt, /^[0-9]{4}-[0-9]{2}-[0-9]{2}T/);
  assert.match(writes[1], /^\/pages\/artifacts\/pages-preprod\/blobs\/sha256\/[a-f0-9]{64}$/);
  assert.equal(writes[2], `/pages/artifacts/pages-preprod/releases/${output.releaseId}/versions.json`);
  assert.deepEqual(JSON.parse(objects.get(writes[2])!.toString()), { releaseId: output.releaseId, refs: {
    'index.html': { versionId: 'v1', sha256: `sha256:${writes[1].split('/').at(-1)}`,
      byteLength: objects.get(writes[1])!.length },
  } });
  const key = writes[1].slice('/pages/'.length);
  assert.deepEqual(Buffer.from((await host.rawBlobs.getBlob(key))!), objects.get(writes[1]));
  assert.match(reads.at(-1)!, /Credential=reader\//);
  assert.equal(await host.rawBlobs.getBlob(key.replace('pages-preprod', 'pages-prod')), undefined);
  const receipts = async () => (await db.query('SELECT * FROM artifacts.operation_receipts ORDER BY internal_key')).rows;
  const committed = await receipts();
  assert.equal(committed.length, 2);
  assert.match(JSON.stringify(committed), new RegExp(output.releaseId));
  assert.equal((await db.query('SELECT release_id FROM artifacts.artifact_current WHERE artifact_id = $1', [artifactId])).rows[0].release_id,
    output.releaseId);
  assert.equal((await db.query('SELECT placement FROM artifacts.blobs')).rows[0].placement, 'object');

  const replay = await restarted.handle(publish, actor);
  assert.equal(replay.status, 201, JSON.stringify(replay.body));
  assert.deepEqual(replay.body, { ...published.body as object, replayed: true,
    invocationId: (replay.body as { invocationId: string }).invocationId });
  assert.equal(writes.length, 3);
  beforeWrite = () => db.query('UPDATE pages_app.artifact_principals SET approved = false WHERE actor_id = $1',
    [userKeyFor(actor.iss, actor.sub)]);
  const revokedDuringWrite = await restarted.handle({ ...publish, body: {
    ...publish.body, expectedCurrentReleaseId: output.releaseId, idempotencyKey: 'next-release',
    files: [{ path: 'index.html', mimeType: 'text/html', text: '<!doctype html><title>Next release</title>' }],
  } }, actor);
  assert.equal(revokedDuringWrite.status, 403, JSON.stringify(revokedDuringWrite.body));
  assert.equal((await restarted.handle(publish, actor)).status, 403);
  assert.deepEqual(await receipts(), committed);
  assert.equal((await db.query('SELECT release_id FROM artifacts.artifact_current WHERE artifact_id = $1', [artifactId])).rows[0].release_id,
    output.releaseId);

  await t.test('browser and MCP publish, paginate, revert and confirm deletion on one artifact', async () => {
    beforeWrite = undefined;
    await db.query('UPDATE pages_app.artifact_principals SET approved = true WHERE actor_id = $1', [userKeyFor(actor.iss, actor.sub)]);
    const route = createPagesArtifactRoutes({ ...host, actor: async () => actor });
    const endpoint = '/api/v1/mcp/apps/pages';
    const browser = (name: string, args: Record<string, unknown>) =>
      route(new Request(site + '/api/artifacts_' + name, { method: 'POST', headers: sameOrigin(site) }), async () => args);
    const rpc = async (name: string, args: Record<string, unknown>) => {
      const response = await route(new Request(site + endpoint, { method: 'POST', headers: { Authorization: 'Bearer fixture' } }),
        async () => ({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'artifacts_' + name, arguments: args } }));
      assert.equal(response?.status, 200);
      return (await response?.json()).result;
    };
    const a = output.releaseId;
    const publication = { ...publish.body, expectedCurrentReleaseId: a, idempotencyKey: 'edition-b',
      files: [{ path: 'index.html', mimeType: 'text/html', text: '<!doctype html><title>Edition B</title>' }] };
    const bResult = await rpc('publish_bundle_v2', publication);
    assert.equal(bResult.isError, false, JSON.stringify(bResult));
    const b = bResult.structuredContent.output.releaseId;
    assert.notEqual(a, b);
    assert.equal(bResult.structuredContent.output.artifactId, artifactId);
    const stale = await browser('publish_bundle_v2', { ...publication, idempotencyKey: 'stale-edition' });
    assert.equal(stale?.status, 409);

    const history = await browser('list_versions', { artifactId, limit: 1 });
    const latest = (await history?.json()).output;
    assert.equal(latest.currentReleaseId, b);
    assert.deepEqual(latest.versions.map((version: { releaseId: string }) => version.releaseId), [b]);
    assert.equal(latest.versions[0].isCurrent, true);
    const older = (await rpc('list_versions', { artifactId, cursor: latest.nextCursor })).structuredContent.output;
    assert.deepEqual(older.versions.map((version: { releaseId: string }) => version.releaseId), [a]);

    const reverted = await browser('revert', { artifactId, targetReleaseId: a,
      expectedCurrentReleaseId: b, idempotencyKey: 'browser-revert' });
    assert.equal(reverted?.status, 201);
    const c = (await reverted?.json()).output.releaseId;
    const next = await rpc('revert', { artifactId, targetReleaseId: b, expectedCurrentReleaseId: c, idempotencyKey: 'mcp-revert' });
    assert.equal(next.isError, false, JSON.stringify(next));
    const d = next.structuredContent.output.releaseId;
    const lineage = (await rpc('list_versions', { artifactId })).structuredContent.output.versions;
    assert.equal(lineage[0].isCurrent, true);
    assert.equal(lineage[0].releaseId, d);
    assert.equal(lineage[0].parentReleaseId, c);
    assert.equal(lineage[0].revertedFromReleaseId, b);

    const deleteArgs = { artifactId, expectedCurrentReleaseId: d, idempotencyKey: 'confirm-deletion' };
    const challenged = await browser('delete', deleteArgs);
    assert.equal(challenged?.status, 409);
    const { confirmationRef, managementUrl } = (await challenged?.json()).error.details;
    const premature = await rpc('delete', { ...deleteArgs, confirmationRef });
    assert.equal(premature.isError, true);
    const confirm = (method: string) => route(new Request(managementUrl, { method, headers: sameOrigin(site) }), async () => ({}));
    assert.equal((await confirm('GET'))?.status, 200);
    assert.equal((await confirm('POST'))?.status, 204);
    const deleted = await rpc('delete', { ...deleteArgs, confirmationRef });
    assert.equal(deleted.isError, false, JSON.stringify(deleted));
    assert.equal(deleted.structuredContent.output.terminal, true);
    assert.equal((await confirm('POST'))?.status, 404);
  });
});
