import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { TestContext } from 'node:test';
import { test } from 'node:test';
import pg from 'pg';
import { createPagesServer } from '../server/app.ts';
import { createCommentsPgDriver } from '../server/comments/driver.ts';
import { applyCommentsMigrations } from '../server/comments/migrate.ts';
import { buildInstallScript } from '../server/v1/migrations/runner.ts';
import { openPagesBrowser } from './fixtures/v0/browser.ts';
import { commentsClient } from './fixtures/v0/comments-client.ts';
import { startReaderStack } from './fixtures/v0/reader-stack.ts';
import { importEmptyPreprod } from './fixtures/v0/empty-import.ts';
import { startFakeIdp } from './fixtures/v0/oidc.ts';
import { startStorage } from './fixtures/v0/storage-http.ts';
import { client, publishAndRead, readPublishedPage, signIn, site } from './fixtures/v0/server-http.ts';
import { followLine, followListenText, followSessionName } from '../shell/svelte/src/comment-labels.ts';
import type { ReaderFollowState } from '../shell/svelte/src/reader-follow.ts';

const databaseUrl = process.env.DATABASE_URL;
const agentTag = '<script src="/_reader/agent.js"></script><script src="/_reader/selection.js"></script>';
const pageHtml = '<!doctype html><title>Comments UI</title>' +
  '<h1 data-anchor-id="heading">Published page</h1><p data-anchor-id="intro">Intro paragraph</p>';
const commentedHtml = pageHtml.replace('<!doctype html>', '<!doctype html>' + agentTag);

