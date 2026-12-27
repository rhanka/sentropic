import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test, type TestContext } from 'node:test';
import { encodeAnchor, FRAME_PROTOCOL } from '@sentropic/design-system-review-core';
import { chromium, type Browser } from 'playwright-core';
import { readerLinkScript } from '../server/reader-links.ts';
import { rawCsp, readerAgentInsertion } from '../server/router.ts';
import { createShell } from '../shell/svelte/host.ts';
import { browserOptions } from './fixtures/static-page/browser.ts';
import { rawBase, site } from './fixtures/v0/server-http.ts';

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

async function openReviewPage(t: TestContext, inlineScript = '', head = '', reloadHead?: string, published?: Buffer, script?: string) {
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
    if (pathname.endsWith('/context')) return route.fulfill({ json: { releaseId, principal: 'camille', canComment: true } });
    if (origin === raw && pathname === '/_reader/bridge') {
      bridgeLoads += 1;
      return route.fulfill({ contentType: 'text/html', body: `<script>
      parent.postMessage({type:'reader-nonce',nonce:'${'A'.repeat(43)}'}, '${site}');
      onmessage = () => parent.postMessage({type:'reader-active'}, '${site}');</script>` });
    }
    if (origin === raw && pathname === '/_reader/agent.js') return route.fulfill({ contentType: 'text/javascript', body: agent });
    if (script && origin === raw && pathname === '/app.js') return route.fulfill({ contentType: 'text/javascript', body: script });
    if (request.url() === attackerUrl) return route.fulfill({ contentType: 'text/html',
      body: await readFile(new URL('./fixtures/review/attacker.html', import.meta.url)) });
    if (origin === raw && pathname === '/index.html') {
      // Later loads of the published frame can differ (e.g. a blocked first
      // load retried clean), while the other tests keep one head for every load.
      if (published) {
        pageLoads += 1;
        return route.fulfill({ contentType: 'text/html', body: published, headers: { 'Content-Security-Policy': rawCsp(site) } });
      }
      const slot = pageLoads++ === 0 ? head : (reloadHead ?? head);
      return route.fulfill({ contentType: 'text/html', body:
      `<head>${slot}</head><h1 data-anchor-id="heading">Published page</h1>${inlineScript}<script defer src="/_reader/agent.js"></script>`,
      headers: { 'Content-Security-Policy': rawCsp(site) } });
    }
    const response = await shell.render(pathname, id);
    return response ? route.fulfill({ body: Buffer.from(await response.arrayBuffer()), headers: Object.fromEntries(response.headers) }) : route.abort();
  });
  await page.clock.install();
  await page.goto(`${site}/p/${id}`);
  return {
    page, commentWrites,
    arm: () => page.getByRole('button', { name: 'Ajouter un commentaire' }).click(),
    heading: page.frameLocator('iframe.published-page').getByRole('heading', { name: 'Published page' }),
    composer: page.getByRole('dialog', { name: 'Ajouter un commentaire' }),
    changeRelease: () => { releaseId = 'b0000000-0000-4000-8000-000000000002'; },
    frameLoads: () => pageLoads,
    bridgeLoads: () => bridgeLoads,
  };
}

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
  assert.equal(await page.getByText('Les commentaires ne sont pas disponibles sur cette page.').count(), 0);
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

// Three pages whose head ends beyond the 64 KiB the server looks at. `before` is what precedes the agent.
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

test('a CSP meta of the author still keeps the agent out of a page with a long head', { timeout: 60_000 }, async (t) => {
  const { page } = await openReviewPage(t, '', '', undefined, publishedWithAgent(
    `<!doctype html><head><title>t</title><meta http-equiv="Content-Security-Policy" content="script-src 'nonce-own'">`,
    `<script type="module" nonce="own">/*${filler}*/
    document.querySelector('h1').dataset.seen = document.body.children.length;</script></head><h1>Published page</h1>`));
  await page.frameLocator('iframe.published-page').locator('h1[data-seen="1"]').waitFor();
  await page.clock.fastForward(5_000);
  await page.getByText('Les commentaires ne sont pas disponibles sur cette page.').waitFor();
});

