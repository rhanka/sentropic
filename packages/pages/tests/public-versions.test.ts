// Which version of an open page visitors see, on the real database and store.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import type { SiteActor } from '../server/ports.ts';
import { pagesMcpPath } from '../server/v1/artifact-routes.ts';
import type { PublicationHooks } from '../server/v1/artifacts.ts';
import { createPublicPages, type PublicPagesOptions } from '../server/v1/public-pages.ts';
import { contentOf, startReaderStack } from './fixtures/v0/reader-stack.ts';
import { rawBase, sameOrigin, site } from './fixtures/v0/server-http.ts';

const live = { skip: !process.env.DATABASE_URL && 'Run test-pages-db', timeout: 240_000 };
const good = (name: string) => `<!doctype html><title>${name}</title><h1>${name}</h1>`;
const form = '<!doctype html><title>T</title>\n<input type="password">';

/** `hooks`: what the server would call after a publication and each minute. The stack itself has no public pages. */
async function fixture(t: TestContext, database: string) {
  const { call, sign, db, idp, storage } = await startReaderStack(t, database);
  const cookie = await sign('owner');
  const token = await idp.accessToken({ sub: 'owner', aud: site + pagesMcpPath, scope: 'pages:artifacts:read pages:artifacts:write', client_id: 'pages-mcp' });
  const content = contentOf(db, storage.endpoint);
  const start = (own = content) => {
    let hooks: PublicationHooks | undefined;
    const pages = createPublicPages({ pool: db, storageScopeId: 'pages-preprod', site, base: rawBase, content: own,
      publications: (wanted) => { hooks = wanted; }, log: () => {} } satisfies PublicPagesOptions);
    return { ...pages, hooks: hooks! };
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
  await pages.hooks.after(id);
  assert.equal(await shown(id), second, 'it was refused');
  const fourth = await next(id, good('Fourth'));
  assert.equal(await shown(id), second);
  await pages.hooks.after(id);
  assert.equal(await shown(id), fourth);
});

test('a late answer never replaces the present version', live, async (t) => {
  const { db, content, start, owner, publish, next } = await fixture(t, 'pages_public_late');
  // The versions held here are read only when the test lets them.
  const held = new Map<string, Promise<void>>();
  const pages = start({ ...content, publication: { ...content.publication, async getRelease(id) {
    const release = await content.publication.getRelease(id);
    await held.get(id);
    return release;
  } } });
  const { id, first } = await publish(good('First'));
  await pages.setVisibility(id, owner, 'neutral', 'site');
  assert.equal((await pages.publicPage(id))?.releaseId, first);
  let open = () => {};
  const second = await next(id, good('Second'));
  held.set(second, new Promise((resolve) => { open = resolve; }));
  const late = pages.hooks.after(id);
  // The present version is read by `after`: the second one must be asked before the third is published.
  while (!(await db.query('SELECT 1 FROM pages_app.public_checks WHERE release_id=$1', [second])).rowCount) await new Promise(setImmediate);
  const third = await next(id, good('Third'));
  // The account has one place: the third waits for the second here, so its verdict is written as another server would.
  await db.query(`INSERT INTO pages_app.public_checks (release_id, artifact_id, verdict, rules) VALUES ($1,$2,'ok',1)`, [third, id]);
  await start().hooks.after(id);
  assert.equal((await pages.publicPage(id))?.releaseId, third);
  open();
  await late;
  assert.equal((await pages.publicPage(id))?.releaseId, third);
});

test('each minute catches up what a stop left, and brings back the pages opened before the checks', live, async (t) => {
  const { db, content, start, owner, publish, next } = await fixture(t, 'pages_public_minute');
  const pages = start();
  const [a, b] = [await publish(good('A')), await publish(good('B'))];
  for (const { id } of [a, b]) await pages.setVisibility(id, owner, 'neutral', 'site');
  // `a`: the server stopped between the publication and its check. `b`: opened by the former server.
  const second = await next(a.id, good('Second'));
  await db.query('UPDATE pages_app.public_pages SET release_id=NULL WHERE artifact_id=$1', [b.id]);
  await db.query('DELETE FROM pages_app.public_checks WHERE artifact_id=$1', [b.id]);
  assert.equal(await pages.publicPage(b.id), undefined);
  const again = start();
  await again.hooks.everyMinute();
  assert.deepEqual([(await again.publicPage(a.id))?.releaseId, (await again.publicPage(b.id))?.releaseId], [second, b.first]);
  // Older rules: the page stays open during the new check. A decision of a person is not checked again.
  await db.query('UPDATE pages_app.public_checks SET rules=0');
  await db.query("UPDATE pages_app.public_checks SET decided_by='admin' WHERE artifact_id=$1", [b.id]);
  const read: string[] = [];
  await start({ ...content, publication: { ...content.publication, async getRelease(id) {
    read.push(id);
    assert.ok(await pages.publicPage(a.id));
    return content.publication.getRelease(id);
  } } }).hooks.everyMinute();
  assert.deepEqual(read, [second]);
  await again.hooks.everyMinute();
  const { rows } = await db.query('SELECT release_id, rules FROM pages_app.public_checks WHERE artifact_id=$1 AND rules>0', [a.id]);
  assert.deepEqual(rows, [{ release_id: second, rules: 1 }]);
});

test('a version published during the check of the click does not open without its own', live, async (t) => {
  const { content, start, owner, publish, next } = await fixture(t, 'pages_public_during');
  const { id } = await publish(good('First'));
  let publishes = true;
  const pages = start({ ...content, publication: { ...content.publication, async getRelease(release) {
    if (publishes) { publishes = false; await next(id, form); }
    return content.publication.getRelease(release);
  } } });
  await pages.setVisibility(id, owner, 'neutral', 'site');
  assert.equal(await pages.publicPage(id), undefined);
  await pages.hooks.everyMinute();
  assert.equal(await pages.publicPage(id), undefined);
});
