import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { chromium, type Page } from 'playwright-core';
import { createShell } from '../shell/svelte/host.ts';
import { browserOptions } from './fixtures/static-page/browser.ts';
import { userKeyFor } from '../server/adapters/s3.ts';
import { openPagesBrowser } from './fixtures/v0/browser.ts';
import { startReaderStack } from './fixtures/v0/reader-stack.ts';
import { publishAndRead, rawBase, site, testHtml } from './fixtures/v0/server-http.ts';

const databaseUrl = process.env.DATABASE_URL;
type Row = { id: string; title: string; createdAt: string; lastPublishedAt?: string };

test('the page list carries the date of the last published version, newest first, without any S3 read',
  { skip: !databaseUrl && 'Run test-pages-db', timeout: 240_000 }, async (t) => {
    const { call, db, port, sign, idp, storage } = await startReaderStack(t, 'pages_page_list');
    const owner = await sign('owner');
    const { artifactId: oldPage, post } = await publishAndRead(call, owner, testHtml,
      testHtml.replace('<!doctype html>', '<!doctype html><script src="/_reader/agent.js"></script><script src="/_reader/selection.js"></script>'));
    const ownerId = userKeyFor(idp.issuer, 'owner');
    const at = (day: number) => new Date(Date.UTC(2026, 10, 1 + day)).toISOString();

    // 70 more pages of five versions each: 71 in all, as in production.
    const seeded: string[] = [];
    for (let index = 0; index < 70; index += 1) {
      const id = randomUUID();
      seeded.push(id);
      const title = `Page ${String(index).padStart(2, '0')}`;
      await db.query(`INSERT INTO artifacts.artifacts (id,storage_scope_id,owner_id,binding_name,metadata,created_at)
        VALUES ($1,'pages-preprod',$2,$3,$4,$5)`, [id, ownerId, title, JSON.stringify({ title }), at(0)]);
      const releases = Array.from({ length: 5 }, () => randomUUID());
      for (const [version, releaseId] of releases.entries()) {
        const manifest = JSON.stringify({ schemaVersion: 'artifacts/v1', artifactId: id,
          files: [{ path: 'index.html', mimeType: 'text/html', digest: 'a'.repeat(64), size: version + 1 }] });
        await db.query('INSERT INTO artifacts.releases (id,artifact_id,manifest,manifest_digest,created_at) VALUES ($1,$2,$3,$4,$5)',
          [releaseId, id, manifest, createHash('sha256').update(manifest).digest('hex'), at(version === 4 ? 5 + index % 20 : version)]);
      }
      // The last page never had a published version.
      if (index < 69) await db.query('INSERT INTO artifacts.artifact_current (artifact_id,release_id) VALUES ($1,$2)', [id, releases[4]]);
    }
    const unpublished = seeded[69];
    // Created first of all, updated last of all: the page that used to look old.
    await db.query('UPDATE artifacts.artifacts SET created_at=$2 WHERE id=$1', [oldPage, '2026-10-01T08:00:00.000Z']);
    const before = await db.query('SELECT release_id FROM artifacts.artifact_current WHERE artifact_id=$1', [oldPage]);
    const replaced = await post('/api/artifacts_publish', { artifactId: oldPage, idempotencyKey: randomUUID(),
      expectedCurrentReleaseId: before.rows[0].release_id,
      files: [{ path: 'index.html', mimeType: 'text/html', text: '<!doctype html><title>Two</title>' }] });
    assert.equal(replaced.status, 201, replaced.body);

    const reads = storage.requests.length;
    const listed = await call('/api/pages', { headers: { Cookie: owner } });
    assert.equal(listed.status, 200, listed.body);
    const parsed = JSON.parse(listed.body) as Row[] | { pages: Row[] };
    const rows = Array.isArray(parsed) ? parsed : parsed.pages;
    assert.equal(storage.requests.length - reads, 0, 'the list reads nothing from S3');
    assert.equal(rows.length, 71);
    assert.equal(rows[0].id, oldPage);
    assert.equal(rows[0].createdAt, '2026-10-01T08:00:00.000Z');
    assert.ok(Date.parse(rows[0].lastPublishedAt!) > Date.now() - 120_000);
    const dates = rows.map((row) => row.lastPublishedAt ?? row.createdAt);
    assert.deepEqual(dates, [...dates].sort().reverse());
    const bare = rows.find((row) => row.id === unpublished)!;
    assert.deepEqual([bare.createdAt, 'lastPublishedAt' in bare], [at(0), false]);
    assert.equal(rows.at(-1)!.id, unpublished);

    // The MCP list tool gives the same date for the same pages.
    const token = await idp.accessToken({ sub: 'owner', aud: site + '/api/v1/mcp/apps/pages', scope: 'pages:artifacts:read', client_id: 'h2a' });
    const mcp = await call('/api/v1/mcp/apps/pages', { method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'artifacts_list', arguments: { limit: 100 } } }) });
    const { result } = JSON.parse(mcp.body);
    assert.equal(result.isError, false, mcp.body);
    const artifacts = result.structuredContent.output.artifacts as { artifactId: string; lastPublishedAt: string | null }[];
    assert.equal(artifacts.length, 71);
    assert.deepEqual(new Map(artifacts.map((entry) => [entry.artifactId, entry.lastPublishedAt])),
      new Map(rows.map((row) => [row.id, row.lastPublishedAt ?? null])));
    assert.equal(storage.requests.length - reads, 0);

    const page = await openPagesBrowser(t, port, owner, { width: 1440, height: 900 }, 'fr');
    await page.goto(site + '/');
    const cards = page.locator('.page-list > li');
    await cards.first().waitFor({ timeout: 30_000 });
    assert.equal(await cards.count(), 71);
    assert.equal(await cards.first().locator('a time').getAttribute('datetime'), rows[0].lastPublishedAt);
    assert.match(await cards.first().locator('a time').getAttribute('title') ?? '', /\d{4}.*\d{2}:\d{2}/);
    assert.equal(await cards.last().getByRole('link').count(), 0);
    assert.match(await cards.last().innerText(), /Page 69\s+Pas encore publiée/);
  });