test('a page whose meta CSP blocks the agent shows the comments-unavailable message', { timeout: 60_000 }, async (t) => {
  const { page } = await openReviewPage(t, '',
    `<meta http-equiv="Content-Security-Policy" content="script-src 'unsafe-inline'">`);
  const frame = page.locator('iframe.published-page');
  const heading = page.frameLocator('iframe.published-page').getByRole('heading', { name: 'Published page' });
  await heading.waitFor();
  await page.clock.fastForward(5_000);
  await page.getByText('Les commentaires ne sont pas disponibles sur cette page.').waitFor();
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

test('dismissing the comments-unavailable banner hides it for the page view', { timeout: 60_000 }, async (t) => {
  const { page } = await openReviewPage(t, '',
    `<meta http-equiv="Content-Security-Policy" content="script-src 'unsafe-inline'">`);
  await page.frameLocator('iframe.published-page').getByRole('heading', { name: 'Published page' }).waitFor();
  await page.clock.fastForward(5_000);
  const banner = page.getByText('Les commentaires ne sont pas disponibles sur cette page.');
  await banner.waitFor();
  await page.getByRole('button', { name: 'Fermer' }).click();
  assert.equal(await banner.count(), 0);
  // No re-arm happens in the same view, so a further wait must not re-show it.
  await page.clock.fastForward(10_000);
  assert.equal(await banner.count(), 0);
});

test('reloading the frame re-arms the wait and a handshake clears the banner', { timeout: 60_000 }, async (t) => {
  const { page, frameLoads, bridgeLoads } = await openReviewPage(t, '',
    `<meta http-equiv="Content-Security-Policy" content="script-src 'unsafe-inline'">`, '');
  await page.frameLocator('iframe.published-page').getByRole('heading', { name: 'Published page' }).waitFor();
  await page.clock.fastForward(5_000);
  const banner = page.getByText('Les commentaires ne sont pas disponibles sur cette page.');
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

test('a same-realm ready and forged picks can only open an empty composer for an in-viewport anchor', { timeout: 60_000 }, async (t) => {
  const anchor = (aid: string) => encodeAnchor({ t: 'element', v: id, aid, sel: ':scope' });
  // This inline variant registers before the deferred DS agent. Both share the iframe realm.
  const { arm, composer, commentWrites } = await openReviewPage(t, `<script>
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
        pick(${JSON.stringify(anchor('forged-visible'))}, 1);
      });
      port.start();
    });
  </script>`);

  await arm();
  // A host that accepts the first pick consumes the capture and displays its anchor instead.
  await composer.getByRole('textbox').waitFor();
  assert.equal(await composer.getByText('#forged-visible', { exact: true }).count(), 1);
  assert.equal(await composer.getByRole('textbox').inputValue(), '');
  assert.equal(await composer.getByRole('alert').count(), 0);
  await composer.getByRole('button', { name: 'Annuler' }).click();
  await composer.waitFor({ state: 'hidden' });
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
  await composer.getByText('#heading', { exact: true }).waitFor();
  assert.equal(await page.frameLocator(`iframe[src="${attackerUrl}"]`).locator('html').getAttribute('data-bound'), 'false');
});

// Pages comments polish: mock-backed listing for the reader CommentLayer.
// The shell serves the real built bundle; only the comments mount is
// stubbed (context, by-resource/thread listings, lifecycle, labels), with
// mutable scenario state for resolve/reopen legs.
const polishScope = { tenantId: 't1', workspaceId: 'w1' };
const polishAnnotationId = '11111111-0000-4000-8000-000000000001';
const polishThreadId = '22222222-0000-4000-8000-000000000001';
const polishCommentId = '33333333-0000-4000-8000-000000000001';

type PolishAnchor = 'aid' | 'sel';

async function openCommentsProbe(t: TestContext, options: {
  anchor: PolishAnchor;
  lifecycle: 'open' | 'closed';
  commentsEnabled?: boolean;
  tall?: boolean;
  viewport?: { width: number; height: number };
  pageTitle?: string;
  canShare?: boolean;
  // Serve an artifacts account, so the reader header opens the Versions
  // dialog (ArtifactPublication) instead of the publish-only dialog.
  artifacts?: boolean;
  // Number of distinct open threads the probe serves (default 1).
  openThreads?: number;
  // Extra delay before the by-resource listing answers, so a test can
  // observe the header while the first listing is still in flight.
  delayThreadsByResourceMs?: number;
  // Head of the published page, such as a policy of its own.
  pageHead?: string;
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
  const browser = await chromium.launch(await browserOptions(t));
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: 'fr-CA', viewport: options.viewport });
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
  const resource = () => ({ scope: polishScope, namespace: 'artifacts', kind: 'artifact', id });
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
        releaseId: contextRelease, principal: 'camille', canComment: true, lifecycle: true,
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
          visualAnchors: [{ anchor: { kind: 'ui', resource: resource(), surfaceKey: sectionKey() } }], hash: `ah${index + 1}` },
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
      ...(options.artifacts ? { artifacts: true } : {}) } });
    if (pathname === '/api/artifacts_list_versions') {
      return route.fulfill({ json: { output: { currentReleaseId: id, versions: [], nextCursor: null } } });
    }
    if (pathname === '/reader-gate') {
      return route.fulfill({ json: { releaseId: id, targetOrigin: raw, consentRequired: false, commentsEnabled,
        ...(options.pageTitle ? { page: { title: options.pageTitle, author: 'Camille', createdAt: '2026-01-01', canDelete: false } } : {}),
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
    if (origin === raw && pathname === '/_reader/agent.js') return route.fulfill({ contentType: 'text/javascript', body: agent });
    if (origin === raw && pathname === '/index.html') {
      return route.fulfill({ contentType: 'text/html', body:
      `<head>${options.pageHead ?? ''}</head>${options.tall ? '<div style="height:3000px">Spacer</div>' : ''}<h1 data-anchor-id="heading">Published page</h1><p>Intro paragraph</p><script defer src="/_reader/agent.js"></script>`,
      headers: { 'Content-Security-Policy': rawCsp(site) } });
    }
    const response = await shell.render(pathname, id);
    return response ? route.fulfill({ body: Buffer.from(await response.arrayBuffer()), headers: Object.fromEntries(response.headers) }) : route.abort();
  });
  await page.goto(`${site}/p/${id}`);
  return { page, listings: () => listings };
}

const loadFailure = 'Les commentaires n’ont pas pu être chargés.';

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
  assert.equal(await page.locator('.comments-button .st-badge').count(), 0);
  await page.locator('button.st-review-pin').first().waitFor({ timeout: 15_000 });
  assert.equal(await page.getByText(loadFailure).count(), 0);
});

