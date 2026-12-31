import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium, type Page } from 'playwright-core';
import { readerAgentPath, readerAgentTag, readerSelectionPath } from '../server/reader-agent-payload.ts';
import { readerLinkScript } from '../server/reader-links.ts';
import { readerAgentInsertion } from '../server/router.ts';
import { createShell } from '../shell/svelte/host.ts';
import { waitForEmptyComments } from './fixtures/reader-comments.ts';
import { browserOptions } from './fixtures/static-page/browser.ts';
import { rawBase, site } from './fixtures/v0/server-http.ts';

// Cross-bundle navigation qualification (DL4b + DL3). A published artifact can
// only ASK the shell to open another page: the request arms a shell-owned
// confirmation, and the tab moves in place only after an explicit « Ouvrir ».
// The artifact documents are served without the host's CSP sandbox on purpose:
// the iframe's own sandbox attribute must be the only thing standing between a
// published page and the tab it lives in.
const A = 'b0000000-0000-4000-8000-000000000011';
const B = 'b0000000-0000-4000-8000-000000000012';
const C = 'b0000000-0000-4000-8000-000000000013';

const originOf = (id: string) => `https://${id}.${rawBase}`;
const destination = (id: string, hash = '') => `${site}/p/${id}${hash}`;

// A published resource that answers well after its document: the frame's `load`
// event waits for it, so a document can post its request while that first load
// is still pending (see request-before-initial-load-survives).
const SLOW_ASSET = '/slow.svg';
const SLOW_ASSET_MS = 1_500;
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

// A's document for the initial-load leg: the reader clicks while a slow image
// keeps its `load` event pending.
const slowAHtml = aHtml + `<img id="slow" src="${SLOW_ASSET}" alt="">`;

// The anchor sits below a 3000 px spacer: finding it in the frame viewport after
// arrival proves the frame honoured the fragment, not just that the markup exists.
const bHtml = `<h1>Bundle B</h1><div style="height:3000px"></div><p id="target">Ancre cible</p>`;
const cHtml = `<h1>Bundle C</h1>`;

const bridgeHtml = `<script>
  parent.postMessage({type:'reader-nonce',nonce:'${'A'.repeat(43)}'}, '${site}');
  onmessage = () => parent.postMessage({type:'reader-active'}, '${site}');
</script>`;

type Gate = { releaseId: string; targetOrigin: string; consentRequired: boolean; commentsEnabled: boolean; confirmLinks?: boolean };
type PageSpec = { html: string; gate?: (visit: number) => Partial<Gate> };

const commentScope = { tenantId: 't1', workspaceId: 'w1' };

// The shell serves the real built bundle; only the published hosts and the
// comments mount are answered by the fixture. Two artifacts are enough to prove
// the contract: A asks, B is the destination, C is a competing request.
// The reader agent and selection bundle, served as the router serves them, built once per process.
let agentFiles: { agent: string; selection: string } | undefined;
function readerAgentFiles() {
  if (!agentFiles) {
    const agent = readFileSync(new URL(import.meta.resolve('@sentropic/design-system-review-core/agent'))).toString();
    const selection = readFileSync(new URL('../dist/selection.js', import.meta.url)).toString();
    agentFiles = { agent, selection: `((pagesParentOrigin)=>{${selection}\n})(${JSON.stringify(site)});` };
  }
  return agentFiles;
}

