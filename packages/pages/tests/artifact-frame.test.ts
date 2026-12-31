import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer, type Socket } from 'node:net';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { encodeAnchor, FRAME_PROTOCOL } from '@sentropic/design-system-review-core';
import { createAnnotationRevision, createCommentRevision, createThreadStructureRevision } from '@sentropic/comments';
import { validateD1Creation, BODY_CODEC, ATTRIBUTION } from '../server/comments/validate-d12.ts';
import { COMMENTS_CAPACITY } from '../server/comments/comments.ts';
import { createPagesServer } from '../server/app.ts';
import { encodePin, readPin, type Point } from '../core/src/review/anchor.ts';
import { chromium, type Browser, type Page } from 'playwright-core';
import { readerLinkScript } from '../server/reader-links.ts';
import { readerHeaderScript } from '../server/reader-header-script.ts';
import { readerAgentTag } from '../server/reader-agent-payload.ts';
import { rawCsp, readerAgentInsertion } from '../server/router.ts';
import { createShell } from '../shell/svelte/host.ts';
import { browserOptions } from './fixtures/static-page/browser.ts';
import { waitForEmptyComments } from './fixtures/reader-comments.ts';
import { checkReaderDownloads } from './fixtures/reader-downloads.ts';
import { client, rawBase, site } from './fixtures/v0/server-http.ts';

test('Chromium allows the Pages shell and refuses a foreign frame ancestor', async (t) => {
  let browser: Browser | undefined;
  t.after(() => browser?.close());
  browser = await chromium.launch(await browserOptions(t));
  const page = await browser.newPage();
  const rawUrl = `https://b0000000-0000-4000-8000-000000000001.${rawBase}/index.html`;
  const foreign = 'https://foreign.example.test';
  // The DB suite checks that the authorized raw response carries this
  // policy. Here Chromium evaluates that policy under each frame ancestor.
  await page.route('**/*', (route) => route.request().url() === rawUrl ?
    route.fulfill({ contentType: 'text/html', body: '<h1>Published page</h1>',
      headers: { 'Content-Security-Policy': rawCsp(site) } }) :
    route.fulfill({ contentType: 'text/html', body: `<iframe src="${rawUrl}"></iframe>` }));

  await page.goto(site);
  assert.equal(await page.frameLocator('iframe').getByRole('heading', { name: 'Published page' }).count(), 1);
  const blocked = page.waitForEvent('console', (message) => message.type() === 'error' && /frame-ancestors/.test(message.text()));
  await page.goto(foreign);
  assert.match((await blocked).text(), /frame-ancestors/);
});

const id = 'b0000000-0000-4000-8000-000000000001';
const raw = `https://${id}.${rawBase}`;
const attackerUrl = `${raw}/attacker.html`;
const polishScope = { tenantId: 't1', workspaceId: 'w1' };
const resource = () => ({ scope: polishScope, namespace: 'artifacts', kind: 'artifact', id });

async function selectionScript() {
  const body = await readFile(new URL('../dist/selection.js', import.meta.url));
  return { contentType: 'text/javascript; charset=utf-8', body: `((pagesParentOrigin)=>{${body}\n})(${JSON.stringify(site)});` };
}

async function addFromBar(page: import('playwright-core').Page, legacy = false) {
  // The header is clickable before the frame loads. A count belongs to the settled listing.
  await page.getByRole('button', { name: /^Commentaires, \d+ fils? ouverts?$/ }).click();
  if (legacy) {
    const block = page.getByRole('button', { name: 'Bloc', exact: true });
    await block.waitFor();
    assert.equal(await page.getByRole('dialog', { name: 'Ajouter un commentaire' }).count(), 0);
    await block.click();
  } else await page.locator('.review-tools button[aria-pressed=true]').waitFor();
}

async function openReviewPage(t: TestContext, inlineScript = '', head = '', failAgent?: 'first' | 'always', published?: Buffer, script?: string) {
  const browser = await chromium.launch(await browserOptions(t));
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  const shell = createShell(site, rawBase, 'v0');
  const agent = await readFile(new URL(import.meta.resolve('@sentropic/design-system-review-core/agent')));
  let releaseId = id;
  let pageLoads = 0;
  let bridgeLoads = 0;
  const commentWrites: string[] = [];
  await page.route('**/*', async (route) => {
    const request = route.request();
    const { origin, pathname } = new URL(request.url());
    if (pathname.startsWith('/api/comments/') && request.method() !== 'GET') {
      commentWrites.push(`${request.method()} ${pathname}`);
      return route.abort();
    }
    if (pathname === '/auth/me') return route.fulfill({ json: { displayName: 'Camille', approved: true } });
    if (pathname === '/reader-gate') return route.fulfill({ json: { releaseId, targetOrigin: raw, consentRequired: false, commentsEnabled: true } });
    if (pathname === '/reader-activation') return route.fulfill({ json: { targetOrigin: raw } });
    if (pathname.endsWith('/context')) return route.fulfill({ json: {
      releaseId, principal: 'camille', canComment: true, lifecycle: true,
      scope: polishScope, resource: resource(), bodyCodec: BODY_CODEC, attribution: ATTRIBUTION,
    } });
    if (pathname.endsWith('/threads/by-resource')) return route.fulfill({ json: { records: [], nextCursor: null } });
    if (origin === raw && pathname === '/_reader/bridge') {
      bridgeLoads += 1;
      return route.fulfill({ contentType: 'text/html', body: `<script>
      parent.postMessage({type:'reader-nonce',nonce:'${'A'.repeat(43)}'}, '${site}');
      onmessage = () => parent.postMessage({type:'reader-active'}, '${site}');</script>` });
    }
    if (origin === raw && (pathname === '/_reader/agent.js' || (failAgent && pathname === '/_reader/selection.js'))) {
      if (failAgent === 'always' || (failAgent === 'first' && pageLoads === 1)) return route.abort();
      if (pathname === '/_reader/selection.js') return route.fulfill(await selectionScript());
      return route.fulfill({ contentType: 'text/javascript; charset=utf-8', body: agent });
    }
    if (script && origin === raw && pathname === '/app.js') return route.fulfill({ contentType: 'text/javascript', body: script });
    if (request.url() === attackerUrl) return route.fulfill({ contentType: 'text/html',
      body: await readFile(new URL('./fixtures/review/attacker.html', import.meta.url)) });
    if (origin === raw && pathname === '/index.html') {
      pageLoads += 1;
      return route.fulfill({ contentType: 'text/html', body: published ??
      `<head>${failAgent ? readerAgentTag : ''}${head}</head><h1 data-anchor-id="heading">Published page</h1>${inlineScript}` +
      (failAgent ? '' : '<script defer src="/_reader/agent.js"></script>'),
      headers: { 'Content-Security-Policy': rawCsp(site) } });
    }
    const response = await shell.render(pathname, id);
    return response ? route.fulfill({ body: Buffer.from(await response.arrayBuffer()), headers: Object.fromEntries(response.headers) }) : route.abort();
  });
  await page.clock.install();
  await page.goto(`${site}/p/${id}`);
  await waitForEmptyComments(page);
  return {
    page, commentWrites,
    arm: () => addFromBar(page,true),
    heading: page.frameLocator('iframe.published-page').getByRole('heading', { name: 'Published page' }),
    composer: page.getByRole('dialog', { name: 'Ajouter un commentaire' }),
    changeRelease: () => { releaseId = 'b0000000-0000-4000-8000-000000000002'; },
    frameLoads: () => pageLoads,
    bridgeLoads: () => bridgeLoads,
  };
}

test('opening comments before the first frame load keeps the panel open without starting a capture', async (t) => {
  const { page, composer, commentWrites } = await openReviewPage(t);
  let release!: () => void;
  const resume = new Promise<void>(resolve => { release = resolve; });
  // Activation now requests the listing independently of the frame. Hold
  // both responses to exercise a click while the count is still unknown.
  await page.route(/\/(?:_reader\/agent\.js|threads\/by-resource)(?:\?|$)/, async route => {
    await resume;
    await route.fallback();
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: 'Commentaires, chargement' }).click();
  release();
  await page.getByRole('button', { name: 'Commentaires, 0 fil ouvert', expanded: true }).waitFor();
  await page.getByRole('button', { name: 'Bloc', exact: true }).waitFor();
  assert.equal(await composer.count(), 0);
  assert.deepEqual(commentWrites, []);
});

test('the visible review frame opens a composer and rebinds after navigation', { timeout: 60_000 }, async (t) => {
  const { page, arm, heading, composer, changeRelease } = await openReviewPage(t);
  const pick = async () => {
    await arm();
    await heading.click();
    await composer.getByRole('textbox').waitFor();
    await composer.getByRole('button', { name: 'Annuler' }).click();
  };
  await pick();
  await page.frame({ url: raw + '/index.html' })!.goto(raw + '/index.html');
  await pick();
  changeRelease();
  await Promise.all([page.waitForResponse(raw + '/index.html'), page.clock.fastForward(40_000)]);
  await pick();
  assert.equal(await page.getByText('La sélection est indisponible sur cette page.').count(), 0);
});

test('a link picked for a comment opens the composer, not the link', { timeout: 60_000 }, async (t) => {
  const { page, arm, composer } = await openReviewPage(t, '', readerLinkScript(site) +
    '<style>a{display:block}</style><body><a data-anchor-id="link" href="https://outside.example/">A link</a>');
  const link = page.frameLocator('iframe.published-page').getByRole('link', { name: 'A link' });
  await link.waitFor({ timeout: 30_000 });
  await arm();
  await link.click();
  await composer.getByRole('textbox').waitFor();
  assert.equal(page.context().pages().length, 1);
  await composer.getByRole('button', { name: 'Annuler' }).click();
  // Without a pick the same click is the link's again.
  await Promise.all([page.waitForEvent('popup'), link.click()]);
});

// Pages whose head ends beyond the 64 KiB the server looks at. `before` is what precedes the agent.
const filler = 'x'.repeat(200 * 1024);
function publishedWithAgent(before: string, after: string) {
  const stored = Buffer.from(before + after);
  const { offset, bytes } = readerAgentInsertion(stored);
  assert.equal(offset, before.length);
  return Buffer.concat([stored.subarray(0, offset), bytes, stored.subarray(offset)]);
}

test('a page with a 200 KB module in its head can be commented, and the module sees its own DOM', { timeout: 60_000 }, async (t) => {
  const { page, arm, heading, composer } = await openReviewPage(t, '', '', undefined, publishedWithAgent('<!doctype html><head>',
    `<title>t</title><script type="module">/*${filler}*/
    document.querySelector('h1').dataset.seen = document.body.children.length;</script></head><h1 data-anchor-id="heading">Published page</h1>`));
  await page.frameLocator('iframe.published-page').locator('h1[data-seen="1"]').waitFor();
  await arm();
  await heading.click();
  await composer.getByRole('textbox').waitFor();
});

test('a page whose deferred script writes its content after a long head can be commented', { timeout: 60_000 }, async (t) => {
  const { page, arm, heading, composer } = await openReviewPage(t, '', '', undefined, publishedWithAgent('<!doctype html><head>',
    `<title>t</title><style>/*${filler}*/</style><script defer src="/app.js"></script></head><main></main>`),
  `const seen = document.body.children.length;
    document.querySelector('main').innerHTML = '<h1 data-anchor-id="heading" data-seen="' + seen + '">Published page</h1>';`);
  await page.frameLocator('iframe.published-page').locator('h1[data-seen="1"]').waitFor();
  await arm();
  await heading.click();
  await composer.getByRole('textbox').waitFor();
});

async function exhaustHandshake(page: Page) {
  // Step through both attempts. A single clock jump would only start the retry.
  await page.clock.fastForward(3_000);
  await page.clock.fastForward(2_000);
  assert.equal(await page.locator('.reader-agent-missing').count(),0);
  await page.clock.fastForward(1_000);
}

test('a failed agent download shows the selection-unavailable message', { timeout: 60_000 }, async (t) => {
  const { page } = await openReviewPage(t, '', '', 'always');
  const frame = page.locator('iframe.published-page');
  const heading = page.frameLocator('iframe.published-page').getByRole('heading', { name: 'Published page' });
  await heading.waitFor();
  await exhaustHandshake(page);
  await page.getByText('La sélection est indisponible sur cette page.').waitFor();
  const banner = page.locator('.reader-agent-missing');
  assert.equal(await banner.count(), 1);
  // The notice takes layout space above the published page instead of
  // overlaying it: it never covers the page's own heading, on desktop or phone.
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 800 });
    const bannerBox = await banner.boundingBox();
    const frameBox = await frame.boundingBox();
    const headingBox = await heading.boundingBox();
    assert.ok(bannerBox && frameBox && headingBox);
    assert.ok(bannerBox.y + bannerBox.height <= frameBox.y + 1,
      `notice should end above the frame at ${width}px (${bannerBox.y + bannerBox.height} vs ${frameBox.y})`);
    const apart = bannerBox.y + bannerBox.height <= headingBox.y || headingBox.y + headingBox.height <= bannerBox.y
      || bannerBox.x + bannerBox.width <= headingBox.x || headingBox.x + headingBox.width <= bannerBox.x;
    assert.ok(apart, `notice must not intersect the page heading at ${width}px`);
  }
  // Independent frame-sizing check on the phone viewport: the notice takes
  // layout space, but the frame must still occupy the whole available reader
  // space — the reader height minus the notice's outer height (margins
  // included) minus the comment layer's reserved space — read from the DOM
  // instead of hard-coding sizes, within 1 px. This cannot pass with a
  // compressed frame whatever the notice does.
  await page.setViewportSize({ width: 360, height: 800 });
  const outerHeight = (element: Element) => {
    const style = getComputedStyle(element);
    const rect = element.getBoundingClientRect();
    return rect.height + (Number.parseFloat(style.marginTop) || 0) + (Number.parseFloat(style.marginBottom) || 0);
  };
  const readerBox = await page.locator('.reader').boundingBox();
  const phoneFrame = await frame.boundingBox();
  const noticeOuter = await banner.evaluate(outerHeight);
  // The comment layer always reserves space below the frame for its flow row
  // (empty on a blocked page, but its margin still sizes the grid `auto` row).
  const reserved = await page.locator('.reader-review .st-review-layer__flow').evaluate(outerHeight);
  assert.ok(readerBox && phoneFrame);
  assert.ok(Math.abs(phoneFrame.height - (readerBox.height - noticeOuter - reserved)) <= 1,
    `published frame should fill the reader minus the notice and the comment layer's reserved space (${phoneFrame.height}px vs ${readerBox.height}px - ${noticeOuter}px - ${reserved}px)`);
});

test('dismissing the selection-unavailable banner hides it for the page view', { timeout: 60_000 }, async (t) => {
  const { page } = await openReviewPage(t, '', '', 'always');
  await page.frameLocator('iframe.published-page').getByRole('heading', { name: 'Published page' }).waitFor();
  await exhaustHandshake(page);
  const banner = page.getByText('La sélection est indisponible sur cette page.');
  await banner.waitFor();
  await page.getByRole('button', { name: 'Fermer' }).click();
  assert.equal(await banner.count(), 0);
  // No re-arm happens in the same view, so a further wait must not re-show it.
  await page.clock.fastForward(10_000);
  assert.equal(await banner.count(), 0);
});

test('reloading the frame re-arms the wait and a handshake clears the banner', { timeout: 60_000 }, async (t) => {
  const { page, frameLoads, bridgeLoads } = await openReviewPage(t, '', '', 'first');
  await page.frameLocator('iframe.published-page').getByRole('heading', { name: 'Published page' }).waitFor();
  await exhaustHandshake(page);
  const banner = page.getByText('La sélection est indisponible sur cette page.');
  await banner.waitFor();
  assert.equal(frameLoads(), 1);
  assert.equal(bridgeLoads(), 1);
  // The reload targets only the published frame: the bridge keeps its load.
  await page.getByRole('button', { name: 'Recharger' }).click();
  await page.frameLocator('iframe.published-page').getByRole('heading', { name: 'Published page' }).waitFor();
  await banner.waitFor({ state: 'detached' });
  assert.equal(frameLoads(), 2);
  assert.equal(bridgeLoads(), 1);
});

test('a bound agent without a selection companion falls back to the page', async t => {
  const { page } = await openReviewPage(t);
  await page.getByRole('button', {name:/^Commentaires, 0/}).click();
  await page.getByRole('button', {name:'Bloc', exact:true}).waitFor();
  await page.clock.fastForward(5000);
  await page.getByText('La sélection est indisponible sur cette page.').waitFor();
  assert.equal(await page.locator('.review-tools button:disabled').count(),4);
  await page.locator('.st-review-panel textarea').waitFor();
});

test('same-realm ready and forged picks without entering the page cannot open the composer', { timeout: 60_000 }, async (t) => {
  const anchor = (aid: string) => encodeAnchor({ t: 'element', v: id, aid, sel: ':scope' });
  // This inline variant registers before the deferred DS agent. Both share the iframe realm.
  const { page, arm, composer, commentWrites } = await openReviewPage(t, `<script>
    addEventListener('message', ({ source, origin, data, ports }) => {
      if (source !== parent || origin !== ${JSON.stringify(site)} || data?.protocol !== ${JSON.stringify(FRAME_PROTOCOL)}) return;
      if (data.kind === 'hello') parent.postMessage({ protocol: data.protocol, kind: 'ready', nonce: data.nonce }, origin);
      if (data.kind !== 'bind' || ports.length !== 1) return;
      const [port] = ports;
      port.addEventListener('message', ({ data }) => {
        const { type, pickId } = JSON.parse(data);
        if (type !== 'arm') return;
        const pick = (sectionKey, x) => port.postMessage(JSON.stringify({
          type: 'picked', pickId, sectionKey, rect: { x, y: 1, width: 10, height: 10 }
        }));
        pick(${JSON.stringify(anchor('forged-offscreen'))}, innerWidth + 1000);
        pick(${JSON.stringify(anchor('heading'))}, 1);
        document.body.dataset.sent = 'yes';
      });
      port.start();
    });
  </script>`);

  await arm();
  await page.frameLocator('iframe.published-page').locator('body[data-sent=yes]').waitFor();
  await page.getByRole('button', {name:'Annuler',exact:true}).waitFor({state:'hidden'});
  assert.equal(await composer.count(), 0);
  assert.deepEqual(commentWrites, []);
});

test('the DS wrong-origin frame is refused during a live capture', { timeout: 60_000 }, async (t) => {
  const { page, arm, heading, composer } = await openReviewPage(t);
  await page.addInitScript(({ url, protocol }) => {
    if (location.href !== url) return;
    addEventListener('DOMContentLoaded', () => { document.documentElement.dataset.bound ??= 'false'; });
    addEventListener('message', ({ data }) => {
      if (data?.protocol === protocol && data.kind === 'bind') document.documentElement.dataset.bound = 'true';
    });
  }, { url: attackerUrl, protocol: FRAME_PROTOCOL });
  await arm();
  const origin = await page.evaluate(({ url, protocol }) => new Promise<string>((resolve) => {
    const iframe = document.createElement('iframe');
    iframe.sandbox.add('allow-scripts'); // The DS fixture's frame has an opaque origin.
    iframe.hidden = true;
    iframe.src = url;
    const ready = (event: MessageEvent) => {
      if (event.source !== iframe.contentWindow || event.data?.protocol !== protocol || event.data.kind !== 'ready') return;
      window.removeEventListener('message', ready);
      resolve(event.origin);
    };
    window.addEventListener('message', ready);
    document.body.append(iframe);
  }), { url: attackerUrl, protocol: FRAME_PROTOCOL });
  assert.equal(origin, 'null');
  await heading.click();
  await composer.getByText('Titre de la page', { exact: true }).waitFor();
  assert.equal(await page.frameLocator(`iframe[src="${attackerUrl}"]`).locator('html').getAttribute('data-bound'), 'false');
});

// Pages comments polish: mock-backed listing for the reader CommentLayer.
// The shell serves the real built bundle; only the comments mount is
// stubbed (context, by-resource/thread listings, lifecycle, labels), with
// mutable scenario state for resolve/reopen legs.
const polishAnnotationId = '11111111-0000-4000-8000-000000000001';
const polishThreadId = '22222222-0000-4000-8000-000000000001';
const polishCommentId = '33333333-0000-4000-8000-000000000001';

type PolishAnchor = 'aid' | 'sel';
const probeBrowsers = new WeakMap<TestContext, Browser>();

