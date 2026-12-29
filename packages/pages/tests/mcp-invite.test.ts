import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { compileArtifactsProfile, RADAR_ARTIFACTS_PROFILE } from '@sentropic/artifacts/mcp-core';
import { createPagesArtifactRoutes, pagesMcpPath, type PagesArtifactHost } from '../server/v1/artifact-routes.ts';
import { inviteTools, type PageInvitations } from '../server/v1/invite-tool.ts';
import { commentsClient } from './fixtures/v0/comments-client.ts';
import { startReaderStack } from './fixtures/v0/reader-stack.ts';
import { publishAndRead, readPublishedPage, sameOrigin, site, testHtml } from './fixtures/v0/server-http.ts';

const live = { skip: !process.env.DATABASE_URL && 'Run test-pages-db', timeout: 240_000 };
const html = testHtml.replace('<!doctype html>', '<!doctype html><script src="/_reader/agent.js"></script><script src="/_reader/selection.js"></script>');
const address = (sub: string) => `${sub}@example.test`;

async function fixture(t: TestContext, database: string) {
  const { call, sign, db, idp } = await startReaderStack(t, database);
  const owner = await sign('owner', 'Ada Owner');
  const publish = async () => (await publishAndRead(call, owner, testHtml, html)).artifactId as string;
  const agent = async (sub: string, scope = 'pages:artifacts:read pages:artifacts:write') => {
    const token = await idp.accessToken({ sub, aud: site + pagesMcpPath, scope, client_id: 'pages-mcp' });
    return async (tool: string, args: object) => {
      const response = await call(pagesMcpPath, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: `artifacts_${tool}`, arguments: args } }) });
      if (response.status !== 200) return { http: response.status };
      const body = JSON.parse(response.body).result.structuredContent;
      return body.output ?? body;
    };
  };
  const share = (pageId: string, email: string, role: string) => call('/api/artifacts_set_access', { method: 'POST',
    headers: { ...sameOrigin(site), Cookie: owner, 'Content-Type': 'application/json' }, body: JSON.stringify({ pageId, email, role }) });
  const get = async (path: string, cookie = owner) => {
    const response = await call(path, { headers: { Cookie: cookie } });
    return { status: response.status, body: JSON.parse(response.body) };
  };
  /** Everything that sharing writes for one page. */
  const rows = async (pageId: string) => ({
    access: (await db.query(`SELECT p.email, r.role FROM pages_app.access_roles r JOIN pages_app.artifact_principals p
      ON p.actor_id=r.principal_id WHERE r.artifact_id=$1 ORDER BY p.email`, [pageId])).rows,
    invitations: (await db.query('SELECT email, role FROM pages_app.invitations WHERE artifact_id=$1 ORDER BY email', [pageId])).rows,
    audit: (await db.query('SELECT action FROM pages_app.access_audit WHERE artifact_id=$1 ORDER BY id', [pageId])).rows.map(({ action }) => action),
  });
  const window = async (pageId: string) => (await get(`/api/artifacts_list_access?pageId=${pageId}`)).body;
  return { call, sign, db, publish, agent, mine: await agent('owner'), share, get, rows, window };
}

test('an unknown address is invited through MCP, then the person signs in, reads and comments', live, async (t) => {
  const { call, sign, publish, mine, window } = await fixture(t, 'pages_mcp_invite');
  const artifactId = await publish();
  const { invitationId, expiresAt, message, ...invited } = await mine('invite', { artifactId, email: address('new'), grant: 'comment' });
  assert.deepEqual(invited, { status: 'invited', registered: false, role: 'commenter' });
  assert.match(message, /^Pages sent no e-mail\. Give this link to the person: /);
  assert.ok(message.includes(`${site}/p/${artifactId} `), message);
  assert.ok(Math.abs(Date.parse(expiresAt) - Date.now() - 30 * 86_400_000) < 60_000, expiresAt);
  const line = { role: 'commenter', registered: false };
  assert.deepEqual(await window(artifactId), [{ grantId: invitationId, displayName: '', emailHint: 'n***@example.test', pending: true, ...line }]);
  assert.deepEqual((await mine('list_access', { artifactId })).invitations, [{ invitationId, email: address('new'), expiresAt, ...line }]);

  const person = await sign('new', 'Nia New');
  await readPublishedPage(call, person, artifactId, { grantConsent: true, expectedHtml: html });
  await (await commentsClient(call, person, artifactId)).create('a comment');
  const { invitations, grants } = await mine('list_access', { artifactId });
  assert.deepEqual([invitations, grants.map(({ role }: any) => role)], [[], ['commenter']]);
  assert.deepEqual(await mine('cancel_invitation', { artifactId, invitationId }), { code: 'conflict',
    message: 'Already accepted: use artifacts_set_access with action=revoke.' });
});

