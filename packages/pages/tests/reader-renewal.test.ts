import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { Page } from 'playwright-core';
import { openPagesBrowser } from './fixtures/v0/browser.ts';
import { startReaderStack, watchReader } from './fixtures/v0/reader-stack.ts';
import { publishAndRead, site } from './fixtures/v0/server-http.ts';

const databaseUrl = process.env.DATABASE_URL;
const pageHtml = '<!doctype html><title>Renewal</title><h1 data-anchor-id="heading">Published page</h1>';
const agentTag = '<script defer src="/_reader/agent.js"></script><script defer src="/_reader/selection.js"></script>';

// A phone-sized viewport, as on the reported Android custom tab.
async function openReader(t: TestContext, database: string, html = pageHtml) {
  const { call, port, sign } = await startReaderStack(t, database);
  const owner = await sign('owner');
  const { artifactId } = await publishAndRead(call, owner, html, html.replace('<!doctype html>', '<!doctype html>' + agentTag));
  const page = await openPagesBrowser(t, port, owner, { width: 390, height: 800 }, 'fr');
  return { page, artifactId, log: watchReader(page) };
}

const heading = (page: Page) => page.frameLocator('iframe.published-page').getByRole('heading', { name: 'Published page' });
const readerState = (page: Page) => page.locator('main.reader').getAttribute('data-reader-state');
const readerError = (page: Page) => page.locator('.reader-error');
// What the published page itself can still load: its own origin answers only
// while the reader grant cookie is valid.
const ownFetch = (page: Page) => page.frame({ url: /\/index\.html/ })!.evaluate(() => fetch('/index.html').then((r) => r.status));
// Stops the page clock (timers included) where it stands, as a sleeping tab.
const freeze = async (page: Page) => {
  const now = await page.evaluate(() => Date.now()) + 1_000;
  await page.clock.pauseAt(now);
  return now;
};
const waitState = async (page: Page, state: string, log: string[]) => {
  await page.locator(`main.reader[data-reader-state="${state}"]`).waitFor({ timeout: 30_000 })
    .catch(async (cause) => { throw new Error(`${cause}\nstate=${await readerState(page)}\n${log.join('\n')}`); });
};

test('renewal after a frozen tab mints a new grant for a page past the 1 MiB head window',
  { skip: !databaseUrl && 'Run test-pages-db', timeout: 240_000 }, async (t) => {
    // The body pushes the document past the injector's 1 MiB decode window.
    const large = pageHtml + '<p hidden>' + 'x'.repeat(1536 * 1024) + '</p>';
    const { page, artifactId, log } = await openReader(t, 'pages_reader_renewal_frozen', large);
    await page.clock.install();
    await page.goto(`${site}/p/${artifactId}`);
    await heading(page).waitFor({ timeout: 30_000 });
    assert.equal(await readerState(page), 'reading-1');
    assert.equal(await ownFetch(page), 200);
    // A backgrounded phone tab runs no timer: the page clock stands still while
    // real time runs past the 55 s grant.
    await freeze(page);
    await delay(60_000);
    // Under load the backend may answer 503 instead of 404; either way the
    // expired first grant no longer serves the page.
    assert.notEqual(await ownFetch(page), 200, 'the first grant should have expired');
    await page.clock.fastForward(40_000);
    await waitState(page, 'reading-2', log);
    assert.equal(await readerError(page).count(), 0, log.join('\n'));
    assert.equal(await heading(page).count(), 1);
    assert.equal(await ownFetch(page), 200, 'the renewal should have minted a new grant');
  });

test('a wake-up renews at once when the wall clock shows the grant is due',
  { skip: !databaseUrl && 'Run test-pages-db', timeout: 240_000 }, async (t) => {
    const { page, artifactId, log } = await openReader(t, 'pages_reader_renewal_wake');
    await page.clock.install();
    await page.goto(`${site}/p/${artifactId}`);
    await heading(page).waitFor({ timeout: 30_000 });
    // The phone slept two minutes: the wall clock moved, no timer ran.
    const asleep = await freeze(page);
    await page.clock.setSystemTime(asleep + 120_000);
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await waitState(page, 'reading-2', log);
    assert.equal(await readerError(page).count(), 0, log.join('\n'));
    assert.equal(await heading(page).count(), 1);
  });

