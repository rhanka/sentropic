import assert from 'node:assert/strict';
import { IncomingMessage } from 'node:http';
import { Socket } from 'node:net';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium, type Page } from 'playwright-core';
import { createZipReader } from '../server/adapters/zip.ts';
import { createSiteRouter } from '../server/router.ts';
import { createShell } from '../shell/svelte/host.ts';
import { browserOptions } from './fixtures/static-page/browser.ts';
import { rawBase, site } from './fixtures/v0/server-http.ts';

// The published frame is mounted with the shell fragment, then followed in place.
const id = 'b0000000-0000-4000-8000-000000000001';
const raw = `https://${id}.${rawBase}`;
const bare = `${raw}/index.html`;

type Gate = { releaseId: string; targetOrigin: string; consentRequired: boolean; commentsEnabled: boolean };
const gateOf = (overrides: Partial<Gate> = {}): Gate => ({ releaseId: id, targetOrigin: raw, consentRequired: false, commentsEnabled: false, ...overrides });

// The browser does not send a redirect of a fulfilled route back through the routes.
const follow = (path: string) => ({ contentType: 'text/html',
  body: `<meta http-equiv="refresh" content="0;url=${path.replaceAll('&', '&amp;').replaceAll('"', '&quot;')}">` });

async function openReader(t: TestContext, hash: string, gate: (visit: number) => Gate, clock = false,
  onGrant: () => Promise<void> = async () => {}, signIn?: 'before' | 'expired' | 'no-script' | 'no-fetch-headers') {
  const browser = await chromium.launch(await browserOptions(t));
  t.after(() => browser.close());
  const page = await browser.newPage({ javaScriptEnabled: signIn !== 'no-script' });
  page.setDefaultTimeout(20_000);
  const shell = createShell(site, rawBase, 'v0');
  type SiteOptions = Parameters<typeof createSiteRouter>[0];
  const anonymous = createSiteRouter({ shell, ready: async () => {}, comments: { enabled: false } as SiteOptions['comments'],
    zip: createZipReader(), auth: { session: async () => null } as unknown as SiteOptions['auth'],
    legacy: { readOnly: true } as Extract<SiteOptions, { legacy: unknown }>['legacy'] });
  let signedIn = !signIn;
  let returnTo: string | null = null;
  const beats = { gate: 0, frames: 0, bridges: 0 };
  await page.route('**/*', async (route) => {
    const { origin, pathname, searchParams } = new URL(route.request().url());
    if (pathname === '/auth/login') {
      returnTo = searchParams.get('return_to');
      return route.fulfill({ contentType: 'text/html', body: '<form action="/signed-in"><label>Name <input required name="name"></label><button>Sign in</button></form>' });
    }
    if (pathname === '/signed-in') {
      assert.equal(searchParams.get('name'), 'Reader');
      assert.ok(returnTo?.startsWith(`/p/${id}`));
      signedIn = true;
      return route.fulfill(follow(returnTo!));
    }
    if (pathname === `/p/${id}` && signIn !== 'expired' && !signedIn) {
      const req = new IncomingMessage(new Socket());
      req.method = 'GET';
      if (signIn !== 'no-fetch-headers') req.headersDistinct = { 'sec-fetch-mode': ['navigate'], 'sec-fetch-dest': ['document'] };
      const response = await anonymous({ req, path: pathname, target: pathname + new URL(route.request().url()).search, origin });
      if (response.status === 302) return route.fulfill(follow(response.headers.get('location')!));
      return route.fulfill({ body: await response.text(), status: response.status, headers: Object.fromEntries(response.headers) });
    }
    if (pathname === '/auth/me') return signedIn
      ? route.fulfill({ json: { displayName: 'Camille', approved: true } })
      : route.fulfill({ status: 401 });
    if (pathname === '/reader-gate') return route.fulfill({ json: gate(++beats.gate) });
    if (pathname === '/reader-consents/grant') {
      await onGrant();
      return route.fulfill({ status: 204 });
    }
    if (pathname === '/reader-activation') return route.fulfill({ json: { targetOrigin: raw } });
    if (pathname.endsWith('/context')) return route.fulfill({ json: { releaseId: id, principal: 'camille', canComment: true } });
    if (origin === raw && pathname === '/_reader/bridge') {
      beats.bridges += 1;
      return route.fulfill({ contentType: 'text/html', body: `<script>
      parent.postMessage({type:'reader-nonce',nonce:'${'A'.repeat(43)}'}, '${site}');
      onmessage = () => { document.documentElement.dataset.ack = 'true'; parent.postMessage({type:'reader-active'}, '${site}'); };</script>` });
    }
    if (origin === raw && pathname === '/index.html') {
      beats.frames += 1;
      return route.fulfill({ contentType: 'text/html', body: '<h1 id="x">Published page</h1>' });
    }
    const response = await shell.render(pathname, id);
    return response ? route.fulfill({ body: Buffer.from(await response.arrayBuffer()), headers: Object.fromEntries(response.headers) }) : route.abort();
  });
  if (clock) await page.clock.install();
  await page.goto(`${site}/p/${id}${hash}`, { waitUntil: signIn ? 'commit' : 'load' });
  return { page, beats };
}

