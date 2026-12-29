import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setAccessTool, splitAccess } from '../server/v1/access-tool.ts';
import { commentsClient } from './fixtures/v0/comments-client.ts';
import { startReaderStack } from './fixtures/v0/reader-stack.ts';
import { publishAndRead, readPublishedPage, site, testHtml } from './fixtures/v0/server-http.ts';

const skip = !process.env.DATABASE_URL && 'Run test-pages-db';
const html = testHtml.replace('<!doctype html>', '<!doctype html><script src="/_reader/agent.js"></script><script src="/_reader/selection.js"></script>');

type Stack = Awaited<ReturnType<typeof startReaderStack>>;
async function agent({ call, idp }: Stack, sub: string, scope = 'pages:artifacts:read pages:artifacts:write') {
  const token = await idp.accessToken({ sub, aud: site + '/api/v1/mcp/apps/pages', scope, client_id: 'pages-mcp' });
  return async (tool: string, args: object) => {
    const response = await call('/api/v1/mcp/apps/pages', { method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1,
        method: 'tools/call', params: { name: `artifacts_${tool}`, arguments: args } }) });
    if (response.status !== 200) return { status: response.status };
    const { ok, output, error, replayed } = JSON.parse(response.body).result.structuredContent;
    return ok ? { ...output, replayed } : { error: error.code };
  };
}

test('the owner gives a person the right to read through MCP, and sees the role',
  { skip, timeout: 240_000 }, async (t) => {
    const stack = await startReaderStack(t, 'pages_mcp_access_read');
    const { call, sign } = stack;
    const { artifactId } = await publishAndRead(call, await sign('owner', 'Ada Owner'), testHtml, html);
    const guestCookie = await sign('guest', 'Bob Guest');
    const mine = await agent(stack, 'owner');
    const { matches: [{ userRef }] } = await mine('lookup_people', { query: 'guest@example.test' });

    const granted = await mine('set_access', { artifactId, principalId: userRef, action: 'grant', grant: 'read', idempotencyKey: randomUUID() });
    assert.equal(granted.changed, true, JSON.stringify(granted));
    assert.deepEqual(granted.grants.map((entry: any) => [entry.principalId, entry.grant, entry.role]), [[userRef, 'read', 'viewer']]);
    const { grants } = await mine('list_access', { artifactId });
    assert.deepEqual(grants.map((entry: any) => [entry.userRef, entry.grant, entry.role]), [[userRef, 'read', 'viewer']]);

    await readPublishedPage(call, guestCookie, artifactId, { grantConsent: true, expectedHtml: html });
    const guest = await commentsClient(call, guestCookie, artifactId);
    assert.equal(guest.context.canComment, false);
    await assert.rejects(guest.create('refused'), /^Error: 403 /);
  });

