import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { Page, Route } from 'playwright-core';
import type pg from 'pg';
import { createPagesServer } from '../server/app.ts';
import { createCommentsPgDriver } from '../server/comments/driver.ts';
import { applyCommentsMigrations } from '../server/comments/migrate.ts';
import { buildInstallScript } from '../server/v1/migrations/runner.ts';
import { openPagesBrowser } from './fixtures/v0/browser.ts';
import { importEmptyPreprod } from './fixtures/v0/empty-import.ts';
import { startFakeIdp } from './fixtures/v0/oidc.ts';
import { client, publishAndRead, readPublishedPage, sameOrigin, signIn, site, type Client } from './fixtures/v0/server-http.ts';
import { startStorage } from './fixtures/v0/storage-http.ts';

const databaseUrl = process.env.DATABASE_URL;
const agentTag = '<script src="/_reader/agent.js"></script><script src="/_reader/selection.js"></script>';
const pageHtml = '<!doctype html><title>Kept Comments</title><h1 data-anchor-id="heading">Published page</h1>';
const commentedHtml = pageHtml.replace('<!doctype html>', '<!doctype html>' + agentTag);

async function startStack(t: TestContext, dbName: string) {
  const { Pool } = createRequire(new URL('../package.json', import.meta.url).href)('pg') as typeof pg;
  const admin = new Pool({ connectionString: databaseUrl });
  try { await admin.query(`DROP DATABASE IF EXISTS ${dbName}`); await admin.query(`CREATE DATABASE ${dbName}`); }
  finally { await admin.end(); }
  const dbUrl = new URL(`/${dbName}`, databaseUrl).href;
  const db = new Pool({ connectionString: dbUrl });
  t.after(() => db.end());
  const entries = ['0001_ledger.sql', '0002_receipts.sql', '0003_comments_layout.sql'].map((filename) =>
    ({ filename, sql: readFileSync(new URL(`../server/v1/migrations/${filename}`, import.meta.url), 'utf8') }));
  await db.query(entries[0].sql);
  await db.query(buildInstallScript('pages_app', entries));
  const { driver, close } = createCommentsPgDriver(dbUrl);
  try { await applyCommentsMigrations(driver); } finally { await close(); }
  const importEnv = await importEmptyPreprod(db);
  const idp = await startFakeIdp(t, site);
  const storage = await startStorage(t);
  const server = createPagesServer({ env: {
    PUBLIC_URL: site, PAGES_RAW_BASE: new URL(site).host, OIDC_ISSUER: idp.issuer,
    S3_ENDPOINT: storage.endpoint, S3_REGION: 'test', S3_BUCKET: 'pages', S3_PREFIX: 'preprod',
    S3_WRITER_ACCESS_KEY: 'writer', S3_READER_ACCESS_KEY: 'reader', S3_WRITER_SECRET_KEY: 'writer-secret', S3_READER_SECRET_KEY: 'reader-secret',
    PAGES_V1_S3_ENDPOINT: storage.endpoint, PAGES_V1_S3_REGION: 'test', PAGES_V1_S3_BUCKET: 'pages',
    PAGES_V1_S3_WRITER_ACCESS_KEY: 'writer', PAGES_V1_S3_WRITER_SECRET_KEY: 'writer-secret',
    PAGES_V1_S3_READER_ACCESS_KEY: 'reader', PAGES_V1_S3_READER_SECRET_KEY: 'reader-secret',
    SESSION_ENCRYPTION_KEY: '01'.repeat(32), READER_TICKET_HMAC_KEY: '02'.repeat(32),
    ADMIN_EMAILS: 'admin@example.test', PAGES_ARTIFACTS: 'on', PAGES_COMMENTS: 'on',
    DATABASE_URL: dbUrl, PAGES_SESSION_DATABASE_URL: dbUrl, ...importEnv, COMMENTS_CURSOR_KEY: '03'.repeat(32),
  } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>((res, rej) => { server.close((e) => e ? rej(e) : res()); server.closeAllConnections(); }));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const call = client(address.port);
  const sign = (sub: string) => signIn(call, (u) => idp.authorize(u, { claims: { sub, name: sub, email: `${sub}@example.test` } }));
  const owner = await sign('owner'), commenter = await sign('commenter');
  const { artifactId, post } = await publishAndRead(call, owner, pageHtml, commentedHtml);
  assert.equal((await post('/api/artifacts_set_access', { pageId: artifactId, email: 'commenter@example.test', role: 'commenter' })).status, 204);
  await readPublishedPage(call, commenter, artifactId, { grantConsent: true, expectedHtml: commentedHtml });
  const countText = async (text: string) => Number((await db.query(
    `SELECT count(*)::int AS n FROM cluster_mesh.payloads WHERE convert_from(bytes, 'UTF8') LIKE $1 AND convert_from(bytes, 'UTF8') LIKE $2`,
    ['%"kind":"comment-revision"%', `%${text}%`])).rows[0].n);
  return { port: address.port, call, sign, commenter, artifactId, countText };
}
/** The server's own answer to a held request. route.fetch() resolves the site name outside the browser, so it would
 * leave the machine instead of reaching this server, and without the headers that the browser adds after interception. */
function answerFromServer(route: Route, call: Client, session: string) {
  const request = route.request();
  const { pathname, search } = new URL(request.url());
  return call(pathname + search, { method: request.method(), body: request.postData() ?? undefined,
    headers: { ...request.headers(), ...sameOrigin(site), Cookie: session } });
}
async function enableStandalone(page: Page) {
  await page.context().addInitScript(() => {
    const orig = window.matchMedia.bind(window);
    window.matchMedia = (q: string) => q === '(display-mode: standalone)'
      ? ({ matches: true, media: q, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false } as MediaQueryList) : orig(q);
  });
}
async function submitBlockComment(page: Page, text: string) {
  const heading = page.frameLocator('iframe.published-page').getByRole('heading', { name: 'Published page' });
  await heading.waitFor({ timeout: 30_000 });
  await page.getByRole('button', { name: /Comments/ }).click();
  await page.getByRole('button', { name: 'Block', exact: true, pressed: true }).waitFor({ timeout: 30_000 });
  await heading.click();
  const composer = page.getByRole('dialog', { name: 'New comment' });
  await composer.getByRole('textbox').waitFor({ timeout: 15_000 });
  await composer.getByRole('textbox').fill(text);
  await composer.getByRole('button', { name: 'Post', exact: true }).click();
}
function readKeptTexts(): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('kept', 1);
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('texts')) { db.close(); return resolve(0); }
      const count = db.transaction('texts', 'readonly').objectStore('texts').count();
      count.onsuccess = () => { db.close(); resolve(count.result); };
      count.onerror = () => { db.close(); reject(count.error); };
    };
  });
}
const keptTextsCount = (page: Page) => page.evaluate(readKeptTexts);
/** Ask again until the answer is yes: waitForFunction takes the promise of an async predicate for a yes. */
async function until(check: () => Promise<boolean>) {
  for (const end = Date.now() + 30_000; !await check(); await delay(50)) assert.ok(Date.now() < end, 'the expected state never came');
}

