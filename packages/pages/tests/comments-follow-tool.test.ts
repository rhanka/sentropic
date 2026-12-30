import assert from 'node:assert/strict';
import { createPublicKey, generateKeyPairSync } from 'node:crypto';
import { test } from 'node:test';
import { createFollowRows } from '../server/v1/follow-rows.ts';
import { principalOf } from '../server/v1/sharing.ts';
import type { SiteActor } from '../server/ports.ts';
import { startReaderStack } from './fixtures/v0/reader-stack.ts';
import { publishAndRead, site, testHtml } from './fixtures/v0/server-http.ts';

const databaseUrl = process.env.DATABASE_URL;
const { privateKey } = generateKeyPairSync('ed25519');
const key = createPublicKey(privateKey).export({ format: 'jwk' }).x as string;
const expectedHtml = testHtml.replace('<!doctype html>', '<!doctype html><script src="/_reader/agent.js"></script><script src="/_reader/selection.js"></script>');

test('the owner accepts a key for seven days; a writer who is not the owner gets not_found and no row', { skip: !databaseUrl && 'Run test-pages-db', timeout: 240_000 }, async (t) => {
  const { call, sign, idp, db } = await startReaderStack(t, 'pages_follow_tool');
  const owner = await sign('owner', 'Ada Owner');
  const { artifactId } = await publishAndRead(call, owner, testHtml, expectedHtml);
  const rows = createFollowRows(db, 'pages-preprod');
  const agent = async (sub: string, scope = 'pages:artifacts:read pages:artifacts:write') => {
    const token = await idp.accessToken({ sub, aud: site + '/api/v1/mcp/apps/pages', scope, client_id: 'pages-mcp' });
    return async (tool: string, args: object = {}) => {
      const response = await call('/api/v1/mcp/apps/pages', { method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1,
          method: 'tools/call', params: { name: `artifacts_comments_${tool}`, arguments: { artifactId, ...args } } }) });
      return response.status === 200 ? JSON.parse(response.body).result : { status: response.status };
    };
  };
  const mine = await agent('owner');
  const code = (r: any) => r.structuredContent?.code ?? r.structuredContent?.error?.code ?? r.status;
  const badKey = await mine('follow', { key: 'too-short' });
  assert.equal(code(badKey), 'invalid_request');
  const before = Date.now();
  const accepted = await mine('follow', { key });
  assert.equal(accepted.isError, false, JSON.stringify(accepted));
  assert.deepEqual(Object.keys(accepted.structuredContent).sort(), ['artifactId', 'stopped', 'until']);
  assert.equal(accepted.structuredContent.artifactId, artifactId);
  assert.equal(accepted.structuredContent.stopped, false);
  assert.ok(Math.abs(Date.parse(accepted.structuredContent.until) - (before + 7 * 24 * 3_600_000)) < 120_000);
  const ownerPrincipal = principalOf({ iss: idp.issuer, sub: 'owner' } as SiteActor);
  assert.equal((await rows.find(artifactId, key))?.principal, ownerPrincipal);
  // A writer on their own page is not the owner of this one.
  await publishAndRead(call, await sign('guest', 'Bob Guest'), testHtml, expectedHtml);
  const guest = await agent('guest');
  const refused = await guest('follow', { key });
  assert.equal(code(refused), 'not_found');
  assert.equal((await rows.find(artifactId, key))?.principal, ownerPrincipal, 'the owner key stands');
  // A read-only sign-in cannot even see the tool.
  const reader = await agent('owner', 'pages:artifacts:read');
  const denied = await reader('follow', { key });
  assert.ok([401, 403].includes(denied.status ?? code(denied)), JSON.stringify(denied));
});
