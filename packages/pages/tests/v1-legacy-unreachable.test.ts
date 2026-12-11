import assert from 'node:assert/strict';
import { IncomingMessage } from 'node:http';
import { Socket } from 'node:net';
import { test } from 'node:test';
import { compileArtifactsProfile, RADAR_ARTIFACTS_PROFILE } from '@sentropic/artifacts/mcp-core';
import { createShell } from '../shell/svelte/host.ts';
import { createRawRouter, createSiteRouter } from '../server/router.ts';
import type { SiteActor } from '../server/ports.ts';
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

test('v1 site dispatch serves artifact routes and v1 ports instead of legacy handlers', async () => {
  const calls = { gate: 0, grant: 0, revoke: 0, favicon: 0, shareList: 0, modList: 0 };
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
    comments: { enabled: false, route: async () => { throw new Error('not probed'); }, close: async () => undefined },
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
        issue: async () => ({ flowId: 'f', ticketId: 't', targetOrigin: RAW_ORIGIN }),
        favicon: async () => { calls.favicon++; return { bytes: Buffer.from('icon'), type: 'image/png' }; },
        resolve: async () => ({ artifactId: PAGE }),
      },
      sharing: { lookup: async () => [], list: async () => { calls.shareList++; return []; }, change: async () => undefined },
      moderation: { list: async () => { calls.modList++; return []; }, listOwned: async () => [], withdraw: async () => undefined },
      browserUpload: false,
      countUpload: async () => undefined,
      publishUploadedFiles: async () => ({ ok: true }),
      readOnly: false, mcpAuth: null,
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
  current = null;
  const refused = await router(fakeReq('POST', '/reader-activation', '{}', false));
  assert.equal(refused.status, 403);
  assert.ok(logs.some((line) => line.includes('"mode":"v1"')), logs.join('\n'));
});

test('v1 raw dispatch redeems and serves through the artifact reader only', async () => {
  const calls = { redeem: 0, raw: 0 };
  const route = createRawRouter(site, {
    commentsEnabled: false, log: () => undefined,
    artifactReader: {
      grantAge: 55,
      redeem: async () => { calls.redeem++; return 'grant-token'; },
      raw: async () => { calls.raw++; return { status: 200, bytes: Buffer.from('hello'), headers: { 'Content-Type': 'text/html' } }; },
    },
  });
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
});
