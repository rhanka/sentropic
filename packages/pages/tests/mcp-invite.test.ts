import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { pagesMcpPath } from '../server/v1/artifact-routes.ts';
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
