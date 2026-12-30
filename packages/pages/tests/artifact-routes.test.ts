import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';
import pg from 'pg';
import { chromium, type Route } from 'playwright-core';
import { createPostgresArtifactStore } from '@sentropic/artifacts/adapters/postgres';
import { parseManifest } from '@sentropic/artifacts/codecs';
import { compileArtifactsProfile, RADAR_ARTIFACTS_PROFILE } from '@sentropic/artifacts/mcp-core';
import { createHmacUploadPageCookieSigner } from '@sentropic/artifacts/server/upload-page';
import { userKeyFor } from '../server/adapters/s3.ts';
import { createPagesServer } from '../server/app.ts';
import { createPagesArtifactRoutes, type PagesArtifactHost } from '../server/v1/artifact-routes.ts';
import type { CommentsFollowPort } from '../server/v1/comments-tool.ts';
import { createShell } from '../shell/svelte/host.ts';
import { openPagesBrowser } from './fixtures/v0/browser.ts';
import { importEmptyPreprod } from './fixtures/v0/empty-import.ts';
import { startFakeIdp } from './fixtures/v0/oidc.ts';
import { client, rawBase, sameOrigin, signIn, site } from './fixtures/v0/server-http.ts';
import { FakeS3Store } from './fixtures/v0/s3.ts';
import { startStorage } from './fixtures/v0/storage-http.ts';
import { browserOptions } from './fixtures/static-page/browser.ts';

const storageScopeId = 'pages-preprod';
const actor = {
  iss: 'https://issuer.example', sub: 'owner', email: 'owner@example.com', emailVerified: true, name: 'Owner',
  exp: 4_000_000_000, admin: false, scopes: ['pages:artifacts:read', 'pages:artifacts:write'],
};
const profile = compileArtifactsProfile({
  ...RADAR_ARTIFACTS_PROFILE, profileRevisionId: 'pages-artifacts.v2', resultEnvelopeVersion: 2,
  requireExpectedCurrentReleaseId: true,
  selectedCapabilities: [...new Set([...RADAR_ARTIFACTS_PROFILE.selectedCapabilities, 'artifacts_list_versions',
    'artifacts_revert', 'artifacts_create_upload_page'] as const)],
  operations: [
    ...RADAR_ARTIFACTS_PROFILE.operations.filter(({ operation }) => operation !== 'create_upload_page'),
    { operation: 'create_upload_page', limits: {}, defaults: {} },
  ],
});

async function serveShell(route: Route) {
  const response = await createShell(site, rawBase, 'v0').render(new URL(route.request().url()).pathname);
  return response ? route.fulfill({ headers: Object.fromEntries(response.headers), body: Buffer.from(await response.arrayBuffer()) })
    : route.fulfill({ status: 404 });
}

function fixture(overrides: Partial<PagesArtifactHost> = {}, browserUpload = false,
  turn?: (owner: string) => Promise<void>, readOnly = false, follow?: CommentsFollowPort) {
  /** The staged file, with the exact size that its signed address accepts. */
  const staged = { maxSize: 0 };
  const calls: unknown[] = [];
  const approvals: string[] = [];
  const artifactId = randomUUID();
  const releaseId = randomUUID();
  const sessionId = randomUUID();
  const signer = createHmacUploadPageCookieSigner({ secret: 'ab'.repeat(32) });
  const host: PagesArtifactHost = {
    profile, storageScopeId, actor: async () => actor,
    async invoke(tool, args, principal) {
      calls.push({ tool, args, principal: principal.sub });
      return { ok: true, replayed: false, invocationId: randomUUID(), commitState: 'not_committed',
        result: { status: 200, body: { permissions: { write: true } } } };
    },
    upload: {
      signer, s3Origins: ['https://storage.example'],
      sessions: { get: async () => staged } as unknown as PagesArtifactHost['upload']['sessions'],
      pages: {
        async get(pageSessionId) {
          return { pageSessionId, artifactId, storageScopeId, ownerId: userKeyFor(actor.iss, actor.sub),
            tokenHash: '', state: 'exchanged', maxFiles: 1, createdAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 60_000).toISOString() };
        },
        create: async () => {}, markExpired: async () => {}, markExchanged: async () => {},
        listExpiredPages: async () => [],
        countActiveByOwner: async () => 1,
      },
      service: {
        async mint() { throw new Error('unexpected mint'); },
        async exchange() { throw new Error('unexpected exchange'); },
        async listStaged() { return []; },
        async commitFile() { throw new Error('unexpected commit'); },
        async createFile(input) {
          calls.push(input);
          return { uploadId: randomUUID(), uploadUrl: 'https://storage.example/upload', method: 'PUT',
            expiresAt: new Date().toISOString(), maxSize: 100, requiredHeaders: {}, stagingKey: 'private' };
        },
      },
    },
    confirmation: {
      read: async (ref: string, actorId: string) => actorId === userKeyFor(actor.iss, actor.sub)
        ? { ref, artifactId, title: null, approved: false, expectedCurrentReleaseId: releaseId,
          expiresAt: new Date(Date.now() + 600_000) } : undefined,
      approve: async (_ref: string, actorId: string) => {
        approvals.push(actorId);
        return actorId === userKeyFor(actor.iss, actor.sub);
      },
      install: async () => {},
      port: { async request() { throw new Error('unexpected request'); }, async consume() { return 'invalid'; } },
    },
    ...overrides,
  };
  const route = createPagesArtifactRoutes(host, readOnly, browserUpload, null, null, null, null, follow ?? null);
  const request = (path: string, args: Record<string, unknown> = {}, headers: Record<string, string> = sameOrigin(site)) =>
    route(new Request(site + path, { method: 'POST', headers }), async (take) => take(args, () => {}), turn);
  return { calls, approvals, artifactId, releaseId, sessionId, signer, staged, request, route };
}