test('recorded comment whose answer is cut survives close and reopen as one comment; two windows send once',
  { skip: !databaseUrl && 'Run test-pages-db', timeout: 240_000 }, async (t) => {
    const { port, call, commenter, artifactId, countText } = await startStack(t, 'pages_kept_comments_1');
    const page = await openPagesBrowser(t, port, commenter);
    await enableStandalone(page);
    let recorded = false;
    await page.route(`**/api/comments/${artifactId}/`, async (route) => {
      if (route.request().method() === 'POST' && !recorded) {
        const upstream = await answerFromServer(route, call, commenter);
        assert.ok(upstream.status >= 200 && upstream.status < 300, `${upstream.status} ${upstream.body}`);
        assert.equal(await countText('Recorded before cut'), 1);
        recorded = true;
        await route.abort('failed');
        return;
      }
      await route.continue();
    });
    await page.goto(`${site}/p/${artifactId}`);
    const cutAnswer = page.waitForEvent('requestfailed', (request) =>
      request.method() === 'POST' && new URL(request.url()).pathname === `/api/comments/${artifactId}/`);
    await submitBlockComment(page, 'Recorded before cut');
    await cutAnswer;
    await page.getByText('Waiting. It will be sent when the app is open and online.').waitFor({ timeout: 15_000 });
    assert.equal(recorded, true);
    assert.equal(await keptTextsCount(page), 1);

    const context = page.context();
    await page.close();
    const reopened = await context.newPage();
    // The replay ends before the comments are listed, so no listing it causes is counted below.
    await reopened.route(`**/api/comments/${artifactId}/context`, async (route) => {
      await until(async () => await keptTextsCount(reopened) === 0);
      await route.continue();
    });
    await reopened.goto(`${site}/p/${artifactId}`);
    await reopened.locator('button.st-review-pin').first().waitFor({ timeout: 30_000 });
    await until(async () => await keptTextsCount(reopened) === 0);
    await reopened.waitForFunction(() => !document.body.textContent?.includes('Waiting. It will be sent'));
    assert.equal(await keptTextsCount(reopened), 0);
    assert.equal(await countText('Recorded before cut'), 1);
    let relists = 0;
    reopened.on('request', (request) => {
      if (/\/threads\/(bulk|by-resource)$/.test(new URL(request.url()).pathname)) relists++;
    });
    await reopened.locator('button.st-review-pin').first().click();
    await reopened.getByLabel('Reply to thread').fill('Added from the receipt');
    await reopened.getByRole('button', { name: 'Reply', exact: true }).click();
    await reopened.locator('[data-comment-id]').filter({ hasText: 'Added from the receipt' }).waitFor();
    assert.equal(relists, 0, 'a current listing receives the committed row directly');
    const w2 = await context.newPage();
    await w2.goto(`${site}/p/${artifactId}`);
    await w2.locator('button.st-review-pin').first().waitFor({ timeout: 30_000 });
    let blockPosts = true;
    const sending = new Map<Page, string | null>();
    let releaseSends!: () => void;
    const bothSending = new Promise<void>((resolve) => { releaseSends = resolve; });
    await context.route(`**/api/comments/${artifactId}/`, async (route) => {
      const request = route.request();
      if (request.method() !== 'POST') return route.continue();
      if (blockPosts) return route.abort('failed');
      sending.set(request.frame().page(), request.postData());
      if (sending.size === 2) releaseSends();
      await bothSending;
      await route.continue();
    });
    await reopened.getByLabel('Reply to thread').fill('Two windows once');
    const blockedReply = reopened.waitForEvent('requestfailed', (request) => request.method() === 'POST');
    await reopened.getByRole('button', { name: 'Reply', exact: true }).click();
    await blockedReply;
    await reopened.getByText('Waiting. It will be sent when the app is open and online.').waitFor({ timeout: 15_000 });
    await w2.getByText('Waiting. It will be sent when the app is open and online.').waitFor({ timeout: 15_000 });
    blockPosts = false;
    const replies = [reopened, w2].map((target) => target.waitForResponse((response) =>
      response.request().method() === 'POST' && new URL(response.url()).pathname === `/api/comments/${artifactId}/`));
    await Promise.all([reopened.evaluate(() => window.dispatchEvent(new Event('online'))), w2.evaluate(() => window.dispatchEvent(new Event('online')))]);
    await Promise.all(replies);
    assert.equal(sending.size, 2);
    assert.equal(sending.get(reopened), sending.get(w2));
    await until(async () => await keptTextsCount(reopened) === 0);
    await reopened.waitForFunction(() => !document.body.textContent?.includes('Waiting. It will be sent'));
    assert.equal(await keptTextsCount(reopened), 0);
    assert.equal(await countText('Two windows once'), 1);
  });

