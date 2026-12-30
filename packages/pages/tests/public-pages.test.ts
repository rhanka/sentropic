import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { parsePagesOptions } from '../server/app.ts';
import type { SiteActor } from '../server/ports.ts';
import { defaultProtection } from '../server/v1/public-checks.ts';
import { createPublicPages } from '../server/v1/public-pages.ts';
import { contentOf, startReaderStack } from './fixtures/v0/reader-stack.ts';
import { rawBase, sameOrigin, site, testHtml } from './fixtures/v0/server-http.ts';

const live = { skip: !process.env.DATABASE_URL && 'Run test-pages-db', timeout: 240_000 };
const settings = { storageScopeId: 'pages-preprod', site, base: rawBase, content: {} as never } as const;

test('the option accepts only the name of the site, and its absence leaves every page private', () => {
  const env = {
    PUBLIC_URL: site, PAGES_RAW_BASE: rawBase, OIDC_ISSUER: 'https://issuer.test', PAGES_ARTIFACTS: 'on',
    SESSION_ENCRYPTION_KEY: '01'.repeat(32), READER_TICKET_HMAC_KEY: '02'.repeat(32), DATABASE_URL: 'postgres://localhost/pages',
    PAGES_V0_IMPORT_DIGEST: 'ab'.repeat(32), PAGES_V0_IMPORT_COMPLETION_ID: randomUUID(),
    ...Object.fromEntries(['ENDPOINT', 'REGION', 'BUCKET', 'WRITER_ACCESS_KEY', 'WRITER_SECRET_KEY', 'READER_ACCESS_KEY', 'READER_SECRET_KEY']
      .map((name) => ['PAGES_V1_S3_' + name, name === 'ENDPOINT' ? 'http://storage.test' : 'test'])),
  };
  assert.equal(parsePagesOptions(env).publicBase, undefined);
  assert.equal(parsePagesOptions({ ...env, PAGES_PUBLIC_BASE: rawBase }).publicBase, rawBase);
  for (const value of ['', 'example.test', 'https://' + rawBase]) {
    assert.throws(() => parsePagesOptions({ ...env, PAGES_PUBLIC_BASE: value }), { message: 'PAGES_PUBLIC_BASE' });
  }
});

test('without its table or its database, no page is public, a change fails, and one line tells it', async () => {
  let connections = 0;
  const lost = async () => { connections += 1; throw new Error('database lost'); };
  const lines: string[] = [];
  const pages = createPublicPages({ ...settings, pool: { connect: lost, query: lost } as never, log: (line) => lines.push(line) });
  const id = randomUUID();
  assert.equal(await pages.publicPage(id), undefined);
  assert.equal(await pages.publicPage('not-an-identifier'), undefined);
  await assert.rejects(pages.setVisibility(id, {} as SiteActor, 'neutral', 'site'), /database lost/);
  assert.equal(connections, 3);
  assert.deepEqual(lines, ['Pages public pages are not available: their table cannot be read']);
  assert.equal(pages.publicUrl(id, 'neutral'), `https://${id}.${rawBase}/`);
  assert.equal(pages.publicUrl(id, 'public'), `${site}/p/${id}`);
});

test('visitors ask the database in turn, and every request reads the present state', async () => {
  let [asked, active, peak, open] = [0, 0, 0, true];
  const query = async (_sql: string, values?: string[]) => {
    if (!values) return { rows: [] }; // The question of the start.
    const [artifactId] = values;
    const last = (asked += 1) % 10 === 0;
    peak = Math.max(peak, active += 1);
    await new Promise(setImmediate);
    active -= 1;
    if (last) throw new Error('database lost');
    return { rows: open ? [{ artifactId }] : [] };
  };
  const pages = createPublicPages({ ...settings, pool: { query } as never, log: assert.fail });
  const ids = Array.from({ length: 40 }, () => randomUUID());
  const found = await Promise.all(ids.map((id) => pages.publicPage(id)));
  assert.deepEqual([asked, peak, found.filter(Boolean).length], [40, 3, 36]);
  assert.ok(found.every((page, i) => !page || page.artifactId === ids[i]));
  open = false;
  assert.equal(await pages.publicPage(ids[0]), undefined);
  assert.equal(asked, 41, 'nothing is kept between two requests');
});