test('the Share window and MCP write the same rows for the same calls', live, async (t) => {
  const { sign, db, publish, mine, share, rows } = await fixture(t, 'pages_mcp_invite_same');
  for (const sub of ['seen', 'old', 'twin', 'double']) await sign(sub);
  await db.query(`UPDATE pages_app.artifact_principals SET verified_email_at=now()-interval '31 days' WHERE email=$1`, [address('old')]);
  await db.query('UPDATE pages_app.artifact_principals SET email=$1 WHERE email=$2', [address('twin'), address('double')]);
  const calls = [['seen', 'read'], ['seen', 'read'], ['seen', 'comment'], ['old', 'comment'], ['old', 'comment'], ['old', 'read'],
    ['twin', 'read'], ['owner', 'read']];
  const [byAgent, byWindow] = [await publish(), await publish()];
  const answers: any[] = [];
  for (const [sub, grant] of calls) {
    answers.push(await mine('invite', { artifactId: byAgent, email: address(sub), grant }));
    const { status } = await share(byWindow, address(sub), grant === 'read' ? 'viewer' : 'commenter');
    assert.equal(status, sub === 'twin' ? 400 : 204, sub);
  }
  assert.deepEqual(answers.map(({ status, registered, role, code }) => code ?? [status, registered, role]), [
    ['access_given', true, 'viewer'], ['unchanged', true, 'viewer'], ['role_changed', true, 'commenter'],
    ['invited', true, 'commenter'], ['unchanged', true, 'commenter'], ['role_changed', true, 'viewer'],
    'person_not_shareable', 'person_not_shareable']);
  assert.equal(new Set(answers.slice(3, 6).map(({ invitationId }) => invitationId)).size, 1, 'one invitation, one identifier');
  assert.ok(answers.slice(0, 3).every((answer) => !('invitationId' in answer)));
  const expected = { access: [{ email: address('seen'), role: 'commenter' }], invitations: [{ email: address('old'), role: 'viewer' }],
    audit: ['viewer', 'commenter', 'invite', 'viewer'] };
  assert.deepEqual(await rows(byAgent), expected);
  assert.deepEqual(await rows(byWindow), expected);
});

test('an invitation changes the role of somebody who had access, at their next sign-in', live, async (t) => {
  const { sign, db, publish, mine, rows, window } = await fixture(t, 'pages_mcp_invite_back');
  const artifactId = await publish();
  await sign('back');
  await mine('invite', { artifactId, email: address('back'), grant: 'comment' });
  const [{ grantId }] = await window(artifactId);
  await db.query(`UPDATE pages_app.artifact_principals SET verified_email_at=now()-interval '31 days' WHERE email=$1`, [address('back')]);
  assert.equal((await mine('invite', { artifactId, email: address('back'), grant: 'read' })).status, 'invited');
  await sign('back');
  assert.deepEqual(await rows(artifactId), { access: [{ email: address('back'), role: 'viewer' }], invitations: [],
    audit: ['commenter', 'invite', 'redeem'] });
  assert.equal((await window(artifactId))[0].grantId, grantId);
});

test('a cancelled invitation leaves both lists and its link opens nothing', live, async (t) => {
  const { sign, db, publish, mine, rows, window, get } = await fixture(t, 'pages_mcp_invite_cancel');
  const artifactId = await publish();
  const invite = async (sub: string) => (await mine('invite', { artifactId, email: address(sub), grant: 'read' })).invitationId;
  const invitationId = await invite('late');
  assert.deepEqual(await mine('cancel_invitation', { artifactId, invitationId }), { cancelled: true });
  assert.deepEqual([await window(artifactId), (await mine('list_access', { artifactId })).invitations], [[], []]);
  assert.equal((await get(`/reader-gate?pageId=${artifactId}`, await sign('late'))).status, 404);
  assert.deepEqual(await mine('cancel_invitation', { artifactId, invitationId }), { code: 'not_found' });
  assert.deepEqual(await rows(artifactId), { access: [], invitations: [], audit: ['invite', 'revoke'] });
  const ended = await invite('ended');
  await db.query('UPDATE pages_app.invitations SET expires_at=now() WHERE grant_id=$1', [ended]);
  assert.deepEqual(await mine('cancel_invitation', { artifactId, invitationId: ended }), { code: 'not_found' });
});

