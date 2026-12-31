import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium, type Page } from 'playwright-core';
import type { ReaderDestinations } from '../core/src/ports/pages.ts';
import { readerLinkScript } from '../server/reader-links.ts';
import { createShell } from '../shell/svelte/host.ts';
import { waitForEmptyComments } from './fixtures/reader-comments.ts';
import { browserOptions } from './fixtures/static-page/browser.ts';
import { rawBase, site } from './fixtures/v0/server-http.ts';

// The fixture uses the reader's own iframe sandbox and routes site requests in Chromium.
const A = 'b0000000-0000-4000-8000-000000000011';
const B = 'b0000000-0000-4000-8000-000000000012';
const C = 'b0000000-0000-4000-8000-000000000013';

const originOf = (id: string) => `https://${id}.${rawBase}`;
const destination = (id: string, hash = '') => `${site}/p/${id}${hash}`;

// A published resource that answers well after its document: the frame's `load`
// event waits for it, so a document can post its request while that first load
// is still pending (see request-before-initial-load-survives).
const SLOW_ASSET = '/slow.svg';
const SLOW_ASSET_BODY = '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>';

// A's document: every control posts a `pages.navigate.v1` message to the shell,
// and none of them can move the tab by itself.
const aHtml = `<h1>Bundle A</h1>
<button id="to-b" onclick="post({type:'pages.navigate.v1', artifactId:'${B}', hash:'#target'})">Vers B</button>
<button id="to-c" onclick="post({type:'pages.navigate.v1', artifactId:'${C}', hash:''})">Vers C</button>
<button id="to-spaced" onclick="post({type:'pages.navigate.v1', artifactId:'${B}', hash:'#target '})">Ancre avec espace</button>
<button id="extra" onclick="post({type:'pages.navigate.v1', artifactId:'${B}', hash:'#target', extra:'1'})">Champ en trop</button>
<button id="top-nav" onclick="try { top.location = '/p/${B}'; } catch {}">Navigation haute</button>
<button id="popup" onclick="document.body.dataset.opened = String(window.open('about:blank') === null)">Ouvrir popup</button>
<script>
function post(data) { parent.postMessage(data, '${site}'); }
</script>`;

// A's document for the initial-load leg: it asks for B from its own inline
// script, at parse time, while a slow image keeps its `load` event pending.
const slowAHtml = `<h1>Bundle A</h1>
<img id="slow" src="${SLOW_ASSET}" alt="">
<script>
parent.postMessage({type:'pages.navigate.v1', artifactId:'${B}', hash:'#target'}, '${site}');
</script>`;

// The anchor sits below a 3000 px spacer: finding it in the frame viewport after
// arrival proves the frame honoured the fragment, not just that the markup exists.
const bHtml = `<h1>Bundle B</h1><div style="height:3000px"></div><p id="target">Ancre cible</p>`;
const cHtml = `<h1>Bundle C</h1>`;

const bridgeHtml = `<script>
  parent.postMessage({type:'reader-nonce',nonce:'${'A'.repeat(43)}'}, '${site}');
  onmessage = () => parent.postMessage({type:'reader-active'}, '${site}');
</script>`;

type Gate = { releaseId: string; targetOrigin: string; consentRequired: boolean; commentsEnabled: boolean };
type PageSpec = { html: string; gate?: (visit: number) => Partial<Gate> };

const commentScope = { tenantId: 't1', workspaceId: 'w1' };

