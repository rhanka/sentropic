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

  failRefresh(true);
  await field.fill('jade@example.com');
  await dialog.getByRole('button', { name: 'Share', exact: true }).click();
  await dialog.getByText(saved, { exact: true }).waitFor();
  await field.and(page.locator(':focus')).waitFor();
  assert.equal(await list.getByText('jade@example.com').count(), 0);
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
      const message = failure === 'missing-page' ? 'Cette page est introuvable ou n’est plus partagée.' : 'Access could not be removed.';
      await dialog.getByRole('alert').filter({ hasText: message }).waitFor();
      await confirm.and(page.locator(':focus')).waitFor();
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
