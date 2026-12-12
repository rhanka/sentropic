import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { IncomingMessage } from 'node:http';
import { Socket } from 'node:net';
import { test } from 'node:test';
import { compileArtifactsProfile, RADAR_ARTIFACTS_PROFILE } from '@sentropic/artifacts/mcp-core';
import { createShell } from '../shell/svelte/host.ts';
import { createRawRouter, createSiteRouter } from '../server/router.ts';
import type { PageMetadata, ReleaseFileStream, SiteActor } from '../server/ports.ts';
import { rawBase, site } from './fixtures/v0/server-http.ts';

const PAGE = 'e3ac5ba5-8ee3-47a0-8f82-16ca40c85bbc';
const RELEASE = 'f3ac5ba5-8ee3-47a0-8f82-16ca40c85bbc';
const RAW_ORIGIN = `https://${PAGE}.${rawBase}`;
const actor: SiteActor = { iss: 'https://auth.sent-tech.ca', sub: 'user-1', exp: 4_102_444_800,
  email: 'user@example.test', emailVerified: true, name: 'User', admin: false };

function fakeReq(method: string, path: string, body?: string, sameOrigin = true) {
  const req = new IncomingMessage(new Socket());
  req.method = method;
  req.url = path;
  req.headers = {
    ...(sameOrigin ? { origin: site, 'sec-fetch-site': 'same-origin' } : {}),
    ...(body === undefined ? {} : { 'content-type': 'application/json' }),
  };
  req.headersDistinct = { 'sec-fetch-dest': ['empty'] };
  if (body !== undefined) req.push(Buffer.from(body));
  req.push(null);
  return { req, target: path, path: path.split('?', 1)[0], origin: site };
}

test('app.ts keeps legacy construction behind the if (artifacts) guard', () => {
  const source = readFileSync(new URL('../server/app.ts', import.meta.url), 'utf8');
  // Exact guard in adapters(): `if (artifacts) {` returns the v1 site/raw
  // routes; legacy S3 clients, page store/access and the v0 comments
  // authority below it are constructed only when openPagesArtifacts is null.
  const guard = source.indexOf('      if (artifacts) {');
  assert.ok(guard >= 0, 'exact guard line missing from app.ts');
  const v1Route = source.indexOf('v1: { artifacts:');
  assert.ok(v1Route > guard, 'v1 route must be built inside the guard');
  for (const legacyConstruction of ['createS3ClientsFromEnv', 'createPageStore', 'createPageAccess', 'createV0CommentsAuthority']) {
    assert.ok(source.indexOf(legacyConstruction, guard) > v1Route, `${legacyConstruction} must sit behind the guard`);
  }
});