test('a stale reader mark triggers one account read and the reader uses the new mark',
  { skip: !databaseUrl && 'Run test-pages-db', timeout: 240_000 }, async (t) => {
    const { port, call, commenter, artifactId } = await startStack(t, 'pages_kept_comments_person');
    const page = await openPagesBrowser(t, port, commenter);
    let reads = 0;
    let staleEveryTime = false;
    await page.route('**/auth/me', async (route) => {
      const response = await answerFromServer(route, call, commenter);
      assert.equal(response.status, 200, response.body);
      const account = JSON.parse(response.body);
      reads++;
      await route.fulfill({ json: reads === 1 || staleEveryTime ? { ...account, person: '0000000000000000' } : account });
    });
    await page.goto(`${site}/p/${artifactId}`);
    await page.getByRole('button', { name: 'Comments, 0 open threads', exact: true }).waitFor();
    assert.equal(reads, 2);
    staleEveryTime = true;
    reads = 0;
    await page.reload();
    await page.getByText('The comments could not be loaded.', { exact: true }).waitFor();
    assert.equal(reads, 2);
  });

test('a lost fallback receipt is replayed with the original ids after storage recovers',
  { skip: !databaseUrl && 'Run test-pages-db', timeout: 240_000 }, async (t) => {
    const { port, call, commenter, artifactId, countText } = await startStack(t, 'pages_kept_comments_fallback');
    const page = await openPagesBrowser(t, port, commenter);
    await enableStandalone(page);
    await page.addInitScript(() => {
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (value, key) {
        if (this.name === 'texts' && sessionStorage.getItem('refuse-texts') === '1') throw new DOMException('Quota', 'QuotaExceededError');
        return put.call(this, value, key);
      };
    });
    const bodies: (string | null)[] = [];
    await page.route(`**/api/comments/${artifactId}/`, async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      bodies.push(route.request().postData());
      if (bodies.length !== 1) return route.continue();
      const response = await answerFromServer(route, call, commenter);
      assert.ok(response.status >= 200 && response.status < 300, `${response.status} ${response.body}`);
      await route.abort('failed');
    });
    await page.goto(`${site}/p/${artifactId}`);
    await page.evaluate(() => sessionStorage.setItem('refuse-texts', '1'));
    await submitBlockComment(page, 'Fallback recorded before cut');
    await page.getByText('The comment could not be posted.').waitFor();
    assert.equal(await countText('Fallback recorded before cut'), 1);
    await page.evaluate(() => sessionStorage.removeItem('refuse-texts'));
    const composer = page.getByRole('dialog', { name: 'New comment' });
    await composer.getByRole('button', { name: 'Post', exact: true }).click();
    await composer.waitFor({ state: 'hidden' });
    assert.equal(bodies.length, 2);
    assert.equal(bodies[0], bodies[1]);
    assert.equal(await countText('Fallback recorded before cut'), 1);
    assert.equal(await keptTextsCount(page), 0);
  });