// The shell serves the real built bundle; only the published hosts and the
// comments mount are answered by the fixture. Two artifacts are enough to prove
// the contract: A asks, B is the destination, C is a competing request.
async function openBundles(t: TestContext, pages: Record<string, PageSpec>,
  { clock = false, hash = '', destinations, width, holdAsset, locale = 'fr-FR' }: {
    clock?: boolean; hash?: string; width?: number; locale?: string;
    destinations?: (id: string) => ReaderDestinations | Promise<ReaderDestinations>;
    holdAsset?: Promise<void>;
  } = {}) {
  const browser = await chromium.launch(await browserOptions(t));
  t.after(() => browser.close());
  const page = await browser.newPage({ locale, ...(width && { viewport: { width, height: 900 } }) });
  page.setDefaultTimeout(20_000);
  const shell = createShell(site, rawBase, 'v0');
  const visits = new Map<string, number>();
  // Gate reads, consent grants and published loads, in the order they reach the hosts.
  const trail: string[] = [];
  const notice = holdAsset && page.waitForEvent('console', { predicate: (message) => message.text() === 'Reader confirmation ready' });
  if (notice) {
    void notice.catch(() => {});
    await page.addInitScript(() => {
      if (window !== top) return;
      const observer = new MutationObserver(() => {
        if (!document.querySelector('[role="alertdialog"]')) return;
        observer.disconnect();
        console.debug('Reader confirmation ready');
      });
      observer.observe(document, { childList: true, subtree: true });
    });
  }
  await page.context().route('**/*', async (route) => {
    const request = route.request();
    const { origin, pathname, searchParams } = new URL(request.url());
    const pageId = searchParams.get('pageId');
    if (pathname === '/reader-destinations' && destinations) {
      const to = searchParams.get('to')!;
      trail.push(`destinations ${searchParams.get('from')}/${to}`);
      return route.fulfill({ json: await destinations(to) }).catch(() => {});
    }
    if (pathname === '/reader-gate') trail.push(`gate ${pageId}`);
    if (pathname === '/reader-consents/grant') trail.push(`grant ${(request.postDataJSON() as { pageId?: string }).pageId}`);
    if (pathname === '/index.html') trail.push(`frame ${new URL(origin).hostname.split('.')[0]}`);
    if (pathname === '/auth/me') return route.fulfill({ json: { displayName: 'Camille', approved: true } });
    if (pathname === '/reader-gate' && pageId && pages[pageId]) {
      const visit = (visits.get(pageId) ?? 0) + 1;
      visits.set(pageId, visit);
      return route.fulfill({ json: {
        releaseId: pageId, targetOrigin: originOf(pageId), consentRequired: false, commentsEnabled: false,
        ...pages[pageId].gate?.(visit),
      } });
    }
    if (pathname === '/reader-consents/grant') return route.fulfill({ status: 204 });
    if (pathname === '/reader-activation') {
      let posted: { artifactId?: string } | null = null;
      try { posted = request.postDataJSON() as { artifactId?: string }; } catch { posted = null; }
      return route.fulfill({ json: { targetOrigin: originOf(posted?.artifactId ?? A) } });
    }
    if (pathname.endsWith('/context') && pathname.startsWith('/api/comments/')) {
      const id = pathname.split('/')[3];
      const resource = { scope: commentScope, namespace: 'artifacts', kind: 'artifact', id };
      return route.fulfill({ json: {
        scope: commentScope, resource, principal: 'camille', canComment: true, lifecycle: false,
        releaseId: id, bodyCodec: { format: 'text', codecId: 'plain-v1', specDigest: 'd', extensions: [] },
        attribution: { variant: 'authenticated-human', assertionClass: 'human', evidence: 'reader-consent' },
      } });
    }
    if (pathname.startsWith('/api/comments/') && pathname.endsWith('/threads/by-resource')) {
      return route.fulfill({ json: { records: [], nextCursor: null } });
    }
    if (pathname === '/_reader/bridge') return route.fulfill({ contentType: 'text/html', body: bridgeHtml });
    // A resource the browser waits for before it fires the frame's `load` event.
    if (pathname === SLOW_ASSET) {
      await holdAsset;
      return route.fulfill({ contentType: 'image/svg+xml', body: SLOW_ASSET_BODY });
    }
    const publishedId = Object.keys(pages).find((id) => origin === originOf(id) && pathname === '/index.html');
    if (publishedId) return route.fulfill({ contentType: 'text/html', body: pages[publishedId].html });
    const response = await shell.render(pathname, pathname.startsWith('/p/') ? pathname.slice(3) : undefined);
    return response ? route.fulfill({ body: Buffer.from(await response.arrayBuffer()), headers: Object.fromEntries(response.headers) }) : route.abort();
  });
  if (clock) await page.clock.install();
  await page.goto(destination(A, hash), { waitUntil: 'domcontentloaded' });
  return { page, trail, notice };
}

const frame = (page: Page) => page.locator('iframe.published-page');
const bundle = (page: Page, heading: string) => page.frameLocator('iframe.published-page').getByRole('heading', { name: heading });
const confirmation = (page: Page) => page.getByRole('alertdialog', { name: /^(Ouvrir cette page \?|Open this page\?)$/ });
const unavailable = (page: Page) => page.locator('.reader-navigation');
const confirmationText = async (page: Page) => (await confirmation(page).textContent()) ?? '';

// The frame's own URL: the source attribute freezes at mount, the document URL
// is what the reader actually has open.
async function frameUrl(page: Page, expected: string): Promise<string> {
  const settled = () => page.frames().find((child) => child.url() === expected);
  for (let attempt = 0; attempt < 50 && !settled(); attempt += 1) await delay(200);
  return settled()?.url() ?? page.frames().map((child) => child.url()).join(' ');
}

// The SHELL's own report of a finished bridge activation (Reader.svelte): the
// bridge acknowledges before it posts `reader-active`, so this attribute is the
// only shell-side proof that a renewal's reactivation completed.
const shellState = (page: Page, state: string) => page.locator(`main.reader[data-reader-state="${state}"]`).waitFor();