test('reader creates, displays, closes and reopens a thread on a published page block, with no 5xx',
  { skip: !databaseUrl && 'Run test-pages-db', timeout: 240_000 }, async (t) => {
    const { Pool } = createRequire(new URL('../package.json', import.meta.url).href)('pg') as typeof pg;
    const admin = new Pool({ connectionString: databaseUrl });
    try {
      await admin.query('DROP DATABASE IF EXISTS pages_comments_ui');
      await admin.query('CREATE DATABASE pages_comments_ui');
    } finally {
      await admin.end();
    }
    const dbUrl = new URL('/pages_comments_ui', databaseUrl).href;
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
      S3_WRITER_ACCESS_KEY: 'writer', S3_READER_ACCESS_KEY: 'reader', S3_WRITER_SECRET_KEY: 'writer-signing-test-value',
      S3_READER_SECRET_KEY: 'reader-signing-test-value',
      PAGES_V1_S3_ENDPOINT: storage.endpoint, PAGES_V1_S3_REGION: 'test', PAGES_V1_S3_BUCKET: 'pages',
      PAGES_V1_S3_WRITER_ACCESS_KEY: 'writer', PAGES_V1_S3_WRITER_SECRET_KEY: 'writer-secret',
      PAGES_V1_S3_READER_ACCESS_KEY: 'reader', PAGES_V1_S3_READER_SECRET_KEY: 'reader-secret',
      SESSION_ENCRYPTION_KEY: '01'.repeat(32), READER_TICKET_HMAC_KEY: '02'.repeat(32),
      ADMIN_EMAILS: 'admin@example.test', PAGES_ARTIFACTS: 'on', PAGES_COMMENTS: 'on',
      DATABASE_URL: dbUrl, ...importEnv, COMMENTS_CURSOR_KEY: '03'.repeat(32),
    } });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
      server.closeAllConnections();
    }));
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const call = client(address.port);
    const sign = (sub: string) => signIn(call, (u) => idp.authorize(u, { claims: { sub, name: sub, email: `${sub}@example.test` } }));
    const owner = await sign('owner');
    const commenter = await sign('commenter');
    const viewer = await sign('viewer');

    // Publish a page with one anchorable block; the raw host injects the reader agent.
    const { artifactId, post } = await publishAndRead(call, owner, pageHtml, commentedHtml);
    assert.equal((await post('/api/artifacts_set_access', { pageId: artifactId, email: 'commenter@example.test', role: 'commenter' })).status, 204);
    assert.equal((await post('/api/artifacts_set_access', { pageId: artifactId, email: 'viewer@example.test', role: 'viewer' })).status, 204);
    // The commenter is a consenting reader of the published page.
    await readPublishedPage(call, commenter, artifactId, { grantConsent: true, expectedHtml: commentedHtml });
    await readPublishedPage(call, viewer, artifactId, { grantConsent: true, expectedHtml: commentedHtml });

    // CPf3 witness, before any human submit: no comment row exists.
    const payloadsOf = async (kind: string) =>
      Number((await db.query(`SELECT count(*)::int AS n FROM cluster_mesh.payloads WHERE convert_from(bytes, 'UTF8') LIKE $1`,
        [`%"kind":"${kind}"%`])).rows[0].n);
    assert.equal(await payloadsOf('comment-revision'), 0);
    assert.equal(await payloadsOf('annotation-revision'), 0);

    const page = await openPagesBrowser(t, address.port, commenter);
    const commentPosts: { path: string; status: number }[] = [];
    const serverErrors: { url: string; status: number }[] = [];
    page.context().on('response', (response) => {
      const url = new URL(response.url());
      if (url.pathname.startsWith('/api/comments/') && response.request().method() === 'POST') {
        commentPosts.push({ path: url.pathname, status: response.status() });
      }
      if (response.status() >= 500) serverErrors.push({ url: response.url(), status: response.status() });
    });
    const frame = page.frameLocator('iframe.published-page');
    const heading = frame.getByRole('heading', { name: 'Published page' });
    // R2-N2: the full pin set (not .first()) so the count below can fail.
    const pins = page.locator('button.st-review-pin');
    const pin = pins.first();

    await page.goto(`${site}/p/${artifactId}`);
    await heading.waitFor({ timeout: 30_000 });
    await page.getByRole('button', { name: /Comments/ }).click();
    const addComment = page.getByRole('button', { name: 'Block', exact:true, pressed:true });
    await addComment.waitFor({ timeout: 30_000 });

    // Create a thread on the heading block from the composer (human submit).
    assert.equal(await page.getByRole('menuitem').count(), 0);
    await heading.click();
    const composer = page.getByRole('dialog', { name: 'New comment' });
    await composer.getByRole('textbox').waitFor({ timeout: 15_000 });
    await composer.getByRole('textbox').fill('Great heading');
    await composer.getByRole('button', { name: 'Post', exact: true }).click();
    await pin.waitFor({ timeout: 30_000 });
    // R2-N2: exactly one pin, and it sits on the heading block — the pin
    // accessible name carries the anchor excerpt (`on 'Heading · Published page'`), while
    // nothing is pinned on the intro block.
    assert.equal(await pins.count(), 1);
    assert.equal(await page.getByRole('button', { name: /on 'Heading · Published page'/ }).count(), 1);
    assert.equal(await page.getByRole('button', { name: /Intro paragraph/ }).count(), 0);

    // Display after a full reload: the thread is listed from the mount and pinned on its block.
    await page.reload();
    await heading.waitFor({ timeout: 30_000 });
    await pin.waitFor({ timeout: 30_000 });
    assert.equal(await pins.count(), 1);
    assert.equal(await page.getByRole('button', { name: /on 'Heading · Published page'/ }).count(), 1);

    // Open the thread panel on the pin, then close (archive) it.
    // The buttons flip optimistically, so wait on the actual lifecycle POST answers.
    const lifecycleAnswer = (action: string) => page.waitForResponse((response) => {
      const url = new URL(response.url());
      return response.request().method() === 'POST' && url.pathname.endsWith('/lifecycle') &&
        (response.request().postDataJSON() as { action?: string } | null)?.action === action;
    });
    await pin.click();
    await page.getByText('Great heading').waitFor({ timeout: 15_000 });
    let answer = lifecycleAnswer('archive');
    await page.getByRole('button', { name: 'Resolve', exact: true }).first().click();
    assert.equal((await answer).status(), 200);
    await page.getByRole('button', { name: 'Reopen', exact: true }).first().waitFor({ timeout: 15_000 });

    // B1: after a full reload the closed thread still reads closed, and reopen
    // works against the server-reconstructed head (no stale expected: creation).
    await page.reload();
    await heading.waitFor({ timeout: 30_000 });
    await pin.waitFor({ timeout: 30_000 });
    await pin.click();
    await page.getByText('Great heading').waitFor({ timeout: 15_000 });
    await page.getByRole('button', { name: 'Reopen', exact: true }).first().waitFor({ timeout: 15_000 });
    answer = lifecycleAnswer('restore');
    await page.getByRole('button', { name: 'Reopen', exact: true }).first().click();
    assert.equal((await answer).status(), 200);
    await page.getByRole('button', { name: 'Resolve', exact: true }).first().waitFor({ timeout: 15_000 });

    // Polish (b): after the reload above the anchored thread is attached, so
    // the layer never announces it as unattached.
    assert.ok(!/orphan/i.test((await page.locator('.st-review-layer__sr-live').textContent()) ?? ''),
      'anchored thread announced as orphan after reload');

    // Polish (c): resolve again and reload with the panel closed: the header
    // button still reaches the closed thread and reopens it at desktop width.
    // This context runs the shell in English (openPagesBrowser defaults to
    // locale 'en'), so the header reads "Comments", not « Commentaires ».
    answer = lifecycleAnswer('archive');
    await page.getByRole('button', { name: 'Resolve', exact: true }).first().click();
    assert.equal((await answer).status(), 200);
    await page.getByRole('button', { name: 'Reopen', exact: true }).first().waitFor({ timeout: 15_000 });
    await page.reload();
    await heading.waitFor({ timeout: 30_000 });
    await pin.waitFor({ timeout: 30_000 });
    assert.ok(!/orphan/i.test((await page.locator('.st-review-layer__sr-live').textContent()) ?? ''),
      'resolved thread announced as orphan after reload');
    await page.getByRole('button', { name: /Comments/ }).click();
    await page.getByRole('tab', { name: 'Resolved (1)' }).click();
    await page.getByText('Great heading').waitFor({ timeout: 15_000 });
    await page.locator('button.summary').first().click();
    answer = lifecycleAnswer('restore');
    await page.getByRole('button', { name: 'Reopen', exact: true }).first().click();
    assert.equal((await answer).status(), 200);
    await page.getByRole('button', { name: 'Resolve', exact: true }).first().waitFor({ timeout: 15_000 });

    // Reply leg: the reply composer posts against the listing heads and the
    // reply renders from the mount.
    const replyBox = page.getByLabel('Reply to thread');
    await replyBox.fill('Second thought');
    await page.getByRole('button', { name: 'Reply', exact: true }).click();
    await page.getByText('Second thought').waitFor({ timeout: 15_000 });

    // R2-N3: desktop posture at an explicit 1440 px viewport — the panel is a
    // non-modal aside that opens from the pin and closes through its close
    // control, then reopens from the same pin.
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.reload();
    await heading.waitFor({ timeout: 30_000 });
    await pin.waitFor({ timeout: 30_000 });
    await pin.click();
    await page.getByText('Second thought').waitFor({ timeout: 15_000 });
    await page.getByRole('button', { name: 'Close comments panel' }).click();
    assert.equal(await page.getByText('Second thought').count(), 0);
    await pin.click();
    await page.getByText('Second thought').waitFor({ timeout: 15_000 });
    // Polish (d): the header button opens the same panel without a pin.
    await page.getByRole('button', { name: 'Close comments panel' }).click();
    assert.equal(await page.getByText('Second thought').count(), 0);
    await page.getByRole('button', { name: /Comments/ }).click();
    await page.getByRole('tab', { name: 'Open (1)' }).waitFor();
    await page.getByText('1 reply').click();
    await page.getByText('Second thought').waitFor({ timeout: 15_000 });
    await page.getByRole('button', { name: 'Close comments panel' }).click();
    assert.equal(await page.getByText('Second thought').count(), 0);

    // B2 at 360 px: after a reload the panel never auto-opens as a modal
    // sheet; the reader opens it from the pin instead.
    await page.setViewportSize({ width: 360, height: 800 });
    await page.reload();
    await heading.waitFor({ timeout: 30_000 });
    await pin.waitFor({ timeout: 30_000 });
    assert.equal(await page.getByText('Great heading').count(), 0);
    await pin.click();
    await page.getByText('Great heading').waitFor({ timeout: 15_000 });
    await page.getByText('Second thought').waitFor({ timeout: 15_000 });

    // R2-N3: the <48rem bottom sheet dismisses through its close
    // control and reopens from the same pin.
    await page.getByRole('button', { name: 'Close comments panel', exact: true }).click();
    assert.equal(await page.getByText('Second thought').count(), 0);
    await pin.click();
    await page.getByText('Second thought').waitFor({ timeout: 15_000 });

    // Failure leg: an oversized reply never posts; the message names the real
    // 8 Kio limit and the draft is preserved.
    const postsBeforeOversize = commentPosts.length;
    await replyBox.fill('x'.repeat(9000));
    await page.getByRole('button', { name: 'Reply', exact: true }).click();
    await page.getByText('The comment exceeds the 8 KiB limit.').waitFor({ timeout: 15_000 });
    assert.equal(await replyBox.inputValue(), 'x'.repeat(9000));
    assert.equal(commentPosts.length, postsBeforeOversize);
    // R2-N1: the write failure surfaces inline only — no top Alert duplicates
    // it above the sheet.
    assert.equal(await page.locator('.reader-error').count(), 0);

    // M1: a read-only viewer sees the threads but gets no composer and no
    // Resolve/Reopen/Reply actions.
    const viewerPage = await openPagesBrowser(t, address.port, viewer);
    // R2-N3: the 5xx watch covers the viewer context too, not just the first.
    const viewerErrors: { url: string; status: number }[] = [];
    viewerPage.context().on('response', (response) => {
      if (response.status() >= 500) viewerErrors.push({ url: response.url(), status: response.status() });
    });
    const viewerHeading = viewerPage.frameLocator('iframe.published-page').getByRole('heading', { name: 'Published page' });
    const viewerPin = viewerPage.locator('button.st-review-pin').first();
    await viewerPage.goto(`${site}/p/${artifactId}`);
    await viewerHeading.waitFor({ timeout: 30_000 });
    await viewerPin.waitFor({ timeout: 30_000 });
    assert.equal(await viewerPage.getByRole('button', { name: 'Add comment' }).count(), 0);
    await viewerPage.getByRole('button', { name: /Comments/ }).click();
    await viewerPage.getByRole('tab', { name: 'Open (1)' }).waitFor();
    assert.equal(await viewerPage.locator('.review-tools').count(),0);
    assert.equal(await viewerPage.getByRole('menuitem', { name: 'Add comment' }).count(), 0);
    await viewerPage.keyboard.press('Escape');
    await viewerPin.click();
    await viewerPage.getByText('Great heading').waitFor({ timeout: 15_000 });
    await viewerPage.getByText('Second thought').waitFor({ timeout: 15_000 });
    assert.equal(await viewerPage.getByRole('button', { name: 'Resolve', exact: true }).count(), 0);
    assert.equal(await viewerPage.getByRole('button', { name: 'Reopen', exact: true }).count(), 0);
    assert.equal(await viewerPage.getByLabel('Reply to thread').count(), 0);

    // The author and all composer controls follow the reader locale.
    const frPage = await openPagesBrowser(t, address.port, commenter, undefined, 'fr');
    // R3-N3: the 5xx watch covers the French-locale context too.
    const frErrors: { url: string; status: number }[] = [];
    frPage.context().on('response', (response) => {
      if (response.status() >= 500) frErrors.push({ url: response.url(), status: response.status() });
    });
    const frHeading = frPage.frameLocator('iframe.published-page').getByRole('heading', { name: 'Published page' });
    await frPage.goto(`${site}/p/${artifactId}`);
    await frHeading.waitFor({ timeout: 30_000 });
    await frPage.getByRole('button', { name: /Commentaires/ }).click();
    await frPage.getByRole('button', { name: 'Bloc', pressed:true, exact:true }).waitFor();
    await frHeading.click();
    const frComposer = frPage.getByRole('dialog', { name: 'Nouveau commentaire' });
    await frComposer.getByPlaceholder(/Rédigez le commentaire/).waitFor({ timeout: 15_000 });
    assert.equal(await frComposer.getByText('Vous', { exact: true }).count(), 1);
    assert.equal(await frComposer.getByRole('button', { name: 'Publier', exact: true }).count(), 1);
    await frComposer.getByRole('button', { name: 'Annuler', exact: true }).click();
    // Nothing English is left in the comments: list, thread, reply, close, badge and accessible names.
    const english = /\b(Comments?|Threads?|Resolved?|Reopen|Reply|Open|Mine|Edit|Delete|Cancel|Close|unread|Add|on behalf|submit)\b/;
    const review = frPage.locator('.reader-review');
    const words = () => review.evaluate((root) => [...root.querySelectorAll('*')].flatMap((node) => [
      ...['aria-label', 'placeholder', 'title'].map((name) => node.getAttribute(name) ?? ''),
      ...[...node.childNodes].filter(({ nodeType }) => nodeType === 3).map(({ textContent }) => textContent ?? ''),
    ]).map((text) => text.trim()).filter(Boolean));
    const noEnglish = async () => assert.deepEqual((await words()).filter((text) => english.test(text)), []);
    await frPage.getByRole('heading', { name: 'Commentaires' }).waitFor();
    for (const name of [/^Ouverts/, /^Résolus/]) assert.equal(await review.getByRole('tab', { name }).count(), 1, String(name));
    await noEnglish();
    await frPage.locator('button.summary').first().click();
    await review.getByRole('button', { name: 'Résoudre', exact: true }).waitFor();
    for (const name of ['Répondre', 'Tous les fils', 'Fermer le panneau de commentaires']) assert.equal(await review.getByRole('button', { name, exact: true }).count(), 1, name);

    await noEnglish();

    // Framecheck evidence: create (3 posts), close and reopen (2 lifecycle
    // posts), the polish re-resolve and reopen (2 more lifecycle posts), one
    // reply (1 post), all 200, no 5xx on any of the three contexts (main,
    // viewer, French locale).
    assert.deepEqual(serverErrors, []);
    assert.deepEqual(viewerErrors, []);
    assert.deepEqual(frErrors, []);
    const tails = commentPosts.map(({ path }) => path.slice(`/api/comments/${artifactId}`.length)).sort();
    assert.deepEqual(tails, ['/', '/', '/annotations', '/threads', `/threads/${commentThreadOf(commentPosts)}/lifecycle`,
      `/threads/${commentThreadOf(commentPosts)}/lifecycle`, `/threads/${commentThreadOf(commentPosts)}/lifecycle`,
      `/threads/${commentThreadOf(commentPosts)}/lifecycle`].sort());
    assert.ok(commentPosts.length === 8 && commentPosts.every(({ status }) => status === 200),
      JSON.stringify(commentPosts));
    // CPf3 witness, after two human submits: two comments, one pin, one thread, four lifecycle events.
    assert.equal(await payloadsOf('comment-revision'), 2);
    assert.equal(await payloadsOf('annotation-revision'), 1);
    assert.equal(await payloadsOf('thread-structure-revision'), 1);
    const token = await idp.accessToken({ sub: 'owner', aud: site + '/api/v1/mcp/apps/pages',
      scope: 'pages:artifacts:read pages:artifacts:write', client_id: 'pages-mcp' });
    const agent = await call('/api/v1/mcp/apps/pages', { method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
        name: 'artifacts_comments_reply', arguments: { artifactId, threadId: commentThreadOf(commentPosts),
          body: 'The heading can stay.', idempotencyKey: 'origin-label-reply' },
      } }),
    });
    assert.equal(JSON.parse(agent.body).result.isError, false, agent.body);
    await viewerPage.reload();
    await viewerPin.click();
    const human = viewerPage.locator('.message').filter({ hasText: 'Great heading' });
    const ai = viewerPage.locator('.message').filter({ hasText: 'The heading can stay.' });
    await ai.getByText('Written by an AI, not approved yet', { exact: true }).waitFor();
    assert.equal(await human.locator('.origin').count(), 0);
    assert.equal(await payloadsOf('lifecycle-event'), 4);

    function commentThreadOf(posts: { path: string }[]): string {
      const lifecycle = posts.map(({ path }) => /^\/api\/comments\/[^/]+\/threads\/([^/]+)\/lifecycle$/.exec(path)?.[1]);
      const found = lifecycle.find((id) => id !== undefined);
      assert.ok(found, JSON.stringify(posts));
      return found;
    }
  });

