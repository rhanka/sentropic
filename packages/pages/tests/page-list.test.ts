import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { chromium } from 'playwright-core';
import { userKeyFor } from '../server/adapters/s3.ts';
import { shell, site as fixtureSite } from './fixtures/refused-screen.ts';
import { browserOptions } from './fixtures/static-page/browser.ts';
import { openPagesBrowser } from './fixtures/v0/browser.ts';
import { startReaderStack } from './fixtures/v0/reader-stack.ts';
import { publishAndRead, site, testHtml } from './fixtures/v0/server-http.ts';

const databaseUrl = process.env.DATABASE_URL;
type Row = { id: string; title: string; createdAt: string; lastPublishedAt?: string };

test('a legacy page without a publication date still has its reader link and copy action', async (t) => {
  const browser = await chromium.launch(await browserOptions(t));
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(2000);
  const id = 'b0000000-0000-4000-8000-000000000001';
  await page.route(fixtureSite + '/**', async (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/auth/me') return route.fulfill({ json: {
      displayName: 'Camille', email: 'camille@example.com', approved: true, admin: false,
    } });
    if (pathname === '/api/artifacts_list') return route.fulfill({ json: [{
      id, title: 'Ancienne page', createdAt: new Date(2026, 10, 1, 12).toISOString(),
    }] });
    const asset = await shell.render(pathname);
    return asset ? route.fulfill({ body: Buffer.from(await asset.arrayBuffer()),
      headers: Object.fromEntries(asset.headers) }) : route.abort();
  });
  await page.goto(fixtureSite + '/');
  const card = page.locator('.page-list > li');
  await card.waitFor();
  assert.match(await card.innerText(), /Page créée le 1 nov\. 2026/);
  assert.doesNotMatch(await card.innerText(), /Pas encore publiée/);
  assert.equal(await card.getByRole('link', { name: 'Ancienne page' }).getAttribute('href'), '/p/' + id);
  assert.equal(await card.getByRole('button', { name: 'Copier le lien' }).isEnabled(), true);
});

test('the page list carries the date of the last published version, newest first, without any S3 read',
  { skip: !databaseUrl && 'Run test-pages-db', timeout: 240_000 }, async (t) => {
    const { call, db, port, sign, idp, storage } = await startReaderStack(t, 'pages_page_list');
    const owner = await sign('owner');
    const { artifactId: oldPage, post } = await publishAndRead(call, owner, testHtml,
      testHtml.replace('<!doctype html>', '<!doctype html><script src="/_reader/agent.js"></script><script src="/_reader/selection.js"></script>'));
    const ownerId = userKeyFor(idp.issuer, 'owner');
    // The browser displays these dates in the local time zone.
    const at = (day: number) => new Date(2026, 10, 1 + day, 12).toISOString();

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
    const createdAt = new Date(2026, 9, 1, 12).toISOString();
    await db.query('UPDATE artifacts.artifacts SET created_at=$2 WHERE id=$1', [oldPage, createdAt]);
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
    assert.equal(rows[0].createdAt, createdAt);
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
    assert.match(await cards.first().innerText(), /Dernière version publiée le .* · page créée le 1 oct\. 2026/s);
    assert.equal(await cards.first().getByRole('link').count(), 1);
    const unpublishedCard = cards.last();
    assert.match(await unpublishedCard.innerText(), /Page 69\s+Page créée le 1 nov\. 2026\s+· Pas encore publiée/);
    assert.equal(await unpublishedCard.getByRole('heading').innerText(), 'Page 69');
    assert.equal(await unpublishedCard.getByRole('link').count(), 0);
    assert.equal(await unpublishedCard.getByRole('button', { name: 'Copier le lien' }).count(), 0);
    assert.equal(await unpublishedCard.getByRole('button', { name: 'Versions' }).isEnabled(), true);
    assert.equal(await unpublishedCard.getByRole('button', { name: 'Supprimer' }).isEnabled(), true);
  });
