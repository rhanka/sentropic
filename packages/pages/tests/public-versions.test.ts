// Which version of an open page visitors see, on the real database and store.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { userKeyFor } from '../server/adapters/s3.ts';
import type { SiteActor } from '../server/ports.ts';
import { pagesMcpPath } from '../server/v1/artifact-routes.ts';
import type { PublicationHooks } from '../server/v1/artifacts.ts';
import { defaultProtection, type AccountState } from '../server/v1/public-checks.ts';
import { createPublicPages, type PublicPagesOptions } from '../server/v1/public-pages.ts';
import { rulesRevision } from '../server/v1/public-rules.ts';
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
  const start = (own = content, maxSeconds?: number, accounts?: NonNullable<PublicPagesOptions['protection']>['accounts']) => {
    let hooks: PublicationHooks | undefined;
    const pages = createPublicPages({ pool: db, storageScopeId: 'pages-preprod', site, base: rawBase, content: own,
      publications: (wanted) => { hooks = wanted; }, log: () => {},
      ...((maxSeconds !== undefined || accounts) && { protection: { ...defaultProtection, accounts,
        check: { ...defaultProtection.check, maxSeconds: maxSeconds ?? defaultProtection.check.maxSeconds } } }) } satisfies PublicPagesOptions);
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
  return { db, content, start, sign, owner, publish, next };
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
  const checking = await pages.look(id, owner, 'private');
  assert.equal(checking.state?.publicState, 'waiting');
  assert.equal(checking.state?.publicReleaseId, second);
  await pages.hooks.after(id);
  assert.equal(await shown(id), second, 'it was refused');
  const refused = await pages.look(id, owner, 'private');
  assert.equal(refused.state?.publicState, 'refused');
  assert.deepEqual(refused.state?.reasons, [{ code: 'password_field', path: 'index.html', line: 2 }]);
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
  await db.query(`INSERT INTO pages_app.public_checks (release_id, artifact_id, verdict, rules) VALUES ($1,$2,'ok',$3)`, [third, id, rulesRevision]);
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
  assert.deepEqual(rows, [{ release_id: second, rules: rulesRevision }]);
});

test('an opening whose check times out stays waiting with no public version', live, async (t) => {
  const { db, content, start, owner, publish } = await fixture(t, 'pages_public_timeout');
  const { id, first } = await publish(form);
  // A cached verdict by retired rules cannot open a newly requested page.
  await db.query("INSERT INTO pages_app.public_checks (release_id, artifact_id, verdict, rules) VALUES ($1,$2,'ok',0)", [first, id]);
  let resume = () => {};
  const held = new Promise<void>((resolve) => { resume = resolve; });
  const pages = start({ ...content, publication: { ...content.publication, async getRelease(release) {
    await held;
    return content.publication.getRelease(release);
  } } }, 0.02);
  try {
    await pages.setVisibility(id, owner, 'neutral', 'site');
    assert.equal((await pages.openAmong([id])).get(id)?.publicState, 'waiting');
    assert.equal(await pages.publicPage(id), undefined);
  } finally {
    resume();
    await pages.hooks.stop?.();
  }
});

test('an opening with both check places occupied stays waiting with no public version', live, async (t) => {
  const { db, content, start, owner, publish } = await fixture(t, 'pages_public_full');
  const [first, second, third] = [await publish(form), await publish(form), await publish(form)];
  let resume = () => {};
  const held = new Promise<void>((resolve) => { resume = resolve; });
  const seen: string[] = [];
  const pages = start({ ...content, publication: { ...content.publication, async getRelease(release) {
    seen.push(release);
    await held;
    return content.publication.getRelease(release);
  } } }, 0.02);
  try {
    for (const { id } of [first, second, third]) await pages.setVisibility(id, owner, 'neutral', 'site');
    assert.equal((await pages.openAmong([third.id])).get(third.id)?.publicState, 'waiting');
    assert.equal(await pages.publicPage(third.id), undefined);
    assert.equal((await db.query('SELECT 1 FROM pages_app.public_checks WHERE release_id=$1', [third.first])).rowCount, 0);
  } finally {
    resume();
    await pages.hooks.stop?.();
  }
  assert.ok(!seen.includes(third.first));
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
  assert.equal((await pages.openAmong([id])).get(id)?.publicState, 'refused', 'the newer version was checked during opening');
  assert.equal(await pages.publicPage(id), undefined);
});