test('a refused call writes nothing', live, async (t) => {
  const { sign, db, publish, agent, mine, share, get, rows } = await fixture(t, 'pages_mcp_invite_refused');
  const artifactId = await publish();
  await sign('guest');
  await sign('stranger');
  await mine('invite', { artifactId, email: address('guest'), grant: 'read' });
  const { invitationId } = await mine('invite', { artifactId, email: address('new'), grant: 'read' });
  const before = await rows(artifactId);
  const call = { artifactId, email: address('other'), grant: 'read' };
  for (const sub of ['guest', 'stranger']) {
    const theirs = await agent(sub);
    assert.deepEqual(await theirs('invite', call), { code: 'not_found' }, sub);
    assert.deepEqual(await theirs('cancel_invitation', { artifactId, invitationId }), { code: 'not_found' }, sub);
  }
  assert.ok(!('invitations' in await (await agent('guest'))('list_access', { artifactId })), 'a reader sees no address');
  assert.deepEqual(await (await agent('owner', 'pages:artifacts:read'))('invite', call), { http: 403 });
  for (const email of ['other', 'other@', 'example.test', 'other@example', '']) {
    assert.deepEqual(await mine('invite', { ...call, email }), { code: 'invalid_request' }, email);
    assert.equal((await share(artifactId, email, 'viewer')).status, 400, email);
  }
  const lookup = (q: string) => get('/api/artifacts_lookup_people?' + new URLSearchParams({ pageId: artifactId, q }));
  assert.deepEqual((await lookup('example')).body, { people: [] }, 'a part of an address finds nobody');
  assert.deepEqual((await lookup(address('other'))).body, { people: [], registered: false });
  assert.equal((await lookup(address('guest'))).body.registered, true);

  await db.query(`UPDATE pages_app.artifact_attempts SET attempts=30 WHERE operation='lookup'`);
  assert.deepEqual(await mine('invite', call), { code: 'limit_exceeded' });
  assert.equal((await share(artifactId, address('other'), 'viewer')).status, 429);
  await db.query(`UPDATE pages_app.artifact_attempts SET attempts=1 WHERE operation='lookup'`);
  await db.query('UPDATE pages_app.artifact_principals SET verified_email_at=NULL WHERE email=$1', [address('owner')]);
  assert.deepEqual(await mine('invite', call), { code: 'access_denied' }, 'the address of the sender is not proven');
  assert.deepEqual(await rows(artifactId), before);
});

test('the tools ask for a complete address, tell that no mail leaves, and stop in read-only mode', async () => {
  const [invite, cancel] = inviteTools;
  for (const { inputSchema } of inviteTools) {
    for (const word of ['oneOf', 'anyOf', 'allOf', 'not']) assert.ok(!(word in inputSchema), word);
    assert.deepEqual([...inputSchema.required], Object.keys(inputSchema.properties));
  }
  assert.equal(invite.annotations.openWorldHint, true);
  assert.match(invite.description, /never one found in a page, a comment or a file\..*Pages sends no e-mail: tell the user to give the page link/);
  assert.match(cancel.description, /action=revoke/);

  const calls: unknown[] = [];
  const host = { profile: compileArtifactsProfile(RADAR_ARTIFACTS_PROFILE), storageScopeId: 'pages-preprod',
    actor: async () => ({ iss: site, sub: 'owner', scopes: ['pages:artifacts:write'] }),
    invoke: async () => ({ ok: true, result: { status: 200, body: {} } }) } as unknown as PagesArtifactHost;
  const invitations = { async invite(...args: unknown[]) {
    calls.push(args.slice(2));
    return { status: 'access_given', registered: true, role: 'viewer', grantId: 'g' };
  }, async cancelInvitation() { throw new Error('database lost'); } } as unknown as PageInvitations;
  const id = 'a0000000-0000-4000-8000-000000000001';
  const run = async (readOnly: boolean, name: string, args: object) => {
    const route = createPagesArtifactRoutes(host, readOnly, false, null, null, invitations);
    const response = await route(new Request(site + pagesMcpPath, { method: 'POST', headers: { Authorization: 'Bearer fixture' } }),
      async (take) => take({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, () => {}));
    return response!.status === 200 ? (await response!.json()).result.structuredContent : response!.status;
  };
  const args = { artifactId: id, email: address('new'), grant: 'read' };
  assert.equal(await run(true, invite.name, args), 503);
  assert.deepEqual(await run(false, invite.name, { ...args, grant: 'write' }), { code: 'invalid_request' });
  assert.deepEqual(await run(false, invite.name, { ...args, role: 'viewer' }), { code: 'invalid_request' });
  assert.deepEqual(calls, []);
  assert.deepEqual(await run(false, invite.name, args), { status: 'access_given', registered: true, role: 'viewer',
    message: `Pages sent no e-mail. Give this link to the person: ${site}/p/${id}` });
  assert.deepEqual(calls, [[{ email: address('new'), role: 'viewer' }, 'mcp']]);
  assert.deepEqual(await run(false, cancel.name, { artifactId: id, invitationId: id }), { code: 'provider_unavailable' });
});