async function openCommentsProbe(t: TestContext, options: {
  anchor: PolishAnchor;
  lifecycle: 'open' | 'closed';
  commentsEnabled?: boolean;
  canComment?: boolean;
  selection?: boolean;
  hasTouch?: boolean;
  isMobile?: boolean;
  tall?: boolean;
  viewport?: { width: number; height: number };
  pageTitle?: string;
  canShare?: boolean;
  canDelete?: boolean;
  // Serve an artifacts account, so the reader header opens the Versions
  // dialog (ArtifactPublication) instead of the publish-only dialog.
  artifacts?: boolean;
  // Number of distinct open threads the probe serves (default 1).
  openThreads?: number;
  shapes?: string[];
  surfaceKey?: string;
  surfaceKeys?: string[];
  companion?: 'delayed' | 'missing';
  // Extra delay before the by-resource listing answers, so a test can
  // observe the header while the first listing is still in flight.
  delayThreadsByResourceMs?: number;
  published?: Buffer | (() => Buffer);
  publishedType?: string;
  header?: {
    key?: string | (() => string);
    releaseId?: () => string;
    colorScheme?: 'light' | 'dark';
    standalone?: boolean;
    readOnly?: boolean;
    consentRequired?: boolean;
    gateError?: boolean;
    setup?: (page: Page) => Promise<unknown>;
  };
  failAgent?: 'abort' | '404';
  // Fail the comments context call, so no client is ever opened.
  contextFails?: boolean;
  // Fail the by-resource listing, so the first list() rejects.
  byResourceFails?: boolean;
  // Fail only the first listings, or the first contexts, this many.
  failedListings?: number;
  failedContexts?: number;
  // What one listing (1, 2...) answers in place of openThreads, and after how long.
  listing?: (n: number) => { threads: number; delayMs?: number; resume?: Promise<void>; fails?: boolean };
  // Answer the context with a different release, so no listing is issued.
  releaseMismatch?: boolean;
}) {
  let browser = probeBrowsers.get(t);
  if (!browser) {
    const instance = await chromium.launch(await browserOptions(t));
    probeBrowsers.set(t, instance);
    t.after(async () => {
      for (const context of instance.contexts()) await context.close();
      await instance.close();
    });
    browser = instance;
  } else {
    // Each probe supersedes the last fixture in the same test.
    for (const context of browser.contexts()) await context.close();
  }
  const page = await browser.newPage({ locale: 'fr-CA', viewport: options.viewport, hasTouch: options.hasTouch, isMobile: options.isMobile,
    colorScheme: options.header?.colorScheme });
  if (options.header) page.on('pageerror', error => t.diagnostic(error.message));
  if (options.viewport) await page.setViewportSize(options.viewport);
  page.setDefaultTimeout(8000);
  const shell = createShell(site, rawBase, 'v0');
  const agent = await readFile(new URL(import.meta.resolve('@sentropic/design-system-review-core/agent')));
  const commentsEnabled = options.commentsEnabled ?? true;
  let closed = options.lifecycle === 'closed';
  let listings = 0;
  let contexts = 0;
  const sectionKey = () => options.anchor === 'aid'
    ? encodeAnchor({ t: 'element', v: id, aid: 'heading', sel: ':scope' })
    : encodeAnchor({ t: 'element', v: id, sel: 'p:nth-of-type(1)' });
  const threadCount = options.openThreads ?? 1;
  const threads = Array.from({ length: threadCount }, (_, index) => {
    const suffix = String(index + 1).padStart(12, '0');
    return {
      annotationId: `11111111-0000-4000-8000-${suffix}`,
      threadId: `22222222-0000-4000-8000-${suffix}`,
      commentId: `33333333-0000-4000-8000-${suffix}`,
    };
  });
  await page.route('**/*', async (route) => {
    const request = route.request();
    const { origin, pathname } = new URL(request.url());
    if (pathname.endsWith('/context') && pathname.startsWith('/api/comments/')) {
      if ((contexts += 1) <= (options.failedContexts ?? 0) || options.contextFails) {
        return route.fulfill({ status: 503, json: { code: 'unavailable' } });
      }
      const contextRelease = options.releaseMismatch ? 'b0000000-0000-4000-8000-000000000002' : id;
      return route.fulfill({ json: {
        releaseId: contextRelease, principal: 'camille', canComment: options.canComment ?? true, lifecycle: true,
        scope: polishScope, resource: resource(),
        bodyCodec: { format: 'text', codecId: 'plain-v1', specDigest: 'd', extensions: [] },
        attribution: { variant: 'authenticated-human', assertionClass: 'human', evidence: 'reader-consent' },
      } });
    }
    if (pathname.endsWith('/threads/by-resource')) {
      if ((listings += 1) <= (options.failedListings ?? 0) || options.byResourceFails) {
        return route.fulfill({ status: 503, json: { code: 'unavailable' } });
      }
      const { threads: shown, delayMs, resume, fails } = options.listing?.(listings) ?? {
        threads: threadCount, delayMs: options.delayThreadsByResourceMs, resume: undefined, fails: false,
      };
      if (fails) return route.fulfill({ status: 503, json: { code: 'unavailable' } });
      if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
      if (resume) await resume;
      return route.fulfill({ json: { records: threads.slice(0, shown).flatMap((thread, index) => [
        { kind: 'annotation-revision', annotationId: thread.annotationId, secondary: [],
          visualAnchors: [{ shapeId: options.shapes?.[index],
            anchor: { kind: 'ui', resource: resource(), surfaceKey: options.surfaceKeys?.[index] ?? options.surfaceKey ?? sectionKey(), renderVersion: id } }], hash: `ah${index + 1}` },
        { kind: 'thread-structure-revision', threadId: thread.threadId, annotationId: thread.annotationId, hash: `sh${index + 1}` },
      ]), nextCursor: null } });
    }
    if (pathname.endsWith('/comments')) {
      const requested = pathname.split('/threads/')[1]?.split('/comments')[0];
      const thread = threads.find((entry) => entry.threadId === requested) ?? threads[0];
      return route.fulfill({ json: { records: [
        { kind: 'comment-revision', commentId: thread.commentId, threadId: thread.threadId, parentCommentId: null,
          body: { text: 'Great heading' }, provenance: { registration: { principal: 'camille', registeredAt: Date.now() } }, hash: 'ch1' },
      ], nextCursor: null } });
    }
    if (pathname.endsWith('/lifecycle') && request.method() === 'GET') {
      return route.fulfill({ json: {
        records: closed ? [{ kind: 'lifecycle-event', hash: 'lh1', action: 'archive' }] : [], nextCursor: null } });
    }
    if (pathname.endsWith('/lifecycle') && request.method() === 'POST') {
      closed = (request.postDataJSON() as { action?: string } | null)?.action !== 'restore';
      return route.fulfill({ json: { hash: 'lh9' } });
    }
    if (pathname.endsWith('/labels')) return route.fulfill({ json: { camille: 'Camille' } });
    if (pathname === '/auth/me') return route.fulfill({ json: { displayName: 'Camille', approved: true,
      ...(options.header?.readOnly ? { readOnly: true } : {}),
      ...(options.artifacts ? { artifacts: true } : {}) } });
    if (pathname === '/api/artifacts_list_versions') {
      return route.fulfill({ json: { output: { currentReleaseId: id, versions: [], nextCursor: null } } });
    }
    if (pathname === '/reader-gate') {
      if (options.header?.gateError) return route.fulfill({ status: 404, json: { code: 'page_not_found' } });
      return route.fulfill({ json: { releaseId: options.header?.releaseId?.() ?? id, targetOrigin: raw,
        consentRequired: options.header?.consentRequired ?? false, commentsEnabled,
        ...(options.pageTitle ? { page: { title: options.pageTitle, author: 'Camille', createdAt: '2026-01-01',
          canDelete: options.canDelete ?? false } } : {}),
        // The server pairs owner with canShare (owner present exactly when
        // the manager may share); the share dialog requires it, so the probe
        // mirrors that contract instead of sending canShare alone.
        ...(options.canShare ? { canShare: true, owner: { emailHint: 'camille@example.test', isYou: true } } : {}) } });
    }
    if (pathname === '/reader-activation') return route.fulfill({ json: { targetOrigin: raw } });
    if (origin === raw && pathname === '/_reader/bridge') {
      return route.fulfill({ contentType: 'text/html', body: `<script>
      parent.postMessage({type:'reader-nonce',nonce:'${'A'.repeat(43)}'}, '${site}');
      onmessage = () => parent.postMessage({type:'reader-active'}, '${site}');</script>` });
    }
    if (options.failAgent && origin === raw && (pathname === '/_reader/agent.js' || pathname === '/_reader/selection.js')) {
      return options.failAgent === 'abort' ? route.abort() : route.fulfill({ status: 404, body: '' });
    }
    if (options.selection && origin === raw && pathname === '/_reader/selection.js') {
      if (options.companion === 'missing') return route.abort();
      if (options.companion === 'delayed') {
        // Hold the companion's first reply, then the first survey, independently.
        const script = await selectionScript();
        script.body = `{
          const post = MessagePort.prototype.postMessage;
          MessagePort.prototype.postMessage = function (data) {
            if (data === '{"type":"ready"}') window.reply = () => post.call(this,data);
            else post.call(this,data);
          };
          const idle = requestIdleCallback;
          let released = false;
          window.requestIdleCallback = (...args) => {
            // A survey yields between slices: once released, every slice must run.
            if (released) return idle(...args);
            window.measurePage = () => { released = true; idle(...args); };
            return 0;
          };
          ${script.body}
          MessagePort.prototype.postMessage = post;
          window.requestIdleCallback = idle;
        }`;
        return route.fulfill(script);
      }
      return route.fulfill(await selectionScript());
    }
    if (origin === raw && pathname === '/_reader/agent.js') {
      return route.fulfill({ contentType: 'text/javascript; charset=utf-8', body: agent });
    }
    if (origin === raw && pathname === '/index.html') {
      const published = typeof options.published === 'function' ? options.published() : options.published;
      return route.fulfill({ contentType: options.publishedType ?? 'text/html', body: published ??
      `<head>${options.failAgent ? readerAgentTag : ''}</head>${options.tall ? '<div style="height:3000px">Spacer</div>' : ''}<h1 data-anchor-id="heading">Published page</h1><p>Intro paragraph</p>${options.selection ? selectionTable : ""}` +
      (options.failAgent ? '' : '<script defer src="/_reader/agent.js"></script>'),
      headers: { 'Content-Security-Policy': rawCsp(site) } });
    }
    const key = options.header?.key;
    const response = await shell.render(pathname, id, typeof key === 'function' ? key() : key);
    return response ? route.fulfill({ body: Buffer.from(await response.arrayBuffer()), headers: Object.fromEntries(response.headers) }) : route.abort();
  });
  await options.header?.setup?.(page);
  await page.goto(`${site}/p/${id}${options.header?.standalone ? '?view=page' : ''}`,
    options.header ? { waitUntil: 'domcontentloaded' } : undefined);
  return { page, listings: () => listings };
}

const loadFailure = 'Les commentaires n’ont pas pu être chargés.';


const headerKey = `0123456789abcdef.${id}`;
const headerChoice = 'pages.header.v1.' + headerKey;
const saveDetachedHeader = (page: Page) => page.addInitScript(key => {
  if (window === top) localStorage.setItem(key, 'detached');
}, headerChoice);
const preview = Buffer.from(`<!doctype html><html><head><meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  ${readerHeaderScript(site)}${readerAgentTag}
  <style>
    :root { color-scheme: light dark; font: 16px/1.6 system-ui, sans-serif; }
    body { margin: 0; min-height: 170vh; background: light-dark(#f7f6f1,#181b20); color: light-dark(#233239,#e4ebed); }
    article { max-width: 55rem; margin: 0 auto; padding: clamp(24px,6vw,84px) 24px; padding-top: clamp(72px,10vw,140px); }
    h1 { font: 500 clamp(2.3rem,5vw,4.5rem)/1.08 Georgia,serif; margin: .2em 0 .35em; }
    section { margin-top: 2.5rem; border-top: 1px solid light-dark(#b5c9c1,#505c59); }
    input { font: inherit; max-width: 100%; }
    #blocked { position: absolute; right: 12px; top: 10px; }
  </style>
  </head><body><article>
  <small>Field notes · 12 April</small>
  <h1 data-anchor-id="heading">Paths along the shore</h1>
  <p>The shoreline trail follows the inlet through cedar stands and open rock. These notes record the path conditions and places to stop along the way.</p>
  <section><h2>From the trailhead</h2>
  <p>The first stretch is sheltered. Follow the white markers past the creek until the trees open onto the water.</p>
  <label>Search the notes <input></label></section></article>
  <script>
    window.headerMessages = [];
    window.topClicks = 0;
    addEventListener('click', (event) => { if (event.clientY < 85) window.topClicks += 1; });
    addEventListener('message', (event) => {
      if (event.data?.type === 'host.state') {
        window.headerMessages.push(event.data);
        document.documentElement.dataset.hostPinned = String(event.data.pinned);
      }
    });
  </script></body></html>`);

function headerLocators(page: Page) {
  const frame = page.locator('iframe.published-page');
  const pin = page.locator('button[data-header-pin]');
  const storage = () => page.evaluate(key => localStorage.getItem(key), headerChoice);
  const peek = page.getByRole('button', { name: /Accéder à l.en-tête/ });
  return { frame, pin, storage, peek, content: frame.contentFrame() };
}

const declaration = '<meta name="pages-header" content="detached">';
const headerLanguageWidths = [{ width: 390, height: 844 }, { width: 1440, height: 900 }];
const headerLanguageLocales = ['fr', 'en'] as const;

async function captureHeaderLanguage(page: Page, name: string) {
  const dir = process.env.PAGES_HEADER_LANGUAGE_CAPTURE_DIR;
  if (dir) await page.screenshot({ path: join(dir, name + '.png'), animations: 'disabled' });
}

async function startInLanguage(page: Page, initial: 'fr' | 'en') {
  await page.addInitScript(locale => {
    if (window === top && !localStorage.getItem('locale')) localStorage.setItem('locale', locale);
  }, initial);
}

test('a page can default to detached while the reader choice, release and consent still apply', async t => {
  for (const viewport of headerLanguageWidths) for (const initial of headerLanguageLocales) {
    await t.test(`${viewport.width} ${initial}`, async t => {
      let release = id;
      let meta = declaration;
      let key = headerKey;
      const cached = () => page.evaluate(key => localStorage.getItem('pages.header-declaration.v1.' + key), key);
      const choice = () => page.evaluate(key => localStorage.getItem('pages.header.v1.' + key), key);
      const header = {
        key: () => key, releaseId: () => release, colorScheme: 'light' as const, readOnly: false, consentRequired: false,
        setup: (page: Page) => startInLanguage(page, initial),
      };
      const { page } = await openCommentsProbe(t, { anchor: 'aid', lifecycle: 'open', viewport, commentsEnabled: false,
        hasTouch: viewport.width === 390, header, published: () => Buffer.from(preview.toString().replace('</head>', meta + '</head>')) });
      const { content, frame, pin } = headerLocators(page);
      const shortcut = page.getByRole('button', { name: initial === 'fr' ? 'Accéder à l’en-tête' : 'Go to the header' });
      const tip = page.locator('.header-tip');
      const expectPinned = (pinned: boolean) => content.locator(`html[data-host-pinned=${pinned}]`).waitFor({ state: 'attached' });
      const reload = () => page.reload({ waitUntil: 'domcontentloaded' });
      await expectPinned(false);
      await tip.waitFor();
      assert.equal(await pin.isVisible(), false);
      assert.equal(await choice(), null);
      assert.equal(await cached(), release);
      await captureHeaderLanguage(page, `${viewport.width}-${initial}-detached`);

      let resumeGate!: () => void;
      const paused = new Promise<void>(resolve => { resumeGate = resolve; });
      const holdGate = '**/reader-gate?*';
      t.after(resumeGate);
      await page.route(holdGate, async route => { await paused; await route.fallback(); }, { times: 1 });
      await reload();
      await shortcut.waitFor({ state: 'attached' });
      assert.equal(await frame.count(), 0);
      assert.equal(await tip.count(), 0);
      resumeGate();
      await expectPinned(false);
      await shortcut.focus();
      await page.keyboard.press('Enter');
      await pin.click();
      assert.equal(await choice(), 'pinned');
      await reload();
      await expectPinned(true);
      await pin.waitFor();
      assert.equal(await tip.count(), 0);
      await captureHeaderLanguage(page, `${viewport.width}-${initial}-repinned`);

      key = 'fedcba9876543210.' + id;
      await reload();
      await expectPinned(false);
      assert.equal(await choice(), null);
      assert.equal(await cached(), release);

      header.consentRequired = header.readOnly = true;
      await reload();
      await page.locator('.reader-consent').waitFor();
      await page.getByRole('link', { name: 'Sentropic Pages', exact: true }).waitFor();
      assert.equal(await frame.count(), 0);
      assert.equal(await pin.count(), 0);

      header.consentRequired = header.readOnly = false;
      release = 'b0000000-0000-4000-8000-000000000002';
      meta = '';
      await reload();
      await expectPinned(true);
      assert.equal(await cached(), null);
      assert.equal(await choice(), null);
    });
  }
});

const languagePreview = Buffer.from(preview.toString()
  .replace('</article>', '<button type="button" id="page-language">Change page language</button></article>')
  .replace('</body>', `<script>
    const shellOrigin = ${JSON.stringify(site)};
    const root = document.documentElement;
    const control = document.querySelector('#page-language');
    const heading = document.querySelector('h1');
    let messages = 0;
    function render(locale) {
      root.lang = locale;
      heading.textContent = locale === 'fr' ? 'Sentiers du littoral' : 'Paths along the shore';
      control.textContent = locale === 'fr' ? 'Change to English' : 'Passer en français';
    }
    addEventListener('message', event => {
      const data = event.data;
      if (event.source !== parent || event.origin !== shellOrigin || !event.isTrusted || event.ports.length ||
          data?.type !== 'pages.locale.v1' || Object.keys(data).length !== 2 ||
          (data.locale !== 'fr' && data.locale !== 'en')) return;
      render(data.locale);
      root.dataset.localeMessages = String(++messages);
    });
    control.addEventListener('click', () => {
      const next = root.lang === 'fr' ? 'en' : 'fr';
      render(next);
      parent.postMessage({ type: 'pages.locale.v1', locale: next }, shellOrigin);
    });
  </script></body>`));

test('the shell and published page follow language changes without echoing or accepting excessive traffic', async t => {
  for (const viewport of headerLanguageWidths) for (const initial of headerLanguageLocales) {
    await t.test(`${viewport.width} ${initial}`, async t => {
      const { page } = await openCommentsProbe(t, { anchor: 'aid', lifecycle: 'open', viewport, commentsEnabled: false,
        hasTouch: viewport.width === 390, published: languagePreview,
        header: { key: headerKey, colorScheme: 'light', setup: async page => {
          await startInLanguage(page, initial);
          await page.clock.install();
        } } });
      const { content } = headerLocators(page);
      const root = content.locator('html');
      const other = initial === 'fr' ? 'en' : 'fr';
      const name = other === 'en' ? 'English' : 'Français';
      const expectShell = (locale: string) => page.locator(`html[lang=${locale}]`).waitFor({ state: 'attached' });
      await content.locator(`html[lang=${initial}][data-locale-messages="1"]`).waitFor({ state: 'attached' });
      await expectShell(initial);

      if (viewport.width === 390) {
        await page.getByRole('button', { name: 'Menu', exact: true }).click();
        await page.getByRole('dialog').getByRole('button', { name, exact: true }).click();
      } else {
        await page.getByRole('button', { name: initial === 'fr' ? 'Changer la langue' : 'Change language' }).click();
        await page.getByRole('menuitem', { name, exact: true }).click();
      }
      await content.locator(`html[lang=${other}][data-locale-messages="2"]`).waitFor({ state: 'attached' });
      await expectShell(other);
      await captureHeaderLanguage(page, `${viewport.width}-${initial}-header-language`);

      await content.getByRole('button', { name: initial === 'fr' ? 'Passer en français' : 'Change to English' }).click();
      await expectShell(initial);
      assert.equal(await root.getAttribute('lang'), initial);
      assert.equal(await page.evaluate(() => localStorage.getItem('locale')), initial);
      await page.clock.runFor(350);
      assert.equal(await root.getAttribute('data-locale-messages'), '2');
      await captureHeaderLanguage(page, `${viewport.width}-${initial}-page-language`);

      await page.evaluate(() => {
        addEventListener('message', event => {
          if (typeof event.data === 'string' && event.data.startsWith('locale-proof-')) {
            document.documentElement.dataset.localeProof = event.data;
          }
        });
      });
      const report = (data: unknown[], suffix: string) => root.evaluate((_, { data, origin, suffix }) => {
        for (const payload of data) parent.postMessage(payload, origin);
        parent.postMessage('locale-proof-' + suffix, origin);
      }, { data, origin: site, suffix });
      const wire = (locale: string) => ({ type: 'pages.locale.v1', locale });
      await report([{ ...wire(other), extra: 1 }, wire('de'), { type: 'pages.locale.v1' }], 'invalid');
      await page.locator('html[data-locale-proof="locale-proof-invalid"]').waitFor({ state: 'attached' });
      assert.equal(await page.locator('html').getAttribute('lang'), initial);
      await report([wire(other), ...Array.from({ length: 50 }, () => wire(initial))], 'burst');
      await page.locator('html[data-locale-proof="locale-proof-burst"]').waitFor({ state: 'attached' });
      assert.equal(await page.locator('html').getAttribute('lang'), other);
      await page.clock.runFor(350);
      assert.equal(await root.getAttribute('data-locale-messages'), '2');
    });
  }
});


