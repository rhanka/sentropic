import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import type { FilesReport } from '../server/app.ts';
import { userKeyFor } from '../server/adapters/s3.ts';
import { createPagesArtifactRoutes } from '../server/v1/artifact-routes.ts';
import { MissingBlobError } from '../server/v1/reader.ts';
import { importEmptyPreprod } from './fixtures/v0/empty-import.ts';
import { sameOrigin, site } from './fixtures/v0/server-http.ts';

const testDatabaseUrl = process.env.DATABASE_URL;

test('Pages pins artifacts 0.2.40 and detects browser upload by capability, not by version string', async () => {
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(manifest.dependencies['@sentropic/artifacts'], '0.2.40');
  const { pagesBrowserUploadCapable, pagesBrowserUploadEnabled } = await import('../server/v1/artifacts.ts');
  const { maxFileBytes, maxFiles, maxReleaseBytes } = await import('../core/src/ports/profile.ts');
  // The installed package admits the advertised budgets.
  assert.equal(pagesBrowserUploadCapable(), true);
  assert.equal(pagesBrowserUploadEnabled('on'), true);
  for (const value of [undefined, '', 'off', 'true', 'ON']) assert.equal(pagesBrowserUploadEnabled(value), false);
  // A later release that keeps or raises the budgets stays enabled.
  assert.equal(pagesBrowserUploadEnabled('on', { maxFiles: maxFiles * 2, maxFileBytes: maxFileBytes * 2, maxTotalBytes: maxReleaseBytes * 2 }), true);
  // A release with smaller budgets or no limits export disables it.
  assert.equal(pagesBrowserUploadEnabled('on', { maxFiles: maxFiles - 1, maxFileBytes, maxTotalBytes: maxReleaseBytes }), false);
  assert.equal(pagesBrowserUploadEnabled('on', { maxFiles, maxFileBytes: maxFileBytes - 1, maxTotalBytes: maxReleaseBytes }), false);
  assert.equal(pagesBrowserUploadEnabled('on', { maxFiles, maxFileBytes, maxTotalBytes: maxReleaseBytes - 1 }), false);
  assert.equal(pagesBrowserUploadEnabled('on', {}), false);
  assert.equal(pagesBrowserUploadEnabled('on', { maxFiles: '120', maxFileBytes, maxTotalBytes: maxReleaseBytes }), false);
  assert.equal(pagesBrowserUploadEnabled('on', { maxFiles, maxFileBytes: '33554432', maxTotalBytes: maxReleaseBytes }), false);
  // Non-finite numbers are not admissible budgets.
  assert.equal(pagesBrowserUploadEnabled('on', { maxFiles: Number.POSITIVE_INFINITY, maxFileBytes, maxTotalBytes: maxReleaseBytes }), false);
  assert.equal(pagesBrowserUploadEnabled('on', { maxFiles, maxFileBytes: Number.NaN, maxTotalBytes: maxReleaseBytes }), false);
  assert.equal(pagesBrowserUploadEnabled('on', { maxFiles, maxFileBytes, maxTotalBytes: Number.POSITIVE_INFINITY }), false);
});

