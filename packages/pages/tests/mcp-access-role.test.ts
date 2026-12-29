import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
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