const pageLinks = readerLinkScript(site) + aHtml + `
  <a href="${destination(A, '#start')}">Stay in this page</a><p id="start">Start</p>
  <button onclick="setTimeout(() => post({type:'pages.navigate.v1', artifactId:'${B}', hash:'#target'}), 3000)">Open after three seconds</button>
  <a href="${destination(C)}">Other volume</a>
  <a href="${destination(B, '#target')}" target="_blank">Open in a new tab</a>
  <a href="${destination(B, '#target')}">Open the next page</a>
  <a href="${destination(B, '?view=page#target')}">Link with a query</a>
  <a href="${destination(B.toUpperCase(), '#target')}">Uppercase address</a>
  <a href="${destination(B, '#' + 'x'.repeat(2048))}">Long passage</a>`;

test('links between pages keep the passage through Back', { timeout: 60_000 }, async (t) => {
  const { page, trail } = await openBundles(t, { [A]: { html: pageLinks }, [B]: { html: bHtml } },
    { destinations: () => ({ [B]: { title: 'Bundle B', sameOwner: true } }) });
  const content = page.frameLocator('iframe.published-page');
  await content.getByRole('link', { name: 'Stay in this page' }).click();
  await page.waitForURL(destination(A, '#start'));
  assert.equal(await frameUrl(page, originOf(A) + '/index.html#start'), originOf(A) + '/index.html#start');
  const lookedUp = page.waitForResponse((response) => new URL(response.url()).pathname === '/reader-destinations')
    .then(() => performance.now());
  const left = page.waitForRequest((request) => request.isNavigationRequest() && new URL(request.url()).pathname === `/p/${B}`)
    .then(() => performance.now());
  await content.getByRole('button', { name: 'Open after three seconds' }).click();
  assert.ok(await left - await lookedUp < 1350, 'the same-owner link leaves before the confirmation delay');
  await page.waitForURL(destination(B, '#target'));
  await bundle(page, 'Bundle B').waitFor();
  assert.deepEqual(trail.filter((item) => item.startsWith('destinations ')), [`destinations ${A}/${B}`]);
  await page.goBack();
  await bundle(page, 'Bundle A').waitFor();
  assert.equal(page.url(), destination(A, '#start'));
});

for (const width of [390, 1440]) {
  test(`links between pages confirmation at ${width}px`, { timeout: 60_000 }, async (t) => {
    const title = `Garden guide to resilient fruit trees in ${'Intercontinental'.repeat(12)}`;
    const author = 'Morgan Alexandra Green Montgomery Henderson Westmoreland';
    const { page, trail } = await openBundles(t, { [A]: { html: pageLinks } }, { width, destinations: (to): ReaderDestinations =>
      to === B ? { [B]: { title, author, sameOwner: false } } : {} });
    const content = page.frameLocator('iframe.published-page');
    const observeNotice = () => page.evaluate(() => {
      let arrived = 0;
      addEventListener('message', (event) => { if (event.data?.type === 'pages.navigate.v1') arrived = performance.now(); });
      new MutationObserver(() => {
        const notice = document.querySelector<HTMLElement>('[role="alertdialog"], .reader-navigation');
        if (notice && !notice.dataset.elapsed) notice.dataset.elapsed = String(performance.now() - arrived);
      }).observe(document.body, { childList: true, subtree: true });
    });
    await observeNotice();
    await frame(page).waitFor();
    const height = (await frame(page).boundingBox())!.height;
    await content.getByRole('button', { name: 'Open after three seconds' }).click();
    const dialog = confirmation(page);
    await dialog.getByRole('heading', { name: 'Ouvrir cette page ?' }).waitFor();
    const elapsed = Number(await dialog.getAttribute('data-elapsed'));
    assert.ok(elapsed >= 1490, `confirmation appeared after ${elapsed} ms`);
    assert.equal((await frame(page).boundingBox())!.height, height);
    const box = (await dialog.boundingBox())!;
    assert.ok(Math.abs(box.x + box.width / 2 - width / 2) < 1);
    assert.ok(Math.abs(box.y + box.height / 2 - 450) < 1);
    const accept = dialog.getByRole('button', { name: 'Valider', exact: true });
    const cancel = dialog.getByRole('button', { name: 'Annuler', exact: true });
    await accept.click({ trial: true });
    await cancel.click({ trial: true });
    assert.ok((await accept.boundingBox())!.x < (await cancel.boundingBox())!.x);
    await cancel.and(page.locator(':focus')).waitFor();
    assert.ok(await dialog.getByText(title, { exact: true }).evaluate((element) => {
      const lineHeight = parseFloat(getComputedStyle(element).lineHeight);
      return element.scrollHeight > element.clientHeight && element.clientHeight <= 3 * lineHeight + 1 &&
        element.scrollWidth <= element.clientWidth;
    }), 'the title wraps and clamps to three lines');
    assert.ok(await dialog.getByText(`Par ${author}`, { exact: true }).evaluate((element) => {
      const style = getComputedStyle(element);
      return element.scrollWidth > element.clientWidth && element.clientHeight <= parseFloat(style.lineHeight) + 1 && style.textOverflow === 'ellipsis';
    }), 'the author truncates on a separate line');
    const session = await page.context().newCDPSession(page);
    const { nodes } = await session.send('Accessibility.getFullAXTree');
    await session.detach();
    assert.equal(nodes.find((node) => node.role?.value === 'alertdialog')?.description?.value, `${title} Par ${author}`);
    const shotDir = process.env.PAGES_PASSAGE_SCREENSHOTS;
    for (const colorScheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme });
      await page.locator(`html[data-color-mode="${colorScheme}"]`).waitFor();
      if (shotDir) await page.screenshot({ path: join(shotDir, `passage-links-${width}-${colorScheme}.png`) });
    }
    await cancel.click();
    await content.getByRole('button', { name: 'Vers B' }).click();
    await delay(200);
    assert.equal(trail.filter((item) => item.startsWith('destinations ')).length, 1);
    assert.equal(await dialog.count(), 0);

    await page.reload({ waitUntil: 'domcontentloaded' });
    await content.getByRole('link', { name: 'Other volume' }).waitFor();
    await observeNotice();
    await content.getByRole('link', { name: 'Other volume' }).click();
    const bar = unavailable(page);
    const announcement = bar.getByRole('status');
    await announcement.getByText('Cette page n’est pas accessible.').waitFor();
    assert.equal(await announcement.getAttribute('aria-live'), 'polite');
    const noticeDelay = Number(await bar.getAttribute('data-elapsed'));
    assert.ok(Math.abs(noticeDelay - elapsed) <= 50, `${elapsed} ms versus ${noticeDelay} ms`);
    assert.equal(await bar.getByRole('button', { name: 'Valider' }).count(), 0);
    await bar.getByRole('button', { name: 'Fermer' }).click();
    assert.equal(page.url(), destination(A));
  });
}