for (const width of [1440, 1280]) {
  test(`the comments panel stands right of the page, both over the whole height, at ${width} px`, { timeout: 90_000 }, async (t) => {
    const { page } = await openCommentsProbe(t, { anchor: 'aid', lifecycle: 'open', openThreads: 3, tall: true, viewport: { width, height: 900 } });
    const box = async (selector: string) => {
      const found = await page.locator(selector).first().boundingBox();
      assert.ok(found, selector);
      return { left: found.x, top: found.y, right: found.x + found.width, bottom: found.y + found.height };
    };
    const near = (actual: number, expected: number, what: string) => assert.ok(Math.abs(actual - expected) <= 1, `${what}: ${actual}, not ${expected}`);
    const add = page.getByRole('button', { name: 'Ajouter un commentaire' });
    await add.waitFor({ timeout: 30_000 });
    const reader = await box('.reader');
    near(reader.bottom, 900, 'end of the reader');
    // The page has all the room, the button lies over it.
    assert.deepEqual(await box('iframe.published-page'), reader);

    await page.getByRole('button', { name: /^Commentaires/ }).first().click();
    await page.getByText('Great heading').first().waitFor();
    const panel = await box('.st-review-panel');
    const shown = await box('iframe.published-page');
    near(panel.right, width, 'right of the panel');
    near(panel.top, reader.top, 'top of the panel');
    near(panel.bottom, 900, 'end of the panel');
    near(shown.left, 0, 'left of the page');
    near(shown.right, panel.left, 'right of the page');
    near(shown.top, reader.top, 'top of the page');
    near(shown.bottom, 900, 'end of the page');
    assert.ok(shown.right > width - 27 * 16, 'the page keeps the rest of the width');
    const button = (await add.boundingBox())!;
    assert.ok(button.x >= shown.left && button.x + button.width <= shown.right - 32, 'the button lies over the page, clear of the pins');

    // A pick and a draft leave the size of the page as it is.
    await add.click();
    await page.frameLocator('iframe.published-page').getByText('Intro paragraph').click();
    await page.getByRole('dialog', { name: 'Ajouter un commentaire' }).getByRole('textbox').waitFor();
    assert.deepEqual(await box('iframe.published-page'), shown);
  });
}

