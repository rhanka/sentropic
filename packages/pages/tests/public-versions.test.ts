// Which version of an open page visitors see, on the real database and store.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import type { SiteActor } from '../server/ports.ts';
import { pagesMcpPath } from '../server/v1/artifact-routes.ts';
import { createPublicPages } from '../server/v1/public-pages.ts';
import { contentOf, startReaderStack } from './fixtures/v0/reader-stack.ts';
import { rawBase, sameOrigin, site } from './fixtures/v0/server-http.ts';

const live = { skip: !process.env.DATABASE_URL && 'Run test-pages-db', timeout: 240_000 };
const good = (name: string) => `<!doctype html><title>${name}</title><h1>${name}</h1>`;
const form = '<!doctype html><title>T</title>\n<input type="password">';

async function fixture(t: TestContext, database: string) {
  const { call, sign, db, idp, storage } = await startReaderStack(t, database);
  const cookie = await sign('owner');
  const token = await idp.accessToken({ sub: 'owner', aud: site + pagesMcpPath, scope: 'pages:artifacts:read pages:artifacts:write', client_id: 'pages-mcp' });
  const content = contentOf(db, storage.endpoint);
  const start = (own = content) => {
    return createPublicPages({ pool: db, storageScopeId: 'pages-preprod', site, base: rawBase, content: own, log: () => {} });
  };
  const owner: SiteActor = { iss: idp.issuer, sub: 'owner', name: 'owner', email: 'owner@example.test', emailVerified: true, exp: 4_000_000_000, admin: false };
  const publish = async (html: string) => {
    const answer = JSON.parse((await call('/upload/publish?title=Page', { method: 'POST',
      headers: { ...sameOrigin(site), Cookie: cookie, 'Content-Type': 'text/html' }, body: html })).body);
    return { id: answer.artifactId as string, first: await present(answer.artifactId) };
  };
  const present = async (id: string): Promise<string> =>
    (await db.query('SELECT release_id FROM artifacts.artifact_current WHERE artifact_id=$1', [id])).rows[0].release_id;
  const next = async (artifactId: string, text: string): Promise<string> => {
    const { body } = await call(pagesMcpPath, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'artifacts_publish', arguments: { artifactId,
        expectedCurrentReleaseId: await present(artifactId), idempotencyKey: randomUUID(), files: [{ path: 'index.html', mimeType: 'text/html', text }] } } }) });
    assert.equal(JSON.parse(body).result.isError, false, body);
    return present(artifactId);
  };
  return { db, content, start, owner, publish, next };
}

test('a version that is not accepted never opens, and the one before stays', live, async (t) => {
  const { start, owner, publish, next } = await fixture(t, 'pages_public_versions');
  const pages = start();
  const shown = async (id: string) => (await pages.publicPage(id))?.releaseId;
  const { id } = await publish(form);
  await assert.rejects(pages.setVisibility(id, owner, 'neutral', 'site'), { status: 409, code: 'check_refused',
    reasons: [{ code: 'password_field', path: 'index.html', line: 2 }] });
  assert.equal((await pages.look(id, owner, 'neutral')).visibility, 'private', 'nothing changed');
  const second = await next(id, good('Second'));
  await pages.setVisibility(id, owner, 'neutral', 'site');
  assert.equal(await shown(id), second);
  await next(id, form);
  assert.equal(await shown(id), second, 'it waits');
});