test('the owner moves a person between reading and commenting, and a retry changes nothing',
  { skip, timeout: 240_000 }, async (t) => {
    const stack = await startReaderStack(t, 'pages_mcp_access_role');
    const { call, sign, db } = stack;
    const owner = await sign('owner', 'Ada Owner');
    const { artifactId } = await publishAndRead(call, owner, testHtml, html);
    const guestCookie = await sign('guest', 'Bob Guest');
    await sign('other', 'Cleo Other');
    const mine = await agent(stack, 'owner');
    const refOf = async (sub: string) => (await mine('lookup_people', { query: `${sub}@example.test` })).matches[0].userRef;
    const [guestRef, otherRef] = [await refOf('guest'), await refOf('other')];
    const change = (principalId: string, grant: string, idempotencyKey: string = randomUUID()) =>
      ({ artifactId, principalId, action: 'grant', grant, idempotencyKey });
    const answer = (result: any) => [result.changed, result.replayed, ...result.grants.map(({ role }: any) => role)];
    const roles = async () => (await db.query(`SELECT p.user_ref, r.role FROM pages_app.access_roles r
      JOIN pages_app.artifact_principals p ON p.actor_id=r.principal_id WHERE r.artifact_id=$1`, [artifactId]))
      .rows.map((row: any): [string, string] => [row.user_ref, row.role]);
    const audit = async () => (await db.query('SELECT action FROM pages_app.access_audit WHERE artifact_id=$1 ORDER BY id', [artifactId]))
      .rows.map((row: any) => row.action);

    const read = change(guestRef, 'read', 'key-read');
    assert.deepEqual(answer(await mine('set_access', read)), [true, false, 'viewer']);
    await readPublishedPage(call, guestCookie, artifactId, { grantConsent: true, expectedHtml: html });

    // The same call, twice at once: one change, one line in the audit.
    const comment = change(guestRef, 'comment', 'key-comment');
    const both = await Promise.all([mine('set_access', comment), mine('set_access', comment)]);
    assert.deepEqual(both.map(answer).sort(), [[true, false, 'commenter'], [true, true, 'commenter']], JSON.stringify(both));
    assert.deepEqual(await audit(), ['viewer', 'commenter']);
    assert.deepEqual((await mine('list_access', { artifactId })).grants.map(({ role }: any) => role), ['commenter']);
    const screen = await call(`/api/artifacts_list_access?pageId=${artifactId}`, { headers: { Cookie: owner } });
    assert.deepEqual(JSON.parse(screen.body).map(({ role }: any) => role), ['commenter']);
    const guest = await commentsClient(call, guestCookie, artifactId);
    assert.equal(guest.context.canComment, true);
    const written = await guest.create('a comment');
    assert.deepEqual(answer(await mine('set_access', change(guestRef, 'comment'))), [false, false, 'commenter']);
    assert.deepEqual(await mine('set_access', read), { error: 'conflict' }, 'the first key does not answer done');

    // Back to reading: the earlier comment stays.
    assert.deepEqual(answer(await mine('set_access', change(guestRef, 'read'))), [true, false, 'viewer']);
    await assert.rejects(guest.reply(written, 'refused'), /^Error: 403 /);
    assert.deepEqual((await guest.texts(written.threadId)).map(({ text }) => text), ['a comment']);
    assert.deepEqual(await mine('set_access', comment), { error: 'conflict' });
    assert.deepEqual(await audit(), ['viewer', 'commenter', 'viewer']);

    // Refused calls move nothing.
    const attempt = change(guestRef, 'comment');
    assert.deepEqual(await (await agent(stack, 'guest'))('set_access', attempt), { error: 'access_denied' });
    assert.deepEqual(await (await agent(stack, 'other'))('set_access', attempt), { error: 'not_found' });
    assert.deepEqual(await (await agent(stack, 'owner', 'pages:artifacts:read'))('set_access', attempt), { status: 403 });
    assert.deepEqual(await mine('set_access', change(randomUUID(), 'comment')), { error: 'person_not_shareable' });
    assert.deepEqual(await mine('set_access', { ...attempt, action: 'revoke' }), { error: 'invalid_request' });
    assert.deepEqual(await mine('set_access', change(guestRef, 'write')), { error: 'invalid_request' });
    assert.deepEqual(await roles(), [[guestRef, 'viewer']]);

    // One call is enough for a person without access; the role ends with the access.
    const direct = await mine('set_access', change(otherRef, 'comment'));
    assert.equal(direct.changed, true);
    assert.deepEqual(new Map(await roles()), new Map([[guestRef, 'viewer'], [otherRef, 'commenter']]));
    const { grant: _grant, ...revoke } = change(otherRef, 'comment');
    assert.equal((await mine('set_access', { ...revoke, action: 'revoke' })).changed, true);
    assert.deepEqual(await roles(), [[guestRef, 'viewer']]);
    assert.deepEqual(await audit(), ['viewer', 'commenter', 'viewer', 'commenter']);
  });

test('the role travels beside the call, under another key', () => {
  const call = { artifactId: 'a', principalId: 'p', action: 'grant', grant: 'comment', idempotencyKey: 'k' };
  const { args, role } = splitAccess(call) as { args: typeof call; role?: string };
  assert.equal(role, 'commenter');
  assert.match(args.idempotencyKey, /^[0-9a-f]{64}$/);
  assert.deepEqual(args, { ...call, grant: 'read', idempotencyKey: args.idempotencyKey });
  assert.deepEqual(splitAccess(call).args, args, 'a retry keeps its key');
  const read = { ...call, grant: 'read' };
  assert.deepEqual(splitAccess(read), { args: read, role: 'viewer' });
  // The package still sees, and refuses, a wrong key.
  for (const idempotencyKey of [undefined, ' ', 'k'.repeat(257)]) {
    assert.deepEqual(splitAccess({ ...call, idempotencyKey }).args, { ...read, idempotencyKey });
  }
  for (const other of [undefined, null, { ...call, action: 'revoke' }, { ...call, grant: 'write' }, { ...call, grant: undefined }]) {
    assert.deepEqual(splitAccess(other), { args: other });
  }
});

test('the definition of the tool shows its fields to every client', () => {
  const { inputSchema } = setAccessTool;
  for (const word of ['oneOf', 'anyOf', 'allOf', 'not']) assert.ok(!(word in inputSchema), word);
  assert.deepEqual(inputSchema.properties.grant.enum, ['read', 'comment']);
  assert.deepEqual(inputSchema.required, ['artifactId', 'action', 'principalId', 'idempotencyKey']);
});