test('reader composer on a block without data-anchor-id shows a human label, not a CSS selector',
  { skip: !databaseUrl && 'Run test-pages-db', timeout: 240_000 }, async (t) => {
    const { Pool } = createRequire(new URL('../package.json', import.meta.url).href)('pg') as typeof pg;
    const admin = new Pool({ connectionString: databaseUrl });
    try {
      await admin.query('DROP DATABASE IF EXISTS pages_comments_ui_polish');
      await admin.query('CREATE DATABASE pages_comments_ui_polish');
    } finally {
      await admin.end();
    }
    const dbUrl = new URL('/pages_comments_ui_polish', databaseUrl).href;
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
      S3_WRITER_ACCESS_KEY: 'writer', S3_READER_ACCESS_KEY: 'reader', S3_WRITER_SECRET_KEY: 'writer-signing-test-value',
      S3_READER_SECRET_KEY: 'reader-signing-test-value',
      PAGES_V1_S3_ENDPOINT: storage.endpoint, PAGES_V1_S3_REGION: 'test', PAGES_V1_S3_BUCKET: 'pages',
      PAGES_V1_S3_WRITER_ACCESS_KEY: 'writer', PAGES_V1_S3_WRITER_SECRET_KEY: 'writer-secret',
      PAGES_V1_S3_READER_ACCESS_KEY: 'reader', PAGES_V1_S3_READER_SECRET_KEY: 'reader-secret',
      SESSION_ENCRYPTION_KEY: '01'.repeat(32), READER_TICKET_HMAC_KEY: '02'.repeat(32),
      ADMIN_EMAILS: 'admin@example.test', PAGES_ARTIFACTS: 'on', PAGES_COMMENTS: 'on',
      DATABASE_URL: dbUrl, ...importEnv, COMMENTS_CURSOR_KEY: '03'.repeat(32),
    } });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
      server.closeAllConnections();
    }));
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const call = client(address.port);
    const sign = (sub: string) => signIn(call, (u) => idp.authorize(u, { claims: { sub, name: sub, email: `${sub}@example.test` } }));
    const owner = await sign('owner');
    const commenter = await sign('commenter');

    // The paragraph carries no data-anchor-id, so its anchor is a raw CSS
    // path (`p:nth-of-type(1)`): the composer must still read human.
    const plainHtml = '<!doctype html><title>Anchor label</title>' +
      '<h1 data-anchor-id="heading">Published page</h1><p>Plain block</p>';
    const commentedHtml = plainHtml.replace('<!doctype html>', '<!doctype html>' + agentTag);
    const { artifactId, post } = await publishAndRead(call, owner, plainHtml, commentedHtml);
    assert.equal((await post('/api/artifacts_set_access', { pageId: artifactId, email: 'commenter@example.test', role: 'commenter' })).status, 204);
    await readPublishedPage(call, commenter, artifactId, { grantConsent: true, expectedHtml: commentedHtml });

    const page = await openPagesBrowser(t, address.port, commenter);
    const frame = page.frameLocator('iframe.published-page');
    await page.goto(`${site}/p/${artifactId}`);
    await frame.getByRole('heading', { name: 'Published page' }).waitFor({ timeout: 30_000 });
    await page.getByRole('button', { name: /Comments/ }).click();
    await page.getByRole('button', { name: 'Block', pressed:true, exact:true }).waitFor();
    await frame.getByText('Plain block').click();
    const composer = page.getByRole('dialog', { name: 'New comment' });
    await composer.getByRole('textbox').waitFor({ timeout: 15_000 });
    await composer.getByText('Paragraph · Plain block', { exact: true }).waitFor({ timeout: 15_000 });
    assert.equal(await composer.getByText(/nth-of-type/).count(), 0);
  });

