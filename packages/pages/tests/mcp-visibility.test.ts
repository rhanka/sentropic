import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compileArtifactsProfile, RADAR_ARTIFACTS_PROFILE } from '@sentropic/artifacts/mcp-core';
import { userKeyFor } from '../server/adapters/s3.ts';
import { RequestError } from '../server/router.ts';
import { createPagesArtifactRoutes, pagesMcpPath, type PagesArtifactHost } from '../server/v1/artifact-routes.ts';
import type { PublicPages, PublicState, VisibilityChange } from '../server/v1/public-pages.ts';
import { visibilityTool, withVisibility } from '../server/v1/visibility-tool.ts';
import { openPagesBrowser } from './fixtures/v0/browser.ts';
import { startReaderStack } from './fixtures/v0/reader-stack.ts';
import { rawBase, sameOrigin, site, testHtml } from './fixtures/v0/server-http.ts';

const profile = compileArtifactsProfile({ ...RADAR_ARTIFACTS_PROFILE,
  selectedCapabilities: [...new Set([...RADAR_ARTIFACTS_PROFILE.selectedCapabilities, 'artifacts_list_access'] as const)] });
const live = { skip: !process.env.DATABASE_URL && 'Run test-pages-db', timeout: 240_000 };
const [id, shut] = ['a0000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000002'];
const version = 'b0000000-0000-4000-8000-000000000001';
const open = { visibility: 'neutral', publicState: 'open', publicReleaseId: version, publicUrl: `https://${id}.${rawBase}/` };
const click = `${site}/p/${id}/visibility?to=neutral`;
const ownerPrincipal = userKeyFor(site, 'owner');