test('50 waiting comments stay reachable at 390 × 844 in French',
  { skip: !databaseUrl && 'Run test-pages-db', timeout: 240_000 }, async (t) => {
    const { port, commenter, artifactId } = await startStack(t, 'pages_kept_comments_phone');
    const page = await openPagesBrowser(t, port, commenter, { width: 390, height: 844 }, 'fr');
    await enableStandalone(page);
    await page.route(`**/api/comments/${artifactId}/**`, (route) =>
      route.request().method() === 'POST' ? route.abort('failed') : route.continue());
    await page.goto(`${site}/p/${artifactId}`);
    await until(() => page.evaluate(async () => (await indexedDB.databases()).some((db) => db.name === 'kept')));
    await page.evaluate((pageId) => new Promise<void>((resolve, reject) => {
      const request = indexedDB.open('kept');
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
        const tx = db.transaction(['owner', 'texts'], 'readwrite');
        const owner = tx.objectStore('owner').get('current');
        owner.onsuccess = () => {
          for (let n = 0; n < 50; n++) {
            const id = `waiting-${n}`;
            const text = 'Un commentaire sans fin. '.repeat(400).slice(0, 8192);
            tx.objectStore('texts').put({
              id, kind: 'reply', status: 'waiting', pageId, pageTitle: `Page ${n + 1}`,
              createdAt: Date.now() + n, person: owner.result.person, releaseId: 'test',
              commentId: id, threadId: id, text, commentBody: JSON.stringify({ text }),
            }, `pages-comment:${id}`);
          }
        };
        tx.oncomplete = () => { db.close(); resolve(); };
        tx.onabort = () => { db.close(); reject(tx.error); };
      };
    }), artifactId);
    await page.reload();
    const notice = page.locator('.header-feedback .st-alert').filter({ hasText: '50 commentaires en attente.' });
    await notice.waitFor();
    assert.equal(await notice.count(), 1);
    const summary = notice.locator('summary');
    assert.equal(await summary.evaluate((node) => node.closest('details')?.open), false);
    await summary.click();
    const list = notice.locator('.outbox-list');
    assert.equal(await list.locator('li').count(), 50);
    for (const scroll of [list, list.locator('.outbox-text').first()]) {
      assert.equal(await scroll.evaluate((node) => node.scrollHeight > node.clientHeight && node.clientHeight < innerHeight / 3), true);
    }
    const folder = process.env.PAGES_PUBLIC_ACCESS_SCREENSHOTS && join(process.env.PAGES_PUBLIC_ACCESS_SCREENSHOTS, 'commentaires-en-attente');
    if (folder) {
      await mkdir(folder, { recursive: true });
      await page.screenshot({ path: join(folder, '390.png'), animations: 'disabled' });
    }
    for (const button of await list.getByRole('button').all()) {
      await button.scrollIntoViewIfNeeded();
      assert.equal(await button.evaluate((node) => {
        const box = node.getBoundingClientRect();
        const list = node.closest('.outbox-list')!.getBoundingClientRect();
        const x = box.left + box.width / 2, y = box.top + box.height / 2;
        return x > 0 && x < innerWidth && y > list.top && y < list.bottom &&
          y > 0 && y < innerHeight && node.contains(document.elementFromPoint(x, y));
      }), true);
    }
    const menu = page.getByRole('button', { name: 'Menu', exact: true });
    assert.ok((await menu.boundingBox())!.y < (await notice.boundingBox())!.y);
    await menu.click();
    await page.getByRole('button', { name: 'Se déconnecter', exact: true }).click();
    await page.getByRole('alertdialog').getByText('Ton texte non envoyé sera effacé.').waitFor();
  });

