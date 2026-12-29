import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright-core';
import { longAddress, openShareWindow } from './fixtures/share-window.ts';
import { browserOptions } from './fixtures/static-page/browser.ts';

test('a late directory answer cannot replace the complete address suggestion', { timeout: 10_000 }, async (t) => {
  const browser = await chromium.launch(await browserOptions(t));
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(2000);
  const { dialog } = await openShareWindow(page);
  const field = dialog.getByRole('combobox', { name: 'Nom ou e-mail' });
  let requestStarted!: () => void;
  let releaseAnswer!: () => void;
  const requested = new Promise<void>((resolve) => { requestStarted = resolve; });
  const answer = new Promise<void>((resolve) => { releaseAnswer = resolve; });
  // Exercise the stale-result guard even if the transport does not cancel the request.
  await page.evaluate(() => {
    const fetchRequest = window.fetch;
    window.fetch = (url, options) => fetchRequest(url, String(url).includes('artifacts_lookup_people')
      ? { ...options, signal: undefined } : options);
  });
  await page.route('**/api/artifacts_lookup_people?*', async (route) => {
    requestStarted();
    await answer;
    await route.fulfill({ json: [{ userRef: 'directory-lea', displayName: 'Léa Morel', emailHint: 'lea@example.com' }] });
  });
  await field.fill('Léa');
  await requested;
  await field.fill('jade@example.com');
  const results = page.waitForResponse('**/api/artifacts_lookup_people?*');
  releaseAnswer();
  assert.equal(await (await results).finished(), null);
  const options = dialog.getByRole('listbox').getByRole('option');
  assert.equal(await options.count(), 1);
  assert.match(await options.first().innerText(), /^jade@example\.com/);
});

test('a sharing reply without a change receipt shows the actual role and sorts the list by label', async (t) => {
  const browser = await chromium.launch(await browserOptions(t));
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(2000);
  const { dialog } = await openShareWindow(page, 'en');
  const list = dialog.getByRole('list', { name: 'Access' });
  await page.route('**/api/artifacts_set_access', (route) => route.fulfill({ status: 204 }));
  await page.route('**/api/artifacts_list_access?*', (route) => route.fulfill({ json: [
    { grantId: 'camille', role: 'viewer', displayName: longAddress, emailHint: '', pending: false },
    { grantId: 'ada', role: 'commenter', displayName: 'ada@example.com', emailHint: '', pending: true },
  ] }));
  await dialog.getByRole('combobox', { name: 'Name or email' }).fill(longAddress);
  await dialog.getByRole('button', { name: 'Share', exact: true }).click();
  await dialog.getByRole('status').filter({ hasText: `Current role for ${longAddress}: Viewer.` }).waitFor();
  assert.deepEqual(await list.getByRole('listitem').locator('.share-identity > span:first-child').allTextContents(),
    ['Noémie (you)', 'ada@example.com', longAddress]);
  assert.equal(await list.getByRole('combobox', { name: `Role for ${longAddress}` }).inputValue(), 'viewer');
});

test('a person picked by name can share the owner’s masked address without being called the owner', async (t) => {
  const browser = await chromium.launch(await browserOptions(t));
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(2000);
  const { dialog } = await openShareWindow(page, 'en');
  const nadia = { userRef: 'directory-nadia', displayName: 'Nadia', emailHint: 'n***@example.com' };
  await page.route('**/api/artifacts_lookup_people?*', (route) => route.fulfill({ json: [nadia] }));
  await page.route('**/api/artifacts_set_access', async (route) => {
    assert.equal(route.request().postDataJSON().userRef, nadia.userRef);
    await route.fulfill({ status: 204 });
  });
  await page.route('**/api/artifacts_list_access?*', (route) => route.fulfill({ json: [
    { grantId: 'nadia', displayName: nadia.displayName, emailHint: nadia.emailHint, role: 'viewer', pending: false },
  ] }));
  await dialog.getByRole('combobox', { name: 'Name or email' }).fill('Nadia');
  await dialog.getByRole('option', { name: /Nadia/ }).click();
  await dialog.getByRole('button', { name: 'Share', exact: true }).click();
  await dialog.getByRole('status').filter({ hasText: 'Sharing saved. Check the current role in the list.' }).waitFor();
  assert.equal(await dialog.getByRole('combobox', { name: 'Role for Nadia' }).inputValue(), 'viewer');
});
