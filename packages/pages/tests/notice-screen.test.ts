import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium, type Page } from 'playwright-core';
import { OAUTH_CALLBACK_PATH } from '../server/ports.ts';
import { providerLogout, routeNotice } from './fixtures/notice-screen.ts';
import { shell, site } from './fixtures/refused-screen.ts';
import { browserOptions } from './fixtures/static-page/browser.ts';

const unavailable = 'Connexion impossible pour le moment. Réessayez dans quelques minutes.';
const logoutRequest = `POST ${site}/auth/logout fetch`;
const callback = site + OAUTH_CALLBACK_PATH + '?previous=1';
const wanted = site + '/p/carnet-example?view=reader';

async function openNotice(page: Page, kind: string | undefined, status: number, url = callback, logoutStatus = 200) {
  const requests = await routeNotice(page, kind, status, logoutStatus);
  const template = await shell.render('/');
  const body = (await template!.text()).replace('data-mode="site"',
    'data-mode="notice"' + (kind === undefined ? '' : ` data-notice="${kind}"`));
  await page.route(url, (route) => route.fulfill({ status, contentType: 'text/html; charset=utf-8', body }), { times: 1 });
  assert.equal((await page.goto(url))?.status(), status);
  return requests;
}

for (const [kind, status, message, action, destination] of [
  ['expired', 400, 'Ce lien de connexion a expiré. Rouvrez la page que vous vouliez voir.',
    'Voir mes pages', site + '/'],
  ['unavailable', 503, unavailable, 'Réessayer', site + '/auth/login'],
  ['not-approved', 403, 'Ce compte ne peut pas ouvrir Pages.', 'Changer de compte', providerLogout],
  ['unexpected', 200, unavailable, 'Réessayer', site + '/auth/login'],
  [undefined, 502, unavailable, 'Réessayer', site + '/auth/login'],
] as const) {
  test(`notice ${kind ?? 'without a word'} gives one action and makes no background requests`, async (t) => {
    const browser = await chromium.launch(await browserOptions(t));
    t.after(() => browser.close());
    const page = await browser.newPage();
    const requests = await openNotice(page, kind, status);
    await page.getByRole('heading', { name: 'Connexion à Pages' }).waitFor();
    assert.equal(await page.locator('header').count(), 1);
    const main = page.getByRole('main');
    assert.equal(await main.getByRole('status').innerText(), message);
    assert.equal(await main.getByRole('button').count(), 1);
    assert.deepEqual(requests, []);

    await main.getByRole('button', { name: action }).click();
    await page.getByRole('heading', { name: 'Destination' }).waitFor();
    assert.equal(page.url(), destination);
    assert.deepEqual(requests, [
      ...(kind === 'not-approved' ? [logoutRequest] : []),
      `GET ${destination} document`,
    ]);
  });
}

test('a failed account change keeps focus and switches to the plain retry without posting again', async (t) => {
  const browser = await chromium.launch(await browserOptions(t));
  t.after(() => browser.close());
  const page = await browser.newPage();
  const requests = await openNotice(page, 'not-approved', 403, callback, 503);
  await page.getByRole('button', { name: 'Changer de compte' }).click();
  const retry = page.getByRole('button', { name: 'Réessayer' });
  await retry.waitFor();
  assert.equal(await retry.evaluate((button) => button === document.activeElement), true);
  assert.equal(await page.getByRole('main').getByRole('status').innerText(), unavailable);
  assert.deepEqual(requests, [logoutRequest]);
  await retry.press('Enter');
  await page.getByRole('heading', { name: 'Destination' }).waitFor();
  assert.equal(page.url(), site + '/auth/login');
  assert.deepEqual(requests, [logoutRequest, `GET ${site}/auth/login document`]);
});