test('v1 site dispatch serves artifact routes and v1 ports instead of legacy handlers', async () => {
  const calls = { gate: 0, grant: 0, revoke: 0, favicon: 0, shareList: 0, shareChange: 0, lookup: 0, modList: 0, withdraw: 0, issue: 0 };
  const legacyCalls: string[] = [];
  let commentsCalls = 0;
  const trip = (name: string) => async () => {
    legacyCalls.push(name);
    throw new Error(`legacy ${name} reached in v1 mode`);
  };
  const invoked: string[] = [];
  const logs: string[] = [];
  let current: SiteActor | null = actor;
  const profile = compileArtifactsProfile({ ...RADAR_ARTIFACTS_PROFILE,
    profileRevisionId: 'pages-artifacts.v2', resultEnvelopeVersion: 2, requireExpectedCurrentReleaseId: true });
  const options = {
    shell: createShell(site, rawBase, 'v0'),
    auth: {
      session: async () => current,
      login: async () => { throw new Error('not probed'); },
      callback: async () => { throw new Error('not probed'); },
      logout: async () => { throw new Error('not probed'); },
      logoutDone: async () => { throw new Error('not probed'); },
      artifactsActor: async () => current,
    },
    zip: { read: async () => { throw new Error('not probed'); } },
    ready: async () => undefined,
    comments: { enabled: false, route: async () => { commentsCalls++; throw new Error('comments route reached in v1 mode'); }, close: async () => undefined },
    log: (message: string) => logs.push(message),
    v1: {
      artifacts: {
        profile, confirmation: {}, upload: {}, storageScopeId: 'pages-preprod',
        actor: async () => current && { ...current, scopes: ['pages:artifacts:read', 'pages:artifacts:write'] },
        invoke: async (name: string) => { invoked.push(name); return { ok: true, result: { body: { artifactId: PAGE } } }; },
      },
      reader: {
        gate: async () => { calls.gate++; return { artifactId: PAGE, releaseId: RELEASE, channel: 'stable', consentRequired: false }; },
        grant: async () => { calls.grant++; return 'granted'; },
        revoke: async () => { calls.revoke++; return true; },
        issue: async () => { calls.issue++; return { flowId: 'f', ticketId: 't', targetOrigin: RAW_ORIGIN }; },
        favicon: async () => { calls.favicon++; return { bytes: Buffer.from('icon'), type: 'image/png' }; },
        resolve: async () => ({ artifactId: PAGE }),
      },
      sharing: { lookup: async () => { calls.lookup++; return []; }, list: async () => { calls.shareList++; return []; }, change: async () => { calls.shareChange++; } },
      moderation: { list: async () => { calls.modList++; return []; }, listOwned: async () => [], withdraw: async () => { calls.withdraw++; } },
      browserUpload: false,
      countUpload: async () => undefined,
      publishUploadedFiles: async () => ({ ok: true }),
      readOnly: false, mcpAuth: null,
    },
    // Dual injection (review fix 5): failing legacy adapters ride along with
    // v1; any legacy call in v1 mode records + throws and fails below.
    legacy: {
      readOnly: false,
      grantConsent: trip('grantConsent'), hasRelease: trip('hasRelease'),
      pageWrites: { runSerialized: trip('pageWrites.runSerialized') },
      uploadAttemptsPerHour: 20, lookupAttemptsPerHour: 30,
      pages: { getPage: trip('pages.getPage'), publishPage: trip('pages.publishPage'),
        listPages: trip('pages.listPages'), listAllPages: trip('pages.listAllPages'), deletePage: trip('pages.deletePage') },
      reader: { getFile: trip('reader.getFile') },
      tickets: { mint: trip('tickets.mint') },
      hasConsent: trip('hasConsent'),
      access: { recordSignIn: trip('access.recordSignIn'), readerGrant: trip('access.readerGrant'),
        hasReaderGrant: trip('access.hasReaderGrant'), lookupPeople: trip('access.lookupPeople'),
        listAccess: trip('access.listAccess'), setAccess: trip('access.setAccess') },
    },
  } as unknown as Parameters<typeof createSiteRouter>[0];
  const router = createSiteRouter(options);
  const gate = await router(fakeReq('GET', `/reader-gate?pageId=${PAGE}`));
  assert.deepEqual([gate.status, (await gate.json()).consentRequired, calls.gate], [200, false, 1]);
  const grant = await router(fakeReq('POST', '/reader-consents/grant', JSON.stringify({ pageId: PAGE, releaseId: RELEASE })));
  assert.deepEqual([grant.status, calls.grant], [204, 1]);
  const revoke = await router(fakeReq('POST', '/reader-consents/revoke', JSON.stringify({ pageId: PAGE })));
  assert.deepEqual([revoke.status, calls.revoke], [204, 1]);
  const favicon = await router(fakeReq('GET', `/api/artifacts_favicon?pageId=${PAGE}`));
  assert.deepEqual([favicon.status, await favicon.text(), calls.favicon], [200, 'icon', 1]);
  const me = await router(fakeReq('GET', '/auth/me'));
  assert.equal((await me.json()).artifacts, true);
  // Legacy listPages/listAccess/listAllPages exist only in the legacy switch
  // behind `if (!legacy) return notFound()`; in v1 mode these endpoints are
  // served by the artifact routes and the v1 sharing/moderation ports.
  const listed = await router(fakeReq('POST', '/api/artifacts_list', '{}'));
  assert.deepEqual([listed.status, invoked], [200, ['artifacts_list']]);
  const access = await router(fakeReq('GET', `/api/artifacts_list_access?pageId=${PAGE}`));
  assert.deepEqual([access.status, calls.shareList], [200, 1]);
  current = { ...actor, admin: true };
  const adminPages = await router(fakeReq('GET', '/admin/pages'));
  assert.deepEqual([adminPages.status, calls.modList], [200, 1]);
  const setAccess = await router(fakeReq('POST', '/api/artifacts_set_access',
    JSON.stringify({ pageId: PAGE, email: 'x@example.test', role: 'viewer' })));
  assert.deepEqual([setAccess.status, calls.shareChange], [204, 1]);
  const lookup = await router(fakeReq('GET', `/api/artifacts_lookup_people?pageId=${PAGE}&q=x`));
  assert.deepEqual([lookup.status, calls.lookup], [200, 1]);
  const withdraw = await router(fakeReq('POST', '/admin/pages/delete', JSON.stringify({ artifactId: PAGE })));
  assert.deepEqual([withdraw.status, calls.withdraw], [204, 1]);
  const activation = await router(fakeReq('POST', '/reader-activation', JSON.stringify({
    artifactId: PAGE, releaseId: RELEASE, targetOrigin: RAW_ORIGIN, channel: 'stable', nonce: 'a'.repeat(43),
  })));
  assert.deepEqual([activation.status, calls.issue], [200, 1]);
  const comments = await router(fakeReq('POST', `/api/comments/${PAGE}/threads`, '{}'));
  assert.equal(comments.status, 404);
  current = null;
  const refused = await router(fakeReq('POST', '/reader-activation', '{}', false));
  assert.equal(refused.status, 403);
  assert.deepEqual(legacyCalls, [], 'no legacy adapter may run in v1 mode');
  assert.equal(commentsCalls, 0, 'comments route must not run in v1 mode');
  assert.ok(logs.some((line) => line.includes('"mode":"v1"')), logs.join('\n'));
});

