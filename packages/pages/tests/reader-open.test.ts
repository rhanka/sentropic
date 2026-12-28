import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { crc32 } from 'node:zlib';
import type { Page } from 'playwright-core';
import { openPagesBrowser } from './fixtures/v0/browser.ts';
import { startReaderStack, watchReader } from './fixtures/v0/reader-stack.ts';
import { readPublishedPage, sameOrigin, site } from './fixtures/v0/server-http.ts';

const databaseUrl = process.env.DATABASE_URL;
const pageHtml = '<!doctype html><title>Open</title><h1>Published page</h1>';

// Consent screen copy before this change: none of it may show on open any more.
const consentCopy = /Ouvrir la page publiée|Autoriser la lecture|Open the published page|Allow reader/;

function grantsOf(page: Page) {
  const grants: number[] = [];
  page.on('response', (response) => {
    if (new URL(response.url()).pathname === '/reader-consents/grant') grants.push(response.status());
  });
  return grants;
}

test('opening a page displays it with no consent click, and access control is unchanged',
  { skip: !databaseUrl && 'Run test-pages-db', timeout: 240_000 }, async (t) => {
    const { call, port, sign } = await startReaderStack(t, 'pages_reader_open');
    const owner = await sign('owner');
    const viewer = await sign('viewer');
    const stranger = await sign('stranger');
    const published = await call('/upload/publish?title=Open', {
      method: 'POST', headers: { ...sameOrigin(site), Cookie: owner, 'Content-Type': 'text/html' }, body: pageHtml,
    });
    assert.equal(published.status, 201, published.body);
    const { artifactId } = JSON.parse(published.body);
    const share = await call('/api/artifacts_set_access', {
      method: 'POST', headers: { ...sameOrigin(site), Cookie: owner, 'Content-Type': 'application/json' },
      body: JSON.stringify({ pageId: artifactId, email: 'viewer@example.test', role: 'viewer' }),
    });
    assert.equal(share.status, 204, share.body);
    const gateFor = async (session: string) => {
      const gate = await call(`/reader-gate?pageId=${artifactId}`, { headers: { Cookie: session } });
      return { status: gate.status, consentRequired: gate.status === 200 ? JSON.parse(gate.body).consentRequired : undefined };
    };
    // Nobody has consented yet, not even the owner.
    assert.deepEqual(await gateFor(owner), { status: 200, consentRequired: true });
    assert.deepEqual(await gateFor(viewer), { status: 200, consentRequired: true });
    assert.deepEqual(await gateFor(stranger), { status: 404, consentRequired: undefined });

    for (const [name, session] of [['owner', owner], ['viewer', viewer]]) {
      const page = await openPagesBrowser(t, port, session, { width: 390, height: 800 }, 'fr');
      const log = watchReader(page);
      const grants = grantsOf(page);
      await page.goto(`${site}/p/${artifactId}`);
      await page.frameLocator('iframe.published-page').getByRole('heading', { name: 'Published page' })
        .waitFor({ timeout: 30_000 }).catch((cause) => { throw new Error(`${name}: ${cause}\n${log.join('\n')}`); });
      assert.equal(await page.getByText(consentCopy).count(), 0, name);
      assert.equal(await page.getByRole('button').filter({ hasText: consentCopy }).count(), 0, name);
      assert.deepEqual(grants, [204], name);
      // The consent the open recorded is the server's own, as with the former button.
      assert.deepEqual(await gateFor(session), { status: 200, consentRequired: false }, name);
    }

    // A signed-in reader without access gets no page, and no consent is written.
    const page = await openPagesBrowser(t, port, stranger, { width: 390, height: 800 }, 'fr');
    const grants = grantsOf(page);
    // The site refuses the reader page itself: the shell never even loads.
    assert.equal((await page.goto(`${site}/p/${artifactId}`))?.status(), 404);
    assert.equal(await page.locator('iframe').count(), 0);
    assert.deepEqual(grants, []);
    // Even a forged grant for the stranger is refused by the server.
    const forged = await call('/reader-consents/grant', {
      method: 'POST', headers: { ...sameOrigin(site), Cookie: stranger, 'Content-Type': 'application/json' },
      body: JSON.stringify({ pageId: artifactId, releaseId: artifactId }),
    });
    assert.notEqual(forged.status, 204);
    assert.deepEqual(await gateFor(stranger), { status: 404, consentRequired: undefined });
  });