test('sign-out while cut empties the store and closes the session at next start; a browser tab keeps nothing',
  { skip: !databaseUrl && 'Run test-pages-db', timeout: 240_000 }, async (t) => {
    const { port, call, sign, commenter, artifactId } = await startStack(t, 'pages_kept_comments_2');
    const page = await openPagesBrowser(t, port, commenter);
    await enableStandalone(page);
    await page.route(`**/api/comments/${artifactId}/**`, (route) =>
      route.request().method() === 'POST' ? route.abort('failed') : route.continue());
    await page.route('**/auth/logout', (route) => route.abort('failed'));
    await page.goto(`${site}/p/${artifactId}`);
    await submitBlockComment(page, 'Waiting before sign-out');
    await page.getByText('Waiting. It will be sent when the app is open and online.').waitFor({ timeout: 15_000 });
    assert.equal(await keptTextsCount(page), 1);

    const account = page.getByRole('button', { name: /Account for/ });
    await account.click();
    await page.getByRole('menuitem', { name: 'Sign out', exact: true }).click();
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    assert.equal(await account.evaluate((button) => button === document.activeElement), true);
    await account.click();
    await page.getByRole('menuitem', { name: 'Sign out', exact: true }).click();
    await page.getByText('Your unsent text will be erased.').waitFor({ timeout: 10_000 });
    await page.getByRole('button', { name: 'Confirm', exact: true }).click();
    await page.getByText('Copies erased. Sign-out will finish when the app is online.').waitFor({ timeout: 10_000 });
    assert.equal(await keptTextsCount(page), 0);
    assert.ok(await page.evaluate(() => localStorage.getItem('sentropic:pending-signout') !== null));
    assert.equal((await call('/auth/me', { headers: { Cookie: commenter } })).status, 200);

    // Next start online finishes sign-out on the server and clears the mark.
    const context = page.context();
    await page.close();
    const resumed = await context.newPage();
    const logoutDone = resumed.waitForResponse((response) => response.url() === `${site}/auth/logout/done`);
    await resumed.goto(`${site}/`);
    assert.equal((await logoutDone).status(), 302);
    await resumed.getByRole('link', { name: 'Sign in' }).waitFor({ timeout: 20_000 });
    assert.equal(await resumed.evaluate(() => localStorage.getItem('sentropic:pending-signout')), null);
    assert.equal((await call('/auth/me', { headers: { Cookie: commenter } })).status, 401);

    // A regular browser tab (not installed) keeps nothing in IndexedDB and shows no waiting notice.
    const tabSession = await sign('commenter');
    const tab = await openPagesBrowser(t, port, tabSession);
    await tab.route(`**/api/comments/${artifactId}/**`, (route) =>
      route.request().method() === 'POST' ? route.abort('failed') : route.continue());
    await tab.goto(`${site}/p/${artifactId}`);
    await submitBlockComment(tab, 'Tab only comment');
    await tab.getByText('The comment could not be posted.').waitFor({ timeout: 15_000 });
    assert.equal(await tab.getByText('Waiting. It will be sent').count(), 0);
    assert.equal(await tab.evaluate(async () => (await indexedDB.databases()).some((info) => info.name === 'kept')), false);
    await tab.evaluate(() => Object.defineProperty(indexedDB, 'databases', { configurable: true, value: undefined }));
    await tab.route('**/auth/logout', (route) => route.abort('failed'));
    await tab.getByRole('button', { name: /Account for/ }).click();
    await tab.getByRole('menuitem', { name: 'Sign out', exact: true }).click();
    await tab.getByText('Could not sign out.').waitFor();
    assert.equal(await tab.evaluate(async () => {
      Reflect.deleteProperty(indexedDB, 'databases');
      return (await indexedDB.databases()).some(({ name }) => name === 'kept');
    }), false);
  });