for (const [name, sameOwner] of [['Open in a new tab', false], ['Open the next page', true]] as const) {
  test(`links between pages honor a new tab for ${name}`, { timeout: 60_000 }, async (t) => {
    const { page } = await openBundles(t, { [A]: { html: pageLinks }, [B]: { html: bHtml } },
      { destinations: () => ({ [B]: { title: 'Bundle B', sameOwner } }) });
    const link = page.frameLocator('iframe.published-page').getByRole('link', { name });
    const tabReady = page.waitForEvent('popup');
    void tabReady.catch(() => {});
    if (sameOwner) await link.click({ modifiers: ['Control'] });
    else {
      await link.click();
      const confirm = confirmation(page).getByRole('button', { name: 'Valider' });
      await confirm.waitFor();
      assert.equal(page.context().pages().length, 1);
      await confirm.click();
    }
    const tab = await tabReady;
    await tab.waitForURL(destination(B, '#target'));
    await bundle(tab, 'Bundle B').waitFor();
    assert.equal(await tab.evaluate(() => window.opener), null);
    assert.equal(page.url(), destination(A));
  });
}

for (const name of ['Link with a query', 'Uppercase address']) {
  test(`links between pages normalize ${name}`, { timeout: 60_000 }, async (t) => {
    const { page } = await openBundles(t, { [A]: { html: pageLinks }, [B]: { html: bHtml } },
      { destinations: () => ({ [B]: { sameOwner: true } }) });
    await page.frameLocator('iframe.published-page').getByRole('link', { name }).click();
    await page.waitForURL(destination(B, '#target'));
  });
}

test('an overlong passage shows the closed notice', { timeout: 60_000 }, async (t) => {
  const { page, trail } = await openBundles(t, { [A]: { html: pageLinks } },
    { destinations: () => ({ [B]: { sameOwner: true } }) });
  await page.frameLocator('iframe.published-page').getByRole('link', { name: 'Long passage' }).click();
  await unavailable(page).getByText('Cette page n’est pas accessible.').waitFor();
  assert.ok(!trail.some((item) => item.startsWith('destinations ')));
  assert.equal(page.url(), destination(A));
});

for (const available of [true, false]) {
  test(`an unsent draft stays in place for an ${available ? 'open' : 'unavailable'} destination`, { timeout: 60_000 }, async (t) => {
    const { page } = await openBundles(t, { [A]: { html: pageLinks, gate: () => ({ commentsEnabled: true }) } },
      { destinations: (): ReaderDestinations => available ? { [B]: { title: 'Bundle B', sameOwner: true } } : {} });
    await waitForEmptyComments(page);
    await page.getByRole('button', { name: 'Commentaires, 0 fil ouvert', exact: true }).click();
    const draft = page.getByRole('textbox', { name: 'Page entière' });
    await draft.fill('A note to finish');
    await page.frameLocator('iframe.published-page').getByRole('button', { name: 'Vers B' }).click();
    const bar = available ? confirmation(page) : unavailable(page);
    const warning = bar.getByText('Votre texte non envoyé sera perdu.');
    if (available) {
      await warning.waitFor();
      await bar.getByRole('button', { name: 'Annuler' }).click();
    } else {
      await bar.getByText('Cette page n’est pas accessible.').waitFor();
      assert.equal(await warning.count(), 0);
      assert.equal(await bar.getByRole('button', { name: 'Valider' }).count(), 0);
      await bar.getByRole('button', { name: 'Fermer' }).click();
    }
    assert.equal(page.url(), destination(A));
    assert.equal(await draft.inputValue(), 'A note to finish');
  });
}