const frame = (page: Page) => page.locator('iframe.published-page');

// Wait for the fragment the frame source should carry, then return it whole.
const publishedSrc = (page: Page, suffix: string) => page.locator(`iframe.published-page[src$="${suffix}"]`).getAttribute('src');

// The frame's own URL: it follows a fragment change in place, its src frozen at mount.
async function publishedUrl(page: Page, hash: string) {
  const settled = () => page.frames().find((child) => child.url() === bare + hash);
  for (let attempt = 0; attempt < 50 && !settled(); attempt += 1) await delay(200);
  return settled()?.url() ?? page.frames().map((child) => child.url()).join(' ');
}

// The SHELL's own report of a finished bridge activation. The bridge sets its
// ack before it posts `reader-active`, so a bridge-side wait can return while the
// shell has not handled the activation yet; this attribute only advances once it
// has.
const shellState = (page: Page, state: string) => page.locator(`main.reader[data-reader-state="${state}"]`).waitFor();

for (const [stage, hash, query = ''] of [
  ['before', '#x'],
  ['expired', '#x'],
  ['before', '#"><img>'],
  ['before', '#//other.example'],
  ['before', '#' + 'x'.repeat(5000)],
  ['before', '#x', '?view=page'],
] as const) {
  test(`sign-in from ${stage} carries the passage (${hash.length} characters${query})`, { timeout: 60_000 }, async (t) => {
    const { page } = await openReader(t, query + hash, () => gateOf(), false, undefined, stage);
    const fragment = hash.length <= 1500 ? new URL(hash, site).hash : '';
    const path = `/p/${id}${query}${fragment}`;
    await page.getByRole('textbox', { name: 'Name' }).fill('Reader');
    assert.equal(new URL(page.url()).searchParams.get('return_to'), path);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await page.waitForURL(site + path);
    assert.equal(await publishedSrc(page, '/index.html' + query + fragment), bare + query + fragment);
  });
}

test('initial-anchor-after-consent', { timeout: 60_000 }, async (t) => {
  // The consent the shell records on open is held until the fragment changed.
  let granting!: () => void;
  const asked = new Promise<void>((resolve) => { granting = resolve; });
  let grant!: () => void;
  const held = new Promise<void>((resolve) => { grant = resolve; });
  const { page } = await openReader(t, '', (visit) => gateOf({ consentRequired: visit === 1 }), false, () => {
    granting();
    return held;
  });
  await asked;
  assert.equal(await frame(page).count(), 0);
  assert.equal(await page.getByRole('button', { name: 'Autoriser la lecture' }).count(), 0);
  // The fragment is read when the frame mounts, after consent — not at init.
  await page.evaluate(() => { location.hash = '#x'; });
  grant();
  assert.equal(await publishedSrc(page, '/index.html#x'), `${bare}#x`);
  // Sandbox and referrer policy stay exactly as they were on the frame.
  assert.equal(await frame(page).getAttribute('referrerpolicy'), 'no-referrer');
  assert.equal(await frame(page).getAttribute('sandbox'), 'allow-scripts allow-same-origin');
});