test('a publication stops waiting even when the check has yet to read the present version', live, async (t) => {
  const { db, content, start, owner, publish, next } = await fixture(t, 'pages_public_publish_wait');
  const { id, first } = await publish(good('First'));
  await start().setVisibility(id, owner, 'neutral', 'site');
  await next(id, good('Second'));
  const pages = start(content, 0.02);
  const connection = await db.connect();
  let timer: NodeJS.Timeout | undefined;
  try {
    await connection.query('BEGIN');
    await connection.query('LOCK TABLE artifacts.artifact_current IN ACCESS EXCLUSIVE MODE');
    const expired = new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), 500); });
    assert.equal(await Promise.race([pages.hooks.after(id).then(() => true), expired]), true);
    assert.equal((await pages.publicPage(id))?.releaseId, first);
  } finally {
    clearTimeout(timer);
    await connection.query('ROLLBACK');
    connection.release();
    await pages.hooks.stop();
  }
});

test('after the refusal of an administrator the same files stay closed, until an administrator accepts', live, async (t) => {
  const { db, start, sign, owner, publish, next } = await fixture(t, 'pages_public_administrator');
  await sign('admin');
  const admin: SiteActor = { ...owner, sub: 'admin', name: 'admin', email: 'admin@example.test', admin: true };
  const pages = start();
  const shown = async (id: string) => (await pages.publicPage(id))?.releaseId;
  const { id, first } = await publish(good('Page'));
  await pages.setVisibility(id, owner, 'neutral', 'site');
  await db.query("UPDATE pages_app.public_checks SET decided_by='prior-admin' WHERE release_id=$1", [first]);
  const second = await next(id, good('Second'));
  await pages.hooks.after(id);
  for (const who of [owner, { ...admin, emailVerified: false }]) await assert.rejects(pages.setAccepted(id, second, who, false), { code: 'page_not_found' });
  const other = await publish(good('Other'));
  await assert.rejects(pages.setAccepted(id, other.first, admin, false), { code: 'page_not_found' }, 'a version of another page');
  await assert.rejects(pages.setAccepted(other.id, other.first, admin, false), { code: 'page_not_found' }, 'a private page');
  await assert.rejects(pages.setAccepted(other.id, other.first, admin, true), { code: 'page_not_found' }, 'an unchecked version has no false alarm');
  await assert.rejects(pages.setAccepted(id, first, admin, false), { code: 'page_not_found' }, 'the version changed after confirmation');
  assert.equal(await shown(id), second);
  await pages.setAccepted(id, second, admin, false);
  await pages.setAccepted(id, second, admin, false);
  assert.equal(await shown(id), undefined);
  // The visitor gate also rejects a pointer retained by an earlier server.
  await db.query('UPDATE pages_app.public_pages SET release_id=$2 WHERE artifact_id=$1', [id, first]);
  assert.equal(await shown(id), undefined);
  // The same files again, then the page closed and opened again.
  const failed = await next(id, form);
  await pages.hooks.after(id);
  const third = await next(id, good('Second'));
  assert.equal((await pages.openAmong([id])).get(id)?.publicState, 'waiting');
  await assert.rejects(pages.setAccepted(id, third, admin, true), { code: 'page_not_found' }, 'a closed page still needs a verdict for its new version');
  await pages.hooks.after(id);
  await pages.hooks.everyMinute();
  assert.equal(await shown(id), undefined);
  assert.deepEqual((await pages.openAmong([id])).get(id), { visibility: 'neutral', publicState: 'refused', publicReleaseId: null, reasons: [{ code: 'administrator' }], ownerId: userKeyFor(owner.iss, owner.sub) });
  await pages.setVisibility(id, owner, 'private', 'site');
  await assert.rejects(pages.setVisibility(id, owner, 'neutral', 'site'), { code: 'check_refused' });
  await pages.setAccepted(id, third, admin, true);
  const { rows: [failedCheck] } = await db.query('SELECT verdict, reasons FROM pages_app.public_checks WHERE release_id=$1', [failed]);
  assert.deepEqual(failedCheck, { verdict: 'refused', reasons: [{ code: 'password_field', path: 'index.html', line: 2 }] });
  assert.equal(await shown(id), undefined, 'accepting the version does not open a private page');
  await pages.setVisibility(id, owner, 'neutral', 'site');
  assert.equal(await shown(id), third);
  const fourth = await next(id, good('Fourth'));
  await pages.hooks.after(id);
  assert.equal(await shown(id), fourth, 'the rules decide again');
  // A false alarm: what the rules refuse, a person accepts for ever.
  const fifth = await next(id, form);
  await pages.hooks.after(id);
  await pages.setAccepted(id, fifth, admin, true);
  await db.query('UPDATE pages_app.public_checks SET rules=0');
  await pages.hooks.everyMinute();
  assert.equal(await shown(id), fifth);
  const { rows } = await db.query("SELECT action FROM pages_app.access_audit WHERE artifact_id=$1 AND action IN ('accept','refuse') ORDER BY id", [id]);
  assert.deepEqual(rows.map(({ action }) => action), ['refuse', 'accept', 'accept']);
  assert.notEqual(first, second);
});

