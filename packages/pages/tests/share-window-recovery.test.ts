import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright-core';
import { longAddress, openShareWindow } from './fixtures/share-window.ts';
import { browserOptions } from './fixtures/static-page/browser.ts';

test('saved writes remain successful when the list refresh fails and Refresh only reads', async (t) => {
  const browser = await chromium.launch(await browserOptions(t));
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(2000);
  const { dialog, changes, failRefresh } = await openShareWindow(page, 'en');
  const field = dialog.getByRole('combobox', { name: 'Name or email' });
  const list = dialog.getByRole('list', { name: 'Access' });
  const refresh = dialog.getByRole('button', { name: 'Refresh', exact: true });
  const role = list.getByRole('combobox', { name: `Role for ${longAddress}` });
  const saved = 'The access is saved, but the list could not be refreshed.';

  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async () => {} } });
  });
  failRefresh(true);
  await field.fill('jade@example.com');
  await dialog.getByRole('button', { name: 'Share', exact: true }).click();
  await dialog.getByText(saved, { exact: true }).waitFor();
  await field.and(page.locator(':focus')).waitFor();
  assert.equal(await list.getByText('jade@example.com').count(), 0);
  await dialog.getByRole('button', { name: 'Copy link', exact: true }).click();
  await dialog.getByRole('status').filter({ hasText: 'Link copied.' }).waitFor();
  assert.equal(await dialog.getByText(saved, { exact: true }).isVisible(), true);
  await refresh.click();
  await refresh.waitFor();
  assert.equal(changes.length, 1);

  failRefresh(false);
  await refresh.click();
  await list.getByText('jade@example.com').waitFor();
  await refresh.waitFor({ state: 'hidden' });
  assert.equal(changes.length, 1);

  failRefresh(true);
  await role.selectOption('viewer');
  await dialog.getByText(saved, { exact: true }).waitFor();
  await role.and(page.locator(':focus')).waitFor();
  assert.equal(await role.inputValue(), 'viewer');
  assert.equal(await dialog.getByRole('alert').count(), 0);

  await dialog.getByRole('button', { name: `Remove ${longAddress}`, exact: true }).click();
  await dialog.getByRole('button', { name: 'Remove access', exact: true }).click();
  await dialog.getByText('Access is removed, but the list could not be refreshed.', { exact: true }).waitFor();
  await role.waitFor({ state: 'hidden' });
  assert.equal(await dialog.getByRole('alert').count(), 0);
  failRefresh(false);
  await refresh.click();
  await refresh.waitFor({ state: 'hidden' });
  assert.equal(changes.length, 3);
});

for (const failure of ['missing-access', 'lost-answer', 'missing-page', 'retained'] as const) {
  test(`a failed removal reconciles the list when the answer is ${failure}`, async (t) => {
    const browser = await chromium.launch(await browserOptions(t));
    t.after(() => browser.close());
    const page = await browser.newPage();
    page.setDefaultTimeout(2000);
    const { dialog, failRemoval } = await openShareWindow(page, 'en');
    const confirm = dialog.getByRole('button', { name: 'Remove access', exact: true });
    failRemoval(failure);
    await dialog.getByRole('button', { name: `Remove ${longAddress}`, exact: true }).click();
    await confirm.click();
    if (failure === 'missing-access' || failure === 'lost-answer') {
      await dialog.getByRole('status').filter({ hasText: 'This access was already removed.' }).waitFor();
      await dialog.getByText(longAddress, { exact: true }).waitFor({ state: 'hidden' });
      assert.equal(await dialog.getByRole('alert').count(), 0);
    } else {
      const message = failure === 'missing-page'
        ? 'The removal could not be confirmed. Try again.'
        : 'Access could not be removed.';
      await dialog.getByRole('alert').filter({ hasText: message }).waitFor();
      await confirm.and(page.locator(':focus')).waitFor();
    }
  });
}

for (const moderation of [false, true]) {
  test(`an expired session during removal is reported to the ${moderation ? 'administrator' : 'member'}`, async (t) => {
    const browser = await chromium.launch(await browserOptions(t));
    t.after(() => browser.close());
    const page = await browser.newPage();
    page.setDefaultTimeout(2000);
    const { dialog } = await openShareWindow(page, 'en', moderation);
    const requests: string[] = [];
    await page.route(/\/api\/artifacts_(set|list)_access\b/, (route) => {
      requests.push(route.request().method());
      return route.fulfill({ status: 401 });
    });
    await dialog.getByRole('button', { name: `Remove ${longAddress}`, exact: true }).click();
    await dialog.getByRole('button', { name: 'Remove access', exact: true }).click();
    const alert = dialog.getByRole('alert');
    await alert.waitFor();
    assert.match(await alert.innerText(), /Votre session a expiré\. Reconnectez-vous\./);
    assert.deepEqual(requests, ['POST', 'GET']);
    assert.equal(await dialog.getByText(longAddress, { exact: true }).isVisible(), true);
  });
}