test('browser and MCP dispatch the same selected versions tool under the verified principal', async () => {
  const { request, calls, artifactId } = fixture();
  const args = { artifactId, limit: 1 };
  const browser = await request('/api/artifacts_list_versions', { ...args, workspaceRef: 'personal' });
  assert.equal(browser?.status, 200);
  const endpoint = '/api/v1/mcp/apps/pages';
  assert.equal((await request(endpoint))?.status, 401);
  const rpc = (method: string, params: Record<string, unknown> = {}) =>
    request(endpoint, { jsonrpc: '2.0', id: 1, method, params }, { Authorization: 'Bearer fixture' });
  const initialized = await rpc('initialize', { protocolVersion: '2025-06-18' });
  const initBody = await initialized?.json();
  assert.equal(initBody.result.protocolVersion, '2025-06-18');
  const instructions = initBody.result.instructions;
  assert.match(instructions, /artifacts_publish/);
  assert.match(instructions, /edits/);
  assert.match(instructions, /expectedCurrentReleaseId/);
  assert.match(instructions, /same idempotencyKey/);
  assert.match(instructions, /confirmationRef/);
  assert.match(instructions, /artifacts_list/);
  assert.match(instructions, /index\.html/);
  assert.match(instructions, /stableUrl/);
  assert.match(instructions, /never you/);
  assert.match(instructions, /confirmation_invalid/);
  assert.match(instructions, /confirmation_expired/);
  assert.ok(instructions.includes('After each publication, do what `listening` says, so that the owner\'s comments reach you. ' +
    'When the user asks you to process the comments of a page, call artifacts_comments_list with waiting: true, act, ' +
    'then answer each thread with its `seen`.'), 'the listening sentence, word for word');
  const tools = (await (await rpc('tools/list'))?.json()).result.tools;
  assert.ok(tools.some((tool: { name: string }) => tool.name === 'artifacts_list_versions'));
  const mcp = await rpc('tools/call', { name: 'artifacts_list_versions', arguments: args });
  assert.equal(mcp?.status, 200);
  assert.equal((await mcp?.json()).result.structuredContent.ok, true);
  assert.deepEqual(calls, Array(2).fill({ tool: 'artifacts_list_versions', args, principal: 'owner' }));
});

test('the four publication tools carry listening for the owner, in each state; never otherwise, never failing', async () => {
  type State = 'on' | 'quiet' | 'nobody' | 'stopped';
  let state: State = 'nobody';
  let mine = true;
  let broken = false;
  const artifactId = randomUUID();
  const follow: CommentsFollowPort = {
    accept: async () => { throw new Error('unused'); },
    listeningFor: async () => {
      if (broken) throw new Error('state unreadable');
      return mine ? { state, instance: state === 'on' ? 'claude:demo:0123456789ab' : null,
        askedAt: state === 'on' ? 1_800_000_000_000 : null, waiting: 2, receivedAt: null,
        refreshedAt: 1_800_000_000_000 } : null;
    },
  };
  const { route } = fixture({
    invoke: async () => ({ ok: true, replayed: false, invocationId: randomUUID(), commitState: 'not_committed',
      result: { status: 200, body: { artifactId, stableUrl: 'https://example.test/p/x' } } }),
  }, false, undefined, false, follow);
  const call = async (name: string) => {
    const response = await route(new Request(site + '/api/v1/mcp/apps/pages', { method: 'POST',
      headers: { Authorization: 'Bearer [REDACTED]' } }),
      async (take) => take({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: { artifactId } } }, () => {}));
    return (await response!.json()).result;
  };
  const command = `cluster-mesh pages follow --site ${site} --page ${artifactId} --as <your instance> --once`;
  for (const wanted of ['nobody', 'quiet', 'on', 'stopped'] as State[]) {
    state = wanted;
    const answer = await call('artifacts_publish');
    assert.equal(answer.isError, false, wanted);
    assert.equal(answer.structuredContent.listening.state, wanted);
    assert.equal(answer.structuredContent.listening.command, command);
    assert.equal(typeof answer.structuredContent.listening.then, 'string');
  }
  state = 'on';
  const on = (await call('artifacts_publish')).structuredContent.listening;
  assert.deepEqual([on.session, on.lastSeen], ['claude:demo:0123456789ab', new Date(1_800_000_000_000).toISOString()]);
  assert.match(on.then, /keep the command running/);
  for (const name of ['artifacts_publish_bundle', 'artifacts_publish_bundle_v2', 'artifacts_revert']) {
    assert.equal((await call(name)).structuredContent.listening.state, 'on', name);
  }
  assert.equal((await call('artifacts_get')).structuredContent.listening, undefined, 'no field outside the four tools');
  mine = false;
  assert.equal((await call('artifacts_publish')).structuredContent.listening, undefined, 'no field for another account');
  mine = true; broken = true;
  const unreadable = await call('artifacts_publish');
  assert.equal(unreadable.isError, false, 'a state that cannot be read never fails a publication');
  assert.equal(unreadable.structuredContent.listening, undefined);
});

