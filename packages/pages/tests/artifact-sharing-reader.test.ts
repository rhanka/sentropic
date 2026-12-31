import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test, type TestContext } from 'node:test';
import pg from 'pg';
import { PLATFORM_PRINCIPAL, PUBLIC_PRINCIPAL } from '@sentropic/artifacts/server/access';
import { createOidcSession } from '../server/adapters/oidc.ts';
import { createPagesServer } from '../server/app.ts';
import type { SiteActor } from '../server/ports.ts';
import { openPagesArtifacts } from '../server/v1/artifacts.ts';
import { createArtifactCommentsAuthority } from '../server/v1/comments-authority.ts';
import { deployEntries } from '../server/v1/migrations/deploy.ts';
import { buildInstallScript } from '../server/v1/migrations/runner.ts';
import { createPublicPages } from '../server/v1/public-pages.ts';
import { rulesRevision } from '../server/v1/public-rules.ts';
import { createPagesReader } from '../server/v1/reader.ts';
import { createPagesSharing, principalOf } from '../server/v1/sharing.ts';
import { startFakeIdp } from './fixtures/v0/oidc.ts';
import { importEmptyPreprod } from './fixtures/v0/empty-import.ts';
import { client, cookie, grantName, nonceName, rawBase, readPublishedPage, sameOrigin, signIn, site, streamPublish, withoutLinkScript } from './fixtures/v0/server-http.ts';

const databaseUrl = process.env.DATABASE_URL;
const storageScopeId = 'pages-preprod';
const secret = Buffer.alloc(32, 2);
const id = 'a0000000-0000-4000-8000-000000000001';
const sibling = 'a0000000-0000-4000-8000-000000000002';
const original = 'b0000000-0000-4000-8000-000000000001';
const other = 'b0000000-0000-4000-8000-000000000003';
const ownerEmail = 'owner@example.test';
const readerEmail = 'invitee@example.test';
// Main discovery claims (wellknown-handler): no approved, account_status or status.
const mainClaims = ['sub', 'aud', 'iss', 'exp', 'iat', 'nonce', 'auth_time', 'acr', 'amr', 'email', 'email_verified', 'name', 'tid'];
const adminEmail = 'admin@example.test';