test('a visitor question carries its own deadline when one is set, and a late answer opens nothing', async () => {
  const [id, releaseId] = [randomUUID(), randomUUID()];
  const row = { artifactId: id, releaseId, ownerId: 'owner', visibility: 'neutral' };
  for (const lookupTimeoutMs of [undefined, 2000]) {
    const asked: unknown[][] = [];
    let late = false;
    const query = async (...args: unknown[]) => {
      if (args.length === 1 && typeof args[0] === 'string') return { rows: [] }; // The question of the start.
      asked.push(args);
      if (late) throw new Error('Query read timeout');
      return { rows: [row] };
    };
    const pages = createPublicPages({ ...settings, lookupTimeoutMs, pool: { query } as never, log: assert.fail });
    assert.deepEqual(await pages.publicPage(id), row);
    const [first, values] = asked[0];
    if (lookupTimeoutMs === undefined) {
      assert.equal(typeof first, 'string');
      assert.deepEqual(values, [id, 'pages-preprod']);
    } else {
      const { text, ...rest } = first as { text: string };
      assert.match(text, /pages_app\.public_pages/);
      assert.deepEqual([rest, asked[0].length], [{ values: [id, 'pages-preprod'], query_timeout: 2000 }, 1]);
    }
    late = true;
    assert.equal(await pages.publicPage(id), undefined);
    late = false;
    assert.deepEqual(await pages.publicPage(id), row, 'the turn is free again');
  }
});

async function fixture(t: TestContext, database: string) {
  const { call, sign, db, idp, storage } = await startReaderStack(t, database);
  const cookie = await sign('owner');
  const pages = createPublicPages({ ...settings, content: contentOf(db, storage.endpoint), pool: db, log: assert.fail });
  const actor = (sub: string, more: Partial<SiteActor> = {}): SiteActor => ({ iss: idp.issuer, sub, name: sub,
    email: `${sub}@example.test`, emailVerified: true, exp: 4_000_000_000, admin: false, ...more });
  const publish = async (): Promise<string> => JSON.parse((await call('/upload/publish?title=Page', { method: 'POST',
    headers: { ...sameOrigin(site), Cookie: cookie, 'Content-Type': 'text/html' }, body: testHtml })).body).artifactId;
  return { db, sign, pages, actor, publish };
}