for (const stage of ['no-script', 'no-fetch-headers'] as const) {
  test(`sign-in can continue without the passage (${stage})`, { timeout: 60_000 }, async (t) => {
    const { page } = await openReader(t, '?view=page#x', () => gateOf(), false, undefined, stage);
    if (stage === 'no-script') {
      // Playwright finds no text inside a noscript element, even when the reader sees it.
      const hint = page.locator('noscript p');
      await hint.waitFor();
      assert.equal(await hint.textContent(), 'Sans JavaScript, la lecture reprend en haut de la page.');
      await page.getByRole('link', { name: 'Sign in' }).click();
    }
    await page.getByRole('textbox', { name: 'Name' }).fill('Reader');
    assert.equal(new URL(page.url()).searchParams.get('return_to'), `/p/${id}?view=page`);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await page.waitForURL(`${site}/p/${id}?view=page`);
  });
}

test('hashchange-and-clear', { timeout: 60_000 }, async (t) => {
  const { page, beats } = await openReader(t, '#x', () => gateOf());
  // The mount carries the fragment and commits there before the walk starts.
  assert.deepEqual([await publishedSrc(page, '/index.html#x'), await publishedUrl(page, '#x')], [`${bare}#x`, `${bare}#x`]);
  await page.evaluate(() => { location.hash = '#y'; });
  // The frame follows in place: its src attribute keeps its mount-time value.
  assert.equal(await publishedUrl(page, '#y'), `${bare}#y`);
  assert.equal(await frame(page).getAttribute('src'), `${bare}#x`);
  // Back and Forward take the SHELL entry: one the frame owned would swallow it.
  await page.evaluate(() => { history.back(); });
  assert.equal(await publishedUrl(page, '#x'), `${bare}#x`);
  assert.equal(await page.evaluate(() => location.hash), '#x');
  await page.evaluate(() => { history.forward(); });
  assert.equal(await publishedUrl(page, '#y'), `${bare}#y`);
  assert.equal(await page.evaluate(() => location.hash), '#y');
  // A cleared fragment leaves an empty one: dropping it would reload the page.
  await page.evaluate(() => { location.hash = ''; });
  assert.equal(await publishedUrl(page, '#'), `${bare}#`);
  // One load for the whole walk, #y included: no transition loaded the entry again.
  assert.equal(beats.frames, 1);
});

test('reload-keeps-anchor', { timeout: 90_000 }, async (t) => {
  const { page, beats } = await openReader(t, '#x', () => gateOf({ commentsEnabled: true }));
  assert.equal(await publishedSrc(page, '/index.html#x'), `${bare}#x`);
  // Reopening the reader reads the fragment from the URL again.
  await page.reload();
  assert.equal(await publishedSrc(page, '/index.html#x'), `${bare}#x`);
  // A hashchange moves the frame alone: the source is rebuilt at the next mount.
  await page.evaluate(() => { location.hash = '#z'; });
  assert.equal(await publishedUrl(page, '#z'), `${bare}#z`);
  assert.equal(await frame(page).getAttribute('src'), `${bare}#x`);
  const loads = beats.frames;
  await Promise.all([page.waitForResponse(`${raw}/index.html`), page.getByRole('button', { name: 'Recharger' }).click()]);
  assert.equal(await publishedSrc(page, '/index.html#z'), `${bare}#z`);
  assert.equal(beats.frames, loads + 1);
});