test('links between pages use confirmation when the lookup runs out of time', { timeout: 60_000 }, async (t) => {
  const { page } = await openBundles(t, { [A]: { html: pageLinks } },
    { locale: 'en-US', destinations: async () => { await delay(2000); return { [B]: { sameOwner: true } }; } });
  await page.frameLocator('iframe.published-page').getByRole('button', { name: 'Vers B' }).click();
  const dialog = page.getByRole('alertdialog', { name: 'Open this page?' });
  await dialog.getByText(B, { exact: true }).waitFor();
  assert.deepEqual(await dialog.locator('.reader-navigation-details p').allTextContents(), [B]);
  assert.equal(page.url(), destination(A));
});

test('confirmed-cross-bundle-navigation', { timeout: 90_000 }, async (t) => {
  const { page } = await openBundles(t, { [A]: { html: aHtml }, [B]: { html: bHtml } });
  await bundle(page, 'Bundle A').waitFor();
  await page.frameLocator('iframe.published-page').getByRole('button', { name: 'Vers B' }).click();
  // The shell names the destination itself, and nothing has moved yet.
  await confirmation(page).waitFor();
  assert.deepEqual((await confirmation(page).getByRole('button').allTextContents()).map((text) => text.trim()), ['Valider', 'Annuler']);
  assert.ok((await confirmationText(page)).includes(B), `confirmation does not name ${B}`);
  assert.equal(page.url(), destination(A));
  await page.getByRole('button', { name: 'Valider', exact: true }).click();
  await page.waitForURL(destination(B, '#target'));
  await bundle(page, 'Bundle B').waitFor();
  assert.equal(await page.frameLocator('iframe.published-page').getByRole('heading', { name: 'Bundle A' }).count(), 0);
  // The destination frame carries the requested anchor in the frame itself.
  assert.equal(await frameUrl(page, originOf(B) + '/index.html#target'), originOf(B) + '/index.html#target');
  const target = page.frameLocator('iframe.published-page').locator('#target');
  await target.waitFor();
  // The anchor starts below the fold, so its place in the frame viewport is what
  // proves the fragment was followed: the frame scrolled to it. The anchor exists
  // before that scroll settles, so poll it the way the frame URL above is read.
  const anchorBox = () => target.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    return { top: rect.top, height: rect.height, viewport: window.innerHeight, scrollY: window.scrollY };
  });
  const inViewport = (box: { top: number; viewport: number }) => box.top >= 0 && box.top < box.viewport;
  let anchor = await anchorBox();
  for (let attempt = 0; attempt < 50 && !inViewport(anchor); attempt += 1) {
    await delay(100);
    anchor = await anchorBox();
  }
  assert.ok(inViewport(anchor), `#target is outside the frame viewport: ${JSON.stringify(anchor)}`);
  assert.ok(anchor.scrollY > 0, `the frame did not scroll to #target: ${JSON.stringify(anchor)}`);
});

test('request-before-initial-load-survives', { timeout: 90_000 }, async (t) => {
  // The document posts its request at parse time, while a slow image holds its
  // own `load` event. That first load is the initial document, not a
  // replacement: the confirmation must survive it, or a slow resource silently
  // drops a destination the reader can already see.
  let release!: () => void;
  const holdAsset = new Promise<void>((resolve) => { release = resolve; });
  t.after(release);
  const { page, notice, trail } = await openBundles(t, { [A]: { html: slowAHtml }, [B]: { html: bHtml } },
    { holdAsset, destinations: () => ({ [B]: { sameOwner: true } }) });
  await notice;
  await confirmation(page).waitFor();
  assert.ok(!trail.some((item) => item.startsWith('destinations ')));
  assert.ok((await confirmationText(page)).includes(B), 'confirmation does not name the destination');
  const readyState = () => page.frameLocator('iframe.published-page').locator('html').evaluate(() => document.readyState);
  assert.notEqual(await readyState(), 'complete', 'the fixture resource did not delay the frame load');
  release();
  // The frame's own load event is what has to preserve the request: wait for it.
  for (let attempt = 0; attempt < 60 && await readyState() !== 'complete'; attempt += 1) await delay(100);
  assert.equal(await readyState(), 'complete', 'the published frame never finished loading');
  // The shell handles that load in its own task, so give the event the room the
  // other frame-event assertions give it before judging the confirmation.
  await delay(500);
  assert.equal(await confirmation(page).count(), 1, 'the initial frame load dropped the pending request');
  // The preserved request is still a live destination, not just a stale banner.
  await page.getByRole('button', { name: 'Valider', exact: true }).click();
  await page.waitForURL(destination(B, '#target'));
  await bundle(page, 'Bundle B').waitFor();
});