test('on a phone the page keeps its place above the button, and the panel is a sheet over it', { timeout: 90_000 }, async (t) => {
  const { page } = await openCommentsProbe(t, { anchor: 'aid', lifecycle: 'open', viewport: { width: 390, height: 844 } });
  const add = page.getByRole('button', { name: 'Ajouter un commentaire' });
  await add.waitFor({ timeout: 30_000 });
  const frame = page.locator('iframe.published-page');
  const before = (await frame.boundingBox())!;
  const button = (await add.boundingBox())!;
  assert.deepEqual([before.x, before.width], [0, 390]);
  assert.ok(button.y >= before.y + before.height, 'the button stays below the page');
  assert.ok(before.height > 600, `${before.height}`);
  await page.getByRole('button', { name: /^Commentaires/ }).first().click();
  await page.getByText('Great heading').first().waitFor();
  assert.deepEqual(await frame.boundingBox(), before);
});

test('a page whose own policy blocks the agent still lists its threads, to read only', { timeout: 90_000 }, async (t) => {
  const { page } = await openCommentsProbe(t, { anchor: 'aid', lifecycle: 'open', openThreads: 2, viewport: { width: 1440, height: 900 },
    pageHead: `<meta http-equiv="Content-Security-Policy" content="script-src 'unsafe-inline'">` });
  const button = page.getByRole('button', { name: 'Commentaires, 2 fils ouverts' });
  await button.waitFor({ timeout: 30_000 });
  await button.click();
  await page.getByText('Les commentaires ne sont pas disponibles sur cette page.').waitFor({ timeout: 30_000 });
  await page.getByText('Great heading').first().waitFor();
  assert.equal(await page.getByText('Great heading').count(), 2);
  assert.equal(await page.getByText('Aucun fil').count(), 0);
  for (const name of ['Ajouter un commentaire', 'Répondre', 'Fermer le fil']) assert.equal(await page.getByRole('button', { name }).count(), 0, name);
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
  const badge = page.locator('.comments-button .st-badge');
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
  await page.locator('button.st-review-panel__thread-card').first().click();
  await page.getByRole('button', { name: 'Fermer le fil', exact: true }).first().click();
  await page.getByText(loadFailure).waitFor({ timeout: 15_000 });
  await page.getByRole('button', { name: 'Ajouter un commentaire' }).click();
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
  await page.getByRole('button', { name: 'Ajouter un commentaire' }).click();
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
  assert.ok(!/orphan/i.test(await liveText(page)), `unexpected orphan announcement: ${await liveText(page)}`);
  await page.reload();
  await heading.waitFor({ timeout: 30_000 });
  await page.locator('button.st-review-pin').first().waitFor({ timeout: 30_000 });
  await page.waitForTimeout(1500);
  assert.ok(!/orphan/i.test(await liveText(page)), `orphan announcement after reload: ${await liveText(page)}`);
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
  await page.getByText('Great heading').waitFor({ timeout: 15_000 });
  await page.locator('button.st-review-panel__thread-card').first().click();
  const reopen = page.getByRole('button', { name: 'Rouvrir le fil', exact: true }).first();
  await reopen.waitFor({ timeout: 15_000 });
  const answer = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return response.request().method() === 'POST' && url.pathname.endsWith('/lifecycle');
  });
  await reopen.click();
  assert.equal((await answer).status(), 200);
  await page.getByRole('button', { name: 'Fermer le fil', exact: true }).first().waitFor({ timeout: 15_000 });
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
  await page.getByText('Great heading').waitFor({ timeout: 15_000 });
  await page.locator('button.st-review-panel__thread-card').first().click();
  const reopen = page.getByRole('button', { name: 'Rouvrir le fil', exact: true }).first();
  await reopen.waitFor({ timeout: 15_000 });
  const answer = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return response.request().method() === 'POST' && url.pathname.endsWith('/lifecycle');
  });
  await reopen.click();
  assert.equal((await answer).status(), 200);
  await page.getByRole('button', { name: 'Fermer le fil', exact: true }).first().waitFor({ timeout: 15_000 });
});