const at = (day: number, hour: number, minute: number) => new Date(2026, 11, day, hour, minute).getTime();
const followNow = at(29, 12, 0);
const followOf = (state: ReaderFollowState['state'], extra: Partial<ReaderFollowState> = {}): ReaderFollowState => ({
  state, session: 'claude:desk:0123456789ab', lastSeen: at(29, 9, 12), waiting: 'unknown',
  receivedAt: null, refreshedAt: null, ...extra,
});

test('the follow line names each listener state in both languages', () => {
  const onLine = followOf('on', { waiting: 2, receivedAt: at(29, 9, 24) });
  assert.equal(followLine(onLine, 'fr', followNow)?.text,
    'desk écoute cette page · 2 commentaires sans réponse · reçu à 09:24');
  assert.equal(followLine(onLine, 'en', followNow)?.text,
    'desk is listening to this page · 2 unanswered comments · received at 9:24 AM');
  assert.equal(followLine(onLine, 'en', followNow)?.title, 'claude:desk:0123456789ab');
  assert.deepEqual(followLine(onLine, 'fr', followNow)?.actions.map(action => action.kind), ['stop']);
  assert.equal(followLine(followOf('quiet'), 'fr', followNow)?.text, 'desk n’écoute plus depuis 09:12');
  assert.equal(followLine(followOf('quiet'), 'en', followNow)?.text, 'desk stopped listening at 9:12 AM');
  assert.match(followLine(followOf('quiet', { lastSeen: at(28, 9, 12) }), 'fr', followNow)?.text ?? '', /depuis le 28 .* à 09:12/);
  assert.match(followLine(followOf('quiet', { lastSeen: at(28, 9, 12) }), 'en', followNow)?.text ?? '', /stopped listening on \w+ 28 at 9:12 AM/);
  assert.equal(followLine(followOf('quiet', { lastSeen: null }), 'fr', followNow)?.text,
    'desk : aucun contact depuis le redémarrage');
  assert.equal(followLine(followOf('quiet', { session: null, lastSeen: null }), 'en', followNow)?.text,
    'No contact since the site restarted');
  assert.deepEqual(followLine(followOf('quiet'), 'fr', followNow)?.actions.map(action => action.kind), ['listen', 'stop']);
  assert.equal(followLine(followOf('nobody', { session: null, lastSeen: null }), 'fr', followNow)?.text,
    'Aucune session n’écoute cette page');
  assert.equal(followLine(followOf('nobody', { session: null, lastSeen: null }), 'en', followNow)?.text,
    'No session is listening to this page');
  assert.equal(followLine(followOf('nobody', { session: null, lastSeen: null }), 'fr', followNow)?.actions[0].label,
    'Dire à une session');
});