test('trailing-space-fragment-preserved', { timeout: 90_000 }, async (t) => {
  // A fragment authored as `#target ` keeps its trailing space at the
  // destination: the URL parser would trim it, so the shell percent-encodes
  // exactly those spaces instead of losing them.
  const { page } = await openBundles(t, { [A]: { html: aHtml }, [B]: { html: bHtml } });
  await bundle(page, 'Bundle A').waitFor();
  await page.frameLocator('iframe.published-page').getByRole('button', { name: 'Ancre avec espace' }).click();
  await confirmation(page).waitFor();
  await page.getByRole('button', { name: 'Valider', exact: true }).click();
  await page.waitForURL(destination(B, '#target%20'));
  assert.ok(page.url().endsWith('#target%20'), `the destination lost the trailing space: ${page.url()}`);
});

test('cancel-stays-put', { timeout: 90_000 }, async (t) => {
  const { page } = await openBundles(t, { [A]: { html: aHtml }, [B]: { html: bHtml } });
  await bundle(page, 'Bundle A').waitFor();
  const source = await frame(page).getAttribute('src');
  const controls = page.frameLocator('iframe.published-page');
  const cancel = page.getByRole('button', { name: 'Annuler', exact: true });
  await controls.getByRole('button', { name: 'Vers B' }).click();
  await confirmation(page).waitFor();
  // The confirmation takes the keyboard: focus is on the safe choice, never on
  // the button that leaves the page.
  await cancel.and(page.locator(':focus')).waitFor();
  await page.keyboard.press('Tab');
  await confirmation(page).getByRole('button', { name: 'Valider' }).and(page.locator(':focus')).waitFor();
  await page.keyboard.press('Tab');
  await cancel.and(page.locator(':focus')).waitFor();
  // Escape cancels it, and focus goes back to the page the reader was reading.
  await page.keyboard.press('Escape');
  await confirmation(page).waitFor({ state: 'detached' });
  assert.equal(await frame(page).evaluate((element) => element === document.activeElement), true, 'focus did not return to the published frame');
  // The reader is unchanged: same document, same frame, same source.
  assert.equal(page.url(), destination(A));
  assert.equal(await frame(page).getAttribute('src'), source);
  assert.equal(await frameUrl(page, originOf(A) + '/index.html'), originOf(A) + '/index.html');
  assert.equal(await bundle(page, 'Bundle A').count(), 1);
});

test('destination-consent-enforced', { timeout: 90_000 }, async (t) => {
  // B requires its own consent: the shell opens the site, B's gate still runs
  // and B's consent is recorded before B's frame — the confirmation bypasses
  // nothing. Opening B records that consent without a click.
  const { page, trail } = await openBundles(t, {
    [A]: { html: aHtml },
    [B]: { html: bHtml, gate: () => ({ consentRequired: true }) },
  });
  await bundle(page, 'Bundle A').waitFor();
  await page.frameLocator('iframe.published-page').getByRole('button', { name: 'Vers B' }).click();
  await confirmation(page).waitFor();
  await page.getByRole('button', { name: 'Valider', exact: true }).click();
  await page.waitForURL(destination(B, '#target'));
  await bundle(page, 'Bundle B').waitFor();
  assert.deepEqual(trail.filter((entry) => entry.endsWith(B)), [`gate ${B}`, `grant ${B}`, `frame ${B}`]);
  assert.equal(await page.getByRole('button', { name: 'Autoriser la lecture' }).count(), 0);
});

test('pending-request-cannot-replace-target', { timeout: 90_000 }, async (t) => {
  const { page } = await openBundles(t, { [A]: { html: aHtml }, [B]: { html: bHtml }, [C]: { html: cHtml } });
  await bundle(page, 'Bundle A').waitFor();
  const controls = page.frameLocator('iframe.published-page');
  await controls.getByRole('button', { name: 'Vers B' }).click();
  await confirmation(page).waitFor();
  // A second request while one is pending never retargets the confirmation.
  await controls.getByRole('button', { name: 'Vers C' }).evaluate((button: HTMLButtonElement) => button.click());
  await delay(500);
  assert.equal(await confirmation(page).count(), 1);
  const text = await confirmationText(page);
  assert.ok(text.includes(B), `confirmation lost ${B}: ${text}`);
  assert.ok(!text.includes(C), `confirmation was retargeted to ${C}: ${text}`);
  assert.equal(page.url(), destination(A));
  // Displayed text alone could hide a retarget: accept and check where the tab
  // actually lands — B with its anchor, never the later C.
  await page.getByRole('button', { name: 'Valider', exact: true }).click();
  await page.waitForURL(destination(B, '#target'));
  await bundle(page, 'Bundle B').waitFor();
  assert.deepEqual(page.frames().filter((child) => child.url().startsWith(originOf(C))), [], 'the tab opened the replaced target');
});