test('header pin uses the stored choice on the first paint, before the gate returns', async t => {
  for (const choice of [null, 'pinned', 'detached'] as const) {
    let answer!: () => void;
    const pending = new Promise<void>(resolve => { answer = resolve; });
    t.after(answer);
    const { page } = await openCommentsProbe(t, { anchor: 'aid', lifecycle: 'open', commentsEnabled: false, published: preview,
      header: { key: headerKey, setup: async p => {
        await p.addInitScript(({ key, choice }) => {
          if (window !== top) return;
          if (choice) localStorage.setItem(key, choice);
          const sample = () => {
            const bar = document.querySelector('.site-bar');
            if (!bar) return requestAnimationFrame(sample);
            document.documentElement.dataset.headerFirstPaint = getComputedStyle(bar).visibility;
          };
          requestAnimationFrame(sample);
        }, { key: headerChoice, choice });
        await p.route('**/reader-gate?*', async route => { await pending; await route.fallback(); });
      } } });
    const first = page.locator('html[data-header-first-paint]');
    await first.waitFor();
    assert.equal(await first.getAttribute('data-header-first-paint'), choice === 'detached' ? 'hidden' : 'visible');
    assert.equal(await page.locator('iframe.published-page').count(), 0);
    answer();
    await page.frameLocator('iframe.published-page').getByRole('heading', { level: 1 }).waitFor();
  }
});

test('header pin stays usable during repeated page leave messages', async t => {
  for (const input of ['keyboard', 'touch'] as const) await t.test(input, async t => {
    const { page } = await openCommentsProbe(t, { anchor: 'aid', lifecycle: 'open', commentsEnabled: false,
      hasTouch: input === 'touch', viewport: { width: 390, height: 844 }, published: preview,
      header: { key: headerKey, setup: async page => {
        await saveDetachedHeader(page);
        await page.clock.install();
      } } });
    const { content, peek, pin, storage } = headerLocators(page);
    await content.getByRole('heading', { level: 1 }).waitFor();
    await page.evaluate(() => {
      let leaves = 0;
      addEventListener('message', event => {
        if (event.data?.via === 'leave') document.body.dataset.leaves = String(++leaves);
      });
    });
    await content.locator('html').evaluate((_, origin) => {
      setInterval(() => parent.postMessage({ ns: 'sentropic.host.v2', type: 'page.peek-request', via: 'leave' }, origin), 20);
    }, site);
    if (input === 'keyboard') {
      await peek.focus();
      await page.keyboard.press('Enter');
    } else await page.touchscreen.tap(200, 20);
    await page.clock.runFor(100);
    await page.locator('body[data-leaves]').waitFor({ state: 'attached' });
    assert.equal(await pin.isVisible(), true);
    if (input === 'keyboard') await page.keyboard.press('Enter');
    else await pin.tap();
    assert.equal(await storage(), 'pinned');
  });
});

test('header pin can be revealed while the reader gate or consent is pending', async t => {
  for (const pending of ['gate', 'consent'] as const) await t.test(pending, async t => {
    const request = pending === 'gate' ? '**/reader-gate?*' : '**/reader-consents/grant';
    let requested!: () => void;
    const pendingRequest = new Promise<void>(resolve => { requested = resolve; });
    const { page } = await openCommentsProbe(t, { anchor: 'aid', lifecycle: 'open', commentsEnabled: false,
      header: { key: headerKey, consentRequired: pending === 'consent', setup: async page => {
        await saveDetachedHeader(page);
        await page.route(request, requested);
      } } });
    const { frame, peek, storage } = headerLocators(page);
    await pendingRequest;
    assert.equal(await frame.count(), 0);
    assert.equal(await peek.count(), 1);
    await peek.focus();
    await page.keyboard.press('Enter');
    const brand = page.getByRole('link', { name: 'Sentropic Pages' });
    await brand.waitFor();
    assert.equal(await brand.evaluate(node => document.activeElement === node), true);
    await page.keyboard.press('Escape');
    await brand.waitFor({ state: 'hidden' });
    await page.keyboard.press('Alt+KeyH');
    await brand.waitFor();
    assert.equal(await storage(), 'detached');
  });
});

test('header pin closes touch peeks on Escape, page scroll or timeout and waits for modal menus', async t => {
  const { page } = await openCommentsProbe(t, { anchor: 'aid', lifecycle: 'open', commentsEnabled: false, hasTouch: true,
    viewport: { width: 390, height: 844 }, header: { key: headerKey, setup: async p => {
      await p.addInitScript(key => { if (window === top) localStorage.setItem(key, 'detached'); }, headerChoice);
      await p.clock.install();
    } },
    published: Buffer.from(preview.toString().replace('<body>', '<body><main tabindex="-1">').replace('</body>', `<button id="blocked">Action</button>
      <span style="position:absolute;left:0;top:0;width:100px;height:40px" data-st-no-peek></span>
      <script>addEventListener('click', e => { if (e.clientX < 170) e.preventDefault(); });</script></main></body>`)) });
  const { content, frame, pin, storage } = headerLocators(page);
  await content.getByRole('heading', { level: 1 }).waitFor();
  await content.getByRole('button', { name: 'Action' }).tap();
  await page.clock.runFor(50);
  assert.equal(await pin.isVisible(), false);
  await page.touchscreen.tap(50, 20);
  await page.touchscreen.tap(150, 20);
  assert.equal(await pin.isVisible(), false);
  async function open() {
    await page.clock.fastForward(1100);
    await page.touchscreen.tap(200, 20);
    await pin.waitFor();
  }
  await open();
  await page.clock.fastForward(1100);
  await page.keyboard.press('Escape');
  await pin.waitFor({ state: 'hidden', timeout: 1000 });
  await open();
  await page.clock.fastForward(1100);
  await content.locator('html').evaluate(() => window.scrollTo(0, 75));
  await pin.waitFor({ state: 'hidden', timeout: 1000 });
  await open();
  await page.clock.fastForward(1100);
  await page.touchscreen.tap(200, 130);
  await pin.waitFor({ state: 'hidden', timeout: 1000 });
  await open();
  await pin.focus();
  await page.clock.fastForward(5100);
  await pin.waitFor({ state: 'hidden' });
  assert.equal(await frame.evaluate(node => document.activeElement === node), true);
  await open();
  await page.getByRole('button', { name: 'Menu', exact: true }).tap();
  const drawer = page.getByRole('dialog', { name: 'Menu du site' });
  await drawer.waitFor();
  await page.clock.fastForward(5100);
  assert.equal(await pin.isVisible(), true);
  await drawer.getByRole('button', { name: 'Fermer', exact: true }).tap();
  await pin.waitFor({ state: 'hidden' });
  assert.equal(await storage(), 'detached');
});

test('header pin times out while the phone comments panel stays open', async t => {
  const { page } = await openCommentsProbe(t, { anchor: 'aid', lifecycle: 'open', hasTouch: true,
    viewport: { width: 390, height: 844 }, published: preview, header: { key: headerKey, setup: async page => {
      await saveDetachedHeader(page);
      await page.clock.install();
    } } });
  const { content, pin } = headerLocators(page);
  await content.getByRole('heading', { level: 1 }).waitFor();
  await page.touchscreen.tap(200, 20);
  await page.getByRole('button', { name: /Commentaires/ }).tap();
  const panel = page.locator('.st-review-panel');
  await panel.waitFor();
  await page.clock.fastForward(5100);
  await pin.waitFor({ state: 'hidden' });
  assert.equal(await panel.isVisible(), true);
});


test('header pin distinguishes shell shortcuts, page shortcuts and authored fields', async t => {
  const { page } = await openCommentsProbe(t, { anchor: 'aid', lifecycle: 'open', commentsEnabled: false, published: preview,
    header: { key: headerKey, setup: p => p.clock.install() } });
  const { content, frame, peek, pin, storage } = headerLocators(page);
  const heading = content.getByRole('heading', { level: 1 });
  const field = content.getByRole('textbox', { name: 'Search the notes' });
  await heading.click();
  await page.keyboard.press('h');
  assert.equal(await pin.getAttribute('aria-pressed'), 'true');
  await field.focus();
  await field.evaluate(node => node.addEventListener('keydown', event => {
    queueMicrotask(() => { node.dataset.cancelled = String(event.defaultPrevented); });
  }));
  await page.keyboard.press('Alt+KeyH');
  assert.equal(await field.getAttribute('data-cancelled'), 'false');
  await heading.evaluate(node => {
    const claim = (event: KeyboardEvent) => {
      if (event.code === 'KeyH' && event.altKey) {
        event.preventDefault();
        node.dataset.claimed = 'yes';
        window.removeEventListener('keydown', claim);
      }
    };
    window.addEventListener('keydown', claim);
  });
  await heading.click();
  await page.keyboard.press('Alt+KeyH');
  assert.equal(await heading.getAttribute('data-claimed'), 'yes');
  assert.equal(await pin.getAttribute('aria-pressed'), 'true');
  await page.keyboard.press('Alt+KeyH');
  await pin.waitFor({ state: 'hidden' });
  assert.equal(await storage(), null);
  assert.equal(await page.evaluate(() => localStorage.getItem('pages.header-tip.v1.0123456789abcdef')), null);

  await page.reload({ waitUntil: 'domcontentloaded' });
  await pin.waitFor();
  await heading.waitFor();
  await page.getByRole('link', { name: 'Sentropic Pages' }).focus();
  await page.keyboard.press('Alt+KeyH');
  await pin.waitFor({ state: 'hidden' });
  assert.equal(await storage(), 'detached');
  assert.equal(await frame.evaluate(node => document.activeElement === node), true);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await heading.waitFor();
  assert.equal(await pin.isVisible(), false);
  await page.keyboard.press('Tab');
  assert.equal(await peek.evaluate(node => document.activeElement === node), true);
  await page.keyboard.press('Enter');
  await pin.waitFor();
  assert.equal(await pin.evaluate(node => document.activeElement === node), true);
  await page.keyboard.press('Alt+KeyH');
  await pin.waitFor({ state: 'hidden' });
  assert.equal(await frame.evaluate(node => document.activeElement === node), true);
  await page.keyboard.press('Alt+KeyH');
  await pin.waitFor();
  assert.equal(await pin.evaluate(node => document.activeElement === node), true);
  await page.keyboard.press('Escape');
  await pin.waitFor({ state: 'hidden' });
  assert.equal(await frame.evaluate(node => document.activeElement === node), true);
  await peek.focus();
  await page.keyboard.press('Enter');
  await pin.waitFor();
  await frame.focus();
  await pin.waitFor({ state: 'hidden' });
  await peek.focus();
  await page.keyboard.press('Enter');
  await pin.waitFor();
  await page.clock.fastForward(1100);
  await page.mouse.move(250, 300);
  await page.mouse.wheel(0, 120);
  await pin.waitFor({ state: 'hidden' });
});

test('header pin preserves draft focus, selection, and storage under page requests', async t => {
  const { page } = await openCommentsProbe(t, { anchor: 'aid', lifecycle: 'open', selection: true, published: preview,
    header: { key: headerKey } });
  const { content, pin, storage, peek } = headerLocators(page);
  const heading = content.getByRole('heading', { level: 1 });
  await heading.evaluate(node => {
    const range = document.createRange();
    range.selectNodeContents(node);
    getSelection()?.addRange(range);
  });
  await pin.focus();
  await page.keyboard.press('Alt+KeyH');
  await pin.waitFor({ state: 'hidden' });
  assert.equal(await heading.evaluate(() => getSelection()?.toString()), 'Paths along the shore');
  await peek.focus();
  await page.keyboard.press('Enter');
  await addFromBar(page);
  await heading.click();
  const draft = page.getByRole('dialog', { name: 'Nouveau commentaire' }).getByRole('textbox');
  await draft.fill('A draft survives header requests');
  await draft.evaluate(node => node.addEventListener('keydown', event => {
    queueMicrotask(() => { node.dataset.cancelled = String(event.defaultPrevented); });
  }));
  await page.keyboard.press('Alt+KeyH');
  assert.equal(await draft.getAttribute('data-cancelled'), 'false');
  await content.locator('html').evaluate((_, siteOrigin) => {
    for (let i = 0; i < 40; i++) {
      for (const via of ['tap', 'shortcut', 'leave', 'pin']) {
        parent.postMessage({ ns: 'sentropic.host.v2', type: 'page.peek-request', via }, siteOrigin);
      }
    }
    parent.postMessage({ ns: 'sentropic.host.v2', type: 'page.hello' }, siteOrigin);
  }, site);
  assert.equal(await draft.evaluate(node => document.activeElement === node), true);
  assert.equal(await draft.inputValue(), 'A draft survives header requests');
  assert.equal(await storage(), 'detached');
});

test('header pin answers an early hello before the page has finished loading', async t => {
  let releaseImage!: () => void;
  const imagePending = new Promise<void>(resolve => { releaseImage = resolve; });
  t.after(releaseImage);
  const { page } = await openCommentsProbe(t, { anchor: 'aid', lifecycle: 'open', commentsEnabled: false,
    published: Buffer.from(preview.toString().replace('</body>', '<img src="/slow.svg"></body>')),
    header: { key: headerKey, setup: p => p.route('**/slow.svg', async route => {
      await imagePending;
      await route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg"/>' });
    }) } });
  const { content, pin } = headerLocators(page);
  await content.locator('html[data-host-pinned=true]').waitFor();
  assert.equal(await content.locator('html').evaluate(() => document.readyState), 'interactive');
  await pin.click();
  await content.locator('html[data-host-pinned=false]').waitFor();
  await page.getByRole('button', { name: /Accéder à l.en-tête/ }).focus();
  await page.keyboard.press('Enter');
  await pin.click();
  await content.locator('html[data-host-pinned=true]').waitFor();
  releaseImage();
  await content.locator('img').evaluate(image => (image as HTMLImageElement).decode());
  const replies = await content.locator('html').evaluate(() => (window as Window & { headerMessages?: unknown[] }).headerMessages);
  assert.deepEqual(replies, [true, false, true].map(pinned => ({ ns: 'sentropic.host.v2', type: 'host.state', pinned })));
});

test('header pin answers a replacement frame with the current detached state', async t => {
  const { page } = await openCommentsProbe(t, { anchor: 'aid', lifecycle: 'open', failAgent: '404', published: preview,
    header: { key: headerKey, setup: p => p.clock.install() } });
  const { content, frame, pin } = headerLocators(page);
  await content.locator('html[data-host-pinned=true]').waitFor();
  const original = await frame.elementHandle();
  await pin.click();
  await content.locator('html[data-host-pinned=false]').waitFor();
  await page.clock.fastForward(4100);
  await page.getByRole('button', { name: 'Recharger' }).click();
  await content.locator('html[data-host-pinned=false]').waitFor();
  assert.equal(await original?.evaluate(node => node.isConnected), false);
});

test('header pin stays out of standalone and yields to load errors and consent', async t => {
  for (const mode of ['standalone', 'gateError', 'consentRequired', 'storageBlocked'] as const) {
    const { page } = await openCommentsProbe(t, { anchor: 'aid', lifecycle: 'open', commentsEnabled: false, published: preview,
      header: { key: headerKey, [mode]: true, readOnly: true, setup: p => p.addInitScript(({ choice, mode }) => {
        if (mode === 'storageBlocked') {
          Object.defineProperty(window, 'localStorage', { get() { throw new Error('unavailable'); } });
        } else if (window === window.top) localStorage.setItem(choice, 'detached');
      }, { choice: headerChoice, mode }) } });
    const { content, pin, storage } = headerLocators(page);
    const brand = page.getByRole('link', { name: 'Sentropic Pages' });
    if (mode === 'standalone') {
      await content.getByRole('heading', { level: 1 }).waitFor();
      await content.locator('html').evaluate((_, origin) => {
        parent.postMessage({ ns: 'sentropic.host.v2', type: 'page.hello' }, origin);
      }, site);
      await content.locator('html[data-host-pinned=false]').waitFor();
      const document = content.locator('html');
      await document.evaluate(node => window.addEventListener('keydown', event => {
        if (event.code === 'KeyH') setTimeout(() => { node.dataset.cancelled = String(event.defaultPrevented); }, 0);
      }));
      await content.getByRole('heading', { level: 1 }).click();
      await page.keyboard.press('Alt+KeyH');
      await content.locator('html[data-cancelled]').waitFor();
      assert.equal(await document.getAttribute('data-cancelled'), 'false');
      assert.equal(await brand.count(), 0);
      assert.equal(await storage(), 'detached');
    } else {
      await brand.waitFor();
      if (mode === 'storageBlocked') await pin.waitFor();
      else assert.equal(await pin.count(), 0);
    }
  }
});

test('the signed-in owner header fits phones and keeps all page actions available', { timeout: 120_000 }, async t => {
  const labels = {
    fr: {
      pin: "Détacher l'en-tête", comments: 'Commentaires, 12 fils ouverts', menu: 'Menu du site', close: 'Fermer',
      actions: ['Partager', 'Copier le lien', 'Ouvrir seule', 'Versions', 'Supprimer', 'Compte de Camille', 'Se déconnecter',
        'Clair', 'Sombre', 'Automatique', 'Langue du navigateur', 'Français', 'English'],
      exports: ['Télécharger les commentaires (Markdown)', 'Télécharger les commentaires (JSON)'],
    },
    en: {
      pin: 'Unpin the header', comments: 'Comments, 12 open threads', menu: 'Site menu', close: 'Close',
      actions: ['Share', 'Copy link', 'Open on its own', 'Versions', 'Delete', 'Account for Camille', 'Sign out',
        'Light', 'Dark', 'Automatic', 'Browser language', 'Français', 'English'],
      exports: ['Download the comments (Markdown)', 'Download the comments (JSON)'],
    },
  };
  for (const locale of ['fr', 'en'] as const) {
    const names = labels[locale];
    for (const commentsEnabled of [true, false]) {
      for (const colorScheme of ['light', 'dark'] as const) {
        const { page } = await openCommentsProbe(t, { anchor: 'aid', lifecycle: 'open', pageTitle: 'Paths along the shore',
          canShare: true, canDelete: true, artifacts: true, commentsEnabled, openThreads: 12, published: preview, hasTouch: true, isMobile: true,
          viewport: { width: 390, height: 844 }, header: { key: headerKey, colorScheme,
            setup: page => page.addInitScript(locale => localStorage.setItem('locale', locale), locale) } });
        const bar = page.getByRole('banner');
        const brand = bar.getByRole('link', { name: 'Sentropic Pages', exact: true });
        const pin = bar.getByRole('button', { name: names.pin, exact: true });
        const menu = bar.getByRole('button', { name: 'Menu', exact: true });
        const comments = bar.getByRole('button', { name: names.comments, exact: true });
        await headerLocators(page).content.getByRole('heading', { level: 1 }).waitFor();
        if (commentsEnabled) await comments.waitFor();
        await page.evaluate(() => document.fonts.ready.then(() => undefined));
        for (const width of [390, 360, 320]) {
          const configuration = `${locale} ${colorScheme} ${commentsEnabled ? 'comments' : 'no comments'} ${width}px`;
          await page.setViewportSize({ width, height: 844 });
          assert.equal(await bar.getByRole('button').count(), commentsEnabled ? 3 : 2, configuration);
          const boxes = await Promise.all([brand, pin, ...(commentsEnabled ? [comments] : []), menu].map(control => control.boundingBox()));
          for (const [index, box] of boxes.entries()) {
            assert.ok(box && box.x >= 0 && box.x + box.width <= width, configuration);
            if (index > 0) {
              assert.equal(box.width, 36, configuration);
              assert.equal(box.height, 36, configuration);
              const previous = boxes[index - 1]!;
              assert.ok(previous.x + previous.width <= box.x, configuration);
            }
          }
          assert.equal(await page.locator('html').evaluate(html => html.scrollWidth), width, configuration);
          assert.equal((await headerLocators(page).frame.boundingBox())?.width, width, configuration);
          const dir = process.env.PAGES_FULL_HEADER_CAPTURE_DIR;
          if (dir && width !== 360) await page.screenshot({
            path: join(dir, `${width}-${locale}-${colorScheme}-${commentsEnabled ? 'comments' : 'no-comments'}.png`), animations: 'disabled',
          });
          await pin.focus();
          const tip = await bar.getByRole('tooltip').boundingBox();
          assert.ok(tip && tip.x >= 0 && tip.x + tip.width <= width, configuration);
          assert.equal(await page.locator('html').evaluate(html => html.scrollWidth), width, configuration);
          await menu.click();
          const drawer = page.getByRole('dialog', { name: names.menu, exact: true });
          for (const name of names.actions) await drawer.getByRole('button', { name, exact: true }).waitFor();
          for (const name of names.exports) {
            assert.equal(await drawer.getByRole('button', { name, exact: true }).count(), commentsEnabled ? 1 : 0, configuration);
          }
          await drawer.getByRole('button', { name: names.close, exact: true }).click();
          await drawer.waitFor({ state: 'hidden' });
        }
      }
    }
  }
});