test('write-scoped tools are refused to read-only MCP clients', async () => {
  const { request, calls } = fixture({ actor: async () => ({ ...actor, scopes: ['pages:artifacts:read'] }) });
  const outcome = await request('/api/v1/mcp/apps/pages', {
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'artifacts_revert' },
  }, { Authorization: 'Bearer fixture' });
  assert.equal(outcome?.status, 403);
  assert.deepEqual(calls, []);
});

test('the delete confirmation page is French by default, English on request, and escapes the page title', async () => {
  const { route, artifactId, releaseId, approvals } = fixture();
  const path = '/api/v1/artifacts/control/delete-confirmations/' + randomUUID();
  const get = async (headers: Record<string, string> = {}) =>
    route(new Request(site + path, { method: 'GET', headers }), async (take) => take({}, () => {}));
  const french = await get();
  assert.equal(french?.status, 200);
  const frenchHtml = await french?.text();
  assert.match(frenchHtml ?? '', /lang="fr"/);
  assert.match(frenchHtml ?? '', /<title>Supprimer « [0-9a-f]{8} » \?<\/title>/);
  assert.match(frenchHtml ?? '', /<h1>Supprimer « [0-9a-f]{8} » \?<\/h1>/);
  assert.match(frenchHtml ?? '', /Une IA connectée à votre compte le demande/);
  assert.match(frenchHtml ?? '', /Son lien et toutes ses versions disparaîtront/);
  assert.match(frenchHtml ?? '', /Ses commentaires ne seront plus accessibles/);
  assert.match(frenchHtml ?? '', /Personne ne pourra la récupérer/);
  assert.match(frenchHtml ?? '', /se terminera d’elle-même dans \d+ minutes?/);
  assert.doesNotMatch(frenchHtml ?? '', /UTC|<time/);
  assert.match(frenchHtml ?? '', /<button class="button danger" type="submit">Autoriser la suppression<\/button>/);
  assert.match(frenchHtml ?? '', /ne supprime pas encore la page/);
  assert.ok(frenchHtml?.includes('/p/' + artifactId), frenchHtml);
  assert.ok(frenchHtml?.includes('>Voir la page</a>'), frenchHtml);
  assert.ok(frenchHtml?.includes(artifactId.slice(0, 8)), frenchHtml);
  assert.ok(frenchHtml?.includes(releaseId.slice(0, 8)), frenchHtml);
  assert.match(frenchHtml ?? '', /<a class="button" href="\/">Ne pas supprimer<\/a>/);
  assert.doesNotMatch(frenchHtml ?? '', /<script/);
  assert.equal((frenchHtml ?? '').match(/<style>/g)?.length, 1);
  assert.match(frenchHtml ?? '', /overflow-wrap:anywhere/);
  assert.equal(french?.headers.get('cache-control'), 'no-store');
  assert.equal(french?.headers.get('referrer-policy'), 'same-origin');
  const csp = french?.headers.get('content-security-policy') ?? '';
  assert.match(csp, /default-src 'none'; style-src 'sha256-[A-Za-z0-9+/=]+'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'/);
  assert.doesNotMatch(csp, /unsafe-inline/);
  assert.deepEqual(approvals, []);
  const english = await get({ 'Accept-Language': 'en' });
  const englishHtml = await english?.text();
  assert.match(englishHtml ?? '', /lang="en"/);
  assert.match(englishHtml ?? '', /<title>Delete “[0-9a-f]{8}”\?<\/title>/);
  assert.match(englishHtml ?? '', /An AI connected to your account is asking for this/);
  assert.match(englishHtml ?? '', /Its comments will no longer be available/);
  assert.match(englishHtml ?? '', /<button class="button danger" type="submit">Allow the deletion<\/button>/);
  assert.match(englishHtml ?? '', /will end by itself in \d+ minutes?/);
  assert.doesNotMatch(englishHtml ?? '', /UTC/);
  assert.match(englishHtml ?? '', /<a class="button" href="\/">Do not delete<\/a>/);
  const hostile = fixture({ async invoke() {
    return { ok: true, replayed: false, invocationId: randomUUID(), commitState: 'not_committed',
      result: { status: 200, body: { title: '<b>x</b>', permissions: { write: true } } } } as never;
  } });
  const hostileHtml = await hostile.route(new Request(site + path, { method: 'GET' }),
    async (take) => take({}, () => {}))?.then((r) => r?.text());
  assert.ok(hostileHtml?.includes('<title>Supprimer « &lt;b&gt;x&lt;/b&gt; » ?</title>'), hostileHtml);
  assert.ok(hostileHtml?.includes('<h1>Supprimer « &lt;b&gt;x&lt;/b&gt; » ?</h1>'), hostileHtml);
  assert.ok(hostileHtml?.includes('&lt;b&gt;x&lt;/b&gt;'), hostileHtml);
  assert.ok(!hostileHtml?.includes('<b>x</b>'), hostileHtml);
});

test('the confirmation page is cookie-only: Bearer refused, foreign actor not found, signed-in POST approves', async () => {
  const { route, approvals } = fixture();
  const path = '/api/v1/artifacts/control/delete-confirmations/' + randomUUID();
  const send = (method: string, headers: Record<string, string>) =>
    route(new Request(site + path, { method, headers }), async (take) => take({}, () => {}));
  assert.equal((await send('GET', { Authorization: 'Bearer token' }))?.status, 401);
  const owner = await send('GET', {});
  assert.equal(owner?.status, 200);
  assert.match((await owner?.text()) ?? '', /Supprimer «/);
  assert.deepEqual(approvals, []);
  const foreign = fixture({ actor: async () => ({ ...actor, sub: 'other' }) });
  assert.equal((await foreign.route(new Request(site + path, { method: 'GET' }),
    async (take) => take({}, () => {})))?.status, 404);
  assert.deepEqual(foreign.approvals, []);
  assert.equal((await send('POST', sameOrigin(site)))?.status, 204);
  assert.deepEqual(approvals, [userKeyFor(actor.iss, actor.sub)]);
  const navigate = { ...sameOrigin(site), 'Sec-Fetch-Mode': 'navigate', 'Accept-Language': 'en' };
  const nav = fixture();
  const navPath = '/api/v1/artifacts/control/delete-confirmations/' + randomUUID();
  const allowed = await nav.route(new Request(site + navPath, { method: 'POST', headers: navigate }),
    async (take) => take({}, () => {}));
  assert.equal(allowed?.status, 200);
  const allowedHtml = (await allowed?.text()) ?? '';
  assert.match(allowedHtml, /Deletion allowed/);
  assert.match(allowedHtml, /not deleted yet/);
  assert.match(allowedHtml, /Approval valid for \d+ more minutes?/);
  assert.doesNotMatch(allowedHtml, /UTC/);
  assert.equal(allowed?.headers.get('referrer-policy'), 'same-origin');
  const foreignNav = fixture({ actor: async () => ({ ...actor, sub: 'other' }) });
  const gone = await foreignNav.route(new Request(site + navPath, { method: 'GET', headers: navigate }),
    async (take) => take({}, () => {}));
  assert.equal(gone?.status, 404);
  const goneHtml = (await gone?.text()) ?? '';
  assert.match(goneHtml, /no longer valid/);
  assert.match(goneHtml, /new link/);
  const signedOut = fixture({ actor: async () => null });
  const signIn = await signedOut.route(new Request(site + navPath, { method: 'GET',
    headers: { 'Sec-Fetch-Mode': 'navigate', 'Accept-Language': 'en' } }), async (take) => take({}, () => {}));
  assert.equal(signIn?.status, 401);
  const signInHtml = (await signIn?.text()) ?? '';
  assert.match(signInHtml, /Sign in to continue/);
  assert.ok(signInHtml.includes('/auth/login?return_to=' + encodeURIComponent(navPath)), signInHtml);
});

test('a very long page title is shown in full in the title element and heading', async () => {
  const longTitle = 'rapport-'.repeat(80) + 'fin';
  const long = fixture({ async invoke() {
    return { ok: true, replayed: false, invocationId: randomUUID(), commitState: 'not_committed',
      result: { status: 200, body: { title: longTitle, permissions: { write: true } } } } as never;
  } });
  const path = '/api/v1/artifacts/control/delete-confirmations/' + randomUUID();
  const html = await long.route(new Request(site + path, { method: 'GET', headers: { 'Accept-Language': 'en' } }),
    async (take) => take({}, () => {}))?.then((r) => r?.text());
  assert.ok(html?.includes(`<title>Delete “${longTitle}”?</title>`), html);
  assert.ok(html?.includes(`<h1>Delete “${longTitle}”?</h1>`), html);
  assert.match(html ?? '', /overflow-wrap:anywhere/);
});

test('a hostile page title is escaped on the allowed page too', async () => {
  const hostile = fixture({ async invoke() {
    return { ok: true, replayed: false, invocationId: randomUUID(), commitState: 'not_committed',
      result: { status: 200, body: { title: '<script>alert(1)</script>', permissions: { write: true } } } } as never;
  } });
  const path = '/api/v1/artifacts/control/delete-confirmations/' + randomUUID();
  const headers = { ...sameOrigin(site), 'Sec-Fetch-Mode': 'navigate', 'Accept-Language': 'en' };
  const allowed = await hostile.route(new Request(site + path, { method: 'POST', headers }),
    async (take) => take({}, () => {}));
  assert.equal(allowed?.status, 200);
  const html = await allowed?.text();
  assert.ok(html?.includes('“&lt;script&gt;alert(1)&lt;/script&gt;” is not deleted yet'), html);
  assert.doesNotMatch(html ?? '', /<script>alert/);
});

test('read-only maintenance serves a readable page to a browser navigation and JSON to fetch clients', async () => {
  const readOnlyRoute = fixture({}, false, undefined, true).route;
  const path = '/api/v1/artifacts/control/delete-confirmations/' + randomUUID();
  const navigate = { 'Sec-Fetch-Mode': 'navigate', 'Accept-Language': 'en' };
  const page = await readOnlyRoute(new Request(site + path, { method: 'GET', headers: navigate }),
    async (take) => take({}, () => {}));
  assert.equal(page?.status, 503);
  const html = await page?.text();
  assert.match(html ?? '', /lang="en"/);
  assert.match(html ?? '', /<h1>Pages is read-only for now<\/h1>/);
  assert.match(html ?? '', /temporarily unavailable/);
  const fetchResponse = await readOnlyRoute(new Request(site + path, { method: 'GET' }),
    async (take) => take({}, () => {}));
  assert.equal(fetchResponse?.status, 503);
  assert.deepEqual(await fetchResponse?.json(), { code: 'pages_read_only' });
});

test('upload operations use the artifact from the owner-checked page and the cookie must match its URL', async () => {
  const { request, calls, artifactId, sessionId, signer } = fixture({}, true);
  const other = randomUUID();
  const path = '/api/v1/artifacts/upload/' + sessionId + '/files';
  const args = { artifactId: other, path: 'index.html', mimeType: 'text/html', size: 10 };
  const headers = { ...sameOrigin(site), 'X-Artifact-Upload': '1' };
  const cookie = (id: string) => '__Host-artifacts_upload=' + signer.sign(id);
  assert.equal((await request(path, args, { ...headers, Cookie: cookie(other) }))?.status, 403);
  const valid = await request(path, args, { ...headers, Cookie: cookie(sessionId) });
  assert.equal(valid?.status, 201);
  assert.equal((await valid?.json()).stagingKey, undefined);
  assert.equal((calls.at(-1) as { artifactId: string }).artifactId, artifactId);
});

test('the browser upload gate hides the MCP capability and denies creation and exchange', async () => {
  const { request, calls, artifactId, sessionId } = fixture();
  const mcp = '/api/v1/mcp/apps/pages';
  const rpc = (method: string, params?: object) =>
    request(mcp, { jsonrpc: '2.0', id: 1, method, params }, { Authorization: 'Bearer fixture' });
  const list = await rpc('tools/list');
  assert.ok(!(await list?.json()).result.tools.some(({ name }: { name: string }) => name === 'artifacts_create_upload_page'));
  for (const response of [
    await request('/api/artifacts_create_upload_page', { artifactId }),
    await request('/api/v1/artifacts/upload/' + sessionId + '/exchange', { token: 'fixture' }),
    await rpc('tools/call', { name: 'artifacts_create_upload_page', arguments: { artifactId } }),
  ]) {
    assert.equal(response?.status, 503);
    assert.deepEqual(await response?.json(), { code: 'browser_upload_unavailable' });
  }
  assert.deepEqual(calls, []);
});

test('an admin can reduce and revoke access from the page list without opening the reader', async (t) => {
  const browser = await chromium.launch(await browserOptions(t));
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.addInitScript(() => localStorage.setItem('locale', 'en'));
  const id = randomUUID();
  const grantId = randomUUID();
  const title = 'The page only its readers can open';
  const access = { grantId, displayName: 'Named reader', emailHint: '', pending: false, role: 'commenter' };
  let grants = [access];
  const changes: object[] = [];
  const readerVisits: string[] = [];
  await page.route(site + '/**', (route) => {
    const url = new URL(route.request().url());
    switch (url.pathname) {
      case '/auth/me':
        return route.fulfill({ json: { admin: true, approved: true, artifacts: true, displayName: 'Admin' } });
      case '/api/pages': return route.fulfill({ json: [] });
      case '/admin/pages': return route.fulfill({ json: [{ id, title, createdAt: '2026-11-01T13:00:00.000Z' }] });
      case '/api/artifacts_list_access':
        assert.equal(url.searchParams.get('pageId'), id);
        return route.fulfill({ json: grants });
      case '/api/artifacts_set_access': {
        const change = route.request().postDataJSON();
        changes.push(change);
        grants = change.revoke ? [] : [{ ...access, role: change.role }];
        return route.fulfill({ status: 204 });
      }
      case '/p/' + id:
        readerVisits.push(url.pathname);
        return route.fulfill({ status: 404 });
      default: return serveShell(route);
    }
  });
  await page.goto(site);
  await page.getByRole('button', { name: 'All pages' }).click();
  await page.getByRole('button', { name: 'Manage access' }).click();
  const dialog = page.getByRole('dialog', { name: /Manage access to/ });
  await dialog.getByRole('button', { name: 'Change to viewer' }).click();
  await dialog.getByText('Viewer', { exact: true }).waitFor();
  assert.equal(await dialog.getByRole('button', { name: 'Share', exact: true }).count(), 0);
  assert.equal(await dialog.getByRole('combobox').count(), 0);
  await dialog.getByRole('button', { name: 'Remove Named reader' }).click();
  await dialog.getByText('Named reader', { exact: true }).waitFor({ state: 'hidden' });
  assert.deepEqual(changes, [{ pageId: id, grantId, role: 'viewer' }, { pageId: id, revoke: grantId }]);
  assert.deepEqual(readerVisits, []);
});

const testDatabaseUrl = process.env.DATABASE_URL;

test('§8 Chromium stages and publishes a package through the real exchange, storage, commit and publish handlers', {
  skip: !testDatabaseUrl && 'needs the pinned Pages PostgreSQL runner',
}, async (t) => {
  const admin = new pg.Pool({ connectionString: testDatabaseUrl });
  try {
    await admin.query('CREATE DATABASE pages_browser_upload');
  } finally {
    await admin.end();
  }
  const databaseUrl = new URL('/pages_browser_upload', testDatabaseUrl).href;
  const pool = new pg.Pool({ connectionString: databaseUrl });
  t.after(() => pool.end());
  const importEnv = await importEmptyPreprod(pool);
  const idp = await startFakeIdp(t, site);
  // The upload page only renders for https storage origins, so the store speaks
  // TLS and the server trusts its certificate for the run.
  const large = 1024 * 1024;
  let letGo = () => {};
  const readable = new Promise<void>((resolve) => { letGo = resolve; });
  // The staged large files stay in the storage until `letGo` is called.
  const store = new class extends FakeS3Store {
    override async get(key: string) {
      const object = await super.get(key);
      if (key.includes('/staging/') && object && object.bytes.length > large) await readable;
      return object;
    }
  }();
  const storage = await startStorage(t, store, undefined, site);
  const trusted = getCACertificates('default');
  assert.ok(storage.certificate);
  setDefaultCACertificates([...trusted, storage.certificate]);
  t.after(() => setDefaultCACertificates(trusted));
  const server = createPagesServer({ env: {
    ...importEnv, DATABASE_URL: databaseUrl, PUBLIC_URL: site, PAGES_RAW_BASE: rawBase, OIDC_ISSUER: idp.issuer,
    PAGES_ARTIFACTS: 'on', PAGES_ARTIFACTS_BROWSER_UPLOAD: 'on',
    S3_ENDPOINT: storage.endpoint, S3_REGION: 'test', S3_BUCKET: 'pages', S3_PREFIX: 'preprod',
    S3_WRITER_ACCESS_KEY: 'writer', S3_WRITER_SECRET_KEY: 'test-writer-secret',
    S3_READER_ACCESS_KEY: 'reader', S3_READER_SECRET_KEY: 'test-reader-secret',
    PAGES_V1_S3_ENDPOINT: storage.endpoint, PAGES_V1_S3_REGION: 'test', PAGES_V1_S3_BUCKET: 'pages',
    PAGES_V1_S3_WRITER_ACCESS_KEY: 'writer', PAGES_V1_S3_WRITER_SECRET_KEY: 'test-writer-secret',
    PAGES_V1_S3_READER_ACCESS_KEY: 'reader', PAGES_V1_S3_READER_SECRET_KEY: 'test-reader-secret',
    SESSION_ENCRYPTION_KEY: '01'.repeat(32), READER_TICKET_HMAC_KEY: '02'.repeat(32),
  } }).listen(0, '127.0.0.1');
  t.after(() => { server.close(); server.closeAllConnections(); });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const session = await signIn(client(address.port), (url) => idp.authorize(url));
  const page = await openPagesBrowser(t, address.port, session);
  const context = page.context();
  const cspBlocked: string[] = [];
  context.on('console', (message) => {
    if (/violates the following Content Security Policy/i.test(message.text())) cspBlocked.push(message.text());
  });
  type Exchange = { method: string; url: URL; status: number; csp?: string; type?: string; body?: string };
  const exchanges: Exchange[] = [];
  context.on('response', (response) => {
    const request = response.request();
    const url = new URL(response.url());
    if (url.origin !== storage.endpoint && !url.pathname.startsWith('/api/v1/artifacts/upload/')) return;
    const entry: Exchange = { method: request.method(), url, status: response.status(),
      csp: response.headers()['content-security-policy'], type: request.resourceType() };
    exchanges.push(entry);
    if (entry.status >= 400) void response.text().then((body) => { entry.body = body; }, () => {});
  });

  const title = 'Browser package witness';
  await page.goto(site);
  await page.getByRole('button', { name: 'Upload individual files' }).click();
  const dialog = page.getByRole('dialog', { name: 'Publish a page' });
  await dialog.getByRole('textbox', { name: 'Title' }).fill(title);
  await dialog.getByRole('button', { name: 'Prepare upload' }).click();
  const link = dialog.getByRole('link', { name: 'Open upload page' });
  const href = await link.getAttribute('href');
  assert.ok(href);
  const uploadUrl = new URL(href);
  assert.ok(uploadUrl.hash.startsWith('#t='));
  const [upload] = await Promise.all([page.waitForEvent('popup'), link.click()]);

  // The page document is served with the raw CSP header the host sends.
  await upload.waitForLoadState();
  // The page exchanges the fragment token for the upload cookie, then drops the
  // fragment so the token stays out of history and referrers.
  for (let wait = 0; wait < 15_000 && upload.url() !== site + uploadUrl.pathname; wait += 100) await delay(100);
  assert.equal(upload.url(), site + uploadUrl.pathname,
    JSON.stringify(exchanges.map(({ method, url, status, body }) => [method, url.pathname, status, body])));
  const document = exchanges.find(({ method, url }) => method === 'GET' && url.pathname === uploadUrl.pathname);
  assert.equal(document?.status, 200);
  assert.equal(document?.type, 'document');
  assert.match(document?.csp ?? '', /default-src 'none'/);
  assert.ok(document?.csp?.includes(storage.endpoint));
  const exchange = exchanges.find(({ url }) => url.pathname === uploadUrl.pathname + '/exchange');
  assert.equal(exchange?.status, 200, exchange?.body);
  const cookies = await context.cookies(site);
  assert.ok(cookies.some(({ name }) => name === '__Host-artifacts_upload'));

  const dialogs: string[] = [];
  let answer: string | undefined;
  upload.on('dialog', (question) => { dialogs.push(question.message()); void (answer ? question.accept(answer) : question.dismiss()); });
  const image = (fill: number) => Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(large, fill)]);
  const largeFiles = [1, 2].map((fill) => ({ name: `large-${fill}.png`, mimeType: 'image/png', buffer: image(fill) }));
  const smallFiles = [
    { name: 'index.html', mimeType: 'text/html',
      buffer: Buffer.from('<!doctype html><link rel="stylesheet" href="page.css"><h1>Published package</h1>') },
    { name: 'page.css', mimeType: 'text/css', buffer: Buffer.from('h1 { color: navy }') },
  ];
  // The page commits four files at a time: the small ones do not wait for the large ones,
  // the second large one waits for the first, and nobody is asked anything.
  const files = [...largeFiles, ...smallFiles];
  await upload.locator('input[type=file][multiple]').setInputFiles(files);
  const staged = async (names: { name: string }[]) => {
    for (const { name } of names) await upload.getByText(name + ': staged', { exact: true }).waitFor({ timeout: 30_000 })
      .catch(async (cause) => { throw new Error([...dialogs, await upload.locator('#files').innerText()].join('\n'), { cause }); });
  };
  await staged(smallFiles);
  for (const { name } of largeFiles) await upload.getByText(name + ': committing', { exact: true }).waitFor();
  letGo();
  await staged(largeFiles);
  assert.deepEqual(dialogs, []);
  assert.equal(await upload.locator('#error').textContent(), '');
  assert.deepEqual(cspBlocked, [], 'Chromium blocked the upload page under its own CSP');

  // Each file opened a staging session, the browser PUT its bytes to the signed
  // URL, and the commit handler closed it: three handlers per file.
  const pathname = uploadUrl.pathname;
  assert.deepEqual(exchanges.filter(({ method, url }) => method === 'POST' && url.pathname === pathname + '/files')
    .map(({ status }) => status), files.map(() => 201));
  const puts = exchanges.filter(({ method, url }) => method === 'PUT' && url.searchParams.has('X-Amz-Signature'));
  assert.deepEqual(puts.map(({ status }) => status), files.map(() => 200));
  assert.deepEqual(exchanges.filter(({ method, url }) => method === 'POST' && url.pathname.endsWith('/commit'))
    .map(({ status }) => status), files.map(() => 200));
  // Commit promotes each staged object to its content-addressed blob, so the
  // bytes the browser PUT are already in the store before any publish.
  for (const { name, buffer } of files) {
    const digest = createHash('sha256').update(buffer).digest('hex');
    const object = await storage.store.get(`artifacts/${storageScopeId}/blobs/sha256/${digest}`);
    assert.deepEqual(object && Buffer.from(object.bytes), buffer, 'the browser PUT of ' + name + ' did not reach the store');
  }

  const [listed] = await Promise.all([
    page.waitForResponse((response) => new URL(response.url()).pathname === '/api/artifacts_list_assets'),
    dialog.getByRole('button', { name: 'Review files' }).click(),
  ]);
  assert.equal(listed.status(), 200, await listed.text());
  for (const { name } of files) await dialog.getByText(name, { exact: true }).waitFor();
  const [published] = await Promise.all([
    page.waitForResponse((response) => new URL(response.url()).pathname === '/api/artifacts_publish_bundle_v2'),
    dialog.getByRole('button', { name: 'Publish', exact: true }).click(),
  ]);
  assert.equal(published.status(), 201, await published.text());
  const receipt = await published.json();
  assert.equal(receipt.commitState, 'committed');
  const { artifactId, releaseId } = receipt.output;
  await page.getByRole('link', { name: title }).waitFor();
  assert.deepEqual(cspBlocked, []);

  // The published package is the current release, byte-identical in the v1 bucket.
  const releases = createPostgresArtifactStore(pool);
  assert.equal(await releases.getCurrentReleaseId(artifactId), releaseId);
  const release = await releases.getRelease(releaseId);
  assert.ok(release);
  const manifest = parseManifest(release.manifest);
  const publishedFiles = manifest.files as Array<{ path: string; digest: string }>;
  assert.deepEqual(publishedFiles.map(({ path }) => path).sort(), files.map(({ name }) => name).sort());
  for (const { name, buffer } of files) {
    const digest = createHash('sha256').update(buffer).digest('hex');
    assert.equal(publishedFiles.find(({ path }) => path === name)?.digest, 'sha256:' + digest);
    const object = await storage.store.get(`artifacts/${storageScopeId}/blobs/sha256/${digest}`);
    assert.deepEqual(object?.bytes, buffer);
  }

  // A path that is already staged is a conflict: the page asks for another one, and the same upload then passes.
  answer = 'notes-2.css';
  const commits = () => exchanges.filter(({ method, url }) => method === 'POST' && url.pathname.endsWith('/commit')).slice(files.length)
    .map(({ status }) => status);
  const notes = (content: string) => upload.locator('input[type=file][multiple]').setInputFiles([
    { name: 'notes.css', mimeType: 'text/css', buffer: Buffer.from(content) }]);
  await notes('p { color: navy }');
  await upload.getByText('notes.css: staged', { exact: true }).waitFor();
  await notes('p { color: teal }');
  await upload.getByText('notes.css: staged', { exact: true }).nth(1).waitFor({ timeout: 30_000 })
    .catch(async (cause) => { throw new Error([...dialogs, ...commits(), await upload.locator('#files').innerText()].join('\n'), { cause }); });
  assert.deepEqual(commits(), [200, 409, 200]);
  assert.equal(dialogs.length, 1);
  // The page does not read the text of the refusal, so the same conflict is made once more.
  const conflict = await upload.evaluate(async (base) => {
    const post = async (path: string, body: object) => (await fetch(`${base}/${path}`, { method: 'POST',
      headers: { 'content-type': 'application/json', 'x-artifact-upload': '1' }, body: JSON.stringify(body) })).json();
    const file = new TextEncoder().encode('p { color: red }');
    const described = { path: 'notes.css', mimeType: 'text/css', size: file.length };
    const { uploadId, uploadUrl, requiredHeaders } = await post('files', described);
    await fetch(uploadUrl, { method: 'PUT', body: file, headers: { 'content-type': requiredHeaders['content-type'] } });
    const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', file))].map((byte) => byte.toString(16).padStart(2, '0')).join('');
    return post(`files/${uploadId}/commit`, { ...described, digest: `sha256:${digest}`, idempotencyKey: crypto.randomUUID() });
  }, pathname);
  assert.equal(conflict.code, 'path_already_staged');
  assert.match(conflict.message, /another path/u);
  const { rows } = await pool.query('SELECT path FROM artifacts.staged_files WHERE path LIKE $1 ORDER BY path', ['notes%']);
  assert.deepEqual(rows, [{ path: 'notes-2.css' }, { path: 'notes.css' }]);

  // A real browser click approves: the form POST carries the site origin only
  // when the page allows same-origin referrers.
  const challenge = await page.evaluate(async ({ id, release }) => {
    const response = await fetch('/api/artifacts_delete', { method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ artifactId: id, expectedCurrentReleaseId: release, idempotencyKey: crypto.randomUUID() }) });
    return { status: response.status, body: await response.json() };
  }, { id: artifactId, release: releaseId });
  assert.equal(challenge.status, 409, JSON.stringify(challenge.body));
  const { managementUrl } = challenge.body.error.details;
  await page.setExtraHTTPHeaders({ 'Accept-Language': 'en' });
  await page.goto(managementUrl);
  await page.getByRole('button', { name: 'Allow the deletion' }).click();
  await page.getByRole('heading', { name: 'Deletion allowed' }).waitFor();
});