test('sign-out closes the session after two failed erases and the next start retries before reading the account',
  { skip: !databaseUrl && 'Run test-pages-db', timeout: 240_000 }, async (t) => {
    const { port, call, commenter, artifactId } = await startStack(t, 'pages_kept_comments_erase');
    const page = await openPagesBrowser(t, port, commenter);
    await enableStandalone(page);
    await page.route(`**/api/comments/${artifactId}/**`, (route) =>
      route.request().method() === 'POST' ? route.abort('failed') : route.continue());
    await page.goto(`${site}/p/${artifactId}`);
    await submitBlockComment(page, 'Retained until erase succeeds');
    await page.getByText('Waiting. It will be sent when the app is open and online.').waitFor();
    await page.evaluate(() => {
      const clear = IDBObjectStore.prototype.clear;
      IDBObjectStore.prototype.clear = function () {
        if (this.name === 'texts') {
          sessionStorage.setItem('erase-attempts', String(Number(sessionStorage.getItem('erase-attempts')) + 1));
          this.transaction.abort();
          throw new DOMException('Erase refused', 'AbortError');
        }
        return clear.call(this);
      };
    });
    let releaseLogout!: () => void;
    const canLogout = new Promise<void>((resolve) => { releaseLogout = resolve; });
    await page.route('**/auth/logout', async (route) => {
      await canLogout;
      const response = await answerFromServer(route, call, commenter);
      assert.ok(response.status >= 200 && response.status < 300, `${response.status} ${response.body}`);
      await route.fulfill({ headers: { 'Set-Cookie': response.headers['set-cookie']!.join('\n') }, json: { url: '/' } });
    });
    await page.getByRole('button', { name: /Account for/ }).click();
    await page.getByRole('menuitem', { name: 'Sign out', exact: true }).click();
    await page.getByRole('button', { name: 'Confirm', exact: true }).click();
    await page.getByText('Copies not erased. Try again.').waitFor();
    assert.equal(await page.evaluate(() => sessionStorage.getItem('erase-attempts')), '2');
    assert.equal(await keptTextsCount(page), 1);
    assert.equal(await page.getByText('Copies erased.', { exact: false }).count(), 0);
    await page.route('**/auth/me', async (route) => {
      assert.equal(await keptTextsCount(page), 0, 'startup erases the old text before asking who is signed in');
      await route.continue();
    });
    releaseLogout();
    await page.waitForURL(`${site}/`);
    await page.getByRole('link', { name: 'Sign in' }).waitFor();
    assert.equal((await call('/auth/me', { headers: { Cookie: commenter } })).status, 401);
  });