test('the header Commentaires button opens the comments panel', { timeout: 60_000 }, async (t) => {
  const { page } = await openCommentsProbe(t, { anchor: 'aid', lifecycle: 'open' });
  const heading = page.frameLocator('iframe.published-page').getByRole('heading', { name: 'Published page' });
  await heading.waitFor({ timeout: 30_000 });
  await page.locator('button.st-review-pin').first().waitFor({ timeout: 30_000 });
  const button = page.getByRole('button', { name: /Commentaires/ });
  await button.waitFor({ timeout: 15_000 });
  // One open thread: the DS badge carries the count into the button name.
  assert.match((await button.textContent()) ?? '', /1/);
  assert.equal(await button.getAttribute('aria-expanded'), 'false');
  await button.click();
  await page.getByText('Great heading').waitFor({ timeout: 15_000 });
  assert.equal(await button.getAttribute('aria-expanded'), 'true');

  const { page: plain } = await openCommentsProbe(t, { anchor: 'aid', lifecycle: 'open', commentsEnabled: false });
  await plain.frameLocator('iframe.published-page').getByRole('heading', { name: 'Published page' })
    .waitFor({ timeout: 30_000 });
  await plain.waitForTimeout(1500);
  assert.equal(await plain.getByRole('button', { name: /Commentaires/ }).count(), 0);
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
  const account = page.getByRole('button', { name: 'Mon compte (connecté)', exact: true });
  for (const width of [360, 414, 600, 820, 1440]) {
    await page.setViewportSize({ width, height: 640 });
    const buttonBox = await button.boundingBox();
    const languageBox = await (width <= 640 ? account : language).boundingBox();
    const bar = await page.getByRole('banner').boundingBox();
    assert.ok(buttonBox && languageBox && bar);
    assert.equal(bar.height, width <= 640 ? 64 : 80);
    assert.ok(buttonBox.x < languageBox.x);
    if (width > 640) assert.ok(Math.abs(buttonBox.height - languageBox.height) <= 1);
    assert.equal((await button.textContent())?.trim(), '1');
    assert.equal(await page.getByText(title, { exact: true }).isVisible(), true);
  }
  await button.click();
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
  assert.equal(await page.locator('.comments-button .st-badge').count(), 0);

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
  assert.equal(await page.locator('.comments-button .st-badge').count(), 0);
  await page.locator('button.st-review-pin').first().waitFor({ timeout: 30_000 });
  assert.equal(await button.getAttribute('aria-label'), 'Commentaires, 3 fils ouverts');
  const badge = page.locator('.comments-button .st-badge');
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
  assert.equal(await page.locator('.comments-button .st-badge').count(), 0);
  await page.locator('button.st-review-pin').first().waitFor({ timeout: 30_000 });
  assert.equal(await button.getAttribute('aria-label'), 'Commentaires, 3 fils ouverts');
  const badge = page.locator('.comments-button .st-badge');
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
  assert.equal(await page.locator('.comments-button .st-badge').count(), 0);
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
  assert.equal(await page.locator('.comments-button .st-badge').count(), 0);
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
  assert.equal(await page.locator('.comments-button .st-badge').count(), 0);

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
  assert.equal(await mismatched.locator('.comments-button .st-badge').count(), 0);
});