test('a failed renewal recovers by itself instead of leaving a dead error screen',
  { skip: !databaseUrl && 'Run test-pages-db', timeout: 240_000 }, async (t) => {
    const { page, artifactId, log } = await openReader(t, 'pages_reader_renewal_retry');
    await page.clock.install();
    await page.goto(`${site}/p/${artifactId}`);
    await heading(page).waitFor({ timeout: 30_000 });
    // The tab wakes up before the network does: the first renewal request fails,
    // as Chrome on Android fails requests made while the device resumes.
    let failures = 1;
    await page.route('**/reader-gate?*', (route) => failures-- > 0 ? route.abort('internetdisconnected') : route.continue());
    await page.clock.fastForward(40_000);
    await delay(1_000);
    for (let attempt = 0; attempt < 20 && (await readerState(page)) !== 'reading-2'; attempt += 1) {
      // The page stays displayed, with no error, while the renewal is retried.
      const shown = await readerError(page).allTextContents();
      assert.equal(await heading(page).count(), 1, `page gone, error: ${shown.join(' | ')}\n${log.join('\n')}`);
      assert.deepEqual(shown, [], log.join('\n'));
      await page.clock.fastForward(5_000);
      await delay(500);
    }
    assert.equal(await readerState(page), 'reading-2', log.join('\n'));
    assert.equal(await readerError(page).count(), 0, log.join('\n'));
    assert.equal(await heading(page).count(), 1);
  });

for (const [status, body, message] of [
  [401, { code: 'unauthorized' }, 'Votre session a expiré. Reconnectez-vous.'],
  [403, { code: 'forbidden' }, 'Impossible de renouveler l’accès à la page.'],
  [404, { code: 'page_not_found' }, 'Cette page est introuvable ou n’est plus partagée.'],
] as const) {
  test(`a renewal refused with ${status} ends the reading`,
    { skip: !databaseUrl && 'Run test-pages-db', timeout: 240_000 }, async (t) => {
      const { page, artifactId } = await openReader(t, `pages_reader_renewal_refused_${status}`);
      await page.clock.install();
      await page.goto(`${site}/p/${artifactId}`);
      await heading(page).waitFor({ timeout: 30_000 });
      let refusedCalls = 0;
      await page.route('**/reader-gate?*', (route) => {
        refusedCalls += 1;
        return route.fulfill({ status, json: body });
      });
      await page.clock.fastForward(40_000);
      await page.getByText(message).waitFor({ timeout: 30_000 });
      assert.equal(await page.locator('iframe.published-page').count(), 0);
      assert.equal(refusedCalls, 1);
      await page.clock.fastForward(120_000);
      await delay(200);
      assert.equal(await page.locator('iframe.published-page').count(), 0);
      assert.equal(refusedCalls, 1);
    });
}