test('the follow line stops and resumes sending, with its help text', () => {
  const stopped = followOf('stopped', { waiting: 1 });
  assert.equal(followLine(stopped, 'fr', followNow)?.text, 'Envoi arrêté · 1 commentaire sans réponse');
  assert.equal(followLine(stopped, 'en', followNow)?.text, 'Sending stopped · 1 unanswered comment');
  assert.deepEqual(followLine(stopped, 'fr', followNow)?.actions, [{ kind: 'resume', label: 'Reprendre l’envoi',
    title: 'Les commentaires en attente seront envoyés.' }]);
  assert.deepEqual(followLine(stopped, 'en', followNow)?.actions, [{ kind: 'resume', label: 'Resume sending',
    title: 'Comments that are waiting will be sent.' }]);
  assert.equal(followLine(followOf('on'), 'fr', followNow)?.actions[0].label, 'Arrêter l’envoi');
  assert.equal(followLine(followOf('on'), 'en', followNow)?.actions[0].label, 'Stop sending');
});

test('the follow line leaves the number out when it is not known, and shows nothing to another reader', () => {
  assert.equal(followLine(followOf('on', { waiting: 'unknown' }), 'fr', followNow)?.text, 'desk écoute cette page');
  assert.equal(followLine(followOf('on', { waiting: 0 }), 'en', followNow)?.text, 'desk is listening to this page');
  assert.equal(followLine(followOf('on', { waiting: 'partial' }), 'fr', followNow)?.text,
    'desk écoute cette page · des commentaires sans réponse');
  assert.equal(followLine(followOf('on', { waiting: 'partial' }), 'en', followNow)?.text,
    'desk is listening to this page · some comments are still unanswered');
  assert.equal(followLine(null, 'fr', followNow), null, 'no follow for another reader, no line');
  assert.equal(followLine(null, 'en', followNow), null);
  assert.equal(followSessionName('claude:desk:0123456789ab'), 'desk');
  assert.equal(followSessionName('desk'), 'desk');
  assert.equal(followListenText('fr', 'https://example.test/p/1'), 'Dites à votre session : « Écoute cette page » https://example.test/p/1');
  assert.equal(followListenText('en', 'https://example.test/p/1'), 'Tell your session: “Listen to this page” https://example.test/p/1');
});