test('account protection counts a serious check and accepting it cancels the suspension', live, async (t) => {
  const { content, start, sign, owner, publish } = await fixture(t, 'pages_public_optional_accounts');
  await sign('admin');
  const admin = { ...owner, sub: 'admin', admin: true };
  const account: AccountState = { next: { minutes: 5 }, suspension: undefined };
  let strikes = 0;
  const pages = start(content, undefined, {
    admit: async () => undefined,
    status: async () => account.suspension,
    state: async () => account,
    strike: async (_owner, { reasons }) => {
      strikes += 1;
      account.suspension = { code: 'suspended', retryAt: '2026-12-30T12:05:00Z', retryAfterSeconds: 300, reasons };
      account.next = { minutes: 15 };
      return account.suspension;
    },
    async cancel() { account.suspension = undefined; account.next = { minutes: 5 }; },
    async lift() {},
    message: () => '',
  });
  const ordinary = await publish(form);
  await assert.rejects(pages.setVisibility(ordinary.id, owner, 'neutral', 'site'), { code: 'check_refused', counts: false });
  assert.equal(strikes, 0);
  const { id, first } = await publish('<form action="https://www.iana.org/"><input autocomplete="cc-name"></form>');
  await assert.rejects(pages.setVisibility(id, owner, 'neutral', 'site'), { code: 'suspended', counts: true });
  assert.equal(strikes, 1);
  assert.equal((await pages.look(id, admin, 'private')).causedSuspension, true);
  assert.equal((await pages.look(id, owner, 'private', true)).openEligibility, 'suspended');
  assert.equal((await pages.look(id, admin, 'private', true)).openEligibility, undefined);
  assert.equal((await pages.look(id, admin, 'private', true)).account, undefined);
  assert.equal(await pages.publicPage(id), undefined);
  await pages.setAccepted(id, first, admin, true);
  assert.equal((await pages.look(id, owner, 'private')).account?.suspension, undefined);
  assert.equal((await pages.look(id, owner, 'private', true)).openEligibility, 'allowed');
  assert.equal(await pages.publicPage(id), undefined);
});