test('header pin geometry and temporary reveal at desktop, tablet and touch widths', { timeout: 120_000 }, async t => {
  for (const [width, height, hasTouch] of [[1440, 900, false], [768, 1024, false], [390, 844, true]] as const) {
    for (const colorScheme of ['light', 'dark'] as const) {
      await t.test(`${width} ${colorScheme}`, async () => {
        const { page } = await openCommentsProbe(t, { anchor: 'aid', lifecycle: 'open', selection: true,
          pageTitle: 'Paths along the shore', published: preview, viewport: { width, height }, hasTouch,
          header: { key: headerKey, colorScheme } });
        const { frame, pin, content, storage } = headerLocators(page);
        const comment = page.locator('.st-review-pin');
        const heading = content.getByRole('heading', { level: 1 });
        const shot = async (state: string) => {
          const dir = process.env.PAGES_HEADER_CAPTURE_DIR;
          if (dir && width !== 768) await page.screenshot({ path: join(dir, `${width}-${colorScheme}-${state}.png`), animations: 'disabled' });
        };
        await heading.waitFor();
        await comment.waitFor();
        assert.equal(await pin.getAttribute('aria-pressed'), 'true');
        assert.equal(await pin.getAttribute('aria-keyshortcuts'), 'Alt+H');
        const pinnedFrame = (await frame.boundingBox())!;
        const pinnedPin = (await pin.boundingBox())!;
        assert.equal(pinnedPin.height, 36);
        assert.equal(pinnedPin.width, 36);
        assert.ok(pinnedFrame.y > 0);
        assert.equal(pinnedFrame.width, width >= 768 ? width - 38 : width);
        const initialOffset = (await comment.boundingBox())!.y - (await heading.boundingBox())!.y;
        await shot('pinned');
        await pin[hasTouch ? 'tap' : 'dblclick']();
        await pin.waitFor({ state: 'hidden' });
        assert.equal(await storage(), 'detached');
        assert.equal(await content.locator('html').evaluate(() => (window as Window & { topClicks?: number }).topClicks), 0);
        const tip = page.getByRole('status').filter({ hasText: 'Pour revoir l’en-tête' });
        await tip.waitFor();
        await tip.getByRole('button').click();
        const full = { x: 0, y: 0, width, height };
        assert.deepEqual(await frame.boundingBox(), full);
        await page.waitForFunction(({ offset }) => {
          const commentPin = document.querySelector('.st-review-pin');
          const docFrame = document.querySelector('.published-page');
          return !!commentPin && !!docFrame && Math.abs(commentPin.getBoundingClientRect().top -
            docFrame.getBoundingClientRect().top - offset) <= 2;
        }, { offset: initialOffset + (await heading.boundingBox())!.y });
        assert.deepEqual(await page.locator('.folding-header').evaluate(node => ({
          height: node.getBoundingClientRect().height, inert: (node as HTMLElement).inert, visibility: getComputedStyle(node).visibility,
        })), { height: 0, inert: true, visibility: 'hidden' });
        await shot('detached');
        // Wait out the same shield whose double click protection was checked above.
        await page.locator('.header-shield').waitFor({ state: 'detached' });
        if (hasTouch) {
          await page.touchscreen.tap(width / 2, 20);
        } else {
          await page.mouse.move(width / 2, 1);
        }
        await pin.waitFor();
        assert.equal(await pin.getAttribute('aria-pressed'), 'false');
        assert.deepEqual(await frame.boundingBox(), full);
        assert.equal(await content.locator('html').evaluate(() => scrollY), 0);
        await shot('temporary');
        if (hasTouch) await pin.focus();
        else await pin.hover();
        const tooltip = page.getByRole('tooltip');
        assert.match(await tooltip.textContent() ?? '', /Alt\+H pour masquer/);
        await page.waitForFunction(() => getComputedStyle(document.querySelector('[role=tooltip]')!).opacity === '1');
        await shot('tooltip');
        if (hasTouch) await page.keyboard.press('Escape');
        else await page.mouse.move(width / 2, height - 30);
        await pin.waitFor({ state: 'hidden' });
        if (width === 390) {
          await page.setViewportSize({ width: 320, height });
          await page.touchscreen.tap(160, 20);
          await pin.waitFor();
          assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320);
          await pin.tap();
          assert.equal(await pin.getAttribute('aria-pressed'), 'true');
          assert.equal((await frame.boundingBox())!.width, 320);
        }
      });
    }
  }
});

test('a failed reading of the comments is made again once by itself, and nobody sees an error', { timeout: 60_000 }, async (t) => {
  const { page, listings } = await openCommentsProbe(t, { anchor: 'aid', lifecycle: 'open', failedListings: 1 });
  await page.locator('button.st-review-pin').first().waitFor({ timeout: 30_000 });
  assert.equal(listings(), 2);
  assert.equal(await page.getByText(loadFailure).count(), 0);
});

test('comments that cannot be read are never shown as an empty list, and a button asks again', { timeout: 90_000 }, async (t) => {
  const { page, listings } = await openCommentsProbe(t, { anchor: 'aid', lifecycle: 'open', failedListings: 2 });
  await page.getByText(loadFailure).waitFor({ timeout: 30_000 });
  assert.equal(listings(), 2, 'one automatic retry, not a loop');
  await page.setViewportSize({width:320,height:844});
  const retry = page.getByRole('button', { name: 'Réessayer' });
  assert.ok(await retry.evaluate(button => {
    const label = document.createRange();
    label.selectNodeContents(button);
    return label.getBoundingClientRect().height < 24 && button.getBoundingClientRect().right <= innerWidth;
  }));
  await page.getByRole('button', { name: 'Commentaires', exact: true }).click();
  await page.getByRole('button', { name: 'Réessayer' }).waitFor();
  assert.equal(await page.getByText('Aucun fil').count(), 0, 'a failed reading is not an empty list');
  await page.getByRole('button', { name: 'Réessayer' }).click();
  await page.getByText(loadFailure).waitFor({ state: 'hidden' });
  await page.getByText('Great heading').first().waitFor();
  assert.equal(listings(), 3);
});

test('a reading that takes long is announced within five seconds, and its comments still show', { timeout: 90_000 }, async (t) => {
  const { page } = await openCommentsProbe(t, { anchor: 'aid', lifecycle: 'open', delayThreadsByResourceMs: 9000 });
  await page.waitForRequest((request) => request.url().includes('/threads/by-resource'), { timeout: 30_000 });
  await page.getByText(loadFailure).waitFor({ timeout: 5000 });
  assert.equal(await page.getByRole('button', { name: /^Commentaires/ }).first().getAttribute('aria-label'), 'Commentaires', 'no count meanwhile');
  assert.equal(await page.locator('header [data-count]').count(), 0);
  await page.locator('button.st-review-pin').first().waitFor({ timeout: 15_000 });
  assert.equal(await page.getByText(loadFailure).count(), 0);
});

for (const width of [1440, 1280]) {
  test(`the comments panel stands right of the page, both over the whole height, at ${width} px`, { timeout: 90_000 }, async (t) => {
    const { page } = await openCommentsProbe(t, { anchor: 'aid', lifecycle: 'open', selection:true, openThreads: 3, tall: true, viewport: { width, height: 900 } });
    const box = async (selector: string) => {
      const found = await page.locator(selector).first().boundingBox();
      assert.ok(found, selector);
      return { left: found.x, top: found.y, right: found.x + found.width, bottom: found.y + found.height };
    };
    const near = (actual: number, expected: number, what: string) => assert.ok(Math.abs(actual - expected) <= 1, `${what}: ${actual}, not ${expected}`);
    await page.getByRole('button',{name:/Commentaires, 3 fils/}).waitFor();
    const reader = await box('.reader');
    near(reader.bottom, 900, 'end of the reader');
    // The page reserves the pin gutter even with the panel closed.
    assert.deepEqual(await box('iframe.published-page'), {...reader,right:reader.right-38});

    await page.getByRole('button', { name: /^Commentaires/ }).first().click();
    await page.getByText('Great heading').first().waitFor();
    const panel = await box('.st-review-panel');
    const shown = await box('iframe.published-page');
    near(panel.right, width, 'right of the panel');
    near(panel.top, reader.top, 'top of the panel');
    near(panel.bottom, 900, 'end of the panel');
    near(shown.left, 0, 'left of the page');
    near(shown.right+38, panel.left, 'right of the pin gutter');
    const tools = await box('.review-tools');
    near(tools.top,reader.top,'top of the tools');
    near(shown.top, tools.bottom, 'top of the page');
    near(shown.bottom, 900, 'end of the page');
    assert.ok(shown.right > width - 27 * 16, 'the page keeps the rest of the width');
    near(tools.right,panel.left,'tools clear the panel');
    await page.frameLocator('iframe.published-page').getByText('Intro paragraph').click();
    await page.getByRole('dialog', { name: 'Nouveau commentaire' }).getByRole('textbox').waitFor();
    assert.deepEqual(await box('iframe.published-page'), shown);
  });
}

test('on a phone the page stays visible above the comment sheet', { timeout: 90_000 }, async (t) => {
  const { page } = await openCommentsProbe(t, { anchor: 'aid', lifecycle: 'open', selection:true, viewport: { width: 390, height: 844 } });
  await page.locator('button.st-review-pin').waitFor();
  const frame = page.locator('iframe.published-page');
  const before = (await frame.boundingBox())!;
  assert.deepEqual([before.x, before.width], [0, 390]);
  assert.ok(before.height > 600, `${before.height}`);
  await page.getByRole('button', { name: /^Commentaires/ }).first().click();
  await page.getByText('Great heading').first().waitFor();
  const after = (await frame.boundingBox())!;
  const sheet = (await page.locator('.st-review-panel').boundingBox())!;
  assert.equal(after.width,before.width);
  assert.ok(after.height>300 && Math.abs(after.y+after.height-sheet.y)<1);
  assert.equal(sheet.width,390);
});

test('on a phone the page keeps the full width before and after the first comment', { timeout: 90_000 }, async (t) => {
  const published = Buffer.from('<!doctype html><head><meta name="viewport" content="width=device-width">' + readerAgentTag +
    '</head><h1 data-anchor-id="heading">Published page</h1><p id="text">' + 'Words that wrap over several lines. '.repeat(12) + '</p>');
  let wrapping: number[][] | undefined;
  for (const openThreads of [0, 1]) {
    const { page } = await openCommentsProbe(t, { anchor: 'aid', lifecycle: 'open', selection: true, hasTouch: true,
      openThreads, published, viewport: { width: 390, height: 844 } });
    const text = page.frameLocator('iframe.published-page').locator('#text');
    const check = async (step: string) => {
      const frame = (await page.locator('iframe.published-page').boundingBox())!;
      assert.deepEqual([frame.x, frame.width], [0, 390], `${openThreads} comments, ${step}`);
      const lines = await text.evaluate(node => {
        const range = document.createRange();
        range.selectNodeContents(node);
        return [...range.getClientRects()].map(({ left, width }) => [left, width]);
      });
      assert.ok(lines.length > 3);
      assert.deepEqual(lines, wrapping ??= lines, step);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
      assert.equal(await text.evaluate(() => document.documentElement.scrollWidth), 390);
    };
    await page.getByRole('button', { name: openThreads ? /^Commentaires, 1 fil/ : /^Commentaires, 0 fil/ }).waitFor();
    await text.waitFor();
    const pin = page.locator('button.st-review-pin');
    if (openThreads) {
      await pin.waitFor();
      const box = (await pin.boundingBox())!;
      const frame = (await page.locator('iframe.published-page').boundingBox())!;
      const heading = (await page.frameLocator('iframe.published-page').locator('h1').boundingBox())!;
      assert.ok(box.x >= 0 && box.x + box.width <= 390 && box.y >= frame.y, JSON.stringify(box));
      assert.ok(box.width >= 32 && box.height >= 32, 'touch target');
      assert.ok(box.x + box.width / 2 > 390 - 32 && Math.abs(box.y + box.height / 2 - heading.y) <= 16, 'upper-right corner');
    } else assert.equal(await pin.count(), 0);
    await check('panel closed');
    await addFromBar(page);
    await check('panel open');
    await text.tap();
    await page.getByRole('dialog', { name: 'Nouveau commentaire' }).waitFor();
    await check('after the first tap');
    if (openThreads) {
      await page.keyboard.press('Escape');
      await page.getByRole('dialog', { name: 'Nouveau commentaire' }).waitFor({ state: 'hidden' });
      await pin.tap();
      await page.getByText('Great heading').first().waitFor();
      await check('thread open');
    }
  }
});

for (const failAgent of ['abort', '404'] as const) {
  test(`both synchronous scripts can fail with ${failAgent} and the page still renders and lists its threads`, { timeout: 90_000 }, async (t) => {
    const { page } = await openCommentsProbe(t, { anchor: 'aid', lifecycle: 'open', openThreads: 2, viewport: { width: 1440, height: 900 },
      failAgent });
    const frame = page.frameLocator('iframe.published-page');
    await frame.getByRole('heading', { name: 'Published page' }).waitFor();
    const scripts = await frame.locator('head script[src]').evaluateAll(elements =>
      elements.map(script => [script.getAttribute('src'), script.hasAttribute('defer'), script.hasAttribute('async')]));
    assert.deepEqual(scripts, [['/_reader/agent.js', false, false], ['/_reader/selection.js', false, false]]);
    const button = page.getByRole('button', { name: 'Commentaires, 2 fils ouverts' });
    await button.waitFor({ timeout: 30_000 });
    await button.click();
    await page.getByText('La sélection est indisponible sur cette page.').waitFor({ timeout: 30_000 });
    await page.getByText('Great heading').first().waitFor();
    assert.equal(await page.getByText('Great heading').count(), 2);
    assert.equal(await page.getByText('Aucun fil').count(), 0);
    assert.equal(await page.locator('.review-tools button:disabled').count(), 4);
    assert.equal(await page.locator('.st-review-panel textarea').count(), 1);
    for (const name of ['Ajouter un commentaire', 'Répondre', 'Fermer le fil']) {
      assert.equal(await page.getByRole('button', { name }).count(), 0, name);
    }
  });
}

test('a missing agent never grants write access to a viewer', async t => {
  const {page} = await openCommentsProbe(t, {anchor:'aid',lifecycle:'open',canComment:false,
    failAgent:'abort'});
  await page.getByRole('button',{name:'Commentaires, 1 fil ouvert'}).click();
  await page.locator('.reader-agent-missing').waitFor();
  await page.locator('.summary').click();
  assert.equal(await page.locator('.review-tools button:disabled').count(),4);
  await page.getByText('Great heading').first().waitFor();
  assert.equal(await page.locator('.st-review-panel textarea').count(),0);
});

test('two clicks on the button start one reading, and the button waits for its end', { timeout: 90_000 }, async (t) => {
  let release!: () => void;
  const resume = new Promise<void>((resolve) => { release = resolve; });
  t.after(release);
  let start!: () => void;
  const started = new Promise<void>((resolve) => { start = resolve; });
  const { page, listings } = await openCommentsProbe(t, { anchor: 'aid', lifecycle: 'open', failedContexts: 2,
    listing: () => { start(); return { threads: 1, resume }; } });
  const button = page.getByRole('button', { name: 'Réessayer' });
  await button.waitFor({ timeout: 30_000 });
  assert.equal(listings(), 0);
  await button.dblclick();
  await started;
  assert.equal(listings(), 1, 'the listing is on its way');
  if (await button.count()) assert.ok(await button.isDisabled(), 'a third click would start another one');
  release();
  await page.locator('button.st-review-pin').first().waitFor({ timeout: 15_000 });
  assert.equal(listings(), 1);
});

test('an older reading that ends last does not replace the newer one', { timeout: 90_000 }, async (t) => {
  let release!: () => void;
  const resume = new Promise<void>((resolve) => { release = resolve; });
  t.after(release);
  const { page, listings } = await openCommentsProbe(t, { anchor: 'aid', lifecycle: 'open', openThreads: 3,
    listing: (n) => n === 1 ? { threads: 1, resume } : { threads: 3 } });
  await page.getByRole('button', { name: 'Réessayer' }).click({ timeout: 30_000 });
  const badge = page.locator('header [data-count]');
  await badge.waitFor({ timeout: 5000 });
  assert.equal((await badge.textContent())?.trim(), '3');
  const oldLabels = page.waitForResponse((response) => new URL(response.url()).pathname.endsWith('/labels'));
  release();
  await (await oldLabels).finished();
  assert.equal(listings(), 2);
  assert.equal((await badge.textContent())?.trim(), '3', 'the first reading ended after the second');
});

test('a text being written stays when the comments are asked for again', { timeout: 90_000 }, async (t) => {
  // The first listing answers; after a thread is closed, the next one and its automatic retry fail.
  const { page, listings } = await openCommentsProbe(t, { anchor: 'aid', lifecycle: 'open',
    listing: (n) => ({ threads: 1, delayMs: 0, fails: n === 2 || n === 3 }) });
  await page.locator('button.st-review-pin').first().waitFor({ timeout: 30_000 });
  await page.getByRole('button', { name: /^Commentaires/ }).first().click();
  await page.locator('button.summary').first().click();
  await page.getByRole('button', { name: 'Résoudre', exact: true }).first().click();
  await page.getByText(loadFailure).waitFor({ timeout: 15_000 });
  await page.getByRole('button', { name: 'Bloc',exact:true }).click();
  await page.frameLocator('iframe.published-page').getByText('Intro paragraph').click();
  const text = page.getByRole('dialog', { name: 'Ajouter un commentaire' }).getByRole('textbox');
  await text.fill('Being written');
  await page.getByRole('button', { name: 'Réessayer' }).click();
  await page.getByText(loadFailure).waitFor({ state: 'hidden' });
  assert.equal(listings(), 4);
  assert.equal(await text.inputValue(), 'Being written');
});

async function liveText(page: import('playwright-core').Page): Promise<string> {
  return (await page.locator('.st-review-layer__sr-live').textContent()) ?? '';
}

test('the composer on a block without data-anchor-id shows a human label, never a CSS selector', { timeout: 60_000 }, async (t) => {
  const { page } = await openCommentsProbe(t, { anchor: 'sel', lifecycle: 'open' });
  const paragraph = page.frameLocator('iframe.published-page').getByText('Intro paragraph');
  await paragraph.waitFor({ timeout: 30_000 });
  await addFromBar(page,true);
  await paragraph.click();
  const composer = page.getByRole('dialog', { name: 'Ajouter un commentaire' });
  await composer.getByRole('textbox').waitFor({ timeout: 15_000 });
  // The aid-less element anchor carries only `p:nth-of-type(1)`: the reader
  // sees the neutral label instead.
  await composer.getByText('Bloc sélectionné', { exact: true }).waitFor({ timeout: 15_000 });
  assert.equal(await composer.getByText(/nth-of-type/).count(), 0);
  await composer.getByRole('button', { name: 'Annuler' }).click();
  await composer.waitFor({ state: 'hidden' });
});