test('the owner opens a page in a browser, and each reason to close it acts at the next request', live, async (t) => {
  const { db, pages, actor, publish } = await fixture(t, 'pages_public_decision');
  const [id, owner] = [await publish(), actor('owner')];
  const { rows: [{ owner_id, release_id }] } = await db.query(`SELECT a.owner_id, c.release_id FROM artifacts.artifacts a
    JOIN artifacts.artifact_current c ON c.artifact_id=a.id WHERE a.id=$1`, [id]);
  assert.equal(await pages.publicPage(id), undefined);
  assert.deepEqual(await pages.setVisibility(id, owner, 'neutral', 'mcp'), { status: 'confirmation_required', visibility: 'private' });
  assert.equal(await pages.publicPage(id), undefined, 'a call through MCP opens nothing');
  assert.deepEqual(await pages.setVisibility(id, owner, 'neutral', 'site'), { status: 'changed', visibility: 'neutral' });
  assert.deepEqual(await pages.setVisibility(id, owner, 'neutral', 'mcp'), { status: 'unchanged', visibility: 'neutral' });
  const open = { artifactId: id, releaseId: release_id, ownerId: owner_id, visibility: 'neutral' };
  assert.deepEqual({ ...await pages.publicPage(id) }, open);
  assert.equal(await pages.publicPage(release_id), undefined, 'a version has no public address');
  for (const [change, back] of [
    ["artifacts.artifacts SET lifecycle_state='withdrawn' WHERE id=$1", "artifacts.artifacts SET lifecycle_state='active' WHERE id=$1"],
    ["artifacts.releases SET state='retired' WHERE artifact_id=$1", "artifacts.releases SET state='ready' WHERE artifact_id=$1"],
    ["pages_app.public_checks SET verdict='bad' WHERE artifact_id=$1", "pages_app.public_checks SET verdict='ok' WHERE artifact_id=$1"],
    ['pages_app.public_pages SET release_id=NULL WHERE artifact_id=$1', `pages_app.public_pages SET release_id='${release_id}' WHERE artifact_id=$1`],
    ['pages_app.artifact_principals SET approved=false WHERE actor_id=(SELECT owner_id FROM artifacts.artifacts WHERE id=$1)',
      'pages_app.artifact_principals SET approved=true WHERE actor_id=(SELECT owner_id FROM artifacts.artifacts WHERE id=$1)'],
  ]) {
    await db.query('UPDATE ' + change, [id]);
    assert.equal(await pages.publicPage(id), undefined, change);
    await db.query('UPDATE ' + back, [id]);
    assert.deepEqual({ ...await pages.publicPage(id) }, open, back);
  }
  assert.deepEqual(await pages.setVisibility(id, owner, 'private', 'mcp'), { status: 'changed', visibility: 'private' });
  assert.equal(await pages.publicPage(id), undefined);
  assert.deepEqual(await pages.setVisibility(id, owner, 'private', 'mcp'), { status: 'unchanged', visibility: 'private' });
  await pages.setVisibility(id, owner, 'neutral', 'site');
  // A deletion is final.
  await db.query("UPDATE artifacts.artifacts SET lifecycle_state='deleted', terminal_deleted_at=now() WHERE id=$1", [id]);
  assert.equal(await pages.publicPage(id), undefined);
  await assert.rejects(pages.setVisibility(id, owner, 'private', 'mcp'), { code: 'page_not_found' });
  assert.deepEqual((await db.query('SELECT action, actor_id FROM pages_app.access_audit WHERE artifact_id=$1 ORDER BY id', [id])).rows,
    ['neutral', 'private', 'neutral'].map((action) => ({ action, actor_id: owner_id })));
});

test('only the owner opens, an administrator only closes, and an account has a limited number of open pages', live, async (t) => {
  const { db, sign, pages, actor, publish } = await fixture(t, 'pages_public_rights');
  for (const sub of ['admin', 'other']) await sign(sub);
  const ids: string[] = [];
  for (let i = 0; i < defaultProtection.maxOpenPages + 2; i += 1) ids.push(await publish());
  const [id, unpublished, ...others] = ids;
  const [owner, admin] = [actor('owner'), actor('admin', { admin: true })];
  const refuses = (who: SiteActor, code: string, via: 'mcp' | 'site' = 'site', page = id) =>
    assert.rejects(pages.setVisibility(page, who, 'neutral', via), { code });
  await refuses(admin, 'page_not_found');
  await refuses(actor('other'), 'page_not_found');
  await refuses(owner, 'page_not_found', 'mcp', randomUUID());
  await refuses(actor('nobody'), 'access_denied', 'mcp');
  await refuses(actor('nobody'), 'page_not_found');
  await refuses(actor('owner', { emailVerified: false }), 'email_not_verified');
  await db.query('DELETE FROM artifacts.artifact_current WHERE artifact_id=$1', [unpublished]);
  for (const via of ['mcp', 'site'] as const) await refuses(owner, 'not_published', via, unpublished);
  for (const page of [id, ...others.slice(2)]) await pages.setVisibility(page, owner, 'neutral', 'site');
  // One place is left: of two calls at once, one gets it.
  const calls = await Promise.allSettled(others.slice(0, 2).map((page) => pages.setVisibility(page, owner, 'neutral', 'site')));
  assert.deepEqual(calls.map((call) => call.status === 'fulfilled' ? call.value.status : call.reason.code).sort(), ['changed', 'limit_exceeded']);
  await refuses(owner, 'limit_exceeded', 'mcp', others[calls.findIndex(({ status }) => status === 'rejected')]);
  await assert.rejects(pages.setVisibility(id, actor('other'), 'private', 'site'), { code: 'page_not_found' });
  assert.deepEqual(await pages.setVisibility(id, admin, 'private', 'site'), { status: 'changed', visibility: 'private' });
  await refuses(admin, 'page_not_found');
});