test('stale-confirmation-rejected', { timeout: 90_000 }, async (t) => {
  // The explicit frame reload replaces the very frame that asked: the request was
  // bound to that window, so the confirmation leaves with it and the destination
  // is never left armed for a frame that is gone.
  const { page } = await openBundles(t, {
    [A]: { html: aHtml, gate: () => ({ commentsEnabled: true }) },
    [B]: { html: bHtml },
  }, { clock: true });
  await bundle(page, 'Bundle A').waitFor();
  await waitForEmptyComments(page);
  await page.frameLocator('iframe.published-page').getByRole('button', { name: 'Vers B' }).click();
  await confirmation(page).waitFor();
  assert.ok((await confirmationText(page)).includes(B), 'confirmation does not name the destination');
  // The reload control only arms with the agent-missing notice, whose wait runs
  // on the frame's own load event: advance the clock until it shows instead of
  // assuming the load already fired when the heading appeared.
  const reload = page.getByRole('button', { name: 'Recharger' });
  for (let step = 0; step < 40 && !(await reload.isVisible()); step += 1) {
    await page.clock.fastForward(1_000);
    await delay(50);
  }
  await reload.evaluate((button: HTMLButtonElement) => button.click());
  await confirmation(page).waitFor({ state: 'detached' });
  await delay(500);
  assert.equal(page.url(), destination(A));
  assert.equal(await page.getByRole('button', { name: 'Valider', exact: true }).count(), 0);
});

test('release-replacement-rejects-confirmation', { timeout: 90_000 }, async (t) => {
  // A renewal can replace the release under a pending confirmation (DL2): the
  // destination was armed against the release that is gone, so it is dropped and
  // the tab never leaves A.
  const replaced = 'b0000000-0000-4000-8000-000000000021';
  let next: Partial<Gate> = {};
  const { page } = await openBundles(t, { [A]: { html: aHtml, gate: () => next }, [B]: { html: bHtml } }, { clock: true });
  await bundle(page, 'Bundle A').waitFor();
  await page.frameLocator('iframe.published-page').getByRole('button', { name: 'Vers B' }).click();
  await confirmation(page).waitFor();
  next = { releaseId: replaced };
  await page.clock.fastForward(40_000);
  // The reader survives the replacement: its reactivation is the shell-side proof
  // that the new binding is in place, and the confirmation did not survive it.
  await shellState(page, 'reading-2');
  await confirmation(page).waitFor({ state: 'detached' });
  await delay(500);
  assert.equal(page.url(), destination(A));
  // The reader went on reading the same page on its new release.
  await bundle(page, 'Bundle A').waitFor();
});

test('lost-reading-rejects-confirmation', { timeout: 90_000 }, async (t) => {
  // Losing active reading — the release now needs consent again — invalidates the
  // pending confirmation: no navigation, and nothing left to confirm.
  let next: Partial<Gate> = {};
  const { page } = await openBundles(t, { [A]: { html: aHtml, gate: () => next }, [B]: { html: bHtml } }, { clock: true });
  await bundle(page, 'Bundle A').waitFor();
  await page.frameLocator('iframe.published-page').getByRole('button', { name: 'Vers B' }).click();
  await confirmation(page).waitFor();
  next = { consentRequired: true };
  // The renewal finds consent required again: reading stops until the shell
  // has recorded it anew (without a click).
  const granted = page.waitForRequest((request) => new URL(request.url()).pathname === '/reader-consents/grant');
  await Promise.all([granted, page.clock.fastForward(40_000)]);
  assert.equal(await confirmation(page).count(), 0);
  await delay(500);
  assert.equal(page.url(), destination(A));
});