test('renewal error stays silent for two failures, shows on the third, and clears on recovery',
  { skip: !databaseUrl && 'Run test-pages-db', timeout: 240_000 }, async (t) => {
    const { page, artifactId, log } = await openReader(t, 'pages_reader_renewal_threshold');
    await page.clock.install();
    await page.goto(`${site}/p/${artifactId}`);
    await heading(page).waitFor({ timeout: 30_000 });
    assert.equal(await readerState(page), 'reading-1');
    let failures = 3;
    let attempts = 0;
    await page.route('**/reader-gate?*', (route) => {
      attempts += 1;
      return failures-- > 0 ? route.fulfill({ status: 503, json: { code: 'unavailable' } }) : route.continue();
    });
    const waitAttempts = async (expected: number) => {
      for (let step = 0; step < 60 && attempts < expected; step += 1) await delay(100);
      assert.equal(attempts, expected, log.join('\n'));
    };

    // Failure 1 (at 40 s): silent, frame stays mounted.
    await page.clock.fastForward(40_000);
    await waitAttempts(1);
    await delay(200);
    assert.equal(await readerError(page).count(), 0, log.join('\n'));
    assert.equal(await heading(page).count(), 1);

    // Failure 2 (backoff 2 s): still silent, frame stays mounted.
    await page.clock.fastForward(2_000);
    await waitAttempts(2);
    await delay(200);
    assert.equal(await readerError(page).count(), 0, log.join('\n'));
    assert.equal(await heading(page).count(), 1);

    // Failure 3 (backoff 5 s): error surfaces while frame stays mounted.
    await page.clock.fastForward(5_000);
    await waitAttempts(3);
    await page.getByText('Impossible de renouveler l’accès à la page.').waitFor({ timeout: 30_000 });
    assert.equal(await heading(page).count(), 1);

    // Attempt 4 (backoff 10 s): succeeds, clears the error, completes renewal.
    await page.clock.fastForward(10_000);
    await waitState(page, 'reading-2', log);
    assert.equal(await readerError(page).count(), 0, log.join('\n'));
    assert.equal(await heading(page).count(), 1);
  });