const published = { id: 'potager', title: 'Plan du potager', createdAt: '2025-01-02T12:30:00Z', lastPublishedAt: '2026-06-12T12:00:00Z' };
const draft = { id: 'draft', title: 'Private draft', createdAt: '2025-01-01T12:30:00Z' };

type AccountOptions = { artifacts?: true; approved?: boolean; admin?: boolean; readOnly?: boolean; browserUpload?: boolean };

async function watchAnnouncements(page: Page) {
  const status = page.getByRole('status');
  await status.evaluate(region => {
    const messages: string[] = [];
    new MutationObserver(() => {
      if (region.textContent) messages.push(region.textContent);
      region.dataset.messages = JSON.stringify(messages);
    }).observe(region, { childList: true, characterData: true, subtree: true });
  });
  return async () => JSON.parse(await status.getAttribute('data-messages') ?? '[]');
}

async function compactList(t: TestContext, account: AccountOptions, width: number, locale = 'en') {
  const browser = await chromium.launch(await browserOptions(t));
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width, height: 844 }, locale, timezoneId: 'UTC' });
  await page.clock.setFixedTime(new Date('2026-06-12T12:30:00Z'));
  page.setDefaultTimeout(3000);
  const shell = createShell(site, rawBase, 'v0');
  let rows: Row[] = [published, draft];
  const requests: string[] = [];
  let rejectUpload = true;
  let rejectDelete = false;
  const fresh = { id: 'fresh', title: 'Fresh page', createdAt: published.lastPublishedAt, lastPublishedAt: published.lastPublishedAt };
  await page.route('**/*', async route => {
    const { pathname } = new URL(route.request().url());
    requests.push(pathname);
    switch (pathname) {
      case '/auth/me': return route.fulfill({ json: { displayName: 'Camille', admin: false, approved: true, artifacts: true, ...account } });
      case '/api/pages':
      case '/api/artifacts_list':
      case '/admin/pages': return route.fulfill({ json: rows });
      case '/api/artifacts_list_versions':
        return route.fulfill({ json: { output: { currentReleaseId: 'current', versions: [], nextCursor: null } } });
      case '/api/artifacts_list_access': return route.fulfill({ json: [] });
      case '/upload/publish':
        if (rejectUpload) return route.fulfill({ status: 400, json: {
          code: 'invalid_bundle', reason: 'file-content', path: 'index.html', message: 'File content does not match its type.',
        } });
        if (!new URL(route.request().url()).searchParams.has('pageId')) rows = [...rows, fresh];
        return route.fulfill({ json: { artifactId: fresh.id, url: site + '/p/' + fresh.id } });
      case '/api/artifacts_delete':
      case '/admin/pages/delete': {
        if (rejectDelete) return route.fulfill({ status: 503 });
        rows = rows.filter(({ id }) => id !== route.request().postDataJSON().artifactId);
        return route.fulfill({ status: 204 });
      }
      case '/p/potager': return route.fulfill({ body: '<h1>Fictional page</h1>', contentType: 'text/html' });
    }
    const response = await shell.render(pathname);
    return response ? route.fulfill({ body: Buffer.from(await response.arrayBuffer()), headers: Object.fromEntries(response.headers) }) : route.abort();
  });
  await page.goto(site);
  const row = page.getByRole('listitem').first();
  await row.waitFor();
  return { page, row, requests, allowUpload: () => { rejectUpload = false; }, rejectDelete: (value: boolean) => { rejectDelete = value; } };
}