test('renewal-does-not-remount', { timeout: 60_000 }, async (t) => {
  const { page, beats } = await openReader(t, '#x', () => gateOf(), true);
  const src = await publishedSrc(page, '/index.html#x');
  assert.equal(await publishedUrl(page, '#x'), `${bare}#x`);
  // Baseline: the shell finished the first activation before anything moves.
  await shellState(page, 'reading-1');
  // Mark the published frame node: a remount would lose the mark.
  await page.evaluate(() => { (document.querySelector('iframe.published-page') as unknown as Record<string, unknown>).marked = true; });
  // The 40 s renewal re-reads the gate for the same release: it rebuilds the
  // bridge (and its nonce) but must never touch the published frame.
  const renewed = page.waitForResponse((response) => new URL(response.url()).pathname === '/reader-gate');
  await Promise.all([renewed, page.clock.fastForward(40_000)]);
  // Wait for the SHELL to have processed the renewed activation ('reading-2')
  // before judging the frame: the bridge's own ack lands first, and an
  // assertion run then could read a frame the renewal has not finished with.
  await shellState(page, 'reading-2');
  assert.equal(await frame(page).evaluate((element) => (element as unknown as Record<string, unknown>).marked), true);
  assert.equal(await frame(page).getAttribute('src'), src);
  // Exactly one published load and one renewal: the frame never remounted.
  assert.deepEqual(beats, { gate: 2, frames: 1, bridges: 2 });
});

for (const [status, body, message] of [
  [401, { code: 'unauthorized' }, 'Ta session a expiré. Reconnecte-toi.'],
  [403, { code: 'forbidden' }, 'Impossible de renouveler l’accès à la page.'],
  [404, { code: 'page_not_found' }, 'Cette page est introuvable ou n’est plus partagée.'],
] as const) {
  test(`legacy-gate-refused-${status}-ends-reading`, { timeout: 60_000 }, async (t) => {
    const browser = await chromium.launch(await browserOptions(t));
    t.after(() => browser.close());
    const page = await browser.newPage();
    page.setDefaultTimeout(20_000);
    const shell = createShell(site, rawBase, 'v0');
    let gateCalls = 0;
    await page.route('**/*', async (route) => {
      const { origin, pathname } = new URL(route.request().url());
      if (pathname === '/auth/me') return route.fulfill({ json: { displayName: 'Camille', approved: true } });
      if (pathname === '/reader-gate') {
        gateCalls += 1;
        // Legacy/v0 gate omits `channel`.
        return gateCalls === 1
          ? route.fulfill({ json: gateOf() })
          : route.fulfill({ status, json: body });
      }
      if (pathname === '/reader-activation') return route.fulfill({ json: { targetOrigin: raw } });
      if (origin === raw && pathname === '/_reader/bridge') {
        return route.fulfill({ contentType: 'text/html', body: `<script>
        parent.postMessage({type:'reader-nonce',nonce:'${'A'.repeat(43)}'}, '${site}');
        onmessage = () => { document.documentElement.dataset.ack = 'true'; parent.postMessage({type:'reader-active'}, '${site}'); };</script>` });
      }
      if (origin === raw && pathname === '/index.html') {
        return route.fulfill({ contentType: 'text/html', body: '<h1>Published page</h1>' });
      }
      const response = await shell.render(pathname, id);
      return response ? route.fulfill({ body: Buffer.from(await response.arrayBuffer()), headers: Object.fromEntries(response.headers) }) : route.abort();
    });
    await page.clock.install();
    await page.goto(`${site}/p/${id}`);
    await shellState(page, 'reading-1');
    assert.equal(await frame(page).count(), 1);
    const refused = page.waitForResponse((response) => new URL(response.url()).pathname === '/reader-gate' && response.status() === status);
    await Promise.all([refused, page.clock.fastForward(40_000)]);
    await page.getByText(message).waitFor();
    assert.equal(await frame(page).count(), 0);
    assert.equal(gateCalls, 2);
    // Renewal loop stopped: advancing well past 40 s issues no more gate reads.
    await page.clock.fastForward(120_000);
    await delay(200);
    assert.equal(await frame(page).count(), 0);
    assert.equal(gateCalls, 2);
  });
}