test('auto-consent skips read-only accounts and caps retries at two per page open',
  { skip: !databaseUrl && 'Run test-pages-db', timeout: 240_000 }, async (t) => {
    const { call, port, sign } = await startReaderStack(t, 'pages_reader_open_cap');
    const owner = await sign('owner');
    const published = await call('/upload/publish?title=Cap', {
      method: 'POST', headers: { ...sameOrigin(site), Cookie: owner, 'Content-Type': 'text/html' }, body: pageHtml,
    });
    assert.equal(published.status, 201, published.body);
    const { artifactId } = JSON.parse(published.body);

    // 1. Read-only account sends zero consent grants and shows the read-only consent notice.
    {
      const page = await openPagesBrowser(t, port, owner, { width: 390, height: 800 }, 'fr');
      const grants = grantsOf(page);
      await page.route('**/auth/me', (route) =>
        route.fulfill({ json: { displayName: 'owner', email: 'owner@example.test', approved: true, artifacts: true, readOnly: true } }));
      await page.goto(`${site}/p/${artifactId}`);
      await page.getByText('La lecture de cette version nécessite un accord déjà enregistré.').waitFor({ timeout: 30_000 });
      assert.equal(await page.locator('iframe.published-page').count(), 0);
      assert.equal(await page.getByRole('button', { name: 'Autoriser la lecture' }).count(), 0);
      assert.deepEqual(grants, []);
    }

    // 2. Two transient 500 failures stop automatic grants and show the button.
    {
      const page = await openPagesBrowser(t, port, owner, { width: 390, height: 800 }, 'fr');
      const grants = grantsOf(page);
      await page.route('**/reader-consents/grant', (route) => route.fulfill({ status: 500, json: { code: 'internal_error' } }));
      await page.goto(`${site}/p/${artifactId}`);
      await page.getByRole('button', { name: 'Autoriser la lecture' }).waitFor({ timeout: 30_000 });
      assert.equal(await page.locator('iframe.published-page').count(), 0);
      assert.deepEqual(grants, [500, 500]);
    }

    // 3. release_mismatch returning a new releaseId each time is still capped at two per page open.
    {
      const baseGateResponse = await call(`/reader-gate?pageId=${artifactId}`, { headers: { Cookie: owner } });
      assert.equal(baseGateResponse.status, 200, baseGateResponse.body);
      const baseGate = JSON.parse(baseGateResponse.body);
      const page = await openPagesBrowser(t, port, owner, { width: 390, height: 800 }, 'fr');
      const grants = grantsOf(page);
      const grantedReleases: string[] = [];
      let releaseSeq = 0;
      await page.route('**/reader-gate?*', (route) => {
        releaseSeq += 1;
        const releaseId = `00000000-0000-4000-8000-${String(releaseSeq).padStart(12, '0')}`;
        return route.fulfill({ json: { ...baseGate, consentRequired: true, releaseId } });
      });
      await page.route('**/reader-consents/grant', (route) => {
        grantedReleases.push((route.request().postDataJSON() as { releaseId: string }).releaseId);
        return route.fulfill({ status: 403, json: { code: 'release_mismatch' } });
      });
      await page.goto(`${site}/p/${artifactId}`);
      await page.getByRole('button', { name: 'Autoriser la lecture' }).waitFor({ timeout: 30_000 });
      assert.equal(await page.locator('iframe.published-page').count(), 0);
      assert.deepEqual(grants, [403, 403]);
      assert.deepEqual(grantedReleases, [
        '00000000-0000-4000-8000-000000000001',
        '00000000-0000-4000-8000-000000000002',
      ]);
      assert.equal(releaseSeq, 3);
    }
  });