test('an anchored thread never announces as orphan after reload', { timeout: 60_000 }, async (t) => {
  const { page } = await openCommentsProbe(t, { anchor: 'aid', lifecycle: 'open' });
  const heading = page.frameLocator('iframe.published-page').getByRole('heading', { name: 'Published page' });
  await heading.waitFor({ timeout: 30_000 });
  await page.locator('button.st-review-pin').first().waitFor({ timeout: 30_000 });
  await page.waitForTimeout(1500);
  assert.ok(!/orphan|orphelin/i.test(await liveText(page)), `unexpected orphan announcement: ${await liveText(page)}`);
  await page.reload();
  await heading.waitFor({ timeout: 30_000 });
  await page.locator('button.st-review-pin').first().waitFor({ timeout: 30_000 });
  await page.waitForTimeout(1500);
  assert.ok(!/orphan|orphelin/i.test(await liveText(page)), `orphan announcement after reload: ${await liveText(page)}`);
});

test('a resolved thread stays reachable at desktop width after reload', { timeout: 90_000 }, async (t) => {
  // Tall page: the anchored block is off-screen, so no pin renders and the
  // header button is the only entry point — at every width.
  const { page } = await openCommentsProbe(t, {
    anchor: 'aid', lifecycle: 'closed', tall: true, viewport: { width: 1440, height: 900 } });
  const heading = page.frameLocator('iframe.published-page').getByRole('heading', { name: 'Published page' });
  await heading.waitFor({ timeout: 30_000 });
  await page.waitForTimeout(1500);
  assert.equal(await page.locator('button.st-review-pin').count(), 0);
  await page.getByRole('button', { name: /Commentaires/ }).click();
  await page.getByRole('tab', { name: 'Résolus (1)' }).click();
  await page.getByText('Great heading').waitFor({ timeout: 15_000 });
  await page.locator('button.summary').first().click();
  const reopen = page.getByRole('button', { name: 'Réouvrir', exact: true }).first();
  await reopen.waitFor({ timeout: 15_000 });
  const answer = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return response.request().method() === 'POST' && url.pathname.endsWith('/lifecycle');
  });
  await reopen.click();
  assert.equal((await answer).status(), 200);
  await page.getByRole('button', { name: 'Résoudre', exact: true }).first().waitFor({ timeout: 15_000 });
});

test('a resolved thread stays reachable at phone width through the header button', { timeout: 90_000 }, async (t) => {
  // 360 px witness for the header entry point: the anchored block is
  // off-screen on a tall page, so no pin renders and the header button is
  // the only entry point — the phone counterpart of the desktop leg above.
  const { page } = await openCommentsProbe(t, {
    anchor: 'aid', lifecycle: 'closed', tall: true, viewport: { width: 360, height: 800 } });
  const heading = page.frameLocator('iframe.published-page').getByRole('heading', { name: 'Published page' });
  await heading.waitFor({ timeout: 30_000 });
  await page.waitForTimeout(1500);
  assert.equal(await page.locator('button.st-review-pin').count(), 0);
  await page.getByRole('button', { name: /Commentaires/ }).click();
  await page.getByRole('tab', { name: 'Résolus (1)' }).click();
  await page.getByText('Great heading').waitFor({ timeout: 15_000 });
  await page.locator('button.summary').first().click();
  const reopen = page.getByRole('button', { name: 'Réouvrir', exact: true }).first();
  await reopen.waitFor({ timeout: 15_000 });
  const answer = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return response.request().method() === 'POST' && url.pathname.endsWith('/lifecycle');
  });
  await reopen.click();
  assert.equal((await answer).status(), 200);
  await page.getByRole('button', { name: 'Résoudre', exact: true }).first().waitFor({ timeout: 15_000 });
});

test('the header Commentaires button opens the comments panel', { timeout: 60_000 }, async (t) => {
  const { page } = await openCommentsProbe(t, { anchor: 'aid', lifecycle: 'open' });
  const heading = page.frameLocator('iframe.published-page').getByRole('heading', { name: 'Published page' });
  await heading.waitFor({ timeout: 30_000 });
  await page.locator('button.st-review-pin').first().waitFor({ timeout: 30_000 });
  const button = page.getByRole('button', { name: /Commentaires/ });
  await button.waitFor({ timeout: 15_000 });
  assert.equal(await page.getByRole('button', { name: 'Ajouter un commentaire' }).count(), 0);
  assert.match((await button.textContent()) ?? '', /1/);
  assert.equal(await button.getAttribute('aria-expanded'), 'false');
  await button.click();
  assert.equal(await button.getAttribute('aria-expanded'), 'true');
  assert.equal(await page.getByRole('menuitem').count(), 0);
  await page.getByRole('tab', { name: 'Ouverts (1)' }).waitFor();
  await page.getByText('Great heading').waitFor({ timeout: 15_000 });
  await page.getByRole('button',{name:'Fermer le panneau de commentaires'}).click();
  assert.equal(await button.getAttribute('aria-expanded'), 'false');

  const { page: plain } = await openCommentsProbe(t, { anchor: 'aid', lifecycle: 'open', commentsEnabled: false });
  await plain.frameLocator('iframe.published-page').getByRole('heading', { name: 'Published page' })
    .waitFor({ timeout: 30_000 });
  await plain.waitForTimeout(1500);
  assert.equal(await plain.getByRole('button', { name: /Commentaires/ }).count(), 0);
});

test('phone comments support keyboard capture and cancellation without a floating button', async (t) => {
  const { page } = await openCommentsProbe(t, {
    anchor: 'aid', lifecycle: 'open', viewport: { width: 360, height: 800 },
  });
  await page.locator('button.st-review-pin').first().waitFor();
  const comments = page.getByRole('button', { name: /Commentaires/ });
  await comments.press('Enter');
  const tab = page.getByRole('tab', { name:'Ouverts (1)' });
  await tab.waitFor();
  assert.ok(await tab.evaluate(item => item === document.activeElement));
  await page.keyboard.press('Escape');
  assert.ok(await comments.evaluate(item => item === document.activeElement));
  await comments.press('Enter');
  await page.getByRole('button', { name:'Bloc', exact:true }).press('Enter');
  await page.getByRole('button', { name: 'Annuler', exact: true }).click();
  assert.equal(await page.getByRole('button', { name: 'Ajouter un commentaire' }).count(), 0);
  await addFromBar(page,true);
  await page.frameLocator('iframe.published-page').getByRole('heading', { name: 'Published page' }).click();
  await page.getByRole('dialog', { name: 'Ajouter un commentaire' }).getByRole('textbox').waitFor();
});

test('a viewer can list threads from the bar without an add action', async (t) => {
  const { page } = await openCommentsProbe(t, { anchor: 'aid', lifecycle: 'open', canComment: false });
  await page.locator('button.st-review-pin').first().waitFor();
  await page.getByRole('button', { name: /Commentaires/ }).click();
  const list = page.getByRole('tab', { name: 'Ouverts (1)' });
  await list.waitFor();
  assert.equal(await page.getByRole('menuitem', { name: 'Ajouter un commentaire' }).count(), 0);
  assert.equal(await page.locator('.review-tools').count(), 0);
  await page.getByText('Great heading').waitFor();
});

test('the shared header keeps comments accessible on phone and desktop', { timeout: 120_000 }, async (t) => {
  const title = 'A fairly long published page title for the header';
  const { page } = await openCommentsProbe(t, {
    anchor: 'aid', lifecycle: 'open', viewport: { width: 360, height: 640 }, pageTitle: title });
  const heading = page.frameLocator('iframe.published-page').getByRole('heading', { name: 'Published page' });
  await heading.waitFor({ timeout: 30_000 });
  await page.locator('button.st-review-pin').first().waitFor({ timeout: 30_000 });
  const button = page.getByRole('button', { name: 'Commentaires, 1 fil ouvert', exact: true });
  const language = page.getByRole('button', { name: 'Changer la langue' });
  const account = page.getByRole('button', { name: 'Menu', exact: true });
  for (const width of [360, 390, 414, 600, 767, 768, 820, 1440]) {
    await page.setViewportSize({ width, height: 640 });
    await (width < 768 ? account : language).waitFor();
    const buttonBox = await button.boundingBox();
    const languageBox = await (width < 768 ? account : language).boundingBox();
    const bar = await page.getByRole('banner').boundingBox();
    assert.ok(buttonBox && languageBox && bar);
    assert.equal(bar.height, width < 768 ? 64 : 80);
    assert.ok(buttonBox.x < languageBox.x);
    if (width >= 768) assert.ok(Math.abs(buttonBox.height - languageBox.height) <= 1);
    assert.equal((await button.textContent())?.trim(), '1');
    assert.equal(await page.getByText(title, { exact: true }).isVisible(), width >= 768);
  }
  await button.click();
  assert.equal(await page.getByRole('menuitem').count(), 0);
  await page.getByRole('tab', { name: 'Ouverts (1)' }).waitFor();
  await page.getByText('Great heading').waitFor({ timeout: 15_000 });

  await language.click();
  await page.getByRole('menuitem', { name: 'English', exact: true }).click();
  await page.getByRole('button', { name: 'Comments, 1 open thread' }).waitFor({ timeout: 15_000 });
  await page.getByRole('button', { name: 'Change language' }).click();
  await page.getByRole('menuitem', { name: 'Browser language' }).click();
  await button.waitFor({ timeout: 15_000 });
});

test('the header comments entry names a zero open-thread count in both locales', { timeout: 90_000 }, async (t) => {
  // No open thread: no badge renders, and the always-on accessible name
  // uses the singular in French (« 0 fil ouvert ») but the plural in
  // English ("0 open threads"). The header reads « Commentaires, chargement »
  // until the first listing settles, so wait for the settled zero name
  // instead of asserting the pre-listing loading name.
  const { page } = await openCommentsProbe(t, { anchor: 'aid', lifecycle: 'closed' });
  const heading = page.frameLocator('iframe.published-page').getByRole('heading', { name: 'Published page' });
  await heading.waitFor({ timeout: 30_000 });
  const button = page.getByRole('button', { name: /Commentaires/ });
  await button.waitFor({ timeout: 15_000 });
  const waitForLabel = async (
    locator: import('playwright-core').Locator, expected: string, fallback: string,
  ) => {
    const deadline = Date.now() + 30_000;
    let label = await locator.getAttribute('aria-label');
    while (label !== expected && Date.now() < deadline) {
      await page.waitForTimeout(250);
      label = await locator.getAttribute('aria-label');
    }
    assert.equal(label, expected, `settled header name never observed (last: ${label ?? fallback})`);
  };
  await waitForLabel(button, 'Commentaires, 0 fil ouvert', 'Commentaires, chargement');
  assert.equal(await page.locator('header [data-count]').count(), 0);

  await page.addInitScript(() => localStorage.setItem('locale', 'en'));
  await page.reload();
  await heading.waitFor({ timeout: 30_000 });
  const english = page.getByRole('button', { name: /Comments/ });
  await english.waitFor({ timeout: 15_000 });
  await waitForLabel(english, 'Comments, 0 open threads', 'Comments, loading');
});

test('the header comments name shows no count while the first listing is still loading', { timeout: 120_000 }, async (t) => {
  // Delayed by-resource response with three open threads: until it settles
  // the header must not claim a zero count. Samples across the delay never
  // read « 0 fil ouvert » — they show the loading name with no badge — and
  // once the listing lands the true count (3 open threads) appears.
  const { page } = await openCommentsProbe(t, {
    anchor: 'aid', lifecycle: 'open', openThreads: 3, delayThreadsByResourceMs: 3000 });
  const button = page.getByRole('button', { name: /Commentaires/ });
  await button.waitFor({ timeout: 15_000 });
  const seen: string[] = [];
  for (let sample = 0; sample < 8; sample += 1) {
    seen.push((await button.getAttribute('aria-label')) ?? '');
    await page.waitForTimeout(250);
  }
  for (const name of seen) {
    assert.ok(!name.includes('0 fil'), `false zero count while loading: ${name}`);
  }
  assert.ok(seen.includes('Commentaires, chargement'), `loading name never observed: ${seen.join(' | ')}`);
  assert.equal(await page.locator('header [data-count]').count(), 0);
  await page.locator('button.st-review-pin').first().waitFor({ timeout: 30_000 });
  assert.equal(await button.getAttribute('aria-label'), 'Commentaires, 3 fils ouverts');
  const badge = page.locator('header [data-count]');
  assert.equal(((await badge.textContent()) ?? '').trim(), '3');
});

test('a delayed listing whose context settles first never exposes the plain header name', { timeout: 120_000 }, async (t) => {
  // Context answers immediately, by-resource listing is delayed: until the
  // count is known the header stays on the loading name and never flashes
  // the plain name (reserved for error and comments-off) nor a false zero.
  // Error and comments-off legs below confirm the plain name still wins.
  const { page } = await openCommentsProbe(t, {
    anchor: 'aid', lifecycle: 'open', openThreads: 3, delayThreadsByResourceMs: 3000 });
  const button = page.getByRole('button', { name: /Commentaires/ });
  await button.waitFor({ timeout: 15_000 });
  const seen: string[] = [];
  for (let sample = 0; sample < 10; sample += 1) {
    seen.push((await button.getAttribute('aria-label')) ?? '');
    await page.waitForTimeout(200);
  }
  for (const name of seen) {
    assert.notEqual(name, 'Commentaires', `plain name exposed before count: ${seen.join(' | ')}`);
    assert.ok(!name.includes('0 fil'), `false zero count while loading: ${name}`);
  }
  assert.ok(seen.includes('Commentaires, chargement'), `loading name never observed: ${seen.join(' | ')}`);
  assert.equal(await page.locator('header [data-count]').count(), 0);
  await page.locator('button.st-review-pin').first().waitFor({ timeout: 30_000 });
  assert.equal(await button.getAttribute('aria-label'), 'Commentaires, 3 fils ouverts');
  const badge = page.locator('header [data-count]');
  assert.equal(((await badge.textContent()) ?? '').trim(), '3');

  const { page: failed } = await openCommentsProbe(t, { anchor: 'aid', lifecycle: 'open', byResourceFails: true });
  const failedHeading = failed.frameLocator('iframe.published-page').getByRole('heading', { name: 'Published page' });
  await failedHeading.waitFor({ timeout: 30_000 });
  const failedButton = failed.getByRole('button', { name: /Commentaires/ });
  await failedButton.waitFor({ timeout: 15_000 });
  const failedDeadline = Date.now() + 30_000;
  let failedLabel = await failedButton.getAttribute('aria-label');
  while (failedLabel !== 'Commentaires' && Date.now() < failedDeadline) {
    await failed.waitForTimeout(250);
    failedLabel = await failedButton.getAttribute('aria-label');
  }
  assert.equal(failedLabel, 'Commentaires');

  const { page: off } = await openCommentsProbe(t, { anchor: 'aid', lifecycle: 'open', commentsEnabled: false });
  await off.frameLocator('iframe.published-page').getByRole('heading', { name: 'Published page' })
    .waitFor({ timeout: 30_000 });
  await off.waitForTimeout(1500);
  assert.equal(await off.getByRole('button', { name: /Commentaires/ }).count(), 0);
});

test('the header comments entry names a zero count when the listing holds no threads', { timeout: 90_000 }, async (t) => {
  // A listing that succeeds with no threads at all settles on the zero
  // name (never on loading) and renders no badge. This is the user with
  // zero threads from the start, distinct from the closed-thread leg.
  const { page } = await openCommentsProbe(t, { anchor: 'aid', lifecycle: 'open', openThreads: 0 });
  const heading = page.frameLocator('iframe.published-page').getByRole('heading', { name: 'Published page' });
  await heading.waitFor({ timeout: 30_000 });
  const button = page.getByRole('button', { name: /Commentaires/ });
  await button.waitFor({ timeout: 15_000 });
  const deadline = Date.now() + 30_000;
  let label = await button.getAttribute('aria-label');
  while (label !== 'Commentaires, 0 fil ouvert' && Date.now() < deadline) {
    await page.waitForTimeout(250);
    label = await button.getAttribute('aria-label');
  }
  assert.equal(label, 'Commentaires, 0 fil ouvert');
  assert.equal(await page.locator('header [data-count]').count(), 0);
});

test('the header comments entry shows a plain name when the comments listing fails', { timeout: 90_000 }, async (t) => {
  // The first list() rejects: the header must leave the loading name for
  // the plain name (no count, no badge) and never read as a zero count.
  // The reader error stays the authoritative signal in the page body.
  const { page } = await openCommentsProbe(t, { anchor: 'aid', lifecycle: 'open', byResourceFails: true });
  const heading = page.frameLocator('iframe.published-page').getByRole('heading', { name: 'Published page' });
  await heading.waitFor({ timeout: 30_000 });
  const button = page.getByRole('button', { name: /Commentaires/ });
  await button.waitFor({ timeout: 15_000 });
  const deadline = Date.now() + 30_000;
  let label = await button.getAttribute('aria-label');
  while (label !== 'Commentaires' && Date.now() < deadline) {
    await page.waitForTimeout(250);
    label = await button.getAttribute('aria-label');
  }
  assert.equal(label, 'Commentaires');
  assert.equal(await page.locator('header [data-count]').count(), 0);
  await page.getByText(loadFailure).waitFor({ timeout: 15_000 });
});

test('the header comments entry shows a plain name when no client will list for the release', { timeout: 90_000 }, async (t) => {
  // A failed context (no client ever opens) and a context naming another
  // release (no listing is issued) both leave the header on the plain name
  // rather than on the loading name forever.
  const { page } = await openCommentsProbe(t, { anchor: 'aid', lifecycle: 'open', contextFails: true });
  const heading = page.frameLocator('iframe.published-page').getByRole('heading', { name: 'Published page' });
  await heading.waitFor({ timeout: 30_000 });
  const button = page.getByRole('button', { name: /Commentaires/ });
  await button.waitFor({ timeout: 15_000 });
  const deadline = Date.now() + 30_000;
  let label = await button.getAttribute('aria-label');
  while (label !== 'Commentaires' && Date.now() < deadline) {
    await page.waitForTimeout(250);
    label = await button.getAttribute('aria-label');
  }
  assert.equal(label, 'Commentaires');
  assert.equal(await page.locator('header [data-count]').count(), 0);

  const { page: mismatched } = await openCommentsProbe(t, { anchor: 'aid', lifecycle: 'open', releaseMismatch: true });
  await mismatched.frameLocator('iframe.published-page').getByRole('heading', { name: 'Published page' })
    .waitFor({ timeout: 30_000 });
  const other = mismatched.getByRole('button', { name: /Commentaires/ });
  await other.waitFor({ timeout: 15_000 });
  const otherDeadline = Date.now() + 30_000;
  let otherLabel = await other.getAttribute('aria-label');
  while (otherLabel !== 'Commentaires' && Date.now() < otherDeadline) {
    await mismatched.waitForTimeout(250);
    otherLabel = await other.getAttribute('aria-label');
  }
  assert.equal(otherLabel, 'Commentaires');
  assert.equal(await mismatched.locator('header [data-count]').count(), 0);
});

test('phone preferences and account actions follow the reader to desktop', async (t) => {
  const { page } = await openCommentsProbe(t, {
    anchor: 'aid', lifecycle: 'open', viewport: { width: 360, height: 800 },
  });
  await page.emulateMedia({ colorScheme: 'light' });
  const menu = page.getByRole('button', { name: 'Menu', exact: true });
  await menu.click();
  const drawer = page.getByRole('dialog', { name: 'Menu du site' });
  const identity = drawer.getByRole('button', { name: 'Compte de Camille' });
  const logout = drawer.getByRole('button', { name: 'Se déconnecter' });
  await logout.waitFor();
  await identity.click();
  assert.equal(await logout.count(), 0);
  await identity.click();
  await logout.waitFor();
  await drawer.getByRole('button', { name: 'Sombre' }).click();
  await page.locator('html[data-color-mode="dark"]').waitFor();
  await menu.click();
  await drawer.getByRole('button', { name: 'English' }).click();
  await page.reload();
  await page.locator('html[lang="en"][data-color-mode="dark"]').waitFor();
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.getByRole('button', { name: 'Account for Camille' }).press('Enter');
  const signOut = page.getByRole('menuitem', { name: 'Sign out' });
  assert.ok(await signOut.evaluate(item => item === document.activeElement));
  await page.keyboard.press('Escape');
  const appearance = page.getByRole('button', { name: 'Appearance: Dark', exact: true });
  assert.equal(await appearance.getAttribute('title'), 'Appearance: Dark');
  await appearance.click();
  await page.locator('html[data-color-mode="light"]').waitFor();
  await page.getByRole('button', { name: 'Appearance: Automatic', exact: true }).click();
  await page.getByRole('button', { name: 'Appearance: Light', exact: true }).waitFor();
});