test('v1 raw dispatch redeems and serves through the artifact reader only', async () => {
  const calls = { redeem: 0, raw: 0 };
  const legacyRawCalls: string[] = [];
  const tripRaw = (name: string) => () => {
    legacyRawCalls.push(name);
    throw new Error(`legacy raw ${name} reached in v1 mode`);
  };
  const route = createRawRouter(site, {
    commentsEnabled: false, log: () => undefined,
    artifactReader: {
      grantAge: 55,
      redeem: async () => { calls.redeem++; return 'grant-token'; },
      raw: async () => { calls.raw++; return { status: 200, bytes: Buffer.from('hello'), headers: { 'Content-Type': 'text/html' } }; },
    },
    // Dual injection: failing legacy raw ports ride along with v1.
    reader: { getFile: tripRaw('reader.getFile') },
    verifier: { redeem: tripRaw('verifier.redeem'), verifyGrant: tripRaw('verifier.verifyGrant') },
    access: { recordSignIn: tripRaw('access.recordSignIn'), readerGrant: tripRaw('access.readerGrant'),
      hasReaderGrant: tripRaw('access.hasReaderGrant'), lookupPeople: tripRaw('access.lookupPeople'),
      listAccess: tripRaw('access.listAccess'), setAccess: tripRaw('access.setAccess') },
    currentReleaseId: tripRaw('currentReleaseId'), readOnly: false,
  } as unknown as Parameters<typeof createRawRouter>[1]);
  const nonce = 'a'.repeat(43);
  const req = new IncomingMessage(new Socket());
  req.method = 'POST';
  req.headers = { origin: RAW_ORIGIN, 'sec-fetch-site': 'same-origin', 'x-artifact-activation': '1',
    'content-type': 'application/json', cookie: `__Host-artifacts_nonce=${nonce}` };
  req.headersDistinct = { 'sec-fetch-dest': ['empty'] };
  req.push(Buffer.from(JSON.stringify({ flowId: nonce, ticketId: 'ticket' })));
  req.push(null);
  const activated = await route({ req, target: '/_reader/activate', path: '/_reader/activate', origin: RAW_ORIGIN }, PAGE);
  assert.equal(activated.status, 204);
  assert.equal(calls.redeem, 1);
  assert.match(activated.headers.getSetCookie().join('\n'), /__Host-artifacts_grant=grant-token/);
  const rawReq = new IncomingMessage(new Socket());
  rawReq.method = 'GET';
  rawReq.headers = { cookie: '__Host-artifacts_grant=grant-token' };
  rawReq.headersDistinct = { 'sec-fetch-dest': ['iframe'] };
  const served = await route({ req: rawReq, target: '/index.html', path: '/index.html', origin: RAW_ORIGIN }, PAGE);
  assert.deepEqual([served.status, await served.text(), calls.raw], [200, 'hello', 1]);
  assert.deepEqual(legacyRawCalls, [], 'no legacy raw port may run in v1 mode');
});