async function fixture(t: TestContext, { publicPages = false, claimsSupported }: { publicPages?: boolean; claimsSupported?: string[] } = {}) {
  const db = new URL(databaseUrl!);
  const databases = new pg.Pool({ connectionString: db.href });
  const name = 'pa3_' + randomUUID().replaceAll('-', '');
  await databases.query(`CREATE DATABASE ${name}`);
  db.pathname = '/' + name;
  const pool = new pg.Pool({ connectionString: db.href });
  const importEnv = await importEmptyPreprod(pool);
  const close: (() => Promise<void>)[] = [];
  t.after(async () => {
    try {
      await Promise.all(close.map((stop) => stop()));
      await pool.end();
      // Pool shutdown can resolve while PostgreSQL is still closing its sessions.
      // A normal drop lets those sessions disconnect without terminating them.
      await databases.query(`DROP DATABASE ${name}`);
    } finally {
      await databases.end();
    }
  });
  const idp = await startFakeIdp(t, site, 0, claimsSupported);
  const actor = (email: string, admin = false): SiteActor => ({
    iss: idp.issuer, sub: email, email, name: email.split('@')[0], exp: Date.now() / 1000 + 3600, emailVerified: true, admin,
  });
  const owner = actor(ownerEmail);
  const viewer = actor(readerEmail);
  const admin = actor(adminEmail, true);

  const objects = new Map<string, Buffer>();
  const reads: string[] = [];
  const s3 = createServer(async (req, res) => {
    const path = new URL(req.url!, 'http://storage').pathname;
    if (req.method === 'PUT') {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      objects.set(path, Buffer.concat(chunks));
      res.end();
    } else if (req.method === 'GET' && objects.has(path)) {
      reads.push(req.headers.authorization ?? '');
      res.end(objects.get(path));
    } else {
      res.writeHead(404, { 'Content-Type': 'application/xml' }).end('<Error><Code>NoSuchKey</Code></Error>');
    }
  }).listen(0, '127.0.0.1');
  t.after(() => { s3.close(); s3.closeAllConnections(); });
  await once(s3, 'listening');
  const address = s3.address();
  assert.ok(address && typeof address !== 'string');
  const env = {
    PAGES_ARTIFACTS: 'on', DATABASE_URL: db.href, ...importEnv, PUBLIC_URL: site, PAGES_RAW_BASE: rawBase,
    ...(publicPages && { PAGES_PUBLIC_BASE: rawBase }),
    PAGES_SESSION_DATABASE_URL: db.href,
    OIDC_ISSUER: idp.issuer, ADMIN_EMAILS: adminEmail, PAGES_LOOKUP_ATTEMPTS_PER_HOUR: '2',
    PAGES_V1_S3_ENDPOINT: `http://127.0.0.1:${address.port}`, PAGES_V1_S3_REGION: 'test', PAGES_V1_S3_BUCKET: 'pages',
    PAGES_V1_S3_WRITER_ACCESS_KEY: 'writer', PAGES_V1_S3_READER_ACCESS_KEY: 'reader',
    PAGES_V1_S3_WRITER_SECRET_KEY: 'writer-signing-test-value', PAGES_V1_S3_READER_SECRET_KEY: 'reader-signing-test-value',
    SESSION_ENCRYPTION_KEY: '01'.repeat(32),
    READER_TICKET_HMAC_KEY: secret.toString('hex'),
  };
  const artifacts = openPagesArtifacts(env);
  assert.ok(artifacts);
  close.push(artifacts.close);
  if (publicPages) await pool.query(buildInstallScript('pages_app', deployEntries));
  await artifacts.ready();
  for (const [artifactId, title, releaseId] of [[id, 'Page', original], [sibling, 'Sibling', other]] as const) {
    await pool.query('INSERT INTO artifacts.artifacts (id,storage_scope_id,owner_id,binding_name,metadata) VALUES ($1,$2,$3,$4,$5)',
      [artifactId, storageScopeId, principalOf(owner), title, JSON.stringify({ title })]);
    const data = Buffer.from(`<h1>${title} A</h1>`);
    const digest = createHash('sha256').update(data).digest('hex');
    objects.set(`/pages/artifacts/${storageScopeId}/blobs/sha256/${digest}`, data);
    const manifest = JSON.stringify({ files: [{ path: 'index.html', mimeType: 'text/html', digest, size: data.length }] });
    await pool.query('INSERT INTO artifacts.releases (id,artifact_id,manifest,manifest_digest) VALUES ($1,$2,$3,$4)',
      [releaseId, artifactId, manifest, createHash('sha256').update(manifest).digest('hex')]);
    await pool.query('INSERT INTO artifacts.artifact_current (artifact_id,release_id) VALUES ($1,$2)', [artifactId, releaseId]);
    // Stands in for a finished public check of the release.
    if (publicPages) await pool.query(`INSERT INTO pages_app.public_checks (release_id, artifact_id, verdict, rules) VALUES ($1,$2,'ok',$3)`,
      [releaseId, artifactId, rulesRevision]);
  }

  let port = 0;
  async function start() {
    const server = createPagesServer({ env: { ...env } });
    close.push(() => new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
      server.closeAllConnections();
    }));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    port = address.port;
    return client(port);
  }
  const call = await start();
  const login = (actor: SiteActor, claims: Record<string, unknown> = {}) => signIn(call, (url) => idp.authorize(url, {
    claims: { sub: actor.sub, email: actor.email, name: actor.name, ...claims },
  }));
  // INVITEE-PATH section 5 steps 4-5: anonymous page hit -> Pages login -> IdP -> callback.
  async function viaSharedPage(actor: SiteActor, claims: Record<string, unknown> = {}) {
    const anon = await call('/p/' + id);
    assert.equal(anon.status, 302);
    assert.equal(anon.headers.location, '/auth/login?return_to=%2Fp%2F' + id);
    const begun = await call(anon.headers.location!);
    assert.equal(begun.status, 302);
    const callback = await idp.authorize(new URL(begun.headers.location!), {
      claims: { sub: actor.sub, email: actor.email, name: actor.name, email_verified: true, ...claims },
    });
    const signed = await call(callback.pathname + callback.search,
      { headers: { Cookie: cookie(begun.headers, '__Host-pages_preauth') } });
    const entry = signed.headers['set-cookie']?.find((value) => value.startsWith('__Host-pages_session='));
    return { signed, session: entry?.split(';', 1)[0] };
  }
  // The cookie a v0 pod issued before the v1 cutover: same key, no v1 audience.
  async function legacyLogin(actor: SiteActor) {
    const legacy = createOidcSession({ siteOrigin: site, issuer: idp.issuer, sessionEncryptionKey: Buffer.alloc(32, 1) });
    const pair = (response: Response, name: string) =>
      response.headers.getSetCookie().find((value) => value.startsWith(name + '='))!.split(';', 1)[0];
    const begun = await legacy.login(new Request(site + '/auth/login'));
    const callback = await idp.authorize(new URL(begun.headers.get('location')!), {
      claims: { sub: actor.sub, email: actor.email, name: actor.name },
    });
    const signed = await legacy.callback(new Request(callback, { headers: { Cookie: pair(begun, '__Host-pages_preauth') } }));
    const session = pair(signed, '__Host-pages_session');
    assert.equal((await legacy.session(new Request(site, { headers: { Cookie: session } })))?.sub, actor.sub);
    return session;
  }
  const post = (path: string, session: string, body: object) => call(path, {
    method: 'POST', headers: { ...sameOrigin(site), Cookie: session, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  async function setAccess(actor: SiteActor, principalId: string, action: 'grant' | 'revoke') {
    const token = await idp.accessToken({ sub: actor.sub, email: actor.email, email_verified: true,
      aud: site + '/api/v1/mcp/apps/pages', scope: 'pages:artifacts:write' });
    const response = await call('/api/v1/mcp/apps/pages', {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'artifacts_set_access', arguments: {
        artifactId: id, principalId, action, idempotencyKey: randomUUID(), ...(action === 'grant' && { grant: 'read' }),
      } } }),
    });
    assert.equal(response.status, 200, response.body);
    return JSON.parse(response.body).result.isError as boolean;
  }
  async function publishB(session: string) {
    const response = await post('/api/artifacts_publish', session, {
      artifactId: id, expectedCurrentReleaseId: original, idempotencyKey: randomUUID(),
      files: [{ path: 'index.html', mimeType: 'text/html', text: '<h1>Page B</h1>' }],
    });
    assert.equal(response.status, 201, response.body);
    const { releaseId } = JSON.parse(response.body).output;
    assert.notEqual(releaseId, original);
    return releaseId as string;
  }

  const stream = (headers: Record<string, string>, path?: string) =>
    streamPublish(port, headers, Array<Buffer>(8).fill(Buffer.alloc(64 * 1024, 0x61)), { path });

  return { pool, idp, host: artifacts.readerHost, call, start, login, legacyLogin, viaSharedPage, stream, post, owner, viewer, admin, setAccess, publishB, reads,
    async userRef(actor: SiteActor) {
      const principal = await artifacts.directory.describePrincipal(storageScopeId, principalOf(actor));
      assert.ok(principal);
      return principal.userRef;
    } };
}