const waitWithLog = async <T>(promise: Promise<T>, label: string, log: string[]) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}\n${log.join('\n')}`)), 30_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

test('a bridge that never posts a nonce retries with backoff, shows an error on the third failure, and clears it on recovery',
  { skip: !databaseUrl && 'Run test-pages-db', timeout: 240_000 }, async (t) => {
    const { page, artifactId, log } = await openReader(t, 'pages_reader_renewal_bridge_timeout');
    await page.clock.install();
    await page.goto(`${site}/p/${artifactId}`);
    await heading(page).waitFor({ timeout: 30_000 });
    assert.equal(await readerState(page), 'reading-1');
    await freeze(page);

    let bridgeCalls = 0;
    let bridgeWaiter: (() => void) | undefined;
    const nextBridge = () => new Promise<void>((resolve) => { bridgeWaiter = resolve; });
    await page.route('**/_reader/bridge', async (route) => {
      bridgeCalls += 1;
      const notify = bridgeWaiter;
      bridgeWaiter = undefined;
      if (bridgeCalls <= 3) {
        await route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title>Silent bridge</title>' });
      } else {
        await route.continue();
      }
      notify?.();
    });

    // Attempt 1 (at 40 s): bridge loads without posting reader-nonce.
    const b1 = nextBridge();
    await page.clock.fastForward(40_000);
    await waitWithLog(b1, 'bridge attempt 1', log);
    assert.equal(await readerError(page).count(), 0, log.join('\n'));
    assert.equal(await heading(page).count(), 1);

    // Nonce timeout (8 s) triggers failure 1 (silent); backoff is 2 s.
    await page.clock.fastForward(8_000);
    assert.equal(await readerError(page).count(), 0, log.join('\n'));
    assert.equal(await heading(page).count(), 1);
    await page.clock.fastForward(1_999);
    assert.equal(bridgeCalls, 1, 'retry should wait for the 2 s backoff');

    // Attempt 2 (after 2 s backoff): silent bridge again.
    const b2 = nextBridge();
    await page.clock.fastForward(1);
    await waitWithLog(b2, 'bridge attempt 2', log);
    await page.clock.fastForward(8_000);
    assert.equal(await readerError(page).count(), 0, log.join('\n'));
    assert.equal(await heading(page).count(), 1);
    await page.clock.fastForward(4_999);
    assert.equal(bridgeCalls, 2, 'retry should wait for the 5 s backoff');

    // Attempt 3 (after 5 s backoff): silent bridge again; timeout surfaces the error.
    const b3 = nextBridge();
    await page.clock.fastForward(1);
    await waitWithLog(b3, 'bridge attempt 3', log);
    assert.equal(await readerError(page).count(), 0, log.join('\n'));
    await page.clock.fastForward(8_000);
    await page.getByText('Impossible de renouveler l’accès à la page.').waitFor({ timeout: 30_000 });
    assert.equal(await heading(page).count(), 1);
    await page.clock.fastForward(9_999);
    assert.equal(bridgeCalls, 3, 'retry should wait for the 10 s backoff');

    // Attempt 4 (after 10 s backoff): real bridge recovers and clears the error.
    const b4 = nextBridge();
    await page.clock.fastForward(1);
    await waitWithLog(b4, 'bridge attempt 4', log);
    await waitState(page, 'reading-2', log);
    assert.equal(await readerError(page).count(), 0, log.join('\n'));
    assert.equal(await heading(page).count(), 1);
  });

test('a bridge failure while the tab is hidden renews at once when the tab wakes with the network back',
  { skip: !databaseUrl && 'Run test-pages-db', timeout: 240_000 }, async (t) => {
    const { page, artifactId, log } = await openReader(t, 'pages_reader_renewal_bridge_wake');
    await page.clock.install();
    await page.goto(`${site}/p/${artifactId}`);
    await heading(page).waitFor({ timeout: 30_000 });
    assert.equal(await readerState(page), 'reading-1');
    await freeze(page);

    await page.evaluate(() => {
      let state: DocumentVisibilityState = 'hidden';
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
      (window as unknown as { __setVisibility: (next: DocumentVisibilityState) => void }).__setVisibility = (next) => {
        state = next;
        document.dispatchEvent(new Event('visibilitychange'));
      };
    });

    let bridgeCalls = 0;
    let bridgeWaiter: (() => void) | undefined;
    const nextBridge = () => new Promise<void>((resolve) => { bridgeWaiter = resolve; });
    await page.route('**/_reader/bridge', async (route) => {
      bridgeCalls += 1;
      const notify = bridgeWaiter;
      bridgeWaiter = undefined;
      if (bridgeCalls === 1) {
        await route.abort('internetdisconnected');
      } else if (bridgeCalls === 3) {
        await route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title>Silent bridge</title>' });
      } else {
        await route.continue();
      }
      notify?.();
    });

    // Sub-case 1: aborted bridge (internetdisconnected) while hidden, wake after 1.5 s
    // (before the 2 s backoff, 8 s nonce timeout, and 40 s renewal threshold).
    const failed = page.waitForEvent('requestfailed', (request) => new URL(request.url()).pathname === '/_reader/bridge');
    const b1 = nextBridge();
    await page.clock.fastForward(40_000);
    await waitWithLog(b1, 'aborted bridge 1', log);
    await waitWithLog(failed, 'bridge requestfailed event', log);
    await page.clock.fastForward(1_500);
    assert.equal(bridgeCalls, 1);
    const b2 = nextBridge();
    await page.evaluate(() => (window as unknown as { __setVisibility: (next: DocumentVisibilityState) => void }).__setVisibility('visible'));
    await waitWithLog(b2, 'immediate wake bridge 2', log);
    await waitState(page, 'reading-2', log);
    assert.equal(await readerError(page).count(), 0, log.join('\n'));
    assert.equal(await heading(page).count(), 1);

    // Sub-case 2: silent bridge (no reader-nonce, no error event) while hidden, wake
    // after 2 s (renewalFailures is still 0, and 2 s < 8 s < 40 s).
    await page.evaluate(() => (window as unknown as { __setVisibility: (next: DocumentVisibilityState) => void }).__setVisibility('hidden'));
    const b3 = nextBridge();
    await page.clock.fastForward(40_000);
    await waitWithLog(b3, 'silent bridge 3', log);
    await page.clock.fastForward(2_000);
    assert.equal(bridgeCalls, 3);
    const b4 = nextBridge();
    await page.evaluate(() => (window as unknown as { __setVisibility: (next: DocumentVisibilityState) => void }).__setVisibility('visible'));
    await waitWithLog(b4, 'immediate wake bridge 4', log);
    await waitState(page, 'reading-3', log);
    assert.equal(await readerError(page).count(), 0, log.join('\n'));
    assert.equal(await heading(page).count(), 1);
  });