for (const failedChange of [false, true]) {
  test(`Retry reloads the requested page ${failedChange ? 'after a failed account change' : 'in English'}`, async (t) => {
    const browser = await chromium.launch(await browserOptions(t));
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.addInitScript(() => localStorage.setItem('locale', 'en'));
    const requests = await openNotice(page, failedChange ? 'not-approved' : 'unavailable', failedChange ? 403 : 503, wanted, 503);
    await page.getByRole('heading', { name: 'Sign in to Pages' }).waitFor();
    assert.deepEqual(requests, []);
    if (failedChange) await page.getByRole('button', { name: 'Change account' }).click();
    const retry = page.getByRole('button', { name: 'Retry', exact: true });
    await retry.waitFor();
    assert.equal(await page.getByRole('main').getByRole('status').innerText(),
      'Sign-in is not available for now. Try again in a few minutes.');
    await retry.click();
    await page.getByRole('heading', { name: 'Destination' }).waitFor();
    assert.equal(page.url(), wanted);
    assert.equal(await page.evaluate(() => (performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming).type), 'reload');
    assert.deepEqual(requests, [...(failedChange ? [logoutRequest] : []), `GET ${wanted} document`]);
  });
}

const loginWithReturn = site + '/auth/login?return_to=%2Fp%2Fcarnet-example';
for (const [url, destination] of [[wanted, wanted], [loginWithReturn, loginWithReturn], [callback, site + '/auth/login']]) {
  test(`the notice header signs in from ${new URL(url).pathname}`, async (t) => {
    const browser = await chromium.launch(await browserOptions(t));
    t.after(() => browser.close());
    const page = await browser.newPage();
    const requests = await openNotice(page, 'unavailable', 503, url);
    await page.locator('header').getByRole('button', { name: 'Se connecter' }).click();
    await page.getByRole('heading', { name: 'Destination' }).waitFor();
    assert.equal(page.url(), destination);
    if (url === destination) {
      assert.equal(await page.evaluate(() => (performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming).type), 'reload');
    }
    assert.deepEqual(requests, [`GET ${destination} document`]);
  });
}

for (const url of ['javascript:alert(1)', 'http://id.example.com/logout', '', undefined]) {
  test(`a logout response with ${url === undefined ? 'no destination' : JSON.stringify(url)} falls back to Retry`, async (t) => {
    const browser = await chromium.launch(await browserOptions(t));
    t.after(() => browser.close());
    const page = await browser.newPage();
    const requests = await openNotice(page, 'not-approved', 403);
    let posts = 0;
    await page.route(site + '/auth/logout', (route) => {
      assert.equal(route.request().method(), 'POST');
      posts++;
      return route.fulfill({ json: { url } });
    });
    await page.getByRole('button', { name: 'Changer de compte' }).click();
    await page.getByRole('button', { name: 'Réessayer' }).waitFor();
    assert.equal(await page.getByRole('main').getByRole('status').innerText(), unavailable);
    assert.equal(page.url(), callback);
    assert.equal(posts, 1);
    assert.deepEqual(requests, []);
  });
}

test('a double press sends one logout request while waiting for the provider address', { timeout: 10_000 }, async (t) => {
  const browser = await chromium.launch(await browserOptions(t));
  t.after(() => browser.close());
  const page = await browser.newPage();
  const requests = await openNotice(page, 'not-approved', 403);
  let release!: () => void;
  const answer = new Promise<void>((resolve) => { release = resolve; });
  let posts = 0;
  await page.route(site + '/auth/logout', async (route) => {
    posts++;
    await answer;
    await route.fallback();
  });
  const action = page.getByRole('button', { name: 'Changer de compte', exact: true });
  const requested = page.waitForRequest(site + '/auth/logout');
  await action.press('Enter');
  await requested;
  try {
    assert.equal(await action.getAttribute('aria-busy'), 'true');
    await action.press('Enter');
  } finally {
    release();
  }
  await page.getByRole('heading', { name: 'Destination' }).waitFor();
  assert.equal(page.url(), providerLogout);
  assert.equal(posts, 1);
  assert.deepEqual(requests, [logoutRequest, `GET ${providerLogout} document`]);
});

for (const host of ['localhost', '127.0.0.1', '[::1]']) {
  test(`the configured local provider can sign out over HTTP at ${host}`, async (t) => {
    const browser = await chromium.launch(await browserOptions(t));
    t.after(() => browser.close());
    const page = await browser.newPage();
    const requests = await openNotice(page, 'not-approved', 403);
    const url = `http://${host}:8080/logout`;
    await page.route(site + '/auth/logout', (route) => route.fulfill({ json: { url } }));
    await page.getByRole('button', { name: 'Changer de compte' }).click();
    await page.getByRole('heading', { name: 'Destination' }).waitFor();
    assert.equal(page.url(), url);
    assert.deepEqual(requests, [`GET ${url} document`]);
  });
}
