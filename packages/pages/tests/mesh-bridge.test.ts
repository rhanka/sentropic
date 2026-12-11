import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { compileArtifactsProfile, RADAR_ARTIFACTS_PROFILE } from '@sentropic/artifacts/mcp-core';
import { createShell } from '../shell/svelte/host.ts';
import { createPagesRequestHandler } from '../server/mesh.ts';
import { createRawRouter, createSiteRouter } from '../server/router.ts';
import type { SiteActor } from '../server/ports.ts';
import { client, rawBase, site } from './fixtures/v0/server-http.ts';

const PAGE = 'e3ac5ba5-8ee3-47a0-8f82-16ca40c85bbc';
const RAW_HOST = `${PAGE}.${rawBase}`;
const actor: SiteActor = { iss: 'https://auth.sent-tech.ca', sub: 'user-1', exp: 4_102_444_800,
  email: 'user@example.test', emailVerified: true, name: 'User', admin: false };

function fixture() {
  const calls = { invoke: [] as string[], raw: 0, gate: 0 };
  const profile = compileArtifactsProfile({ ...RADAR_ARTIFACTS_PROFILE,
    profileRevisionId: 'pages-artifacts.v2', resultEnvelopeVersion: 2, requireExpectedCurrentReleaseId: true });
  const siteRoute = createSiteRouter({
    shell: createShell(site, rawBase, 'v0'),
    auth: { session: async () => actor, artifactsActor: async () => ({ ...actor, scopes: ['pages:artifacts:read'] }),
      login: async () => { throw new Error('not probed'); }, callback: async () => { throw new Error('not probed'); },
      logout: async () => { throw new Error('not probed'); }, logoutDone: async () => { throw new Error('not probed'); } },
    zip: { read: async () => { throw new Error('not probed'); } },
    ready: async () => undefined,
    comments: { enabled: false, route: async () => { throw new Error('not probed'); }, close: async () => undefined },
    v1: {
      artifacts: { profile, confirmation: {}, upload: {}, storageScopeId: 'pages-preprod',
        actor: async () => ({ ...actor, scopes: ['pages:artifacts:read', 'pages:artifacts:write'] }),
        invoke: async (name: string) => { calls.invoke.push(name); return { ok: true, result: { body: { artifacts: [] } } }; } },
      reader: { gate: async () => { calls.gate++; return { artifactId: PAGE, releaseId: PAGE, channel: 'stable', consentRequired: false }; },
        grant: async () => 'granted', revoke: async () => true,
        issue: async () => ({ flowId: 'f', ticketId: 't', targetOrigin: `https://${RAW_HOST}` }),
        favicon: async () => ({ bytes: Buffer.from('icon'), type: 'image/png' }), resolve: async () => ({ artifactId: PAGE }) },
      sharing: { lookup: async () => [], list: async () => [], change: async () => undefined },
      moderation: { list: async () => [], listOwned: async () => [], withdraw: async () => undefined },
      browserUpload: false, countUpload: async () => undefined, publishUploadedFiles: async () => ({ ok: true }),
      readOnly: false, mcpAuth: null,
    },
  } as unknown as Parameters<typeof createSiteRouter>[0]);
  const rawRoute = createRawRouter(site, { commentsEnabled: false, log: () => undefined,
    artifactReader: { grantAge: 55, redeem: async () => 'grant-token',
      raw: async () => { calls.raw++; return { status: 200, bytes: Buffer.from('hello'), headers: { 'Content-Type': 'text/html' } }; } } });
  const handler = createPagesRequestHandler({ shell: createShell(site, rawBase, 'v0'), site, siteRoute, rawRoute });
  return { calls, handler };
}

async function serve(t: { after: (fn: () => void) => void }, handler: ReturnType<typeof fixture>['handler']) {
  const server = createServer((req, res) => { void handler(req, res); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  return client((server.address() as { port: number }).port);
}

const sameOrigin = { Origin: site, 'Sec-Fetch-Site': 'same-origin' };

test('bridge keeps site dispatch, session actor and artifact authorization valid', async (t) => {
  const { calls, handler } = fixture();
  const call = await serve(t, handler);
  const me = await call('/auth/me');
  assert.equal(me.status, 200);
  assert.equal(JSON.parse(me.body).artifacts, true);
  assert.equal(me.headers['cache-control'], 'no-store');
  const listed = await call('/api/artifacts_list', { method: 'POST', headers: sameOrigin, body: '{}' });
  assert.equal(listed.status, 200);
  assert.deepEqual(calls.invoke, ['artifacts_list']);
});

test('bridge keeps raw dispatch parity and serves exact bytes without injection', async (t) => {
  const { calls, handler } = fixture();
  const call = await serve(t, handler);
  const served = await call('/index.html', { host: RAW_HOST, headers: { Cookie: '__Host-artifacts_grant=grant-token' } });
  assert.equal(served.status, 200);
  assert.equal(served.body, 'hello');
  assert.equal(calls.raw, 1);
});

test('raw origins cannot dispatch site-only operations through the bridge', async (t) => {
  const { calls, handler } = fixture();
  const call = await serve(t, handler);
  const posted = await call('/api/artifacts_list', { host: RAW_HOST, method: 'POST', headers: sameOrigin, body: '{}' });
  assert.equal(posted.status, 404);
  assert.equal(JSON.parse(posted.body).code, 'not_found');
  const admin = await call('/admin/pages', { host: RAW_HOST });
  assert.equal(admin.status, 404);
  assert.deepEqual(calls.invoke, []);
  assert.equal(calls.raw, 0);
});

test('unknown hosts are classified before any dispatch', async (t) => {
  const { calls, handler } = fixture();
  const call = await serve(t, handler);
  const refused = await call('/auth/me', { host: 'evil.example' });
  assert.equal(refused.status, 404);
  assert.deepEqual(calls.invoke, []);
  assert.equal(calls.raw, 0);
  assert.equal(calls.gate, 0);
});
