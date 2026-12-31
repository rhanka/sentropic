// The whole way of a neutral page over the real database and store: the agent, the click of the owner, the visitor.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { createPagesServer } from '../server/app.ts';
import { pagesMcpPath } from '../server/v1/artifact-routes.ts';
import { commentsClient } from './fixtures/v0/comments-client.ts';
import { startReaderStack } from './fixtures/v0/reader-stack.ts';
import { client, publishAndRead, rawBase, sameOrigin, site, testHtml } from './fixtures/v0/server-http.ts';

const live = { skip: !process.env.DATABASE_URL && 'Run test-pages-db', timeout: 240_000 };
const served = testHtml.replace('<!doctype html>', '<!doctype html><script src="/_reader/agent.js"></script><script src="/_reader/selection.js"></script>');
const edition = (name: string) => ({ html: `<!doctype html><title>${name}</title><link rel="stylesheet" href="style.css"><h1>${name} é</h1>`,
  css: `h1::after { content: "${name}" }\n`.repeat(64) });
/** What only people with an account may read. */
const kept = /Ada Owner|Gus Guest|@example\.test|a comment of the page/;

async function fixture(t: TestContext) {
  const { call, sign, db, idp, env } = await startReaderStack(t, 'pages_public_visitor', { PAGES_PUBLIC_BASE: rawBase });
  // The same database and store, served without public pages: the answers of today.
  const { PAGES_PUBLIC_BASE: _option, ...today } = env as Record<string, string>;
  const other = createPagesServer({ env: today }).listen(0, '127.0.0.1');
  t.after(() => { other.close(); other.closeAllConnections(); });
  await once(other, 'listening');
  const before = client((other.address() as AddressInfo).port);
  const owner = await sign('owner', 'Ada Owner');
  const token = await idp.accessToken({ sub: 'owner', aud: site + pagesMcpPath, scope: 'pages:artifacts:read pages:artifacts:write', client_id: 'pages-mcp' });
  const agent = async (tool: string, args: object) => {
    const response = await call(pagesMcpPath, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: `artifacts_${tool}`, arguments: args } }) });
    assert.equal(response.status, 200, response.body);
    const { isError, structuredContent } = JSON.parse(response.body).result;
    assert.equal(isError, false, response.body);
    return structuredContent.output ?? structuredContent;
  };
  const publish = async (artifactId: string, expectedCurrentReleaseId: string, { html, css }: ReturnType<typeof edition>): Promise<string> =>
    (await agent('publish_bundle_v2', { artifactId, expectedCurrentReleaseId, idempotencyKey: randomUUID(), files: [
      { path: 'index.html', mimeType: 'text/html', text: html }, { path: 'style.css', mimeType: 'text/css', text: css }] })).releaseId;
  /** One request without a cookie, unless one is given. */
  const visit = async (id: string, path = '/', { from = call, dest = path === '/' ? 'document' : 'style', cookie = '' } = {}) => {
    const { status, headers: { date: _date, ...headers }, body } = await from(path, { host: `${id}.${rawBase}`,
      headers: { 'Sec-Fetch-Dest': dest, ...(cookie && { Cookie: cookie }) } });
    return { status, headers, body };
  };
  const onSite = async (path: string, from = call) => {
    const { status, headers: { date: _date, ...headers }, body } = await from(path);
    return { status, headers, body };
  };
  /** Every address of a page or of a version gives a visitor the same answer as without public pages. */
  const sameAsToday = async (id: string, message: string) => {
    for (const [path, dest] of [['/', 'document'], ['/', 'iframe'], ['/index.html', 'document'], ['/style.css', 'style']]) {
      const answer = await visit(id, path, { dest });
      assert.notEqual(answer.status, 200, message);
      assert.deepEqual(answer, await visit(id, path, { dest, from: before }), `${message}: ${dest} ${path}`);
    }
    const page = await onSite(`/p/${id}`);
    assert.match(String(page.headers.location), /^\/auth\/login\?/, message);
    assert.deepEqual(page, await onSite(`/p/${id}`, before), message);
  };
  return { call, sign, db, before, owner, agent, publish, visit, onSite, sameAsToday };
}