test('the compact list opens from the date line and leaves unpublished titles unlinked', async t => {
  const { page, row } = await compactList(t, {}, 360, 'fr');
  assert.equal(await page.getByRole('tab').count(), 0);
  assert.equal(await page.getByRole('heading', { name: 'Mes pages' }).count(), 1);
  const link = row.getByRole('link');
  assert.match(await link.innerText(), /^Plan du potager\s+Aujourd[’']hui/);
  const date = link.locator('time');
  assert.equal(await date.getAttribute('datetime'), published.lastPublishedAt);
  assert.match(await date.getAttribute('title') ?? '', /\d{4}.*\d{2}:\d{2}/);
  const unlinked = page.getByRole('listitem').last();
  assert.match(await unlinked.innerText(), /Private draft\s+Pas encore publiée/);
  assert.equal(await unlinked.getByRole('link').count(), 0);
  await date.click();
  await page.waitForURL('**/p/potager');
});

test('the responsive actions preserve clipboard position, confirm deletion and return focus', async t => {
  const { page, row, requests, rejectDelete } = await compactList(t, {}, 390);
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      writeText: async (href: string) => { document.body.dataset.copied = href; },
    } });
  });
  const actions = row.getByRole('button', { name: 'Actions, Plan du potager' });
  assert.deepEqual(await row.getByRole('button').evaluateAll(nodes => nodes.map(node => node.getAttribute('aria-label'))),
    ['Versions, Plan du potager', 'Actions, Plan du potager']);
  assert.deepEqual(await row.locator('.page-tools > .st-tooltip:visible').evaluateAll(nodes => nodes.map(node => {
    const rect = node.getBoundingClientRect();
    return [rect.width, rect.height, node.querySelector('button')!.getBoundingClientRect().width];
  })), [[44, 54, 36], [44, 54, 36]]);
  const before = await row.boundingBox();
  await actions.click();
  const menu = page.getByRole('menu', { name: 'Actions' });
  assert.match(await page.locator('.page-summary').innerText(), /Plan du potager\s+Created on Jan 2, 2025/);
  await page.keyboard.press('ArrowDown');
  assert.equal(await menu.getByRole('menuitem', { name: 'Delete' }).evaluate(node => node === document.activeElement), true);
  await page.keyboard.press('Escape');
  assert.equal(await actions.evaluate(node => node === document.activeElement), true);

  await actions.click();
  await menu.getByRole('menuitem', { name: 'Copy link' }).click();
  await page.getByRole('status').filter({ hasText: /Link copied/ }).waitFor();
  assert.equal(await page.locator('body').getAttribute('data-copied'), site + '/p/potager');
  assert.deepEqual(await row.boundingBox(), before);
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      writeText: async () => { throw new Error('No clipboard access'); },
    } });
  });
  await actions.click();
  await menu.getByRole('menuitem', { name: 'Copy link' }).click();
  await page.getByRole('status').filter({ hasText: /Could not copy the link/ }).waitFor();

  const confirmation = page.getByRole('alertdialog', { name: 'Delete the page?' });
  await actions.click();
  await menu.getByRole('menuitem', { name: 'Delete' }).click();
  await confirmation.getByRole('button', { name: 'Cancel' }).waitFor();
  assert.deepEqual((await confirmation.getByRole('button').allTextContents()).map((text) => text.trim()), ['Confirm', 'Cancel']);
  assert.equal(await confirmation.getByRole('button', { name: 'Cancel' }).evaluate(node => node === document.activeElement), true);
  await page.keyboard.press('Escape');
  assert.equal(await actions.evaluate(node => node === document.activeElement), true);
  assert.ok(!requests.includes('/api/artifacts_delete'));
  await page.setViewportSize({ width: 600, height: 844 });
  await actions.click();
  assert.equal(await menu.getByRole('menuitem', { name: 'Delete' }).count(), 0);
  await page.keyboard.press('Escape');
  await page.setViewportSize({ width: 1440, height: 844 });
  const deleteButton = row.getByRole('button', { name: 'Delete, Plan du potager' });
  await deleteButton.click();
  rejectDelete(true);
  const confirm = confirmation.getByRole('button', { name: 'Confirm' });
  await confirm.press('Enter');
  await confirmation.getByText('Could not delete the page.').waitFor();
  assert.equal(await confirm.evaluate(node => node === document.activeElement), true);
  assert.ok(requests.includes('/api/artifacts_delete'));
  rejectDelete(false);
  await page.keyboard.press('Enter');
  await confirmation.waitFor({ state: 'hidden' });
  assert.deepEqual(await page.locator('.page-row').evaluateAll(rows => rows.map(row => row.getAttribute('data-page-id'))), [draft.id]);
  assert.equal(await page.getByRole('button', { name: 'Actions, Private draft' }).evaluate(node => node === document.activeElement), true);
});