test('the header opens sharing from the phone menu and desktop toolbar', { timeout: 120_000 }, async (t) => {
  const title = 'A fairly long published page title for the header';
  const { page } = await openCommentsProbe(t, {
    anchor: 'aid', lifecycle: 'open', viewport: { width: 360, height: 640 }, pageTitle: title, canShare: true });
  const share = page.getByRole('button', { name: 'Partager', exact: true });
  const account = page.getByRole('button', { name: 'Menu', exact: true });
  const menu = page.getByRole('dialog', { name: 'Menu du site', exact: true });
  for (const width of [360, 390, 414, 600]) {
    await page.setViewportSize({ width, height: 640 });
    assert.equal(await share.count(), 0);
    await account.click();
    await menu.getByRole('button', { name: 'Partager', exact: true }).waitFor();
    await page.keyboard.press('Escape');
    assert.equal(await account.evaluate(element => element === document.activeElement), true);
  }
  for (const width of [820, 1440]) {
    await page.setViewportSize({ width, height: 640 });
    await share.waitFor();
    const comments = await page.getByRole('button', { name: /Commentaires/ }).boundingBox();
    const sharing = await share.boundingBox();
    const locale = await page.getByRole('button', { name: 'Changer la langue' }).boundingBox();
    assert.ok(comments && sharing && locale);
    assert.ok(comments.x < sharing.x && sharing.x < locale.x);
    assert.equal(sharing.height, locale.height);
  }
  for (const width of [360, 1440]) {
    await page.setViewportSize({ width, height: 640 });
    if (width === 360) await account.click();
    await share.click();
    const dialog = page.getByRole('dialog', { name: `Partager « ${title} »` });
    await dialog.getByRole('button', { name: 'Fermer', exact: true }).click();
    await dialog.waitFor({ state: 'hidden', timeout: 15_000 });
    const trigger = width === 360 ? account : share;
    assert.equal(await trigger.evaluate(element => element === document.activeElement), true);
  }
});

test('the Versions dialog returns focus to the page actions trigger', { timeout: 120_000 }, async (t) => {
  // Same freeze as the Share dialog: the menu unmounts under the focused
  // item on select, so the opener parks focus on the overflow trigger first.
  const title = 'Page des versions';
  const { page } = await openCommentsProbe(t, { anchor: 'aid', lifecycle: 'open',
    pageTitle: title, canShare: true, artifacts: true });
  await page.frameLocator('iframe.published-page').getByRole('heading', { name: 'Published page' })
    .waitFor({ timeout: 30_000 });
  const dialog = page.getByRole('dialog', { name: 'Versions de la page' });
  const phone = () => page.viewportSize()!.width < 768;
  const close = async (escape: boolean) => {
    const trigger = page.getByRole('button', { name: phone() ? 'Menu' : 'Actions de la page', exact: true });
    await trigger.click();
    await page.getByRole(phone() ? 'button' : 'menuitem', { name: 'Versions', exact: true }).click();
    await dialog.waitFor({ timeout: 15_000 });
    // While the version list loads the dialog is busy and dismissible=false,
    // so wait for the settled publish form before closing either way.
    await dialog.getByRole('button', { name: 'Publier la version', exact: true }).waitFor({ timeout: 15_000 });
    if (escape) await page.keyboard.press('Escape');
    else await dialog.getByRole('button', { name: 'Fermer', exact: true }).click();
    await dialog.waitFor({ state: 'hidden', timeout: 15_000 });
    // Never the document body: the parked trigger takes focus back.
    assert.equal(await trigger.evaluate((element) => element === document.activeElement), true,
      `focus did not return to the page actions trigger (${escape ? 'Escape' : 'close button'})`);
  };
  await page.setViewportSize({ width: 414, height: 640 });
  await close(true);
  await close(false);
  await page.setViewportSize({ width: 1440, height: 900 });
  await close(true);
  await close(false);
});

test('the publish dialog returns focus to the page actions trigger', { timeout: 120_000 }, async (t) => {
  // Non-artifacts accounts open the publish-only dialog from the same menu
  // item, so it shares the focus parking above.
  const title = 'Page à publier';
  const { page } = await openCommentsProbe(t, { anchor: 'aid', lifecycle: 'open',
    pageTitle: title, canShare: true });
  await page.frameLocator('iframe.published-page').getByRole('heading', { name: 'Published page' })
    .waitFor({ timeout: 30_000 });
  const dialog = page.getByRole('dialog', { name: 'Publier une nouvelle version' });
  const phone = () => page.viewportSize()!.width < 768;
  const close = async (escape: boolean) => {
    const trigger = page.getByRole('button', { name: phone() ? 'Menu' : 'Actions de la page', exact: true });
    await trigger.click();
    await page.getByRole(phone() ? 'button' : 'menuitem', { name: 'Publier une nouvelle version', exact: true }).click();
    await dialog.waitFor({ timeout: 15_000 });
    if (escape) await page.keyboard.press('Escape');
    else await dialog.getByRole('button', { name: 'Fermer', exact: true }).click();
    await dialog.waitFor({ state: 'hidden', timeout: 15_000 });
    assert.equal(await trigger.evaluate((element) => element === document.activeElement), true,
      `focus did not return to the page actions trigger (${escape ? 'Escape' : 'close button'})`);
  };
  await page.setViewportSize({ width: 414, height: 640 });
  await close(true);
  await close(false);
  await page.setViewportSize({ width: 1440, height: 900 });
  await close(true);
  await close(false);
});

// Home listing probe: the site shell at `/` for an approved account. The
// route fallback renders the shell without a page id on purpose: passing the
// reader id sets data-mode=artifact and mounts the reader instead of the
// home listing, so no page row ever appears.
async function openPagesHomeProbe(t: TestContext, options: {
  artifacts?: boolean;
  admin?: boolean;
  browserUpload?: boolean;
  viewport?: { width: number; height: number };
}) {
  const browser = await chromium.launch(await browserOptions(t));
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: 'fr-CA', viewport: options.viewport });
  if (options.viewport) await page.setViewportSize(options.viewport);
  page.setDefaultTimeout(8000);
  const shell = createShell(site, rawBase, 'v0');
  const entry = { id: 'b0000000-0000-4000-8000-000000000003', title: 'Page de la liste', createdAt: '2026-01-01', lastPublishedAt: '2026-01-02' };
  await page.route('**/*', async (route) => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    if (pathname === '/auth/me') return route.fulfill({ json: { displayName: 'Camille', email: 'camille@example.test', approved: true,
      admin: options.admin ?? false, ...(options.artifacts ? { artifacts: true } : {}),
      ...(options.browserUpload ? { browserUpload: true } : {}) } });
    if (pathname === '/api/pages') return route.fulfill({ json: [entry] });
    if (pathname === '/admin/pages') return route.fulfill({ json: [entry] });
    if (pathname === '/api/artifacts_list') return route.fulfill({ json: [entry] });
    if (pathname === '/api/artifacts_list_versions') {
      return route.fulfill({ json: { output: { currentReleaseId: id, versions: [], nextCursor: null } } });
    }
    if (pathname === '/api/artifacts_list_access') return route.fulfill({ json: [] });
    const response = await shell.render(pathname);
    return response ? route.fulfill({ body: Buffer.from(await response.arrayBuffer()), headers: Object.fromEntries(response.headers) }) : route.abort();
  });
  await page.goto(site);
  const card = page.getByRole('listitem').filter({ has: page.locator(`a[href="/p/${entry.id}"]`) });
  await card.waitFor({ timeout: 15_000 });
  return { page, card };
}

test('the home Versions dialog returns focus to its card button', { timeout: 120_000 }, async (t) => {
  const { page, card } = await openPagesHomeProbe(t, { artifacts: true });
  const dialog = page.getByRole('dialog', { name: 'Versions de la page' });
  const button = card.getByRole('button', { name: 'Versions, Page de la liste', exact: true });
  const close = async (escape: boolean) => {
    await button.click();
    await dialog.waitFor({ timeout: 15_000 });
    await dialog.getByRole('button', { name: 'Publier la version', exact: true }).waitFor({ timeout: 15_000 });
    if (escape) await page.keyboard.press('Escape');
    else await dialog.getByRole('button', { name: 'Fermer', exact: true }).click();
    await dialog.waitFor({ state: 'hidden', timeout: 15_000 });
    assert.equal(await button.evaluate((element) => element === document.activeElement), true,
      `focus did not return to the Versions button (${escape ? 'Escape' : 'close button'})`);
  };
  await page.setViewportSize({ width: 414, height: 640 });
  await close(true);
  await close(false);
  await page.setViewportSize({ width: 1440, height: 900 });
  await close(true);
  await close(false);
});

test('the home publish dialog returns focus to its card button', { timeout: 120_000 }, async (t) => {
  const { page, card } = await openPagesHomeProbe(t, {});
  const dialog = page.getByRole('dialog', { name: 'Publier une nouvelle version' });
  const button = card.getByRole('button', { name: 'Nouvelle version, Page de la liste', exact: true });
  const close = async (escape: boolean) => {
    await button.click();
    await dialog.waitFor({ timeout: 15_000 });
    if (escape) await page.keyboard.press('Escape');
    else await dialog.getByRole('button', { name: 'Fermer', exact: true }).click();
    await dialog.waitFor({ state: 'hidden', timeout: 15_000 });
    assert.equal(await button.evaluate((element) => element === document.activeElement), true,
      `focus did not return to the publish button (${escape ? 'Escape' : 'close button'})`);
  };
  await page.setViewportSize({ width: 414, height: 640 });
  await close(true);
  await close(false);
  await page.setViewportSize({ width: 1440, height: 900 });
  await close(true);
  await close(false);
});

test('the home manage-access dialog returns focus to its card button', { timeout: 120_000 }, async (t) => {
  const { page, card } = await openPagesHomeProbe(t, { artifacts: true, admin: true });
  const dialog = page.getByRole('dialog', { name: 'Gérer les accès à « Page de la liste »' });
  const button = card.getByRole('button', { name: 'Gérer les accès, Page de la liste', exact: true });
  await page.getByRole('tab', { name: 'Toutes les pages', exact: true }).click();
  await button.waitFor({ timeout: 15_000 });
  const close = async (escape: boolean) => {
    await button.click();
    await dialog.waitFor({ timeout: 15_000 });
    if (escape) await page.keyboard.press('Escape');
    else await dialog.getByRole('button', { name: 'Fermer', exact: true }).click();
    await dialog.waitFor({ state: 'hidden', timeout: 15_000 });
    assert.equal(await button.evaluate((element) => element === document.activeElement), true,
      `focus did not return to the manage-access button (${escape ? 'Escape' : 'close button'})`);
  };
  await page.setViewportSize({ width: 414, height: 640 });
  await close(true);
  await close(false);
  await page.setViewportSize({ width: 1440, height: 900 });
  await close(true);
  await close(false);
});

test('the home upload-files dialog returns focus to its opener', { timeout: 120_000 }, async (t) => {
  const { page } = await openPagesHomeProbe(t, { artifacts: true, browserUpload: true });
  const dialog = page.getByRole('dialog', { name: 'Publier une page' });
  const publish = page.getByRole('button', { name: 'Publier', exact: true });
  const button = page.getByRole('button', { name: 'Envoyer des fichiers séparés', exact: true });
  const close = async (escape: boolean) => {
    await publish.click();
    await button.click();
    await dialog.waitFor({ timeout: 15_000 });
    if (escape) await page.keyboard.press('Escape');
    else await dialog.getByRole('button', { name: 'Fermer', exact: true }).click();
    await page.locator('.publish-separate:focus').waitFor();
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
  };
  await page.setViewportSize({ width: 414, height: 640 });
  await close(true);
  await close(false);
  await page.setViewportSize({ width: 1440, height: 900 });
  await close(true);
  await close(false);
});

const selectionTable = `<table style="width:100%;border-spacing:0">
  <thead><tr><th>Action</th><th>Desktop</th><th>Phone</th></tr></thead>
  <tbody><tr><td>Reply</td><td>Activity</td><td>Actions</td></tr>
  <tr><td>Search</td><td>Left pane</td><td>Menu</td></tr></tbody></table>
  <script defer src="/_reader/selection.js"></script>`;

test('the reader selects a table cell, widens it by keyboard and preserves the draft on failure', async t => {
  const { page } = await openCommentsProbe(t, {anchor:'aid',lifecycle:'open',selection:true});
  const posts: string[] = [];
  await page.route('**/annotations', route => {
    const {content} = route.request().postDataJSON();
    assert.equal(content.body.text,'pin');
    posts.push(content.visualAnchors[0].shapeId);
    return route.fulfill({status:403,json:{code:'denied'}});
  });
  await page.locator('button.st-review-pin').first().waitFor();
  const frame = page.frameLocator('.published-page');
  await frame.locator('body').evaluate(body => {
    const hidden = document.createElement('div');
    hidden.style.display = 'none';
    for (let i=0;i<1100;i++) hidden.append(document.createElement('p'));
    body.append(hidden);
    for (const tag of ['script','style']) {
      const node = document.createElement(tag);
      node.textContent = '/*' + 'a'.repeat(510000) + '*/';
      body.append(node);
    }
    for (let i=0;i<500;i++) {
      const paragraph = document.createElement('p');
      paragraph.textContent = 'Published content ' + i;
      body.append(paragraph);
    }
  });
  await addFromBar(page);
  const tableElement = frame.getByRole('table');
  await tableElement.hover({ position: { x: 20, y: 1 } });
  const table = await tableElement.boundingBox();
  assert.ok(table);
  const hover = page.locator('.review-marks text');
  await hover.waitFor();
  assert.equal(await hover.textContent(),'Tableau');
  assert.ok((await hover.boundingBox())!.y >= table.y);
  await frame.getByText('Activity').click();
  const dialog = page.getByRole('dialog',{name:'Nouveau commentaire'});
  const field = dialog.getByRole('textbox');
  await field.waitFor();
  assert.equal(await field.inputValue(),'');
  await dialog.getByText('Cellule · Desktop / Reply').waitFor();
  assert.equal(await dialog.getByRole('button',{name:'Cellule'}).getAttribute('aria-pressed'),'true');
  assert.equal(await dialog.locator('nav button').count(),4);
  await field.press('Alt+ArrowUp');
  assert.equal(await dialog.locator('nav button:focus').innerText(),'Ligne');
  assert.equal(await dialog.getByRole('button',{name:'Ligne'}).getAttribute('aria-pressed'),'true');
  await dialog.getByRole('button',{name:'Colonne'}).click();
  assert.equal(posts.length,0);
  await field.fill('Review this column');
  await field.press('Control+Enter');
  await dialog.getByRole('alert').waitFor();
  assert.equal(await field.inputValue(),'Review this column');
  assert.equal(posts.length,1);
  assert.equal(JSON.parse(posts[0].slice(6)).elements[0].role,'column');
  await field.press('Escape');
  assert.equal(await dialog.getByRole('button',{name:'Ligne'}).getAttribute('aria-pressed'),'true');
  await field.press('Escape');
  assert.equal(await dialog.getByRole('button',{name:'Cellule'}).getAttribute('aria-pressed'),'true');
  await field.press('Escape');
  await dialog.waitFor({state:'hidden'});
});

test('a reader without comment rights opens an old thread but cannot arm or reply', async t => {
  const { page } = await openCommentsProbe(t, {anchor:'aid',lifecycle:'open',selection:true,canComment:false});
  await page.locator('button.st-review-pin').first().click();
  await page.getByText('Great heading').waitFor();
  assert.equal(await page.getByRole('textbox').count(),0);
  assert.equal(await page.getByRole('button',{name:/Résoudre|Réouvrir|Modifier|Supprimer/}).count(),0);
  assert.equal(await page.locator('.review-tools').count(),0);
  await page.getByRole('button',{name:'Fermer le panneau de commentaires'}).click();
  await page.getByRole('button',{name:/Commentaires/}).click();
  assert.equal(await page.getByRole('menuitem',{name:'Ajouter un commentaire'}).count(),0);
});

test('a public document without a comments gate never opens a review channel or fetches threads', async t => {
  const { page } = await openCommentsProbe(t, {anchor:'aid',lifecycle:'open',commentsEnabled:false});
  const requests: string[] = [];
  page.on('request', request => requests.push(request.url()));
  await page.reload();
  const frame = page.frameLocator('.published-page');
  await frame.getByText('Intro paragraph').click();
  assert.equal(requests.filter(url=>url.includes('/api/comments/')).length,0);
  assert.equal(await page.locator('.reader-review, .review-tools, .review-draft').count(),0);
  assert.equal(await page.getByRole('button',{name:/Commentaires/}).count(),0);
});

test('a drawn column survives resize and reload, then loses its shape when a row disappears', async t => {
  const { page } = await openCommentsProbe(t, {
    anchor: 'aid', lifecycle: 'open', selection: true, viewport: { width: 1440, height: 900 },
  });
  const frame = page.frameLocator('iframe.published-page');
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const writes: string[] = [];
  let annotation: { body: { text: string }; visualAnchors: { shapeId: string }[] } | undefined;
  let thread: object | undefined;
  let comment: object | undefined;
  await page.route('**/api/comments/**', route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (request.method() === 'POST') {
      const content = request.postDataJSON().content;
      writes.push(path.slice(('/api/comments/' + id).length));
      if (path.endsWith('/annotations')) annotation = content;
      else if (path.endsWith('/threads')) thread = content;
      else comment = content;
      return route.fulfill({ json: { hash: 'record-' + writes.length } });
    }
    if (comment && path.endsWith('/threads/by-resource')) return route.fulfill({ json: {
      records: [{ ...annotation, kind: 'annotation-revision', hash: 'record-1' },
        { ...thread, kind: 'thread-structure-revision', hash: 'record-2' }], nextCursor: null,
    } });
    if (comment && path.endsWith('/comments')) return route.fulfill({ json: {
      records: [{ ...comment, kind: 'comment-revision', hash: 'record-3',
        provenance: { registration: { principal: 'camille', registeredAt: Date.now() } } }], nextCursor: null,
    } });
    return route.fallback();
  });
  await page.locator('button.st-review-pin').first().waitFor();
  await addFromBar(page);
  await page.getByRole('button', { name: 'Rectangle' }).click();
  await frame.locator('html > canvas').waitFor();
  const start = await frame.getByText('Desktop').boundingBox();
  const end = await frame.getByText('Left pane').boundingBox();
  assert.ok(start && end);
  await page.mouse.move(start.x + 3, start.y + 3);
  await page.mouse.down();
  await page.mouse.move(end.x + end.width - 3, end.y + end.height - 3, { steps: 6 });
  await page.mouse.up();
  await page.getByText(/colonne Desktop en partie, 3 lignes/).waitFor();
  assert.deepEqual(writes, []);
  await page.getByRole('textbox').fill('Check this column');
  await page.getByRole('button', { name: 'Publier', exact: true }).click();
  await page.locator('.review-draft').waitFor({ state: 'hidden' });
  assert.deepEqual(writes, ['/annotations', '/threads', '/']);
  assert.ok(annotation);
  assert.equal(annotation.body.text,'pin');
  const pin = JSON.parse(annotation.visualAnchors[0].shapeId.slice(6));
  assert.equal(pin.context.version, id);
  assert.equal(pin.elements.length, 3);
  assert.equal(pin.image.length, 1792);
  const polygon = page.locator('svg.review-marks polygon');
  for (const width of [390, 1024]) {
    await page.setViewportSize({ width, height: 820 });
    await page.reload();
    const marker = page.locator('button.st-review-pin');
    await marker.waitFor();
    assert.equal(await polygon.count(),0);
    await marker.hover();
    await polygon.waitFor();
    const shape = await polygon.boundingBox();
    const heading = await frame.getByText('Desktop').boundingBox();
    assert.ok(shape && heading && Math.abs(shape.x - heading.x) < 5 && Math.abs(shape.width - heading.width) < 10);
  }
  const marker = await page.locator("button.st-review-pin").boundingBox();
  const selected = await polygon.boundingBox();
  const table = await frame.locator('table').boundingBox();
  assert.ok(marker && selected && table && marker.x >= table.x + table.width && marker.x + marker.width <= 1024);
  await page.mouse.move(0,0);
  await polygon.waitFor({state:'detached'});
  await page.locator('button.st-review-pin').click();
  await page.getByText('Check this column').waitFor();
  await polygon.waitFor();
  assert.equal(await page.locator('details').getAttribute('open'),null);
  await frame.locator('body').evaluate(body => {
    const excess = document.createElement('div');
    excess.id = 'excess';
    for (let i=0;i<1001;i++) excess.append(document.createElement('span'));
    excess.style.height = '32px';
    body.prepend(excess);
  });
  // Crossing the old element ceiling still repositions this drawing.
  const shifted = (await frame.getByText('Desktop').boundingBox())!;
  await page.waitForFunction(top => {
    const shape = document.querySelector('svg.review-marks polygon');
    return shape && Math.abs(shape.getBoundingClientRect().top-top-3)<2;
  },shifted.y);
  assert.equal(await page.getByText('Repère à revoir').count(),0);
  assert.ok(await page.locator('.anchor .location').isEnabled());
  await frame.locator('#excess').evaluate(node => node.remove());
  await polygon.waitFor();
  await frame.getByText('Activity').evaluate(cell => cell.closest('tr')?.remove());
  await polygon.waitFor({ state: 'detached' });
  await page.getByText('Repère à revoir').waitFor();
  await page.locator('details summary').click();
  await page.locator('details canvas').waitFor();
  assert.deepEqual(errors, []);
});