test('an agent asks, the owner clicks, a visitor without a cookie reads the page until it is private again', live, async (t) => {
  const { call, sign, before, owner, agent, publish, visit, onSite, sameAsToday } = await fixture(t);
  await sign('guest', 'Gus Guest');
  const { artifactId, releaseId: first } = await publishAndRead(call, owner, testHtml, served);
  await (await commentsClient(call, owner, artifactId)).create('a comment of the page');
  await agent('invite', { artifactId, email: 'guest@example.test', grant: 'comment' });
  const [two, three] = [edition('Second'), edition('Third')];
  const second = await publish(artifactId, first, two);
  const { artifactId: closed, releaseId: closedRelease } = await publishAndRead(call, owner, testHtml, served);
  await sameAsToday(closed, 'a page never opened');

  const set = (visibility: string) => agent('set_visibility', { artifactId, visibility });
  const { status, managementUrl } = await set('neutral');
  assert.equal(status, 'confirmation_required');
  await sameAsToday(artifactId, 'before the click');

  const { pathname, search } = new URL(managementUrl);
  const headers = { ...sameOrigin(site), Cookie: owner, 'Accept-Language': 'en' };
  assert.match((await call(pathname + search, { headers })).body, /<\/svg>Make public\?<\/h1>/);
  await sameAsToday(artifactId, 'after the question');
  const click = await call(pathname + search, { method: 'POST', headers });
  assert.deepEqual([click.status, click.headers.location], [303, pathname + search]);
  assert.match((await call(pathname + search, { headers })).body, /<\/svg>Public page<\/h1>/);
  const opened = await set('neutral');
  assert.deepEqual([opened.status, opened.publicUrl], ['unchanged', `https://${artifactId}.${rawBase}/`]);
  assert.equal((await onSite(`/p/${artifactId}`)).headers.location, opened.publicUrl);

  const reads = async ({ html, css }: typeof two) => {
    for (const [path, bytes, type] of [['/', html, 'text/html; charset=utf-8'], ['/style.css', css, 'text/css; charset=utf-8']]) {
      const answer = await visit(artifactId, path);
      assert.deepEqual([answer.status, answer.body, answer.headers['content-type']], [200, bytes, type]);
      assert.equal(answer.headers['content-length'], String(Buffer.byteLength(bytes)));
      assert.equal(answer.headers['x-robots-tag'], 'noindex');
      assert.equal(answer.headers['set-cookie'], undefined);
      assert.doesNotMatch(JSON.stringify(answer), kept);
      assert.deepEqual(await visit(artifactId, path, { cookie: owner }), answer, 'the session of the owner changes nothing');
    }
  };
  await reads(two);
  const compressed = await call('/style.css', { host: `${artifactId}.${rawBase}`, encoding: 'latin1',
    headers: { 'Accept-Encoding': 'gzip', 'Sec-Fetch-Dest': 'style' } });
  assert.equal(compressed.status, 200);
  assert.equal(compressed.headers['content-encoding'], 'gzip');
  assert.equal(compressed.headers['x-robots-tag'], 'noindex');
  assert.equal(gunzipSync(Buffer.from(compressed.body, 'latin1')).toString(), two.css);

  /** Nothing but the present version leaves without an account. */
  const outOfReach = async (versions: string[]) => {
    for (const version of versions) await sameAsToday(version, 'the address of a version');
    for (const path of [`/p/${artifactId}?releaseId=${first}`, `/reader-gate?pageId=${artifactId}`, `/api/artifacts_list_access?pageId=${artifactId}`,
      ...['', '/context', '/threads', '/export?format=json'].map((tail) => `/api/comments/${artifactId}${tail}`), `/p/${artifactId}/visibility?to=private`]) {
      const answer = await onSite(path);
      assert.ok([302, 303, 401, 404].includes(answer.status), `${answer.status} ${path}`);
      assert.doesNotMatch(JSON.stringify(answer), kept, path);
      // The page of the click exists only with public pages.
      if (!path.includes('/visibility')) assert.deepEqual(answer, await onSite(path, before), path);
    }
    for (const path of [`/api/comments/${artifactId}`, '/comments', '/api/artifacts_list_access', '/admin/pages']) {
      assert.equal((await visit(artifactId, path, { dest: 'empty' })).status, 404, path);
    }
  };
  await outOfReach([first, second]);

  const third = await publish(artifactId, second, three);
  await reads(three);
  await outOfReach([first, second, third]);
  await sameAsToday(closed, 'another page of the same owner');
  await sameAsToday(closedRelease, 'its version');

  assert.equal((await set('private')).status, 'changed');
  assert.match((await call(`${pathname}?to=private`, { headers })).body, /<\/svg>Private page<\/h1>/);
  await sameAsToday(artifactId, 'private again');
});