test('the open page asks the context again when its panel opens after loading', { skip: !databaseUrl && 'Run test-pages-db', timeout: 240_000 }, async (t) => {
  const { call, sign, port } = await startReaderStack(t, 'pages_follow_panel');
  const owner = await sign('owner', 'Ada Owner');
  const html = '<!doctype html><title>Follow panel</title><h1 data-anchor-id="heading">Published page</h1>';
  const expectedHtml = html.replace('<!doctype html>', '<!doctype html>' + agentTag);
  const { artifactId } = await publishAndRead(call, owner, html, expectedHtml);
  await (await commentsClient(call, owner, artifactId)).create('a question');
  const page = await openPagesBrowser(t, port, owner);
  await page.addInitScript(() => {
    const counted = window as unknown as { __contexts?: number };
    counted.__contexts = 0;
    const original = window.fetch.bind(window);
    window.fetch = async (...args: Parameters<typeof fetch>) => {
      if (String(args[0]).includes('/context')) counted.__contexts = (counted.__contexts ?? 0) + 1;
      return original(...args);
    };
  });
  await page.goto(`${site}/p/${artifactId}`);
  const frame = page.frameLocator('iframe.published-page');
  await frame.getByRole('heading', { name: 'Published page' }).waitFor({ timeout: 30_000 });
  await page.getByRole('button', { name: /Comments/ }).click();
  await page.getByText('No session is listening to this page').waitFor({ timeout: 30_000 });
  await page.waitForFunction(() => (window as unknown as { __contexts?: number }).__contexts !== undefined
    && (window as unknown as { __contexts?: number }).__contexts! >= 2, undefined, { timeout: 30_000 });
});