/** An uncompressed ZIP archive. */
function archive(files: { path: string; bytes: Buffer }[]) {
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const { path, bytes } of files) {
    const name = Buffer.from(path);
    const common = Buffer.alloc(26);
    common.writeUInt16LE(20, 0);
    common.writeUInt16LE(0x21, 8);
    common.writeUInt32LE(crc32(bytes), 10);
    common.writeUInt32LE(bytes.length, 14);
    common.writeUInt32LE(bytes.length, 18);
    common.writeUInt16LE(name.length, 22);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(offset, 10);
    central.push(Buffer.from('504b01021400', 'hex'), common, tail, name);
    local.push(Buffer.from('504b0304', 'hex'), common, name, bytes);
    offset += 4 + common.length + name.length + bytes.length;
  }
  const end = Buffer.alloc(22);
  end.write('504b0506', 'hex');
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(Buffer.concat(central).length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, ...central, end]);
}

test('a page of 120 files opened by two readers at once gets every file through PostgreSQL and S3',
  { skip: !databaseUrl && 'Run test-pages-db', timeout: 240_000 }, async (t) => {
    const { call, db, sign } = await startReaderStack(t, 'pages_reader_many');
    const owner = await sign('owner');
    const viewer = await sign('viewer');
    const files = [{ path: 'index.html', bytes: Buffer.from(pageHtml) }, ...Array.from({ length: 119 }, (_, i) =>
      ({ path: `${i}.json`, bytes: Buffer.from(`[${i}]`) }))];
    const published = await call('/upload/publish?title=Many', {
      method: 'POST', headers: { ...sameOrigin(site), Cookie: owner, 'Content-Type': 'application/zip' }, body: archive(files),
    });
    assert.equal(published.status, 201, published.body);
    const { artifactId } = JSON.parse(published.body);
    const share = await call('/api/artifacts_set_access', {
      method: 'POST', headers: { ...sameOrigin(site), Cookie: owner, 'Content-Type': 'application/json' },
      body: JSON.stringify({ pageId: artifactId, email: 'viewer@example.test', role: 'viewer' }),
    });
    assert.equal(share.status, 204, share.body);
    const expectedHtml = pageHtml.replace('<title>', '<script defer src="/_reader/agent.js"></script><script defer src="/_reader/selection.js"></script><title>');
    const readers = [];
    for (const session of [owner, viewer]) readers.push(await readPublishedPage(call, session, artifactId, { grantConsent: true, expectedHtml }));
    const statuses = await Promise.all(readers.flatMap(({ host, grant }) => files.map(async ({ path }) =>
      (await call('/' + path, { host, headers: { Cookie: grant, 'Sec-Fetch-Dest': 'empty' } })).status)));
    const counted = Object.fromEntries([...new Set(statuses)].map((status) => [status, statuses.filter((other) => other === status).length]));
    t.diagnostic(`240 files: ${JSON.stringify(counted)}`);
    assert.deepEqual(counted, { 200: 240 });

    // The count to run on a real database before the first deployment.
    const count = async () => (await db.query(readFileSync(new URL('../deploy/unservable-releases.sql', import.meta.url), 'utf8'))).rows;
    assert.deepEqual(await count(), [{ releases: 1, without_files: 0, without_valid_size: 0, without_date: 0, pinned: 0 }]);
    const file = { path: 'index.html', digest: '0'.repeat(64) };
    const day = '2026-01-01T00:00:00Z';
    for (const [manifest, createdAt, state] of [
      [{ files: [file, { ...file, size: 1 }] }, day, 'ready'],
      [{ files: [{ ...file, size: '1' }] }, day, 'ready'],
      [{ files: [{ ...file, size: -1 }] }, day, 'ready'],
      [{ files: [{ ...file, size: 1.5 }] }, day, 'ready'],
      [{ files: { 'index.html': file } }, day, 'ready'],
      [{}, day, 'ready'],
      [{ files: [{ ...file, size: 1 }] }, 'infinity', 'ready'],
      [{ publicationMode: 'pinned', files: [{ ...file, size: 1 }] }, day, 'ready'],
      // No reader can reach these two: they are not counted at all.
      [{ files: [file] }, day, 'retired'],
      [{ files: [file] }, day, 'purged'],
    ] as const) {
      await db.query(`INSERT INTO artifacts.releases (id, artifact_id, manifest_digest, manifest, created_at, state)
        VALUES ($1, $2, 'test', $3, $4, $5)`, [randomUUID(), artifactId, JSON.stringify(manifest), createdAt, state]);
    }
    assert.deepEqual(await count(), [{ releases: 9, without_files: 2, without_valid_size: 4, without_date: 1, pinned: 1 }]);
  });