test('a large file committed by the upload page waits for its turn, after the page is checked; a small one does not', async () => {
  const turns: string[] = [];
  const busy = new Error('upload_busy');
  const { request, sessionId, signer, staged } = fixture({}, true, async (owner) => { turns.push(owner); throw busy; });
  const path = `/api/v1/artifacts/upload/${sessionId}/files/${randomUUID()}/commit`;
  const args = { path: 'a.png', mimeType: 'image/png', size: 10, digest: 'sha256:0', idempotencyKey: 'key' };
  const headers = (id: string) => ({ ...sameOrigin(site), 'X-Artifact-Upload': '1', Cookie: '__Host-artifacts_upload=' + signer.sign(id) });
  staged.maxSize = 1024 * 1024 + 1;
  assert.equal((await request(path, args, headers(randomUUID())))?.status, 403);
  assert.deepEqual(turns, []);
  // The size that counts is the signed one, not the one of the request. The refusal leaves before the storage.
  await assert.rejects(request(path, args, headers(sessionId)), busy);
  assert.deepEqual(turns, [userKeyFor(actor.iss, actor.sub)]);
  assert.equal((await request(`/api/v1/artifacts/upload/${sessionId}/files`, args, headers(sessionId)))?.status, 201);
  staged.maxSize = 1024 * 1024;
  await assert.rejects(request(path, args, headers(sessionId)), /unexpected commit/);
  assert.equal(turns.length, 1, 'only the commit of a large file reads many bytes back');
});