test('phone hover places the label below the first heading and above the next paragraph', async t => {
  const { page } = await openCommentsProbe(t, {
    anchor: 'aid', lifecycle: 'open', selection: true, viewport: { width: 390, height: 844 },
  });
  await page.locator('button.st-review-pin').waitFor();
  await addFromBar(page);
  const frame = page.frameLocator('.published-page');
  for (const text of ['Published page', 'Intro paragraph']) {
    const block = frame.getByText(text);
    await block.hover();
    const label = page.locator('.review-marks text').filter({ hasText: text });
    const box = await block.boundingBox();
    const tag = await label.evaluate(node => {
      const { top, bottom } = node.getBoundingClientRect();
      const stroke = parseFloat(getComputedStyle(node).strokeWidth) / 2;
      return { top: top - stroke, bottom: bottom + stroke };
    });
    assert.ok(box);
    if (text === 'Published page') assert.ok(tag.top >= box.y + box.height);
    else assert.ok(tag.bottom <= box.y);
  }
});

test('phone confirmation reserves one line for Commenter and only shows the shortcut with a fine pointer', async t => {
  for (const hasTouch of [true, false]) {
    const { page } = await openCommentsProbe(t, {
      anchor: 'aid', lifecycle: 'open', selection: true, hasTouch, viewport: { width: 390, height: 844 },
    });
    await page.locator('button.st-review-pin').waitFor();
    await addFromBar(page);
    const heading = page.frameLocator('.published-page').locator('h1');
    await heading.evaluate(node => {
      node.textContent = 'Pages et h2a — exiger ou non la clé d’accès pour Pages et le client h2a sur téléphone';
    });
    const press = hasTouch ? 'tap' : 'click';
    await heading[press]();
    const confirm = page.getByRole('button', { name: 'Commenter', exact: true });
    await confirm.waitFor();
    await page.evaluate(() => document.fonts.ready);
    const naturalWidth = (await confirm.boundingBox())!.width;
    for (const width of [320, 360, 430, 390]) {
      await page.setViewportSize({ width, height: 844 });
      const layout = await confirm.evaluate(button => {
        const range = document.createRange();
        range.selectNodeContents(button);
        const name = button.previousElementSibling!;
        const { width, right } = button.getBoundingClientRect();
        return { lines: range.getClientRects().length, width, fits: right <= innerWidth,
          clipped: name.scrollHeight > name.clientHeight,
          visibleLines: name.clientHeight / parseFloat(getComputedStyle(name).lineHeight) };
      });
      assert.equal(layout.lines, 1);
      assert.equal(layout.width, naturalWidth);
      assert.equal(layout.visibleLines, 2);
      assert.ok(layout.fits && layout.clipped, JSON.stringify(layout));
    }
    await confirm[press]();
    await page.getByRole('textbox').waitFor();
    assert.equal(await page.getByText('Ctrl + Entrée', { exact: true }).isVisible(), !hasTouch);
  }
});

test('phone selection keeps a compact sheet until confirmation and supports repeated taps', async t => {
  const { page } = await openCommentsProbe(t, {
    anchor: 'aid', lifecycle: 'open', selection: true, viewport: { width: 390, height: 844 },
  });
  await page.locator('button.st-review-pin').waitFor();
  await addFromBar(page);
  await page.frameLocator('.published-page').getByText('Activity').click();
  const sheet = page.getByRole('dialog', { name: 'Nouveau commentaire' });
  const confirm = sheet.getByRole('button', { name: 'Commenter', exact: true });
  await confirm.waitFor();
  assert.ok(await confirm.evaluate(node => document.activeElement === node));
  assert.equal(await sheet.getByRole('textbox').count(), 0);
  for (const name of ['Cellule', 'Ligne', 'Colonne', 'Tableau']) {
    const box = await sheet.getByRole('button', { name }).boundingBox();
    assert.ok(box && box.width >= 44 && box.height >= 44);
  }
  await page.locator('button.review-widen').click();
  assert.equal(await sheet.getByRole('button', { name: 'Ligne' }).getAttribute('aria-pressed'), 'true');
  await confirm.click();
  const field = sheet.getByRole('textbox');
  await field.waitFor();
  assert.ok(await field.evaluate(node => document.activeElement === node));
  await field.press('Alt+ArrowDown');
  await field.press('Escape');
  await sheet.waitFor({ state: 'hidden' });
});

test('coincident threads have distinct pins and only the current selection is outlined', async t => {
  const { page } = await openCommentsProbe(t, { anchor:'aid', lifecycle:'open', selection:true, openThreads:2 });
  const pins = page.locator('button.st-review-pin');
  await pins.nth(1).waitFor();
  const outline = page.locator('.review-legacy-outline');
  assert.equal(await outline.count(),0);
  assert.deepEqual(await pins.evaluateAll(nodes => nodes.map(node => node.dataset.pinIndex)),['1','2']);
  const [first, second] = await pins.evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect()));
  assert.ok(second.top >= first.bottom + 4, 'leave room for the active ring between numbered pins');
  assert.equal(first.left, second.left, 'keep coincident pins in the same margin');
  await pins.nth(1).hover();
  await outline.waitFor();
  await page.mouse.move(0,0);
  await outline.waitFor({state:'detached'});
  await pins.nth(1).click();
  await page.getByRole('heading',{name:'Fil nº 2'}).waitFor();
  await outline.waitFor();
  assert.equal(await page.locator('.message .mine').innerText(),'Great heading');
  assert.equal(await page.getByText('#heading').count(),0);
  assert.equal(await page.getByRole('button',{name:'Modifier le commentaire'}).count(),1);
  assert.equal(await page.getByRole('button',{name:'Supprimer le commentaire'}).count(),1);
  assert.equal(await page.getByRole('button',{name:/Transmettre/}).count(),0);
  await page.locator('.st-review-panel header button').click();
  await page.locator('.st-review-panel').waitFor({state:'detached'});
  assert.ok(await pins.nth(1).evaluate(node => document.activeElement === node));
  await pins.nth(1).click();
  const header = page.getByRole('button',{name:/Commentaires,/});
  assert.deepEqual(await header.evaluate(button => {
    const style = getComputedStyle(button);
    return [style.boxShadow, style.borderColor === style.color];
  }),['none',false]);
  await page.getByRole('button',{name:'Tous les fils'}).click();
  await page.getByRole('tab',{name:'Ouverts (2)'}).waitFor();
  await page.locator('.summary').first().hover();
  await outline.waitFor();
  await page.mouse.move(0,0);
  await outline.waitFor({state:'detached'});
  for (const name of ['Cercler','Rectangle','Texte','Bloc']) {
    const tool = page.getByRole('button',{name,exact:true});
    await tool.click();
    assert.equal(await tool.getAttribute('aria-pressed'),'true');
    assert.equal(await page.locator('.review-tools [aria-pressed=true]').count(),1);
    assert.equal(await page.locator('.summary').count(),2);
  }
});

test('a concurrent edit preserves the draft and deleting the author’s message keeps the guest reply', async t => {
  const {page} = await openCommentsProbe(t,{anchor:'aid',lifecycle:'open',selection:true});
  const mine = polishCommentId;
  const guest = '33333333-0000-4000-8000-000000000002';
  const record = (commentId:string, text:string, principal:string, hash:string) => ({
    kind:'comment-revision', commentId, threadId:polishThreadId, body:{text}, hash, parentCommentId:null,
    provenance:{registration:{principal,registeredAt:Date.now()}},
  });
  let author = record(mine,'Original','camille','first');
  const reply = record(guest,'Guest reply','guest','reply');
  let removed = false;
  await page.route('**/threads/*/comments**', route => route.fulfill({json:{
    records:removed ? [reply] : [author,reply], nextCursor:null,
  }}));
  await page.route('**/'+mine+'/revisions', route => {
    const {content,expected} = route.request().postDataJSON();
    assert.equal(expected.revisionHash,author.hash);
    if (author.hash === 'first') {
      author = record(mine,'Another edit','camille','second');
      return route.fulfill({status:409,json:{code:'conflict'}});
    }
    author = record(mine,content.body.text,'camille','third');
    return route.fulfill({json:author});
  });
  await page.route('**/'+mine+'/lifecycle', route => {
    assert.equal(route.request().postDataJSON().action,'tombstone');
    removed = true;
    return route.fulfill({json:{hash:'removed'}});
  });
  await page.reload();
  await page.locator('button.st-review-pin').click();
  const button = (name:string) => page.getByRole('button',{name,exact:true});
  await button('Modifier le commentaire').click();
  const box = page.getByRole('textbox',{name:'Modifier le commentaire'});
  assert.equal(await box.inputValue(),'Original');
  const save = button('Enregistrer');
  assert.equal(await save.innerText(),'');
  assert.equal(await save.locator('svg').count(),1);
  const hint = page.getByText('Ctrl + Entrée',{exact:true});
  const center = async (node:typeof save) => node.evaluate(el => {
    const rect = el.getBoundingClientRect();
    return rect.y + rect.height / 2;
  });
  assert.ok(Math.abs(await center(save)-await center(hint)) < 1);
  await save.hover();
  await page.getByRole('tooltip',{name:'Enregistrer'}).waitFor();
  await box.fill('My edit');
  await button('Enregistrer').click();
  await page.getByText(/Ce commentaire a changé entre-temps/).waitFor();
  assert.equal(await box.inputValue(),'My edit');
  await box.press('Control+Enter');
  await page.getByText('My edit',{exact:true}).waitFor();
  await button('Supprimer le commentaire').click();
  const height = async (name:string) => (await button(name).boundingBox())!.height;
  assert.equal(await height('Valider'),await height('Résoudre'));
  assert.equal(await height('Annuler'),await height('Résoudre'));
  await button('Annuler').click();
  assert.equal(removed,false);
  await button('Supprimer le commentaire').click();
  await button('Valider').click();
  await page.getByText('My edit',{exact:true}).waitFor({state:'detached'});
  await page.getByText('Guest reply',{exact:true}).waitFor();
  assert.ok(removed);
  assert.equal(await button('Supprimer le commentaire').count(),0);
  assert.equal(await button('Modifier le commentaire').count(),0);
});

test('reader downloads on desktop and mobile report a stopped export', async t => {
  const {page} = await openCommentsProbe(t,{anchor:'aid',lifecycle:'open',artifacts:true,pageTitle:'Published page'});
  await page.route('**/export?*',route => {
    const format = new URL(route.request().url()).searchParams.get('format');
    if (format === 'markdown') return route.fulfill({contentType:'text/markdown',body:'after the edit'});
    assert.equal(format,'json');
    return route.fulfill({json:{text:'after the edit'}});
  });
  await checkReaderDownloads(page,id);
});

test('saved f94acc539f comments keep their markers on a fresh reader load', async t => {
  // Actual capture(), encodePin() and locate() results from Chromium at f94acc539f.
  const saved = JSON.parse(await readFile(new URL('./fixtures/any-page/f94acc539f.json',import.meta.url),'utf8'));
  const missing = [];
  const moved = [];
  for (const name of Object.keys(saved)) {
    const {html,repeat,selector,shape,key,box,main} = saved[name];
    const body = repeat ? html.replace('@',repeat[0].repeat(repeat[1])) : html;
    const published = Buffer.from('<!doctype html><head>'+readerAgentTag+'</head>'+body);
    const {page} = await openCommentsProbe(t,{anchor:'sel',lifecycle:'open',selection:true,
      shapes:[shape],surfaceKey:key,published});
    await page.locator('[data-anchor-survey=settled]').waitFor({timeout:1800});
    const pin = page.locator('button.st-review-pin');
    const visible = await pin.count() === 1;
    t.diagnostic(`${name} main=${main} current=${visible}`);
    if (!visible) { missing.push(name); continue; }
    await pin.hover();
    const mark = page.locator('.review-marks :is(rect,polygon.selected)');
    await mark.waitFor({timeout:1800});
    // Table sizes and glyph widths vary with the browser's installed fonts.
    const anchor = readPin(shape,id)!;
    const expected = anchor.kind === 'block'
      ? await page.frameLocator('.published-page').locator(selector).first().evaluate((n,column)=>{
        const {left,top,width,height} = n.getBoundingClientRect();
        const table = column && n.closest('table')?.getBoundingClientRect();
        return table ? [left,table.top,width,table.height] : [left,top,width,height];
      },anchor.elements[0].role==='column')
      : [box.left,box.top,box.width,box.height];
    const actual = await mark.evaluate(n => {
      const {x,y,width,height} = (n as SVGGraphicsElement).getBBox();
      return [x,y,width,height];
    });
    assert.ok(expected.every((v,k)=>Math.abs(actual[k]-v)<2),JSON.stringify({name,actual,expected}));
    const frame = page.frame({url:raw+'/index.html'})!;
    const [left,top,width,height] = expected;
    const size = await frame.evaluate(()=>[innerWidth,innerHeight]);
    const table = anchor.elements[0].table && frame.locator('table').first();
    const edge = table ? await table.evaluate(n=>n.getBoundingClientRect().right) : left+width;
    const x = Math.max(0,Math.min(size[0]-38,edge+8));
    const y = Math.max(0,Math.min(size[1]-34,top+Math.min(12,(Math.min(height,size[1]-top)-32)/2)));
    const slot = await pin.evaluate(n=>['x','y'].map(a=>Number(n.closest('foreignObject')!.getAttribute(a))));
    if (Math.abs(slot[0]-x)>2 || Math.abs(slot[1]-y)>2) moved.push({name,slot,x,y});
    await pin.click();
    await page.getByText('Great heading',{exact:true}).waitFor({timeout:1800});
    await mark.waitFor({timeout:1800});
    // With space above and below, a column must centre the whole table.
    // Its first selected cell is deliberately off-centre in these fixtures.
    if (table && name.startsWith('table path ') && anchor.elements[0].role==='column') {
      const delta = await table.evaluate(n=>{
        const r = n.getBoundingClientRect();
        return (r.top+r.bottom-innerHeight)/2;
      });
      if (Math.abs(delta)>2) moved.push({name,delta});
    }
  }
  assert.deepEqual(missing,[]);
  assert.deepEqual(moved,[]);
});

for (const companion of ['missing','delayed'] as const) {
  test('only page and design system pins appear with a '+companion+' selection script', async t => {
    const {block} = JSON.parse(await readFile(new URL('./fixtures/any-page/f94acc539f.json',import.meta.url),'utf8'));
    const published = Buffer.from('<!doctype html><head>'+readerAgentTag+'</head>'+block.html+
      '<h1 data-anchor-id="heading">Report</h1>');
    const {page} = await openCommentsProbe(t,{anchor:'sel',lifecycle:'open',selection:true,companion,
      published,openThreads:3,shapes:[block.shape],surfaceKeys:[block.key,
        encodeAnchor({t:'element',v:id,aid:'heading',sel:':scope'}),encodeAnchor({t:'element',v:id,sel:':scope'})]});
    const pins = page.locator('button.st-review-pin');
    const selection = pins.and(page.locator('[aria-label*="Morning observations"]'));
    await pins.nth(1).waitFor({timeout:1800});
    assert.equal(await selection.count(),0);
    assert.equal(await pins.count(),2);
    if (companion==='missing') {
      await page.getByRole('button',{name:/^Commentaires, 3/}).click();
      await page.getByRole('textbox',{name:'Page entière'}).waitFor();
      assert.equal(await selection.count(),0);
      assert.equal(await pins.count(),2);
    } else {
      const frame = page.frame({url:raw+'/index.html'})!;
      await frame.evaluate(()=>Reflect.get(window,'reply')());
      await frame.waitForFunction(()=>Reflect.has(window,'measurePage'));
      assert.equal(await selection.count(),0);
      assert.equal(await pins.count(),2);
      await frame.evaluate(()=>Reflect.get(window,'measurePage')());
      await selection.waitFor({timeout:1800});
      assert.equal(await pins.count(),3);
    }
  });
}

test('shared surface keys preserve the distinct geometry of each annotation', async t => {
  const points: Point[] = [[0,0],[1,0],[1,1],[0,1]];
  const shapes = [['heading','Published page','h1'],['paragraph','Intro paragraph','p']].map(([role,text,path]) =>
    encodePin({kind:'block', context:{version:id,width:1280,height:720,zoom:1,theme:'light'},
      elements:[{role,text,path,id:'',points,share:1}], container:{path,points}}));
  const {page} = await openCommentsProbe(t,{anchor:'aid',lifecycle:'open',selection:true,openThreads:2,shapes});
  const pins = page.locator('button.st-review-pin');
  await pins.nth(1).waitFor();
  const top = async (index:number) => (await pins.nth(index).boundingBox())!.y;
  assert.ok(await top(0) < await top(1));
  const frame = page.frameLocator('.published-page');
  for (const [index,text] of ['Published page','Intro paragraph'].entries()) {
    await pins.nth(index).click();
    await page.getByRole('heading',{name:'Fil nº '+(index+1)}).waitFor();
    const outline = await page.locator('.review-marks rect').boundingBox();
    const block = await frame.getByText(text).boundingBox();
    assert.ok(block && outline && Math.abs(block.y-outline.y) < 2);
  }
});

// Keep the real creation checks, revision hashes and pin links in the browser fixture.
async function recordComments(page: import('playwright-core').Page, previous?: string) {
  const validators = [validateD1Creation];
  if (previous) validators.push((await import(previous + '/server/comments/validate-d12.ts')).validateD1Creation);
  const annotations: ReturnType<typeof createAnnotationRevision>[] = [];
  const threads: ReturnType<typeof createThreadStructureRevision>[] = [];
  const comments: ReturnType<typeof createCommentRevision>[] = [];
  const ctx = {scope:polishScope, pageId:id, releaseId:id};
  const reader = {
    readAnnotationHead:(key:string) => annotations.find(a=>a.annotationId===key) ?? null,
    readThreadHead:(key:string) => threads.find(a=>a.threadId===key) ?? null,
  };
  await page.route('**/api/comments/**', async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path.endsWith('/context')) return route.fulfill({json:{
      ...ctx, principal:'camille',canComment:true,lifecycle:true,bodyCodec:BODY_CODEC,attribution:ATTRIBUTION,
      resource:{scope:polishScope,namespace:'artifacts',kind:'artifact',id},
    }});
    if (request.method()==='POST') {
      const {content,scope} = request.postDataJSON();
      const kind = path.endsWith('/annotations') ? 'annotation' : path.endsWith('/threads') ? 'thread' : 'comment';
      for (const validate of validators) {
        await validate(kind,content,ctx,undefined,reader);
      }
      const input = {...content,scope,provenance:{...content.provenance,
        registration:{principal:'camille',registeredAt:Date.now()}}};
      const record = kind==='annotation' ? createAnnotationRevision(null,input,COMMENTS_CAPACITY)
        : kind==='thread' ? createThreadStructureRevision(null,input,COMMENTS_CAPACITY)
        : createCommentRevision(null,input,COMMENTS_CAPACITY);
      if (record.kind==='annotation-revision') annotations.push(record);
      if (record.kind==='thread-structure-revision') threads.push(record);
      if (record.kind==='comment-revision') comments.push(record);
      return route.fulfill({json:record});
    }
    if (path.endsWith('/threads/by-resource')) return route.fulfill({json:{records:[...annotations,...threads],nextCursor:null}});
    if (path.endsWith('/comments')) return route.fulfill({json:{
      records:comments.filter(c=>path.endsWith('/'+c.threadId+'/comments')), nextCursor:null,
    }});
    return route.fallback();
  });
  return { annotations, threads, comments };
}

