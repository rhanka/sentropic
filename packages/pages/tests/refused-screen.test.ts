import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright-core';
import { refusedPath, routeRefused, shell, site } from './fixtures/refused-screen.ts';
import { browserOptions } from './fixtures/static-page/browser.ts';

const title = 'Page introuvable ou non partagée avec vous';
const address = 'camille@example.com';

test('the refused document reads the account and offers to change it', async (t) => {
  const browser = await chromium.launch(await browserOptions(t));
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  await routeRefused(page);
  const requests: string[] = [];
  page.on('request', (request) => {
    if (request.resourceType() === 'fetch') requests.push(new URL(request.url()).pathname);
  });
  let releaseAccount!: () => void;
  const pending = new Promise<void>((resolve) => { releaseAccount = resolve; });
  await page.route('**/auth/me', async (route) => {
    await pending;
    await route.fulfill({ json: { email: address } });
  });
  await page.route('**/auth/logout', (route) => route.fulfill({ status: 503, json: {} }));
  assert.equal((await page.goto(site + refusedPath + '?view=page'))?.status(), 404);
  await page.getByRole('heading', { name: title }).waitFor();
  assert.equal(await page.locator('header').count(), 1);
  assert.equal(await page.locator('.landing-card').count(), 1);
  assert.equal(await page.locator('main').getByText(/Vous êtes connecté/).count(), 0);
  const change = page.getByRole('button', { name: 'Changer de compte' });
  assert.equal(await change.isDisabled(), true);
  const explanation = page.getByText("Une page partagée avec une autre adresse s'ouvre seulement avec cette adresse.");
  const before = (await explanation.boundingBox())?.y;
  releaseAccount();
  await page.getByText(`Vous êtes connecté avec ${address}.`).waitFor();
  assert.equal((await explanation.boundingBox())?.y, before);
  assert.equal(await page.getByRole('link', { name: 'Voir mes pages' }).getAttribute('href'), '/');
  assert.doesNotMatch(await page.locator('main').innerText(), /unavailable-example/);
  assert.deepEqual(requests, ['/auth/me']);
  await change.click();
  await page.getByRole('status').filter({ hasText: 'Impossible de changer de compte. Réessayez.' }).waitFor();
  assert.equal(await change.evaluate((button) => button === document.activeElement), true);
  await page.route('**/auth/logout', (route) => route.fulfill({ json: { url: '/' } }));
  await page.route(site + '/', (route) => route.fulfill({ contentType: 'text/html', body: '<h1>Mes pages</h1>' }));
  await change.click();
  await page.getByRole('heading', { name: 'Mes pages' }).waitFor();
  assert.deepEqual(requests, ['/auth/me', '/auth/logout', '/auth/logout']);
});

test('an account without email and an ended session show their English actions', async (t) => {
  const browser = await chromium.launch(await browserOptions(t));
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.addInitScript(() => localStorage.setItem('locale', 'en'));
  await routeRefused(page);
  await page.route('**/auth/me', (route) => route.fulfill({ json: { displayName: 'Camille' } }));
  await page.goto(site + refusedPath);
  await page.getByRole('heading', { name: 'Page not found, or not shared with you' }).waitFor();
  const change = page.getByRole('button', { name: 'Change account' });
  await page.locator('button:enabled').and(change).waitFor();
  assert.equal(await page.getByText(/You are signed in as/).count(), 0);
  await page.getByText('A page shared with another address opens only with that address.').waitFor();
  await page.getByText('If so, change account, then open the link again.').waitFor();
  await page.route('**/auth/me', (route) => route.fulfill({ status: 401, json: {} }));
  await page.goto(site + refusedPath + '?view=page');
  await page.getByRole('heading', { name: 'Your session has ended' }).waitFor();
  await page.getByText('Sign in to open the page again.').waitFor();
  assert.equal(await page.getByText(/another address|change account/i).count(), 0);
  assert.equal(await change.count(), 0);
  await page.route('**/auth/login?*', (route) => route.fulfill({ contentType: 'text/html', body: '<h1>Sign-in</h1>' }));
  await page.locator('main').getByRole('button', { name: 'Sign in' }).click();
  await page.waitForURL('**/auth/login?*');
  assert.equal(new URL(page.url()).searchParams.get('return_to'), refusedPath + '?view=page');
});

test('a reader refusal closes both frames and focuses the common refused screen', async (t) => {
  const browser = await chromium.launch(await browserOptions(t));
  t.after(() => browser.close());
  const id = 'b0000000-0000-4000-8000-000000000001';
  const raw = shell.rawOrigin(id);
  const page = await browser.newPage();
  let gates = 0;
  await page.route('**/*', async (route) => {
    const { origin, pathname } = new URL(route.request().url());
    if (pathname === '/auth/me') return route.fulfill({ json: { email: address } });
    if (pathname === '/reader-gate') return ++gates === 1
      ? route.fulfill({ json: { releaseId: id, targetOrigin: raw, consentRequired: false } })
      : route.fulfill({ status: 403, json: { code: 'forbidden' } });
    if (pathname === '/reader-activation') return route.fulfill({ json: { targetOrigin: raw } });
    if (origin === raw && pathname === '/_reader/bridge') return route.fulfill({
      contentType: 'text/html',
      body: `<script>parent.postMessage({type:'reader-nonce',nonce:'${'A'.repeat(43)}'}, '${site}');
      onmessage = () => parent.postMessage({type:'reader-active'}, '${site}');</script>`,
    });
    if (origin === raw && pathname === '/index.html') return route.fulfill({
      contentType: 'text/html', body: '<h1>Published page</h1>',
    });
    const response = await shell.render(pathname, id);
    return response ? route.fulfill({ body: Buffer.from(await response.arrayBuffer()),
      headers: Object.fromEntries(response.headers) }) : route.abort();
  });
  await page.clock.install();
  await page.goto(`${site}/p/${id}?view=page`);
  await page.frameLocator('iframe.published-page').getByRole('heading', { name: 'Published page' }).waitFor();
  await page.clock.fastForward(41_000);
  const refused = page.getByRole('heading', { name: title });
  await refused.waitFor();
  assert.equal(await refused.evaluate((heading) => heading === document.activeElement), true);
  assert.equal(await page.locator('iframe').count(), 0);
  assert.equal(await page.locator('header').count(), 1);
  await page.getByText(`Vous êtes connecté avec ${address}.`).waitFor();
  await page.clock.fastForward(120_000);
  assert.equal(gates, 2);
});
