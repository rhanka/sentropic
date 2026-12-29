import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright-core';
import { noticePath, providerLogout, routeNotice } from './fixtures/notice-screen.ts';
import { site } from './fixtures/refused-screen.ts';
import { browserOptions } from './fixtures/static-page/browser.ts';

const unavailable = 'Connexion impossible pour le moment. Réessayez dans quelques minutes.';
const logoutRequest = `POST ${site}/auth/logout fetch`;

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
    const requests = await routeNotice(page, kind, status);
    assert.equal((await page.goto(site + noticePath))?.status(), status);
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
  const requests = await routeNotice(page, 'not-approved', 403, 503);
  await page.goto(site + noticePath);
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