for (const result of ['gone', 'saved', 'unchanged'] as const) {
  test(`a failed role change reports what the refreshed list shows when the access is ${result}`, async (t) => {
    const browser = await chromium.launch(await browserOptions(t));
    t.after(() => browser.close());
    const page = await browser.newPage();
    page.setDefaultTimeout(2000);
    const { dialog } = await openShareWindow(page, 'en');
    const role = dialog.getByRole('combobox', { name: `Role for ${longAddress}` });
    const actualRole = result === 'saved' ? 'viewer' : 'commenter';
    let reads = 0;
    await page.route('**/api/artifacts_list_access?*', (route) => {
      reads++;
      return route.fulfill({ json: result === 'gone' ? [] : [
        { grantId: 'camille', displayName: longAddress, emailHint: '', role: actualRole, pending: false },
      ] });
    });
    await page.route('**/api/artifacts_set_access', (route) => result === 'gone'
      ? route.fulfill({ status: 404, json: { code: 'page_not_found' } })
      : route.abort());
    await role.selectOption('viewer');
    if (result === 'gone') {
      await dialog.getByRole('status').filter({ hasText: 'This access was already removed.' }).waitFor();
      await role.waitFor({ state: 'hidden' });
    } else {
      await dialog.getByRole('status').filter({ hasText: result === 'saved' ? 'Current role: Viewer.' : 'Current role: Commenter.' }).waitFor();
      assert.equal(await role.inputValue(), actualRole);
    }
    assert.equal(reads, 1);
    assert.equal(await dialog.getByRole('alert').count(), 0);
  });
}

for (const [label, role, confirmed] of [
  ['jade@example.com', 'viewer', true],
  ['jade@example.com', 'commenter', false],
  ['j***@example.com', 'viewer', false],
] as const) {
  test(`a lost share reply with ${label} as ${role} is ${confirmed ? 'confirmed' : 'reported as a failure'}`, async (t) => {
    const browser = await chromium.launch(await browserOptions(t));
    t.after(() => browser.close());
    const page = await browser.newPage();
    page.setDefaultTimeout(2000);
    const { dialog } = await openShareWindow(page, 'en');
    await page.route('**/api/artifacts_set_access', async (route) => {
      const { email, role: requestedRole } = route.request().postDataJSON();
      assert.deepEqual([email, requestedRole], ['jade@example.com', 'viewer']);
      await route.abort();
    });
    await page.route('**/api/artifacts_list_access?*', (route) => route.fulfill({ json: [
      { grantId: 'jade', displayName: '', emailHint: label, role, pending: false },
    ] }));
    await dialog.getByRole('combobox', { name: 'Name or email' }).fill('jade@example.com');
    await dialog.getByRole('combobox', { name: 'Role to grant' }).selectOption('viewer');
    await dialog.getByRole('button', { name: 'Share', exact: true }).click();
    await dialog.getByRole('list', { name: 'Access' }).getByText(label, { exact: true }).waitFor();
    if (confirmed) {
      await dialog.getByRole('status').filter({ hasText: 'Access given to jade@example.com.' }).waitFor();
      assert.equal(await dialog.getByRole('alert').count(), 0);
    } else {
      const alert = dialog.getByRole('alert');
      await alert.waitFor();
      assert.match(await alert.innerText(), /Sharing could not be updated/);
    }
  });
}

test('moderation keeps focus on the row after Change to viewer becomes a tag', async (t) => {
  const browser = await chromium.launch(await browserOptions(t));
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(2000);
  const { dialog } = await openShareWindow(page, 'fr', true);
  const row = dialog.getByRole('listitem').filter({ hasText: longAddress });
  await row.getByRole('button', { name: 'Passer en lecteur', exact: true }).click();
  await row.getByText('Lecteur', { exact: true }).waitFor();
  await row.getByRole('button', { name: `Retirer ${longAddress}`, exact: true }).and(page.locator(':focus')).waitFor();
});