test('control: legacy-only site dispatch reaches the legacy page store', async () => {
  const legacySeen: string[] = [];
  const page = { id: PAGE, releaseId: RELEASE, title: 'Page', ownerIss: actor.iss, ownerSub: actor.sub,
    ownerEmail: actor.email, ownerName: actor.name, createdAt: '2026-01-01T00:00:00.000Z', files: [] };
  const router = createSiteRouter({
    shell: createShell(site, rawBase, 'v0'),
    auth: { session: async () => actor, login: async () => { throw new Error('not probed'); },
      callback: async () => { throw new Error('not probed'); }, logout: async () => { throw new Error('not probed'); },
      logoutDone: async () => { throw new Error('not probed'); }, artifactsActor: async () => actor },
    zip: { read: async () => { throw new Error('not probed'); } },
    ready: async () => undefined,
    comments: { enabled: false, route: async () => { throw new Error('not probed'); }, close: async () => undefined },
    log: () => undefined,
    legacy: {
      readOnly: false,
      grantConsent: async () => { legacySeen.push('grantConsent'); },
      hasRelease: async () => { legacySeen.push('hasRelease'); return true; },
      pageWrites: { runSerialized: async (_id: string, fn: () => Promise<unknown>) => fn() },
      uploadAttemptsPerHour: 20, lookupAttemptsPerHour: 30,
      pages: { getPage: async () => { legacySeen.push('pages.getPage'); return page; },
        publishPage: async () => { legacySeen.push('pages.publishPage'); },
        listPages: async () => { legacySeen.push('pages.listPages'); return []; },
        listAllPages: async () => { legacySeen.push('pages.listAllPages'); return []; },
        deletePage: async () => { legacySeen.push('pages.deletePage'); } },
      reader: { getFile: async () => { legacySeen.push('reader.getFile'); return null; } },
      tickets: { mint: async () => { legacySeen.push('tickets.mint'); return 'ticket'; } },
      hasConsent: async () => { legacySeen.push('hasConsent'); return true; },
      access: { recordSignIn: async () => { legacySeen.push('access.recordSignIn'); },
        readerGrant: async () => { legacySeen.push('access.readerGrant'); return 'grant-1'; },
        hasReaderGrant: async () => { legacySeen.push('access.hasReaderGrant'); return true; },
        lookupPeople: async () => { legacySeen.push('access.lookupPeople'); return []; },
        listAccess: async () => { legacySeen.push('access.listAccess'); return []; },
        setAccess: async () => { legacySeen.push('access.setAccess'); } },
    },
  } as unknown as Parameters<typeof createSiteRouter>[0]);
  const listed = await router(fakeReq('POST', '/api/artifacts_list', '{}'));
  assert.deepEqual([listed.status, legacySeen], [200, ['pages.listPages']]);
});

test('control: legacy-only raw dispatch redeems and serves through legacy ports', async () => {
  const legacySeen: string[] = [];
  const page = { id: PAGE, releaseId: RELEASE, title: 'Page', ownerIss: actor.iss, ownerSub: actor.sub,
    ownerEmail: actor.email, ownerName: actor.name, createdAt: '2026-01-01T00:00:00.000Z',
    files: [{ path: 'index.html', mime: 'text/html', size: 5, versionId: 'v1' }] };
  const route = createRawRouter(site, {
    commentsEnabled: false, log: () => undefined,
    // M3: the legacy raw path serves pinned versions only; `getFile` stays a
    // tripwire so a whole-object read cannot come back through this route.
    reader: { getFile: async () => { throw new Error('whole-object read reached in the legacy control'); },
      openFile: async (_id: string, _release: string, path: string, input: { versionId: string }):
      Promise<ReleaseFileStream | null> => {
        legacySeen.push(`reader.openFile:${path}:${input.versionId}`);
        return { contentType: 'text/html', size: 5, versionId: input.versionId,
          stream: (async function* () { yield Buffer.from('hello'); })() };
      } },
    page: async () => page as unknown as PageMetadata,
    verifier: {
      redeem: () => { legacySeen.push('verifier.redeem'); return { value: 'legacy-grant', releaseId: RELEASE, accessGrantId: null }; },
      verifyGrant: () => { legacySeen.push('verifier.verifyGrant'); return { releaseId: RELEASE, accessGrantId: null }; },
    },
    access: { recordSignIn: async () => undefined, readerGrant: async () => undefined,
      hasReaderGrant: async () => true, lookupPeople: async () => [], listAccess: async () => [], setAccess: async () => undefined },
    currentReleaseId: async () => { legacySeen.push('currentReleaseId'); return RELEASE; },
    readOnly: false,
  });
  const nonce = 'b'.repeat(43);
  const req = new IncomingMessage(new Socket());
  req.method = 'POST';
  req.headers = { origin: RAW_ORIGIN, 'sec-fetch-site': 'same-origin', 'x-artifact-activation': '1',
    'content-type': 'application/json', cookie: `__Host-artifacts_nonce=${nonce}` };
  req.headersDistinct = { 'sec-fetch-dest': ['empty'] };
  req.push(Buffer.from(JSON.stringify({ flowId: nonce, ticketId: 'ticket' })));
  req.push(null);
  const activated = await route({ req, target: '/_reader/activate', path: '/_reader/activate', origin: RAW_ORIGIN }, PAGE);
  assert.equal(activated.status, 204);
  const rawReq = new IncomingMessage(new Socket());
  rawReq.method = 'GET';
  rawReq.headers = { cookie: '__Host-artifacts_grant=legacy-grant' };
  rawReq.headersDistinct = { 'sec-fetch-dest': ['iframe'] };
  const served = await route({ req: rawReq, target: '/index.html', path: '/index.html', origin: RAW_ORIGIN }, PAGE);
  assert.deepEqual([served.status, await served.text()], [200, 'hello']);
  assert.ok(legacySeen.includes('verifier.redeem') && legacySeen.includes('reader.openFile:index.html:v1'), legacySeen.join(','));
});