// Section 5 step 1: owner principal exists (signed in), lowercase invitation, role commenter.
async function seedInvitation(f: Awaited<ReturnType<typeof fixture>>, ownerClaims?: Record<string, unknown>) {
  await f.login(f.owner, ownerClaims);
  await f.pool.query(`INSERT INTO pages_app.invitations (artifact_id,email,grantor_id,role,expires_at)
    VALUES ($1,$2,$3,'commenter',clock_timestamp()+interval '30 days')`, [id, readerEmail, principalOf(f.owner)]);
}

test('v1 publishing follows the principal directory and every refusal survives a large body',
  { skip: !databaseUrl && 'Run test-pages-db' }, async (t) => {
    const f = await fixture(t);
    const principal = principalOf(f.viewer);
    const rows = async () => (await f.pool.query(
      'SELECT approved FROM pages_app.artifact_principals WHERE actor_id=$1', [principal])).rows;
    const publish = async (session: string, origin: Record<string, string> = sameOrigin(site)) => {
      const { status, body } = await f.stream({ ...origin, ...(session && { Cookie: session }) });
      return status === 201 ? status : [status, JSON.parse(body).code];
    };
    const pages = async (session: string) => (await f.call('/api/pages', { headers: { Cookie: session } })).status;

    // A pre-cutover cookie is no v1 session at all: it asks for a sign-in and provisions nothing.
    const legacy = await f.legacyLogin(f.viewer);
    assert.equal(await pages(legacy), 401);
    assert.deepEqual(await publish(legacy), [401, 'unauthorized']);
    assert.deepEqual(await rows(), []);

    // Every v1 sign-in writes the directory row before it issues the session.
    const session = await f.login(f.viewer);
    assert.deepEqual(await rows(), [{ approved: true }]);
    assert.equal(await publish(session), 201);

    assert.deepEqual(await publish(''), [401, 'unauthorized']);
    assert.deepEqual(await publish(session, { Origin: 'https://studio.example.test', 'Sec-Fetch-Site': 'same-site' }), [403, 'origin_forbidden']);
    // A shell probe without browser headers gets this 403 whatever its session is.
    assert.deepEqual(await publish(session, {}), [403, 'origin_forbidden']);

    // The session stays readable while the directory refuses to publish.
    await f.pool.query('UPDATE pages_app.artifact_principals SET approved=false WHERE actor_id=$1', [principal]);
    assert.equal(await pages(session), 200);
    assert.deepEqual(await publish(session), [403, 'forbidden']);
    assert.deepEqual(await rows(), [{ approved: false }]);

    // Removing the row revokes the live session's rights; only a sign-in, which
    // checks the account with the IdP again, may restore them.
    await f.pool.query('DELETE FROM pages_app.artifact_attempts WHERE actor_id=$1', [principal]);
    await f.pool.query('DELETE FROM pages_app.artifact_principals WHERE actor_id=$1', [principal]);
    assert.deepEqual(await publish(session), [403, 'forbidden']);
    assert.deepEqual(await rows(), []);
    assert.equal(await publish(await f.login(f.viewer)), 201);
  });