function fixture(body: object = {}, scopes = ['pages:artifacts:read', 'pages:artifacts:write'], readOnly = false) {
  const state = { answer: undefined as VisibilityChange | Error | undefined, calls: [] as unknown[], lost: false,
    seen: { visibility: 'neutral', publicState: 'open', publicReleaseId: version, reasons: [] } as PublicState };
  const pages = {
    async setVisibility(artifactId: string, _actor: unknown, wanted: string, via: string) {
      state.calls.push([artifactId, wanted, via]);
      if (state.answer instanceof Error) throw state.answer;
      return state.answer;
    },
    publicUrl: (artifactId: string) => `https://${artifactId}.${rawBase}/`,
    async openAmong() { if (state.lost) throw new Error('database lost'); return new Map([[id, { ...state.seen, ownerId: ownerPrincipal }]]); },
    settings: { maxOpenPages: 10, contact: 'pages@example.test' },
  } as unknown as PublicPages;
  const host = { profile, storageScopeId: 'pages-preprod',
    actor: async () => ({ iss: site, sub: 'owner', scopes }),
    invoke: async () => ({ ok: true, result: { status: 200, body } }) } as unknown as PagesArtifactHost;
  const route = createPagesArtifactRoutes(host, readOnly, false, null, null, null, pages);
  const run = async (name: string, args: object) => {
    const response = await route(new Request(site + pagesMcpPath, { method: 'POST', headers: { Authorization: 'Bearer fixture' } }),
      async (take) => take({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, () => {}));
    if (response!.status !== 200) return response!.status;
    const { structuredContent } = (await response!.json()).result;
    return structuredContent.output ?? structuredContent;
  };
  return { state, run, pages };
}

test('the tool gives the link of the click, the public address or the refusal', async () => {
  const { state, run } = fixture();
  const set = (visibility: string, more = {}) => run(visibilityTool.name, { artifactId: id, visibility, ...more });
  for (const args of [set('public'), set('other'), set('neutral', { idempotencyKey: 'k' }), run(visibilityTool.name, { visibility: 'neutral' })]) {
    assert.deepEqual(await args, { code: 'invalid_request' });
  }
  assert.deepEqual(state.calls, []);
  state.answer = { status: 'confirmation_required', visibility: 'private' };
  const { message, ...asked } = await set('neutral');
  assert.deepEqual(asked, { status: 'confirmation_required', visibility: 'private', managementUrl: click });
  assert.ok(message.startsWith('Nothing has changed yet.') && message.includes(click), message);
  state.answer = { status: 'unchanged', visibility: 'neutral' };
  const { message: opened, ...given } = await set('neutral');
  assert.deepEqual(given, { status: 'unchanged', ...open });
  assert.ok(opened.includes(open.publicUrl));
  state.answer = { status: 'changed', visibility: 'private' };
  assert.deepEqual(await set('private'), { status: 'changed', visibility: 'private',
    message: 'Only the people you named can open the page, signed in. Copies kept by visitors remain.' });
  for (const [cause, code] of [[new RequestError(404, 'page_not_found'), 'not_found'], [new RequestError(409, 'not_published'), 'not_published'],
    [new RequestError(409, 'limit_exceeded'), 'limit_exceeded'], [new RequestError(403, 'access_denied'), 'access_denied']] as const) {
    state.answer = cause;
    assert.deepEqual(await set('neutral'), { code });
  }
  state.answer = new Error('database lost');
  assert.deepEqual(await set('neutral'), { code: 'provider_unavailable',
    message: 'The service that opens and closes pages is not available now. Try again later.' });
  assert.equal(await fixture({}, ['pages:artifacts:read']).run(visibilityTool.name, {}), 403);
  assert.equal(await fixture({}, undefined, true).run(visibilityTool.name, {}), 503);
  assert.deepEqual(visibilityTool.annotations, { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true });
});

test('the three read tools give the visibility of each page', async () => {
  const { state, run } = fixture({ artifacts: [{ artifactId: id }, { artifactId: shut }], nextCursor: 'next' });
  assert.deepEqual(await run('artifacts_list', {}), { nextCursor: 'next',
    artifacts: [{ artifactId: id, ...open }, { artifactId: shut, visibility: 'private' }] });
  state.lost = true;
  assert.deepEqual(await run('artifacts_list', {}), { nextCursor: 'next', artifacts: [{ artifactId: id }, { artifactId: shut }] });
  for (const tool of ['artifacts_get', 'artifacts_list_access']) {
    assert.deepEqual(await fixture({ artifactId: id, title: 'T' }).run(tool, { artifactId: id }), { artifactId: id, title: 'T', ...open });
  }
});

test('the read tools and the publications say what visitors see, and why a version is refused', async () => {
  const { state, run, pages } = fixture();
  const seen = async (tool: string, principal: string | undefined = ownerPrincipal) => {
    const outcome = await withVisibility('artifacts_' + tool, { ok: true, result: { status: 200, body: { artifactId: id } } } as never, pages, principal);
    return outcome.ok && outcome.result.body as { artifactId: string; message?: string; reasons?: unknown };
  };
  const waiting = { visibility: 'neutral', publicState: 'waiting', publicReleaseId: null } as const;
  state.seen = { ...waiting, reasons: [] };
  assert.deepEqual(await seen('get'), { artifactId: id, ...waiting, message: 'The present version is being checked. The page is not open yet. Read the page again in a minute.' }, 'no address yet');
  state.seen = { visibility: 'neutral', publicState: 'refused', publicReleaseId: version, reasons: [{ code: 'password_field', path: 'index.html', line: 42 }] };
  for (const tool of ['publish', 'publish_bundle', 'publish_bundle_v2', 'revert']) {
    const { message = '', ...rest } = await seen(tool) || {};
    assert.deepEqual(rest, { artifactId: id, ...state.seen, publicUrl: open.publicUrl }, tool);
    assert.match(message, /It asks for a password or a code\. File index\.html, line 42\. Visitors still see the version before\./);
  }
  const refusedForReader = await seen('list', userKeyFor(site, 'reader'));
  assert.ok(refusedForReader);
  assert.equal(refusedForReader.reasons, undefined, 'a named reader is not told the refusal reasons');
  assert.ok(!refusedForReader.message?.includes('index.html') && refusedForReader.message?.includes('Visitors still see the version before.'), refusedForReader.message);
  state.answer = { status: 'unchanged', visibility: 'neutral' };
  state.seen = { ...state.seen, publicReleaseId: null, reasons: [{ code: 'administrator' }] };
  const { message, publicUrl } = await run(visibilityTool.name, { artifactId: id, visibility: 'neutral' });
  assert.equal(publicUrl, undefined);
  assert.match(message, /write to pages@example\.test with the link of the page/);
});

test('an agent asks, the owner clicks, the agent gets the address, then closes the page', live, async (t) => {
  const { call, sign, db, idp, port } = await startReaderStack(t, 'pages_mcp_visibility', { PAGES_PUBLIC_BASE: rawBase });
  const cookie = await sign('owner');
  const { artifactId } = JSON.parse((await call('/upload/publish?title=Page', { method: 'POST',
    headers: { ...sameOrigin(site), Cookie: cookie, 'Content-Type': 'text/html' }, body: testHtml })).body);
  const token = await idp.accessToken({ sub: 'owner', aud: site + pagesMcpPath, scope: 'pages:artifacts:read pages:artifacts:write', client_id: 'pages-mcp' });
  const tool = async (name: string, args: object) => {
    const response = await call(pagesMcpPath, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
    const { structuredContent } = JSON.parse(response.body).result;
    return structuredContent.output ?? structuredContent;
  };
  const set = (visibility: string) => tool('artifacts_set_visibility', { artifactId, visibility });
  const rows = async () => (await db.query('SELECT visibility FROM pages_app.public_pages')).rows;
  const asked = await set('neutral');
  assert.equal(asked.status, 'confirmation_required');
  assert.deepEqual([await rows(), (await tool('artifacts_get', { artifactId })).visibility], [[], 'private']);
  const page = await openPagesBrowser(t, port, cookie);
  await page.setExtraHTTPHeaders({ 'Accept-Language': 'en' });
  await page.goto(asked.managementUrl);
  await page.getByRole('button', { name: 'Confirm', exact: true }).click();
  await page.getByRole('heading', { name: 'Public page' }).waitFor();
  const { status, publicUrl } = await set('neutral');
  assert.deepEqual([status, publicUrl], ['unchanged', `https://${artifactId}.${rawBase}/`]);
  const { artifacts } = await tool('artifacts_list', {});
  for (const shown of [artifacts[0], await tool('artifacts_get', { artifactId }), await tool('artifacts_list_access', { artifactId })]) {
    assert.deepEqual([shown.visibility, shown.publicUrl], ['neutral', publicUrl]);
  }
  assert.equal((await set('private')).status, 'changed');
  assert.deepEqual(await rows(), []);
  await page.goto(asked.managementUrl.replace('to=neutral', 'to=private'));
  await page.getByRole('heading', { name: 'Private page', exact: true }).waitFor();
});