test('publishing keeps errors and limits in the dialog and puts the new page first', async t => {
  const { page, row, allowUpload } = await compactList(t, { browserUpload: true }, 390);
  const publish = page.getByRole('button', { name: 'Publish', exact: true });
  await publish.click();
  const dialog = page.getByRole('dialog', { name: 'Publish a page' });
  const title = dialog.getByRole('textbox', { name: 'Title' });
  assert.equal(await title.getAttribute('maxlength'), '160');
  assert.equal(await dialog.getByRole('button', { name: 'Upload individual files' }).count(), 1);
  await title.fill('Fresh page');
  const files = dialog.locator('input[type=file]');
  await files.setInputFiles({ name: 'invalid.txt', mimeType: 'text/plain', buffer: Buffer.from('wrong file') });
  await dialog.getByText('Choose a .html or .zip file.').waitFor();
  assert.equal(await dialog.getByRole('button', { name: 'Publish', exact: true }).isDisabled(), true);
  await files.setInputFiles({ name: 'index.html', mimeType: 'text/html', buffer: Buffer.from('<h1>Fresh page</h1>') });
  const submit = dialog.getByRole('button', { name: 'Publish', exact: true });
  await submit.press('Enter');
  await dialog.getByText('File is damaged or misnamed: index.html').waitFor();
  assert.equal(await submit.evaluate(node => node === document.activeElement), true);
  assert.equal(await title.inputValue(), 'Fresh page');
  allowUpload();
  await page.keyboard.press('Enter');
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await row.getByRole('link').getAttribute('href'), '/p/fresh');
  assert.equal(await page.getByRole('link', { name: 'Open page' }).getAttribute('href'), site + '/p/fresh');
  assert.equal(await publish.evaluate(node => node === document.activeElement), true);
});

test('switching upload methods clears the failed single-file attempt', async t => {
  const { page } = await compactList(t, { browserUpload: true }, 1440);
  await page.getByRole('button', { name: 'Publish', exact: true }).press('Enter');
  const form = page.getByRole('dialog', { name: 'Publish a page' });
  const separate = form.getByRole('button', { name: 'Upload individual files' });
  await form.getByRole('textbox', { name: 'Title' }).fill('Fresh page');
  await form.locator('input[type=file]').setInputFiles({ name: 'index.html', mimeType: 'text/html', buffer: Buffer.from('<h1>Fresh page</h1>') });
  await form.getByRole('button', { name: 'Publish', exact: true }).press('Enter');
  const error = form.getByText('File is damaged or misnamed: index.html');
  await error.waitFor();
  await separate.press('Enter');
  await form.getByRole('button', { name: 'Prepare upload' }).waitFor();
  await page.keyboard.press('Escape');
  await separate.waitFor();
  assert.equal(await error.count(), 0);
});

for (const [width, tryPublish] of [[390, false], [1440, true]] as const) {
  test(`version refresh at ${width}px ${tryPublish ? 'blocks Publish while loading' : 'restores focus after the opener disappears'}`, async t => {
    const { page, row, allowUpload } = await compactList(t, { artifacts: undefined }, width);
    allowUpload();
    let resume = () => {};
    const refresh = new Promise<void>(resolve => { resume = resolve; });
    await page.route('**/api/artifacts_list', async route => {
      await refresh;
      await route.fulfill({ json: [draft] });
    });
    await row.getByRole('button', { name: 'New version, Plan du potager' }).press('Enter');
    const dialog = page.getByRole('dialog', { name: 'Publish a new version' });
    await dialog.locator('input[type=file]').setInputFiles({ name: 'index.html', mimeType: 'text/html', buffer: Buffer.from('<h1>Updated</h1>') });
    await Promise.all([
      page.waitForRequest('**/api/artifacts_list'),
      dialog.getByRole('button', { name: 'Publish version' }).press('Enter'),
    ]);
    const publish = page.getByRole('button', { name: 'Publish', exact: true });
    try {
      await dialog.waitFor({ state: 'hidden' });
      if (tryPublish) {
        await publish.press('Enter');
        assert.equal(await page.getByRole('dialog', { name: 'Publish a page' }).count(), 0);
      } else await row.getByRole('link').focus();
    } finally {
      resume();
    }
    await page.getByRole('button', { name: 'New version, Plan du potager' }).waitFor({ state: 'detached' });
    assert.equal(await publish.evaluate(node => node.isConnected && node === document.activeElement), true);
  });
}