test('a refused large JSON publish stays readable on the API and MCP routes',
  { skip: !databaseUrl && 'Run test-pages-db' }, async (t) => {
    const f = await fixture(t);
    const session = await f.login(f.owner);
    const json = { 'Content-Type': 'application/json' };
    const foreign = { ...json, Origin: 'https://studio.example.test', 'Sec-Fetch-Site': 'cross-site' };
    const api = ['/api/artifacts_publish', '/api/artifacts_publish_bundle', '/api/artifacts_publish_bundle_v2'];
    for (const path of api) {
      const anonymous = await f.stream({ ...json, ...sameOrigin(site) }, path);
      assert.deepEqual([anonymous.status, JSON.parse(anonymous.body)], [401, { code: 'unauthorized' }], path);
    }
    const mcp = '/api/v1/mcp/apps/pages';
    const challenged = await f.stream(json, mcp);
    assert.equal(challenged.status, 401);
    assert.match(String(challenged.headers['www-authenticate']), /^Bearer /);
    for (const path of [...api, mcp]) {
      const forged = await f.stream({ ...foreign, Cookie: session }, path);
      assert.deepEqual([forged.status, JSON.parse(forged.body)], [403, { code: 'origin_forbidden' }], path);
    }
  });

test('invitation redemption, package ACL lifetime, comments authority and audited moderation',
  { skip: !databaseUrl && 'Run test-pages-db' }, async (t) => {
    const f = await fixture(t);
    const ownerSession = await f.login(f.owner);
    const adminSession = await f.login(f.admin);
    const managed = await f.call('/admin/pages', { headers: { Cookie: adminSession } });
    assert.equal(managed.status, 200);
    assert.equal(JSON.parse(managed.body).find((page: { id: string }) => page.id === id).title, 'Page');
    const change = (session: string, body: object) => f.post('/api/artifacts_set_access', session, { pageId: id, ...body });
    const reader = createPagesReader(f.host, site, secret);
    const sharing = createPagesSharing(f.host);
    assert.equal((await change(ownerSession, { email: readerEmail, role: 'commenter' })).status, 204);
    const [invitation] = await sharing.list(id, f.owner);
    assert.equal(invitation.pending, true);
    assert.equal(invitation.emailHint, 'i***@example.test');
    assert.equal(await reader.select(id, principalOf(f.viewer)), undefined);
    const viewerSession = await f.login(f.viewer);
    const viewerRef = await f.userRef(f.viewer);
    const lookup = () => f.call(`/api/artifacts_lookup_people?pageId=${id}&q=${encodeURIComponent(readerEmail)}`,
      { headers: { Cookie: ownerSession } });
    const found = await lookup();
    assert.equal(found.status, 200, found.body);
    assert.deepEqual(JSON.parse(found.body), { registered: true,
      people: [{ userRef: viewerRef, displayName: 'invitee', emailHint: 'i***@example.test' }] });
    assert.equal((await lookup()).status, 429, 'the invitation and the search both count');
    const [redeemed] = await sharing.list(id, f.owner);
    assert.deepEqual([redeemed.grantId, redeemed.pending, redeemed.role], [invitation.grantId, false, 'commenter']);
    assert.equal((await f.post('/reader-consents/grant', viewerSession, { pageId: id, releaseId: original })).status, 204);
    assert.equal((await f.post('/api/artifacts_set_access', ownerSession, {
      pageId: sibling, userRef: viewerRef, role: 'commenter',
    })).status, 204);
    assert.equal((await f.post('/reader-consents/grant', viewerSession, { pageId: sibling, releaseId: other })).status, 204);
    await reader.sessions.issue('test-authority', f.viewer);
    const authority = createArtifactCommentsAuthority(f.host, reader);
    const actor = { ...f.viewer, sessionId: 'test-authority' };
    const context = await authority.open(actor, id);
    assert.ok(context?.canComment);
    assert.equal(await authority.open(actor, id, other), null);
    await context.withContext(async () => {
      assert.equal(await authority.capabilities.check(context.principal, 'comment', [context.resource]), true);
      const foreign = { ...context.resource, id: sibling };
      assert.equal(await authority.capabilities.check(context.principal, 'read', [foreign]), false);
      assert.equal(await authority.resolver.resolve(context.principal, foreign), 'unavailable');
      assert.equal(await f.setAccess(f.owner, viewerRef, 'revoke'), false);
      assert.equal(await authority.capabilities.check(context.principal, 'read', [context.resource]), false);
      assert.equal(await f.setAccess(f.owner, viewerRef, 'grant'), false);
      assert.equal(await authority.capabilities.check(context.principal, 'read', [context.resource]), true);
      assert.equal(await authority.capabilities.check(context.principal, 'comment', [context.resource]), false);
    });
    const [replacement] = await sharing.list(id, f.owner);
    assert.notEqual(replacement.grantId, invitation.grantId);
    assert.equal(replacement.role, 'viewer');
    for (const broad of [PLATFORM_PRINCIPAL, PUBLIC_PRINCIPAL]) {
      assert.equal(await f.setAccess(f.owner, broad, 'grant'), true);
    }
    assert.equal((await change(adminSession, { grantId: replacement.grantId, role: 'commenter' })).status, 403);
    assert.equal((await change(adminSession, { email: 'new@example.test' })).status, 403);
    assert.equal(await f.setAccess(f.admin, viewerRef, 'grant'), true);
    assert.equal((await change(ownerSession, { grantId: replacement.grantId, role: 'commenter' })).status, 204);
    assert.equal((await change(adminSession, { grantId: replacement.grantId, role: 'viewer' })).status, 204);
    assert.equal((await change(adminSession, { revoke: replacement.grantId })).status, 204);
    assert.equal((await f.post('/admin/pages/delete', adminSession, { artifactId: id })).status, 204);
    const audits = await f.pool.query('SELECT action, actor_id FROM pages_app.access_audit WHERE artifact_id=$1 ORDER BY id', [id]);
    assert.deepEqual(audits.rows.slice(-3), ['viewer', 'revoke', 'withdraw'].map((action) => ({ action, actor_id: principalOf(f.admin) })));
    assert.equal(await reader.select(id, principalOf(f.owner)), undefined);
    assert.equal((await f.pool.query('SELECT lifecycle_state FROM artifacts.artifacts WHERE id=$1', [id])).rows[0].lifecycle_state, 'deleted');
  });