test('a start whose erasure keeps failing opens the page online, keeps the retry message, and sends nothing kept',
  { skip: !databaseUrl && 'Run test-pages-db', timeout: 240_000 }, async (t) => {
    const { port, commenter, artifactId, countText } = await startStack(t, 'pages_kept_comments_erase_open');
    const page = await openPagesBrowser(t, port, commenter);
    await enableStandalone(page);
    let blockPosts = true;
    await page.route(`**/api/comments/${artifactId}/**`, (route) =>
      route.request().method() === 'POST' && blockPosts ? route.abort('failed') : route.continue());
    await page.goto(`${site}/p/${artifactId}`);
    await submitBlockComment(page, 'Kept before failed erase');
    await page.getByText('Waiting. It will be sent when the app is open and online.').waitFor({ timeout: 15_000 });
    assert.equal(await keptTextsCount(page), 1);

    // The next start must erase first and the store keeps refusing, as after a kill during sign-out.
    await page.evaluate(() => localStorage.setItem('sentropic:pending-kept-erase', '1'));
    await page.addInitScript(() => {
      const clear = IDBObjectStore.prototype.clear;
      IDBObjectStore.prototype.clear = function () {
        if (this.name === 'texts') {
          this.transaction.abort();
          throw new DOMException('Erase refused', 'AbortError');
        }
        return clear.call(this);
      };
    });
    await page.reload();
    await page.getByText('Copies not erased. Try again.').waitFor({ timeout: 15_000 });
    await page.frameLocator('iframe.published-page').getByRole('heading', { name: 'Published page' }).waitFor({ timeout: 30_000 });
    assert.equal(await page.getByText('Kept before failed erase', { exact: false }).count(), 0, 'nothing kept is shown');
    assert.equal(await countText('Kept before failed erase'), 0, 'nothing kept is sent');
    assert.equal(await keptTextsCount(page), 1);

    blockPosts = false;
    await submitBlockComment(page, 'Posted online after failed erase');
    await page.getByText('Posted online after failed erase', { exact: true }).waitFor({ timeout: 15_000 });
    assert.equal(await countText('Posted online after failed erase'), 1);
    assert.equal(await countText('Kept before failed erase'), 0);
    assert.equal(await keptTextsCount(page), 1);
    await page.getByText('Copies not erased. Try again.').waitFor();
    await page.getByRole('button', { name: 'Try again', exact: true }).waitFor();
  });