const allowed = "document.documentElement.dataset.allowed = 'yes'";
const hash = createHash('sha256').update(allowed).digest('base64');
const rewrite = `<script type="module" nonce="own">/*${filler}*/
  const heading = document.createElement('h1');
  heading.textContent = 'Published page';
  const replacement = document.createElement('body');
  replacement.append(heading);
  document.body.replaceWith(replacement);
  ${allowed}</script>`;
const meta = (policy: string) => `<meta http-equiv="Content-Security-Policy" content="${policy}">`;
function publishedWithReader(stored: Buffer, legacy = false) {
  const scripts = readerLinkScript(site) + readerAgentTag + readerHeaderScript(site);
  const { offset, bytes } = readerAgentInsertion(stored, scripts, legacy);
  return Buffer.concat([stored.subarray(0, offset), bytes, stored.subarray(offset)]);
}

test('both synchronous scripts load and the published body renders while import approval stalls', { timeout: 20_000 }, async t => {
  const sockets = new Set<Socket>();
  let started!: () => void;
  const queryStarted = new Promise<void>(resolve => { started = resolve; });
  let closed!: () => void;
  const connectionsClosed = new Promise<void>(resolve => { closed = resolve; });
  let approvalQueries = 0;
  let disconnected = 0;
  const database = createServer(socket => {
    sockets.add(socket);
    socket.on('error', () => undefined);
    socket.once('close', () => { sockets.delete(socket); });
    socket.once('data', () => {
      // AuthenticationOk and ReadyForQuery. Receive the query but never send its result.
      socket.write(Buffer.from([82, 0, 0, 0, 8, 0, 0, 0, 0, 90, 0, 0, 0, 5, 73]));
      socket.once('data', data => {
        // Comments open their own pool and run BEGIN at startup.
        if (!data.includes('v0_import_completions')) return socket.destroy();
        approvalQueries += 1;
        socket.once('close', () => { if (++disconnected === 4) closed(); });
        started();
      });
    });
  }).listen(0, '127.0.0.1');
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    database.close();
  });
  await once(database, 'listening');
  const databaseAddress = database.address();
  assert.ok(databaseAddress && typeof databaseAddress !== 'string');
  const server = createPagesServer({ log: () => undefined, env: {
    PUBLIC_URL: site, PAGES_RAW_BASE: rawBase, OIDC_ISSUER: 'https://issuer.test',
    PAGES_ARTIFACTS: 'readonly', PAGES_COMMENTS: 'on',
    DATABASE_URL: `postgres://test@127.0.0.1:${databaseAddress.port}/pages`,
    PAGES_V0_IMPORT_DIGEST: 'ab'.repeat(32), PAGES_V0_IMPORT_COMPLETION_ID: id,
    PAGES_V1_S3_ENDPOINT: 'http://storage.test', PAGES_V1_S3_REGION: 'test', PAGES_V1_S3_BUCKET: 'pages',
    PAGES_V1_S3_WRITER_ACCESS_KEY: 'writer', PAGES_V1_S3_WRITER_SECRET_KEY: 'writer-secret',
    PAGES_V1_S3_READER_ACCESS_KEY: 'reader', PAGES_V1_S3_READER_SECRET_KEY: 'reader-secret',
    SESSION_ENCRYPTION_KEY: '01'.repeat(32), READER_TICKET_HMAC_KEY: '02'.repeat(32), COMMENTS_CURSOR_KEY: '03'.repeat(32),
  } }).listen(0, '127.0.0.1');
  t.after(() => { server.close(); server.closeAllConnections(); });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const call = client(address.port);
  const host = new URL(raw).host;
  const request = (path: string, options: Parameters<typeof call>[1] = {}) =>
    call(path, { host, timeoutMs: 8000, ...options });
  const browser = await chromium.launch(await browserOptions(t));
  t.after(() => browser.close());
  const page = await browser.newPage();
  const scriptStatuses = new Map<string, number>();
  const scripts = ['/_reader/agent.js', '/_reader/selection.js'];
  await page.route(`${raw}/**`, async route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/index.html') {
      return route.fulfill({ contentType: 'text/html', body: publishedWithReader(Buffer.from(
        '<!doctype html><head></head><body><h1>Published page</h1></body>')),
      });
    }
    if (!scripts.includes(path)) return route.abort();
    const response = await request(path, { headers: { 'Sec-Fetch-Dest': 'script' } }).catch(() => undefined);
    if (!response) return route.abort();
    scriptStatuses.set(path, response.status);
    const headers = Object.fromEntries(Object.entries(response.headers)
      .filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
    return route.fulfill({ status: response.status, headers, body: response.body });
  });

  const start = performance.now();
  const gated = Promise.all([
    request('/_reader/bridge'),
    request('/_reader/agent.js', { method: 'HEAD' }),
    request('/_reader/selection.js', { method: 'POST' }),
    request('/_reader/%61gent.js'),
  ]);
  void gated.catch(() => undefined);
  await queryStarted;
  await page.goto(raw + '/index.html');
  assert.deepEqual(scripts.map(path => scriptStatuses.get(path)), [200, 200]);
  assert.ok(await page.getByRole('heading', { name: 'Published page' }).isVisible());
  assert.ok(await page.evaluate(() => 'StReviewAgent' in window));

  for (const path of scripts) {
    const script = await request(path + '?unused=1');
    assert.equal(script.status, 200);
    assert.equal(script.headers['cache-control'], 'no-store');
    assert.equal(script.headers.vary, 'Service-Worker, Sec-Fetch-Dest, Accept-Encoding');
    const worker = await request(path, { headers: { 'Service-Worker': 'script' } });
    assert.equal(worker.status, 404);
    assert.equal(worker.headers['clear-site-data'], '"storage"');
    assert.equal((await request(path, { headers: { 'Sec-Fetch-Dest': 'serviceworker' } })).status, 404);
    assert.equal((await request(path, { headers: { 'Sec-Fetch-Dest': 'document' } })).status, 403);
    assert.equal((await request(path, { host: 'foreign.test' })).status, 404);
  }
  const unavailable = await gated;
  assert.equal(approvalQueries, 4);
  for (const response of unavailable) {
    assert.equal(response.status, 503);
    assert.equal(response.headers.vary, 'Service-Worker, Sec-Fetch-Dest');
  }
  assert.deepEqual(JSON.parse(unavailable[0].body), { code: 'storage_unavailable' });
  assert.ok(performance.now() - start >= 4900);
  await connectionsClosed;
});

for (const { policy, author = '', prefix = '<!doctype html><head>', suffix = '</head>', wide = false, noScript = false } of [
  { policy: "script-src 'none'" },
  { policy: "script-src 'unsafe-inline'" },
  { policy: "script-src 'nonce-own'", author: rewrite },
  { policy: `script-src 'sha256-${hash}'`, author: `<script>${allowed}</script>`, wide: true },
  { policy: "script-src 'nonce-own' 'strict-dynamic' 'self'", author: `<script nonce="own">${allowed}</script>` },
  { policy: "default-src 'none'", prefix: '<!doctype html><head>' + meta("img-src 'none'") },
  { policy: "default-src 'none'; require-trusted-types-for 'script'", prefix: '<!doctype html><html lang="fr">', suffix: '' },
  { policy: "script-src-elem 'none'", prefix: `<head><!--${filler}-->` },
  { policy: "script-src 'none'", noScript: true, suffix: '' },
]) {
  test(`posts on a plain heading under ${policy}${noScript ? ' without author scripts after a slow download' : ''}`, async t => {
    const blocked = noScript ? '' : '<script src="/author.js"></script>';
    const body = author === rewrite ? '<main>Loading</main>' : '<h1>Published page</h1>';
    const head = prefix + meta(policy) + author + blocked + suffix;
    const html = noScript ? (head + '<!--').padEnd(860_000 - body.length - 3, 'x') + '-->' + body : head + body;
    const stored = wide ? Buffer.from('\ufeff' + html, 'utf16le') : Buffer.from(html);
    const published = publishedWithReader(stored);
    const { page } = await openCommentsProbe(t, { anchor: 'aid', lifecycle: 'open', selection: true, openThreads: 0, published });
    const { annotations, threads, comments } = await recordComments(page);
    let refused = false;
    if (noScript) {
      await page.clock.install();
      await page.route(raw + '/_reader/agent.js', async route => {
        await page.clock.fastForward(5_500);
        await route.fallback();
      }, { times: 1 });
    } else {
      page.on('console', message => {
        if (message.text().includes('/author.js') && /Content Security Policy/i.test(message.text())) refused = true;
      });
      await page.route(raw + '/author.js', route => route.fulfill({
        contentType: 'text/javascript; charset=utf-8', body: "document.documentElement.dataset.forbidden = 'ran'",
      }));
    }
    await page.reload();
    await waitForEmptyComments(page);
    const frame = page.frameLocator('.published-page');
    const heading = frame.getByRole('heading', { name: 'Published page' });
    await heading.waitFor();
    if (!noScript) assert.ok(refused, 'the browser enforced the author policy on /author.js');
    assert.equal(await frame.locator('html').getAttribute('data-forbidden'), null);
    assert.equal(await page.locator('.reader-agent-missing').count(), 0);
    if (author) assert.equal(await frame.locator('html').getAttribute('data-allowed'), 'yes');
    await addFromBar(page);
    await heading.click();
    const draft = page.getByRole('dialog', { name: 'Nouveau commentaire' }).getByRole('textbox');
    await draft.fill('Check this heading');
    await draft.press('Control+Enter');
    const pin = page.locator('button.st-review-pin');
    await pin.waitFor();
    assert.deepEqual([annotations.length, threads.length, comments.length], [1, 1, 1]);
    const anchor = readPin(annotations[0].visualAnchors[0].shapeId, id);
    assert.equal(anchor?.kind, 'block');
    assert.equal(anchor.elements[0].text, 'Published page');
    assert.equal(comments[0].body.text, 'Check this heading');
    await page.reload();
    await pin.click();
    await page.getByText('Check this heading', { exact: true }).first().waitFor();
  });
}

const earlyAuthor = `document.documentElement.dataset.readerBeforeBody =
  String(document.body === null && typeof StReviewAgent === 'object' &&
    [...document.querySelectorAll('script[src^="/_reader/"]')].map(script =>
      [script.getAttribute('src'), script.defer, script.async].join(':')).join(',') ===
    '/_reader/agent.js:false:false,/_reader/selection.js:false:false');`;

for (const { name, head, heading, encoding, legacy = false } of [
  { name: 'a page without an author policy', head: `<!doctype html><head><script>${earlyAuthor}</script>`,
    heading: 'Published page', encoding: 'UTF-8' },
  { name: 'the ISO-2022-JP legacy fallback',
    head: `<!doctype html><!--\x1b$B--><head><meta charset="iso-2022-jp">${meta("script-src 'none'")}<!--\x1b(B-->`,
    heading: 'Published page', encoding: 'ISO-2022-JP', legacy: true },
  { name: 'the legacy noscript charset fallback',
    head: `<!doctype html><head><noscript><meta charset="windows-1252" data-x=">${'a'.repeat(350)}"></noscript>`,
    heading: 'Café', encoding: 'windows-1252', legacy: true },
]) {
  test(`opens block and rectangle comments on ${name}`, async t => {
    const stored = Buffer.from(head + `</head><h1>${heading}</h1>`, 'latin1');
    const published = publishedWithReader(stored, legacy);
    if (legacy) assert.equal(published.indexOf('<script>'), head.length);
    const { page } = await openCommentsProbe(t, {
      anchor: 'aid', lifecycle: 'open', selection: true, openThreads: 0,
      published, publishedType: legacy ? 'text/html' : 'text/html; charset=utf-8',
    });
    const { annotations, threads, comments } = await recordComments(page);
    await page.reload();
    const frame = page.frameLocator('.published-page');
    const target = frame.getByRole('heading', { name: heading });
    assert.equal(await target.evaluate(element => element.ownerDocument.characterSet), encoding);
    if (!legacy) assert.equal(await frame.locator('html').getAttribute('data-reader-before-body'), 'true');
    await addFromBar(page);
    const dialog = page.getByRole('dialog', { name: 'Nouveau commentaire' });
    await target.click();
    const draft = dialog.getByRole('textbox');
    await draft.waitFor();
    await dialog.getByRole('button', { name: 'Annuler' }).click();
    await page.getByRole('button', { name: 'Rectangle' }).click();
    await frame.locator('html > canvas').waitFor();
    const box = await target.boundingBox();
    assert.ok(box);
    await page.mouse.move(box.x + 2, box.y + 2);
    await page.mouse.down();
    await page.mouse.move(box.x + 100, box.y + box.height - 2, { steps: 4 });
    await page.mouse.up();
    await draft.fill('Check this rectangle');
    await draft.press('Control+Enter');
    const pin = page.locator('button.st-review-pin');
    await pin.waitFor();
    assert.deepEqual([annotations.length, threads.length, comments.length], [1, 1, 1]);
    assert.equal(comments[0].body.text, 'Check this rectangle');
    await page.reload();
    await pin.click();
    await page.getByText('Check this rectangle', { exact: true }).first().waitFor();
  });
}

test('the reader scripts execute before the first author window capture handlers', async t => {
  const stored = Buffer.from(`<!doctype html><head><script>${earlyAuthor}
    window.cancelGestures = true;
    for (const type of ['pointerdown', 'pointerup', 'click']) {
      window.addEventListener(type, event => {
        if (!window.cancelGestures) return;
        document.documentElement.setAttribute('data-cancelled-' + event.type, 'yes');
        event.preventDefault();
        event.stopImmediatePropagation();
      }, true);
    }
  </script></head><h1>Published page</h1>`);
  const { page } = await openCommentsProbe(t, {
    anchor: 'aid', lifecycle: 'open', selection: true, openThreads: 0, published: publishedWithReader(stored),
  });
  const frame = page.frameLocator('.published-page');
  const html = frame.locator('html');
  const target = frame.getByRole('heading', { name: 'Published page' });
  const draft = page.getByRole('dialog', { name: 'Nouveau commentaire' }).getByRole('textbox');
  assert.equal(await html.getAttribute('data-reader-before-body'), 'true');
  await addFromBar(page);
  await target.click();
  const cancelled = await html.getAttribute('data-cancelled-click');
  if (cancelled) {
    assert.equal(await html.getAttribute('data-cancelled-pointerdown'), 'yes');
    assert.equal(await html.getAttribute('data-cancelled-pointerup'), 'yes');
    assert.equal(await draft.count(), 0);
    t.diagnostic('The pinned companion registers capture on arm, so the author handler still cancels the gesture.');
    await html.evaluate(() => Reflect.set(window, 'cancelGestures', false));
    await target.click();
  }
  await draft.waitFor();
});

// Set PAGES_ROLLBACK_ROOT to a built, unmodified apps/pages at sentropic-apps
// 21fef8969c (#145 + #146). Ordinary runs exercise the same round trip locally.
test('reader rollback retains both the published block and the detailed drawing', async t => {
  const previous = process.env.PAGES_ROLLBACK_ROOT;
  const {page} = await openCommentsProbe(t,{anchor:'aid',lifecycle:'open',selection:true});
  const { annotations } = await recordComments(page, previous);
  let rolledBack = false;
  if (previous) await page.route('**/shell.{js,css}', async route => {
    if (!rolledBack) return route.fallback();
    const path = new URL(route.request().url()).pathname;
    return route.fulfill({body:await readFile(previous+'/dist'+path),
      contentType:path.endsWith('.js') ? 'text/javascript' : 'text/css'});
  });
  const frame = page.frameLocator('.published-page');
  const pins = page.locator('button.st-review-pin');
  await page.reload();
  await addFromBar(page);
  await page.getByRole('button',{name:'Rectangle'}).click();
  await frame.locator('html > canvas').waitFor();
  const rect = await frame.getByText('Activity').boundingBox();
  assert.ok(rect);
  await page.mouse.move(rect.x+2,rect.y+1);
  await page.mouse.down();
  await page.mouse.move(rect.x+rect.width-2,rect.y+rect.height-1,{steps:4});
  await page.mouse.up();
  const draft = page.getByRole('dialog').getByRole('textbox');
  await draft.fill('Before rollback');
  await draft.press('Control+Enter');
  await pins.first().waitFor();
  const original = JSON.stringify(annotations[0]);
  assert.equal(annotations[0].body.text,'pin');
  assert.match(annotations[0].visualAnchors[0].shapeId,/^pin:1:/);

  rolledBack = true;
  await page.reload();
  await pins.first().click();
  await page.getByText('Before rollback',{exact:true}).first().waitFor();
  await page.reload();
  await pins.first().waitFor();
  if (previous) await page.getByRole('button',{name:'Ajouter un commentaire'}).click();
  else await addFromBar(page);
  await frame.getByText('Intro paragraph').click();
  await draft.fill('During rollback');
  await draft.press('Control+Enter');
  await pins.nth(1).waitFor();
  assert.equal(annotations[1].body.text,'pin');
  if (previous) assert.equal(annotations[1].visualAnchors[0].shapeId,'pick');

  rolledBack = false;
  await page.reload();
  await pins.nth(1).waitFor();
  assert.equal(await pins.count(),2);
  await pins.nth(1).click();
  await page.getByText('During rollback',{exact:true}).waitFor();
  await pins.first().click();
  await page.getByText('Before rollback',{exact:true}).waitFor();
  await page.locator('.review-marks polygon').waitFor();
  await page.locator('.anchor summary').click();
  await page.locator('.anchor canvas').waitFor();
  assert.equal(JSON.stringify(annotations[0]),original);
});

test('a drawing that only grazes empty cell padding excludes that cell', async t => {
  const { page } = await openCommentsProbe(t, { anchor:'aid', lifecycle:'open', selection:true });
  await page.locator('button.st-review-pin').waitFor();
  await addFromBar(page);
  const frame = page.frameLocator('.published-page');
  const cell = frame.getByText('Activity');
  await cell.evaluate(node => { (node.nextElementSibling as HTMLElement).style.paddingLeft = '30px'; });
  await page.getByRole('button',{name:'Rectangle'}).click();
  await frame.locator('html > canvas').waitFor();
  const box = await cell.boundingBox();
  assert.ok(box);
  await page.mouse.move(box.x+2,box.y+1);
  await page.mouse.down();
  await page.mouse.move(box.x+box.width+3,box.y+box.height-1,{steps:6});
  await page.mouse.up();
  const draft = page.getByRole('dialog',{name:'Nouveau commentaire'});
  await draft.locator('summary').click();
  const checked = draft.locator('input:checked');
  await checked.first().waitFor();
  assert.equal(await checked.count(),1);
  assert.match(await checked.evaluate(node => node.closest('label')!.innerText),/Desktop \/ Reply/);
});

test('the reply icon retains a failed draft and posts exactly once on retry', async t => {
  const { page } = await openCommentsProbe(t, { anchor:'aid', lifecycle:'open', selection:true });
  await page.addInitScript(() => localStorage.setItem('locale','en'));
  await page.reload();
  let attempts = 0;
  let posted: { threadId: string; body: { text: string } } | undefined;
  await page.route('**/api/comments/**', async route => {
    const request = route.request();
    if (request.method() === 'POST') {
      if (++attempts === 1) return route.fulfill({status:403,json:{code:'denied'}});
      posted = request.postDataJSON().content;
      return route.fulfill({json:{hash:'reply'}});
    }
    if (posted && new URL(request.url()).pathname.endsWith('/comments')) {
      const registration = { principal:'camille',registeredAt:Date.now() };
      return route.fulfill({json:{records:[
        {kind:'comment-revision',hash:'ch1',commentId:polishCommentId,threadId:posted.threadId,
          body:{text:'Great heading'},provenance:{registration:{principal:'another',registeredAt:1}}},
        {...posted,kind:'comment-revision',hash:'reply',provenance:{registration}},
      ],nextCursor:null}});
    }
    return route.fallback();
  });
  await page.locator('button.st-review-pin').click();
  const field = page.getByLabel('Reply to thread');
  const send = page.getByRole('button',{name:'Reply',exact:true});
  await field.fill('Please check on mobile.');
  await send.click();
  await page.getByRole('alert').waitFor();
  assert.equal(await field.inputValue(),'Please check on mobile.');
  await send.click();
  await page.getByText('Please check on mobile.').waitFor();
  assert.equal(posted?.body.text,'Please check on mobile.');
  assert.equal(attempts,2);
  assert.equal(await page.locator('.message .mine').count(),1);
  assert.equal(await field.inputValue(),'');
  await page.getByRole('button',{name:'All threads'}).click();
  await page.getByText('1 reply').waitFor();
});