test('links between pages list the destinations the reader can open', { skip: !databaseUrl && 'Run test-pages-db' }, async (t) => {
  const f = await fixture(t, { publicPages: true });
  const ownerSession = await f.login(f.owner);
  const viewerSession = await f.login(f.viewer);
  const path = (from: string, to: string[]) => '/reader-destinations?' + new URLSearchParams({ from, to: to.join(',') });
  const lookup = (from: string, to: string[], session: string) =>
    f.call(path(from, to), { headers: { Cookie: session } });
  const read = async (from: string, to: string[], session: string) => {
    const reply = await lookup(from, to, session);
    assert.equal(reply.status, 200);
    assert.equal(reply.headers['cache-control'], 'no-store');
    return JSON.parse(reply.body);
  };
  assert.equal((await f.call(path(id, [sibling]))).status, 401);
  assert.equal((await f.call(path(id, Array(13).fill(sibling)), { headers: { Cookie: ownerSession } })).status, 400);
  assert.deepEqual(await read(id, [sibling, other, randomUUID()], ownerSession), {
    [sibling]: { title: 'Sibling', sameOwner: true }, [other]: { title: 'Sibling', sameOwner: true },
  });
  await f.pool.query('UPDATE artifacts.artifacts SET owner_id=$2 WHERE id=$1', [sibling, principalOf(f.viewer)]);
  assert.deepEqual(await read(id, [sibling], viewerSession), {});
  assert.deepEqual(await read(sibling, [id, randomUUID()], viewerSession), {});
  const closed = await lookup(sibling, [id], viewerSession);
  const unknown = await lookup(sibling, [randomUUID()], viewerSession);
  assert.deepEqual([closed.status, closed.body], [unknown.status, unknown.body]);

  const pages = createPublicPages({ ...f.host, site, base: rawBase });
  assert.deepEqual(await pages.setVisibility(id, f.owner, 'public', 'site'), { status: 'changed', visibility: 'public' });
  assert.deepEqual(await read(sibling, [id], viewerSession), { [id]: { sameOwner: false } });
  assert.deepEqual(await read(id, [sibling], viewerSession), { [sibling]: { title: 'Sibling', sameOwner: false, author: f.viewer.name } });
  const reader = createPagesReader({ ...f.host, publicPage: pages.publicPage }, site, secret);
  assert.deepEqual(await reader.destinations(sibling, [id], { ...f.viewer, emailVerified: false }), {});

  assert.equal(await f.setAccess(f.owner, await f.userRef(f.viewer), 'grant'), false);
  assert.deepEqual(await read(sibling, [id], viewerSession), {
    [id]: { title: 'Page', sameOwner: false, author: f.owner.name },
  });
});

