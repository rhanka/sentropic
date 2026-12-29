// The step of a release and the servers around it, with the two roles and the rights of the live databases.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { createPagesServer } from '../server/app.ts';
import { pagesMcpPath } from '../server/v1/artifact-routes.ts';
import { checkSql, installSql } from '../server/v1/migrations/deploy.ts';
import { commentsClient } from './fixtures/v0/comments-client.ts';
import { createDeployDatabase } from './fixtures/v0/deploy-database.ts';
import { startPagesStack } from './fixtures/v0/reader-stack.ts';
import { client, publishAndRead, rawBase, sameOrigin, signIn, site, testHtml } from './fixtures/v0/server-http.ts';

const live = { skip: !process.env.DATABASE_URL && 'Run test-pages-db', timeout: 240_000 };
const served = testHtml.replace('<!doctype html>', '<!doctype html><script src="/_reader/agent.js"></script><script src="/_reader/selection.js"></script>');

test('the server creates nothing: public pages wait for the step of the release, the rest works before and after', live, async (t) => {
  const { owner, server, serverUrl, importEnv } = await createDeployDatabase(t, 'pages_public_deploy');
  const { mock } = t.mock.method(console, 'error', () => {});
  const lines = () => mock.calls.map(({ arguments: [line] }) => String(line)).filter((line) => /public pages/.test(line));
  const { call: first, idp, env } = await startPagesStack(t, serverUrl, { ...importEnv, PAGES_PUBLIC_BASE: rawBase });
  const token = await idp.accessToken({ sub: 'owner', aud: site + pagesMcpPath, scope: 'pages:artifacts:read pages:artifacts:write', client_id: 'pages-mcp' });

  /** The agent, the clicks and a visitor of one server. */
  const use = async (call: typeof first) => {
    const sign = (sub: string) => signIn(call, (url) => idp.authorize(url, { claims: { sub, name: sub, email: `${sub}@example.test` } }));
    const [cookie, admin] = [await sign('owner'), await sign('admin')];
    const agent = async (tool: string, args: object) => {
      const { body } = await call(pagesMcpPath, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'artifacts_' + tool, arguments: args } }) });
      const { structuredContent } = JSON.parse(body).result;
      return structuredContent.output ?? structuredContent;
    };
    return {
      set: (artifactId: string, visibility: string) => agent('set_visibility', { artifactId, visibility }),
      click: async (id: string, to: string, who = cookie) =>
        (await call(`/p/${id}/visibility?to=${to}`, { method: 'POST', headers: { ...sameOrigin(site), Cookie: who } })).status,
      visit: (id: string) => call('/', { host: `${id}.${rawBase}`, headers: { 'Sec-Fetch-Dest': 'document' } }),
      admin,
      /** What Pages does without public pages: publish, read, comment, invite. */
      async rest() {
        const { artifactId } = await publishAndRead(call, cookie, testHtml, served);
        await (await commentsClient(call, cookie, artifactId)).create('a comment');
        const invited = await agent('invite', { artifactId, email: 'guest@example.test', grant: 'comment' });
        assert.equal(invited.code, undefined, JSON.stringify(invited));
        return artifactId;
      },
    };
  };
  /** A server started later on the same database and store. It erases the secrets of what it is given: a copy. */
  const start = async (options: Record<string, string>) => {
    const next = createPagesServer({ env: { ...options } }).listen(0, '127.0.0.1');
    t.after(() => { next.close(); next.closeAllConnections(); });
    await once(next, 'listening');
    return use(client((next.address() as AddressInfo).port));
  };

  const before = await use(first);
  const id = await before.rest();
  const { code, message } = await before.set(id, 'neutral');
  assert.deepEqual([code, /is not available now/.test(message)], ['provider_unavailable', true]);
  assert.equal(await before.click(id, 'neutral'), 503);
  assert.equal((await before.visit(id)).status, 302);
  assert.deepEqual(lines(), ['Pages public pages are not available: their table cannot be read']);
  const table = async () => (await owner.query(`SELECT to_regclass('pages_app.public_pages') AS name`)).rows[0].name;
  assert.equal(await table(), null);
  await assert.rejects(server.query('CREATE TABLE pages_app.other ()'), { code: '42501' });

  const step = async () => { await owner.query(installSql); for (const login of [owner, server]) await login.query(checkSql); };
  await step();
  const after = await start(env);
  assert.equal((await after.set(id, 'neutral')).status, 'confirmation_required');
  assert.equal(await after.click(id, 'neutral'), 303);
  assert.equal((await after.set(id, 'neutral')).status, 'unchanged');
  const opened = await after.visit(id);
  assert.deepEqual([opened.status, opened.body], [200, testHtml]);
  assert.equal((await after.set(id, 'private')).status, 'changed');
  assert.equal((await after.visit(id)).status, 302);
  assert.equal(await after.click(id, 'neutral'), 303);
  assert.equal(await after.click(id, 'block', after.admin), 303);
  assert.equal((await after.visit(id)).status, 302, 'the account of the owner is blocked');
  assert.equal(await after.click(id, 'unblock', after.admin), 303);
  assert.equal((await after.visit(id)).status, 302);
  assert.equal(await after.click(id, 'neutral'), 303);
  assert.equal((await after.visit(id)).status, 200);

  const state = async () => Promise.all(['schema_migrations', 'public_pages', 'public_checks', 'access_audit'].map(async (name) =>
    (await owner.query(`SELECT to_jsonb(t) AS row FROM pages_app.${name} t ORDER BY 1`)).rows));
  const kept = await state();
  await step();
  assert.deepEqual(await state(), kept, 'a second run changes nothing');
  assert.equal((await after.visit(id)).status, 200);

  // The way back: a server without public pages on the database of the next release.
  const { PAGES_PUBLIC_BASE: _option, ...former } = env as Record<string, string>;
  const back = await start(former);
  await back.rest();
  assert.equal((await back.visit(id)).status, 302);
  assert.equal(lines().length, 1);
});