async function openBundles(t: TestContext, pages: Record<string, PageSpec>,
  { clock = false, hash = '', asks = true, agent = false }: { clock?: boolean; hash?: string; asks?: boolean; agent?: boolean } = {}) {
  const browser = await chromium.launch(await browserOptions(t));
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(20_000);
  const shell = createShell(site, rawBase, 'v0');
  const visits = new Map<string, number>();
  // Gate reads, consent grants and published loads, in the order they reach the hosts.
  const trail: string[] = [];
  await page.route('**/*', async (route) => {
    const request = route.request();
    const { origin, pathname, searchParams } = new URL(request.url());
    const pageId = searchParams.get('pageId');
    if (pathname === '/reader-gate') trail.push(`gate ${pageId}`);
    if (pathname === '/reader-consents/grant') trail.push(`grant ${(request.postDataJSON() as { pageId?: string }).pageId}`);
    if (pathname === '/index.html') trail.push(`frame ${new URL(origin).hostname.split('.')[0]}`);
    if (pathname === '/auth/me') return route.fulfill({ json: { displayName: 'Camille', approved: true } });
    if (pathname === '/reader-gate' && pageId && pages[pageId]) {
      const visit = (visits.get(pageId) ?? 0) + 1;
      visits.set(pageId, visit);
      return route.fulfill({ json: {
        releaseId: pageId, targetOrigin: originOf(pageId), consentRequired: false, commentsEnabled: false, ...(asks && { confirmLinks: true }),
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
    if (agent && pathname === readerAgentPath) return route.fulfill({ contentType: 'text/javascript', body: readerAgentFiles().agent });
    if (agent && pathname === readerSelectionPath) return route.fulfill({ contentType: 'text/javascript', body: readerAgentFiles().selection });
    // A resource the browser waits for before it fires the frame's `load` event.
    if (pathname === SLOW_ASSET) {
      await delay(SLOW_ASSET_MS);
      return route.fulfill({ contentType: 'image/svg+xml', body: SLOW_ASSET_BODY });
    }
    const publishedId = Object.keys(pages).find((id) => origin === originOf(id) && pathname === '/index.html');
    if (publishedId) {
      // As in production: the router's link script is inserted ahead of the page's own scripts.
      const bytes = Buffer.from(pages[publishedId].html);
      const { offset, bytes: tag } = readerAgentInsertion(bytes, readerLinkScript(site) + (agent ? readerAgentTag : ''));
      return route.fulfill({ contentType: 'text/html', body: Buffer.concat([bytes.subarray(0, offset), tag, bytes.subarray(offset)]) });
    }
    const response = await shell.render(pathname, pathname.startsWith('/p/') ? pathname.slice(3) : undefined);
    return response ? route.fulfill({ body: Buffer.from(await response.arrayBuffer()), headers: Object.fromEntries(response.headers) }) : route.abort();
  });
  if (clock) await page.clock.install();
  await page.goto(destination(A, hash));
  return { page, trail };
}

const frame = (page: Page) => page.locator('iframe.published-page');
const bundle = (page: Page, heading: string) => page.frameLocator('iframe.published-page').getByRole('heading', { name: heading });
const confirmation = (page: Page) => page.locator('.reader-navigation');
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

test('a click opens the other page at once, and a script opens nothing without a click', { timeout: 90_000 }, async (t) => {
  const forged = aHtml + `<p id="state"></p><script>let runs = 0; setInterval(() => { runs += 1;
    post({type:'pages.navigate.v1', artifactId:'${C}', hash:''});
    document.getElementById('state').textContent = 'runs ' + (runs > 2 ? 'many' : 'few'); }, 300);</script>`;
  // Playwright counts every locator as a gesture: nothing touches the page before the wait is over.
  const quiet = await openBundles(t, { [A]: { html: forged }, [C]: { html: cHtml } }, { asks: false });
  await delay(4_000);
  assert.equal(quiet.page.url(), destination(A), 'a script of the page moved the tab without a click');
  // The script did run and the shell did listen: the same request passes on the first gesture.
  await quiet.page.locator('iframe.published-page').click({ position: { x: 5, y: 5 } });
  await quiet.page.waitForURL(destination(C));

  const { page } = await openBundles(t, { [A]: { html: aHtml }, [B]: { html: bHtml } }, { asks: false });
  await bundle(page, 'Bundle A').waitFor();
  await page.frameLocator('iframe.published-page').getByRole('button', { name: 'Vers B' }).click();
  await page.waitForURL(destination(B, '#target'));
  await bundle(page, 'Bundle B').waitFor();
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
  // The reader clicks while a slow image holds the document's own `load` event. That first load is the initial document, not a
  // replacement: the confirmation must survive it, or a slow resource silently
  // drops a destination the reader can already see.
  const { page } = await openBundles(t, { [A]: { html: slowAHtml }, [B]: { html: bHtml } });
  await page.frameLocator('iframe.published-page').getByRole('button', { name: 'Vers B' }).click();
  await confirmation(page).waitFor();
  assert.ok((await confirmationText(page)).includes(B), 'confirmation does not name the destination');
  const readyState = () => page.frameLocator('iframe.published-page').locator('html').evaluate(() => document.readyState);
  assert.notEqual(await readyState(), 'complete', 'the fixture resource did not delay the frame load');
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
  assert.equal(await cancel.evaluate((element) => element === document.activeElement), true, 'focus did not land on Annuler');
  // Escape cancels it, and focus goes back to the page the reader was reading.
  await page.keyboard.press('Escape');
  await confirmation(page).waitFor({ state: 'detached' });
  assert.equal(await frame(page).evaluate((element) => element === document.activeElement), true, 'focus did not return to the published frame');
  // The explicit button cancels the same way.
  await controls.getByRole('button', { name: 'Vers B' }).click();
  await confirmation(page).waitFor();
  await cancel.click();
  await confirmation(page).waitFor({ state: 'detached' });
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
  await controls.getByRole('button', { name: 'Vers C' }).click();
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
  await reload.click();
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

test('a timed request gets nothing from header, Comments, panel or reader-key gestures, and nothing while a comment tool is armed', { timeout: 90_000 }, async (t) => {
  const timed = aHtml + `<button id="armed" onpointerdown="post({type:'pages.navigate.v1', artifactId:'${C}', hash:''});post({type:'pages.open-link.v1', url:'https://outside.example/armed'})">Armed</button>` +
    `<script>setTimeout(() => { post({type:'pages.navigate.v1', artifactId:'${C}', hash:''});
    post({type:'pages.open-link.v1', url:'https://outside.example/timed'}); }, 2500);</script>`;
  const { page } = await openBundles(t, {
    [A]: { html: timed, gate: () => ({ commentsEnabled: true }) },
    [B]: { html: bHtml },
    [C]: { html: cHtml },
  }, { asks: false, agent: true });
  await waitForEmptyComments(page);
  await page.mouse.click(720, 16);
  const comments = page.locator('.reader-surface .site-control[aria-expanded]:not([aria-haspopup])');
  await comments.click();
  for (let attempt = 0; attempt < 50 && await comments.getAttribute('aria-expanded') !== 'true'; attempt += 1) await delay(100);
  assert.equal(await comments.getAttribute('aria-expanded'), 'true', 'the panel did not open');
  // The selection agent is served, so opening the panel arms the block tool.
  await page.getByText('Clique sur un bloc ou sélectionne du texte.').waitFor();
  // A click inside the panel itself is a gesture in the reader window: it spends nothing.
  await page.locator('.st-review-panel header').click();
  await page.keyboard.press('Tab');
  await delay(3500);
  assert.equal(page.url(), destination(A), 'a gesture in the reader moved the tab');
  assert.equal(page.context().pages().length, 1, 'a timed post opened a tab');
  // Comment mode: while the block tool is armed, a control that asks already
  // on pointerdown — proof and request both reaching the reader — opens
  // nothing, and neither does a click on a page control.
  await page.frameLocator('iframe.published-page').getByRole('button', { name: 'Armed' }).click();
  await delay(700);
  assert.equal(page.url(), destination(A), 'a request while a comment tool is armed moved the tab');
  assert.equal(page.context().pages().length, 1, 'a request while a comment tool is armed opened a tab');
  await page.frameLocator('iframe.published-page').getByRole('button', { name: 'Vers B' }).click();
  await delay(700);
  assert.equal(page.url(), destination(A), 'a click while a comment tool is armed moved the tab');
  assert.equal(page.context().pages().length, 1);
  // Escape leaves the pick the armed tool made (or closes the panel), then close the panel.
  await page.keyboard.press('Escape');
  await delay(300);
  if (await comments.getAttribute('aria-expanded') === 'true') await comments.click();
  for (let attempt = 0; attempt < 50 && await comments.getAttribute('aria-expanded') !== 'false'; attempt += 1) await delay(100);
  assert.equal(await comments.getAttribute('aria-expanded'), 'false', 'the panel did not close');
  // A true click in the page, within a second of a header click, opens at once.
  await page.mouse.click(720, 16);
  await page.frameLocator('iframe.published-page').getByRole('button', { name: 'Vers B' }).click();
  await page.waitForURL(destination(B, '#target'));
  await bundle(page, 'Bundle B').waitFor();
});

test('enter on a button inside the page opens the other page', { timeout: 90_000 }, async (t) => {
  const { page } = await openBundles(t, { [A]: { html: aHtml }, [B]: { html: bHtml } }, { asks: false });
  await bundle(page, 'Bundle A').waitFor();
  await page.frameLocator('iframe.published-page').getByRole('button', { name: 'Vers B' }).press('Enter');
  await page.waitForURL(destination(B, '#target'));
  await bundle(page, 'Bundle B').waitFor();
});