test('stable and pinned readers share atomic activation across servers and enforce release consent on GET and HEAD',
  { skip: !databaseUrl && 'Run test-pages-db' }, async (t) => {
    const f = await fixture(t);
    const second = await f.start();
    const session = await f.login(f.owner);
    const latest = await f.publishB(session);
    const get = (path: string) => f.call(path, { headers: { Cookie: session } });
    async function activate(selector: string, releaseId: string, channel: 'stable' | 'pinned', consentRequired: boolean) {
      const host = `${selector}.${rawBase}`;
      const targetOrigin = `https://${host}`;
      const direct = await f.call('/', { host, headers: { 'Sec-Fetch-Dest': 'document' } });
      assert.equal(direct.headers.location, site + '/p/' + selector);
      const shell = await get('/p/' + selector);
      assert.equal(shell.status, 200);
      assert.match(String(shell.headers['content-security-policy']), new RegExp(`frame-src ${targetOrigin.replaceAll('.', '[.]')};`));
      const gate = JSON.parse((await get('/reader-gate?pageId=' + selector)).body);
      assert.deepEqual([gate.artifactId, gate.releaseId, gate.channel, gate.consentRequired], [id, releaseId, channel, consentRequired]);
      assert.equal((await f.post('/reader-consents/grant', session, { pageId: selector, releaseId })).status, 204);
      const nonce = await f.call('/_reader/nonce', { host });
      const ticket = await f.post('/reader-activation', session, {
        artifactId: id, releaseId, channel, targetOrigin, nonce: JSON.parse(nonce.body).nonce,
      });
      assert.equal(ticket.status, 200, ticket.body);
      const options = { host, method: 'POST', body: ticket.body, headers: {
        ...sameOrigin(targetOrigin), Cookie: cookie(nonce.headers, nonceName), 'X-Artifact-Activation': '1',
      } };
      const results = await Promise.all([f.call('/_reader/activate', options), second('/_reader/activate', options)]);
      assert.deepEqual(results.map(({ status }) => status).sort(), [204, 404]);
      const active = results.find(({ status }) => status === 204)!;
      assert.match(active.headers['set-cookie']![1], /Secure; HttpOnly; Path=\/; SameSite=None; Partitioned/);
      assert.equal(results.find(({ status }) => status === 404)!.headers['set-cookie'], undefined);
      const headers = { Cookie: cookie(active.headers, grantName), 'Sec-Fetch-Dest': 'iframe' };
      const raw = await f.call('/index.html', { host, headers });
      assert.equal(raw.status, 200);
      assert.equal(raw.headers['x-frame-options'], undefined);
      const csp = raw.headers['content-security-policy'];
      assert.ok(typeof csp === 'string');
      assert.equal(csp.split('frame-ancestors ').at(-1), site);
      assert.match(csp, /^sandbox allow-scripts allow-same-origin;/);
      return { raw, host, headers };
    }
    const pinned = await activate(original, original, 'pinned', true);
    assert.equal(withoutLinkScript(pinned.raw.body), '<h1>Page A</h1>');
    // The consent granted on the pinned release covers the new stable release of
    // the same artifact: the reader is not asked again (consent is keyed on the
    // pages.read scope version, not on the release id).
    const stable = await activate(id, latest, 'stable', false);
    assert.equal(withoutLinkScript(stable.raw.body), '<h1>Page B</h1>');
    assert.match(f.reads.at(-1)!, /Credential=reader\//);
    const legacyPinned = await get(`/p/${id}?releaseId=${original}&view=page`);
    assert.equal(legacyPinned.headers.location, `/p/${original}?view=page`);
    assert.equal((await get(`/p/${id}?releaseId=${other}`)).status, 404);
    assert.equal((await f.call('/index.html', { host: pinned.host, headers: pinned.headers, method: 'HEAD' })).body, '');
    const nonce = await f.call('/_reader/nonce', { host: stable.host });
    const targetOrigin = `https://${stable.host}`;
    const beforeLogout = await f.post('/reader-activation', session, {
      artifactId: id, releaseId: latest, channel: 'stable', targetOrigin, nonce: JSON.parse(nonce.body).nonce,
    });
    assert.equal(beforeLogout.status, 200);
    assert.equal((await f.post('/auth/logout', session, {})).status, 200);
    assert.equal((await get('/auth/me')).status, 401);
    assert.equal((await second('/_reader/activate', { host: stable.host, method: 'POST', body: beforeLogout.body, headers: {
      ...sameOrigin(targetOrigin), Cookie: cookie(nonce.headers, nonceName), 'X-Artifact-Activation': '1',
    } })).status, 404);
    // Revocation clears the artifact's pages.read consent, so it covers every
    // release of the artifact: both the pinned and the stable origin now refuse.
    const resumed = await f.login(f.owner);
    assert.equal((await f.post('/reader-consents/revoke', resumed, { pageId: original })).status, 204);
    for (const method of ['GET', 'HEAD']) {
      assert.equal((await f.call('/index.html', { host: pinned.host, headers: pinned.headers, method })).status, 404);
      assert.equal((await f.call('/index.html', { host: stable.host, headers: stable.headers, method })).status, 404);
    }
  });

// Section 5 steps 1-6: brand-new sub, mixed-case verified email, no approval claims.
test('invitee without an account redeems a shared page on a claimless main-shaped token',
  { skip: !databaseUrl && 'Run test-pages-db' }, async (t) => {
    const f = await fixture(t, { claimsSupported: mainClaims });
    await seedInvitation(f);
    const invitee: SiteActor = { ...f.viewer, sub: 'invitee-brand-new-account', email: 'Invitee@Example.Test', name: 'Invitee' };
    const { signed, session } = await f.viaSharedPage(invitee);
    assert.equal(signed.status, 302);
    assert.equal(signed.headers.location, '/p/' + id);
    assert.ok(session);
    const principal = principalOf(invitee);
    assert.deepEqual((await f.pool.query('SELECT approved,email FROM pages_app.artifact_principals WHERE actor_id=$1', [principal])).rows,
      [{ approved: true, email: readerEmail }]);
    assert.equal((await f.pool.query('SELECT count(*) AS n FROM pages_app.invitations WHERE email=$1', [readerEmail])).rows[0].n, '0');
    assert.deepEqual((await f.pool.query('SELECT role FROM pages_app.access_roles WHERE artifact_id=$1 AND principal_id=$2', [id, principal])).rows,
      [{ role: 'commenter' }]);
    assert.deepEqual((await f.pool.query('SELECT role FROM pages_app.access_roles WHERE artifact_id=$1 AND principal_id=$2', [sibling, principal])).rows, []);
    const gate = await f.call('/reader-gate?pageId=' + id, { headers: { Cookie: session } });
    assert.equal(gate.status, 200);
    assert.equal(JSON.parse(gate.body).consentRequired, true);
    assert.equal((await f.post('/reader-consents/grant', session, { pageId: id, releaseId: original })).status, 204);
    await readPublishedPage(f.call, session, id, { expectedHtml: '<h1>Page A</h1>', grantConsent: false });
    const sib = await f.call('/p/' + sibling, { headers: { Cookie: session } });
    assert.equal(sib.status, 404);
    assert.deepEqual(JSON.parse(sib.body), { code: 'not_found' });
  });

// Section 5 step 7: advertised account_status + pending token refuses before any grant.
test('invitee with an advertised pending account_status is refused and the invitation stays',
  { skip: !databaseUrl && 'Run test-pages-db' }, async (t) => {
    const f = await fixture(t, { claimsSupported: [...mainClaims, 'account_status'] });
    await seedInvitation(f, { account_status: 'active' });
    const invitee: SiteActor = { ...f.viewer, sub: 'invitee-pending-account', email: 'Invitee@Example.Test', name: 'Invitee' };
    const { signed, session } = await f.viaSharedPage(invitee, { account_status: 'pending_admin_approval' });
    assert.equal(signed.status, 403);
    assert.deepEqual(JSON.parse(signed.body), { code: 'account_not_approved' });
    assert.equal(session, undefined);
    assert.equal((await f.pool.query('SELECT count(*) AS n FROM pages_app.invitations WHERE email=$1', [readerEmail])).rows[0].n, '1');
    assert.deepEqual((await f.pool.query('SELECT approved FROM pages_app.artifact_principals WHERE actor_id=$1', [principalOf(invitee)])).rows, []);
  });

// Dot variant: no dot stripping on either side, so the session is issued but nothing redeems.
test('invitee whose address differs by a dot keeps a 404 and the invitation stays',
  { skip: !databaseUrl && 'Run test-pages-db' }, async (t) => {
    const f = await fixture(t, { claimsSupported: mainClaims });
    await seedInvitation(f);
    const dotted: SiteActor = { ...f.viewer, sub: 'invitee-dotted-account', email: 'invi.tee@example.test', name: 'Invitee' };
    const { signed, session } = await f.viaSharedPage(dotted);
    assert.equal(signed.status, 302);
    assert.equal(signed.headers.location, '/p/' + id);
    assert.ok(session);
    assert.equal((await f.call('/p/' + id, { headers: { Cookie: session } })).status, 404);
    assert.equal((await f.pool.query('SELECT count(*) AS n FROM pages_app.invitations WHERE email=$1', [readerEmail])).rows[0].n, '1');
    assert.deepEqual((await f.pool.query('SELECT role FROM pages_app.access_roles WHERE principal_id=$1', [principalOf(dotted)])).rows, []);
  });

test('late callback through the HTTP server returns to the shared page with only the return cookie',
  { skip: !databaseUrl && 'Run test-pages-db' }, async (t) => {
    const f = await fixture(t, { claimsSupported: mainClaims });
    const anon = await f.call('/p/' + id);
    assert.equal(anon.status, 302);
    assert.equal(anon.headers.location, '/auth/login?return_to=%2Fp%2F' + id);
    const begun = await f.call(anon.headers.location!);
    assert.equal(begun.status, 302);
    const callback = await f.idp.authorize(new URL(begun.headers.location!));
    const late = await f.call(callback.pathname + callback.search, {
      headers: { Cookie: cookie(begun.headers, '__Host-pages_return'), 'Sec-Fetch-Dest': 'document' },
    });
    assert.equal(late.status, 302);
    assert.equal(late.headers.location, '/p/' + id);
    assert.equal(f.idp.tokenRequests, 0);
  });