test('the header opens sharing from the phone menu and desktop toolbar', { timeout: 120_000 }, async (t) => {
  const title = 'A fairly long published page title for the header';
  const { page } = await openCommentsProbe(t, {
    anchor: 'aid', lifecycle: 'open', viewport: { width: 360, height: 640 }, pageTitle: title, canShare: true });
  const share = page.getByRole('button', { name: 'Partager', exact: true });
  const account = page.getByRole('button', { name: 'Mon compte (connecté)', exact: true });
  const menu = page.getByRole('dialog', { name: 'Menu', exact: true });
  for (const width of [360, 414, 600]) {
    await page.setViewportSize({ width, height: 640 });
    assert.equal(await share.count(), 0);
    await account.click();
    await menu.getByRole('button', { name: 'Partager', exact: true }).waitFor();
    await page.keyboard.press('Escape');
    assert.equal(await account.evaluate(element => element === document.activeElement), true);
  }
  for (const width of [820, 1440]) {
    await page.setViewportSize({ width, height: 640 });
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
  const trigger = page.getByRole('button', { name: 'Actions de la page', exact: true });
  const close = async (escape: boolean) => {
    await trigger.click();
    await page.getByRole('menuitem', { name: 'Versions', exact: true }).click();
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
  const trigger = page.getByRole('button', { name: 'Actions de la page', exact: true });
  const close = async (escape: boolean) => {
    await trigger.click();
    await page.getByRole('menuitem', { name: 'Publier une nouvelle version', exact: true }).click();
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
// home listing, so no page card ever appears.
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
  const entry = { id: 'b0000000-0000-4000-8000-000000000003', title: 'Page de la liste', createdAt: '2026-01-01' };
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
  const button = card.getByRole('button', { name: 'Versions', exact: true });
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
  const button = card.getByRole('button', { name: 'Publier une nouvelle version', exact: true });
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
  const button = card.getByRole('button', { name: 'Gérer les accès', exact: true });
  await page.getByRole('button', { name: 'Toutes les pages', exact: true }).click();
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
  const button = page.getByRole('button', { name: 'Envoyer des fichiers séparés', exact: true });
  const close = async (escape: boolean) => {
    await button.click();
    await dialog.waitFor({ timeout: 15_000 });
    if (escape) await page.keyboard.press('Escape');
    else await dialog.getByRole('button', { name: 'Fermer', exact: true }).click();
    await dialog.waitFor({ state: 'hidden', timeout: 15_000 });
    assert.equal(await button.evaluate((element) => element === document.activeElement), true,
      `focus did not return to the upload-files button (${escape ? 'Escape' : 'close button'})`);
  };
  await page.setViewportSize({ width: 414, height: 640 });
  await close(true);
  await close(false);
  await page.setViewportSize({ width: 1440, height: 900 });
  await close(true);
  await close(false);
});