test('Pages installs the artifacts database twice and commits a replayable S3 publication receipt', {
  skip: !testDatabaseUrl && 'needs the pinned Pages PostgreSQL runner',
}, async (t) => {
  const { openPagesArtifacts } = await import('../server/v1/artifacts.ts');
  const { Pool } = createRequire(new URL('../package.json', import.meta.url))('pg') as
    typeof import('pg');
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
      res.end();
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
  assert.equal(firstInstall.length, 10);
  assert.equal(firstInstall.at(-1)?.filename, '0014_db_blob_placement.sql');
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
  assert.equal(writes.length, 1);
  assert.match(writes[0], /^\/pages\/artifacts\/pages-preprod\/blobs\/sha256\/[a-f0-9]{64}$/);
  const key = writes[0].slice('/pages/'.length);
  const opened = await host.rawBlobs.openBlobBody(key);
  const stored: Uint8Array[] = [];
  for await (const chunk of opened.stream) stored.push(chunk);
  assert.deepEqual(Buffer.concat(stored), objects.get(writes[0]));
  assert.match(reads.at(-1)!, /Credential=reader\//);
  const requests = reads.length;
  await assert.rejects(host.rawBlobs.openBlobBody(key.replace('pages-preprod', 'pages-prod')), MissingBlobError);
  assert.equal(reads.length, requests, 'a key outside the scope never reaches S3');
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
  assert.equal(writes.length, 1);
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
      route(new Request(site + '/api/artifacts_' + name, { method: 'POST', headers: sameOrigin(site) }), async (take) => take(args, () => {}));
    const rpc = async (name: string, args: Record<string, unknown>) => {
      const response = await route(new Request(site + endpoint, { method: 'POST', headers: { Authorization: 'Bearer fixture' } }),
        async (take) => take({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'artifacts_' + name, arguments: args } }, () => {}));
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
    const repeatedChallenge = await browser('delete', deleteArgs);
    assert.equal(repeatedChallenge?.status, 409);
    assert.equal((await repeatedChallenge?.json()).error.details.confirmationRef, confirmationRef);
    const wrongKey = await rpc('delete', { ...deleteArgs, idempotencyKey: 'confirm-deletion-other', confirmationRef });
    assert.equal(wrongKey.isError, true);
    assert.equal(wrongKey.structuredContent.error?.code, 'confirmation_invalid');
    const confirm = (method: string) => route(new Request(managementUrl, { method, headers: sameOrigin(site) }), async (take) => take({}, () => {}));
    const asked = await confirm('GET');
    assert.equal(asked?.status, 200);
    const { rows: [{ title }] } = await db.query("SELECT metadata->>'title' AS title FROM artifacts.artifacts WHERE id=$1", [artifactId]);
    const name = title ? `<p><strong>${title}</strong></p>` : '';
    assert.ok((await asked!.text()).includes(`</svg>Supprimer la page ?</h1>${name}<p><small>${artifactId}</small></p>`));
    assert.equal((await confirm('POST'))?.status, 204);
    assert.match(await (await confirm('GET'))!.text(), /<\/svg>Accord enregistré<\/h1>/);
    const deleted = await rpc('delete', { ...deleteArgs, confirmationRef });
    assert.equal(deleted.isError, false, JSON.stringify(deleted));
    assert.equal(deleted.structuredContent.output.terminal, true);
    assert.equal((await confirm('POST'))?.status, 404);
  });
});