test('invalid-request-ignored', { timeout: 90_000 }, async (t) => {
  const { page } = await openBundles(t, { [A]: { html: aHtml }, [B]: { html: bHtml } });
  await bundle(page, 'Bundle A').waitFor();
  const controls = page.frameLocator('iframe.published-page');
  // Receipt, not sending: the shell window records what it actually receives, so
  // the rejection below judges a request that ARRIVED and was dropped, not one
  // the bridge merely claims to have sent.
  await page.evaluate(() => {
    const seen: unknown[] = [];
    (window as unknown as { __navigationMessages: unknown[] }).__navigationMessages = seen;
    window.addEventListener('message', (event: MessageEvent) => { seen.push(event.data); });
  });
  // A message that IS delivered to the shell, but from another frame of the gate
  // origin (the bridge): the request is bound to the published frame's own
  // window, so it is dropped. A wrong targetOrigin would never be delivered by
  // the browser and would prove nothing about the shell.
  const bridge = page.frameLocator(`iframe[src="${originOf(A)}/_reader/bridge"]`);
  await bridge.locator('html').evaluate((_html, { origin, artifactId }) => {
    parent.postMessage({ type: 'pages.navigate.v1', artifactId, hash: '#target' }, origin);
  }, { origin: site, artifactId: B });
  const received = () => page.evaluate(() => {
    const seen = (window as unknown as { __navigationMessages?: unknown[] }).__navigationMessages ?? [];
    return seen.filter((data) => typeof data === 'object' && data !== null && (data as { type?: unknown }).type === 'pages.navigate.v1');
  });
  for (let attempt = 0; attempt < 50 && (await received()).length === 0; attempt += 1) await delay(100);
  assert.deepEqual(await received(), [{ type: 'pages.navigate.v1', artifactId: B, hash: '#target' }], 'the shell never received the bridge request');
  await delay(500);
  assert.equal(await confirmation(page).count(), 0);
  // A request carrying a field outside the closed shape is dropped whole.
  await controls.getByRole('button', { name: 'Champ en trop' }).click();
  await delay(500);
  assert.equal(await confirmation(page).count(), 0);
  assert.equal(page.url(), destination(A));
  // The handler still accepts a well-formed request afterwards.
  await controls.getByRole('button', { name: 'Vers B' }).click();
  await confirmation(page).waitFor();
  assert.ok((await confirmationText(page)).includes(B));
});

test('sandbox-unchanged', { timeout: 90_000 }, async (t) => {
  const { page } = await openBundles(t, { [A]: { html: aHtml } });
  await bundle(page, 'Bundle A').waitFor();
  const sandbox = await frame(page).getAttribute('sandbox');
  assert.equal(sandbox, 'allow-scripts allow-same-origin');
  // A navigable tab or a popup would be the whole contract gone.
  assert.ok(!(sandbox ?? '').includes('allow-top-navigation'), `top navigation granted: ${sandbox}`);
  assert.ok(!(sandbox ?? '').includes('allow-popups'), `popups granted: ${sandbox}`);
});

test('direct-top-navigation-blocked', { timeout: 90_000 }, async (t) => {
  const { page } = await openBundles(t, { [A]: { html: aHtml }, [B]: { html: bHtml } });
  await bundle(page, 'Bundle A').waitFor();
  const source = await frame(page).getAttribute('src');
  await page.frameLocator('iframe.published-page').getByRole('button', { name: 'Navigation haute' }).click();
  await delay(750);
  assert.equal(page.url(), destination(A));
  assert.equal(await frame(page).getAttribute('src'), source);
  assert.equal(await confirmation(page).count(), 0);
  assert.deepEqual(page.frames().filter((child) => child.url().startsWith(originOf(B))), []);
});

test('no-popup', { timeout: 90_000 }, async (t) => {
  const { page } = await openBundles(t, { [A]: { html: aHtml } });
  await bundle(page, 'Bundle A').waitFor();
  const opened = page.context().pages().length;
  await page.frameLocator('iframe.published-page').getByRole('button', { name: 'Ouvrir popup' }).click();
  await delay(500);
  assert.equal(page.context().pages().length, opened);
  // window.open is refused, not silently accepted and then ignored.
  assert.equal(await page.frameLocator('iframe.published-page').locator('body').getAttribute('data-opened'), 'true');
});

test('release-replacement-keeps-fragment', { timeout: 90_000 }, async (t) => {
  // Deferred DL2 leg: the renewal can replace the release under the reader. The
  // remounted frame must read the CURRENT shell fragment, not the mount-time
  // one the previous frame kept.
  const { page } = await openBundles(t, {
    [A]: { html: aHtml, gate: (visit) => visit === 1 ? {} : { releaseId: 'b0000000-0000-4000-8000-000000000021' } },
  }, { clock: true, hash: '#x' });
  await bundle(page, 'Bundle A').waitFor();
  assert.equal(await frame(page).getAttribute('src'), originOf(A) + '/index.html#x');
  await page.evaluate(() => { location.hash = '#y'; });
  assert.equal(await frameUrl(page, originOf(A) + '/index.html#y'), originOf(A) + '/index.html#y');
  // The mounted frame followed the fragment in place: its source is untouched.
  assert.equal(await frame(page).getAttribute('src'), originOf(A) + '/index.html#x');
  const replaced = page.waitForResponse((response) => response.url() === originOf(A) + '/index.html');
  await page.clock.fastForward(40_000);
  await replaced;
  await page.locator('iframe.published-page[src$="/index.html#y"]').waitFor();
  assert.equal(await frame(page).getAttribute('src'), originOf(A) + '/index.html#y');
});