test('the live region announces repeated deletions and version publications', async t => {
  const { page, allowUpload } = await compactList(t, { artifacts: undefined }, 1440);
  allowUpload();
  const messages = await watchAnnouncements(page);
  for (const title of ['Plan du potager', 'Private draft']) {
    await page.getByRole('button', { name: 'New version, ' + title }).press('Enter');
    const dialog = page.getByRole('dialog', { name: 'Publish a new version' });
    await dialog.locator('input[type=file]').setInputFiles({ name: 'index.html', mimeType: 'text/html', buffer: Buffer.from('<h1>Updated</h1>') });
    await dialog.getByRole('button', { name: 'Publish version' }).press('Enter');
    await dialog.waitFor({ state: 'hidden' });
  }
  for (const title of ['Plan du potager', 'Private draft']) {
    await page.getByRole('button', { name: 'Delete, ' + title }).press('Enter');
    const dialog = page.getByRole('alertdialog', { name: 'Delete the page?' });
    await dialog.getByRole('button', { name: 'Confirm' }).press('Enter');
    await dialog.waitFor({ state: 'hidden' });
  }
  assert.deepEqual(await messages(), ['New version published.', 'New version published.', 'Page deleted', 'Page deleted']);
});

test('permissions control the heading, publish form and first icon', async t => {
  const cases: [AccountOptions, string, string][] = [
    [{ artifacts: undefined }, 'New version', ''],
    [{ readOnly: true }, 'Versions', 'Pages is read-only.'],
    [{ artifacts: undefined, readOnly: true }, '', 'Pages is read-only.'],
    [{ approved: false }, '', 'Verify your email address to publish a page.'],
    [{ admin: true }, 'Versions', ''],
  ];
  for (const [account, action, notice] of cases) {
    const { page, row, requests } = await compactList(t, account, 1440);
    const first = await row.getByRole('button').first().getAttribute('aria-label');
    assert.equal(first, (action || (account.readOnly ? 'Actions' : 'Delete')) + ', Plan du potager');
    if (notice) {
      assert.equal(await page.getByRole('button', { name: 'Publish' }).count(), 0);
      await page.getByText(notice).waitFor();
    }
    assert.equal(await row.getByRole('button', { name: 'Delete, Plan du potager' }).count(), account.readOnly ? 0 : 1);
    assert.equal(await page.getByRole('tab').count(), account.admin ? 2 : 0);
    if ('artifacts' in account && !account.artifacts && !account.readOnly) {
      const publish = page.getByRole('button', { name: 'Publish', exact: true });
      await publish.click();
      const dialog = page.getByRole('dialog', { name: 'Publish a page' });
      assert.equal(await dialog.getByRole('textbox', { name: 'Title' }).getAttribute('maxlength'), '200');
      assert.equal(await dialog.getByRole('button', { name: 'Upload individual files' }).count(), 0);
      await page.keyboard.press('Escape');
      assert.equal(await publish.evaluate(node => node === document.activeElement), true);
    }
    if (account.admin) {
      await page.getByRole('tab', { name: 'My pages' }).focus();
      await page.keyboard.press('ArrowRight');
      await row.getByRole('button', { name: 'Manage access, Plan du potager' }).waitFor();
      assert.equal(await row.getByRole('button', { name: 'Versions, Plan du potager' }).count(), 0);
      await row.getByRole('button', { name: 'Delete, Plan du potager' }).click();
      const dialog = page.getByRole('alertdialog', { name: 'Delete the page?' });
      await dialog.getByRole('button', { name: 'Confirm' }).click();
      await dialog.waitFor({ state: 'hidden' });
      assert.ok(requests.includes('/admin/pages/delete'));
    }
    await page.close();
  }
});