test('the page survey counts the current release first, unusable entries and new store header names', {
  skip: !testDatabaseUrl && 'needs the pinned Pages PostgreSQL runner',
}, async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] }); // the 60 s survey/sweep interval is ticked by hand below
  const { openPagesArtifacts } = await import('../server/v1/artifacts.ts');
  const { Pool } = createRequire(new URL('../package.json', import.meta.url))('pg') as typeof import('pg');
  const admin = new Pool({ connectionString: testDatabaseUrl });
  try {
    await admin.query('CREATE DATABASE pages_pa2');
  } finally {
    await admin.end();
  }
  const databaseUrl = new URL('/pages_pa2', testDatabaseUrl).href;
  const db = new Pool({ connectionString: databaseUrl });
  t.after(() => db.end());
  const importEnv = await importEmptyPreprod(db);

  const objects = new Map<string, Buffer>();
  let probeHeader = false;
  const s3 = createServer(async (req, res) => {
    const key = new URL(req.url!, 'http://storage').pathname;
    if (req.method === 'PUT') {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      objects.set(key, Buffer.concat(chunks));
      res.end();
    } else if (req.method === 'GET' && objects.has(key)) {
      if (probeHeader) res.setHeader('x-survey-probe', '1');
      res.end(objects.get(key));
    } else {
      res.writeHead(404, { 'Content-Type': 'application/xml' }).end('<Error><Code>NoSuchKey</Code></Error>');
    }
  }).listen(0, '127.0.0.1');
  t.after(() => { s3.close(); });
  await once(s3, 'listening');
  const address = s3.address();
  assert.ok(address && typeof address !== 'string');

  const reports: FilesReport[] = [];
  const logs: string[] = [];
  const env = {
    PAGES_ARTIFACTS: 'on', DATABASE_URL: databaseUrl, ...importEnv,
    PUBLIC_URL: 'https://preprod.pages.sent-tech.ca', OIDC_ISSUER: 'https://auth.sent-tech.ca',
    READER_TICKET_HMAC_KEY: 'ab'.repeat(32),
    PAGES_V1_S3_ENDPOINT: `http://127.0.0.1:${address.port}`, PAGES_V1_S3_REGION: 'bhs', PAGES_V1_S3_BUCKET: 'pages',
    PAGES_V1_S3_WRITER_ACCESS_KEY: 'writer', PAGES_V1_S3_WRITER_SECRET_KEY: 'test-writer-secret',
    PAGES_V1_S3_READER_ACCESS_KEY: 'reader', PAGES_V1_S3_READER_SECRET_KEY: 'test-reader-secret',
  };
  const host = openPagesArtifacts(env, (line) => logs.push(line), (event) => reports.push(event));
  assert.ok(host);
  t.after(() => host.close());
  await host.ready();
  const actor = {
    iss: env.OIDC_ISSUER, sub: 'survey-owner', name: 'Owner', email: 'owner@example.test', emailVerified: true,
    exp: Math.floor(Date.now() / 1000) + 600, admin: false, scopes: ['pages:artifacts:read', 'pages:artifacts:write'],
  };
  await host.recordSignIn(actor);
  const ensured = await host.handle({ method: 'POST', path: '/ensure',
    body: { bindingName: 'survey-page', idempotencyKey: 'survey-ensure' } }, actor);
  assert.equal(ensured.status, 201, JSON.stringify(ensured.body));
  const { artifactId } = (ensured.body as { output: { artifactId: string } }).output;
  const noPlace = ' <p>survey</p>';
  const publish = async (idempotencyKey: string, expectedCurrentReleaseId: string | null) => {
    const result = await host.handle({ method: 'POST', path: '/publish', body: { artifactId, idempotencyKey,
      expectedCurrentReleaseId, files: [{ path: 'index.html', mimeType: 'text/html', text: noPlace }] } }, actor);
    assert.equal(result.status, 201, JSON.stringify(result.body));
    return (result.body as { output: { releaseId: string } }).output.releaseId;
  };
  const first = await publish('survey-first', null);
  await publish('survey-second', first);
  const manifest = JSON.parse((await db.query<{ manifest: string }>(
    'SELECT manifest FROM artifacts.releases WHERE id = $1', [first])).rows[0].manifest);
  manifest.files.push({ path: 'extra.html', mimeType: 'text/html' });
  await db.query('UPDATE artifacts.releases SET manifest = $1 WHERE id = $2', [JSON.stringify(manifest), first]);

  await host.runSurvey();
  const hex = createHash('sha256').update(noPlace).digest('hex');
  assert.deepEqual(reports.filter(event => event.kind === 'no-place'),
    [{ kind: 'no-place', pageId: artifactId, reason: 'no-text', current: true }]);
  const survey = reports.find(event => event.kind === 'survey');
  assert.ok(survey?.kind === 'survey');
  assert.deepEqual({ files: survey.files, ok: survey.ok, utf16: survey.utf16, no_text: survey.no_text, unread: survey.unread },
    { files: 1, ok: 0, utf16: 0, no_text: 1, unread: 1 });
  assert.ok(survey.names.includes('date'), survey.names.join(','));

  probeHeader = true;
  const opened = await host.rawBlobs.openBlobBody(`artifacts/pages-preprod/blobs/sha256/${hex}`);
  const chunks: Uint8Array[] = [];
  for await (const chunk of opened.stream) chunks.push(chunk);
  assert.deepEqual(Buffer.concat(chunks), Buffer.from(noPlace));
  assert.deepEqual(reports.filter(event => event.kind === 'store-header'),
    [{ kind: 'store-header', name: 'x-survey-probe' }]);

  await db.query(`UPDATE artifacts.artifacts SET terminal_deleted_at = statement_timestamp(),
    lifecycle_state = 'deleted' WHERE id = $1`, [artifactId]);
  reports.length = 0;
  await host.runSurvey();
  assert.deepEqual(reports.map(event => event.kind), ['survey']);
  const afterDelete = reports[0];
  assert.ok(afterDelete.kind === 'survey' && afterDelete.files === 0 && afterDelete.unread === 0, JSON.stringify(afterDelete));

  // The production start: only the 60 s interval reaching the survey counts here.
  reports.length = 0;
  logs.length = 0;
  const surveys = () => reports.filter(event => event.kind === 'survey').length;
  const turn = () => new Promise<void>((resolveTurn) => setImmediate(resolveTurn));
  const until = async (done: () => boolean) => {
    // The database answers in real time: a number of turns says nothing on a busy runner.
    const end = performance.now() + 10_000;
    while (!done() && performance.now() < end) await turn();
  };
  await db.query(`UPDATE pages_app.v0_import_completions SET page_count = page_count + 1
    WHERE storage_scope_id = 'pages-preprod'`);
  t.mock.timers.tick(60_000);
  await until(() => logs.includes('Pages Artifacts upload sweep failed'));
  for (let i = 0; i < 50; i += 1) await turn();
  assert.equal(surveys(), 0, 'a failed ready() starts no survey');
  await db.query(`UPDATE pages_app.v0_import_completions SET page_count = page_count - 1
    WHERE storage_scope_id = 'pages-preprod'`);
  t.mock.timers.tick(60_000);
  await until(() => surveys() === 1);
  assert.equal(surveys(), 1, 'the next tick retries ready() and counts once');
  const counted = reports[0];
  assert.ok(counted.kind === 'survey' && counted.files === 0 && counted.unread === 0, JSON.stringify(counted));
  t.mock.timers.tick(60_000);
  for (let i = 0; i < 50; i += 1) await turn();
  assert.equal(surveys(), 1, 'later ticks never count a second time');

  await host.close();
  const seen = reports.length;
  await host.runSurvey();
  assert.equal(reports.length, seen, 'a stopped survey reports nothing');
});
