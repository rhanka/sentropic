import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright-core';
import { longAddress, openShareWindow } from './fixtures/share-window.ts';
import { browserOptions } from './fixtures/static-page/browser.ts';

test('a complete address can be shared directly and identical labels render alike regardless of pending', async (t) => {
  const browser = await chromium.launch(await browserOptions(t));
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(2000);
  const { dialog, changes, lookups, setPending, refuse } = await openShareWindow(page);
  const field = dialog.getByRole('combobox', { name: 'Nom ou e-mail' });
  const share = dialog.getByRole('button', { name: 'Partager', exact: true });
  const address = 'jade@example.com';
  const list = dialog.getByRole('list', { name: 'Accès' });
  const status = dialog.getByRole('status');
  await page.clock.install();
  let rowText: string | undefined;
  for (const pending of [false, true]) {
    setPending(pending);
    await field.fill(address);
    const option = dialog.getByRole('option', { name: /jade@example\.com/ });
    assert.match(await option.innerText(), /La page ne s'ouvre qu'avec cette adresse\./);
    assert.equal(await dialog.getByRole('listbox').getByRole('option').count(), 1);
    // Advance past the debounce so an accidental address lookup cannot pass.
    await page.clock.fastForward(300);
    assert.deepEqual(lookups, []);
    await share.click();
    await status.filter({ hasText: `Accès donné à ${address}.` }).waitFor();
    await field.and(page.locator(':focus')).waitFor();
    const row = list.getByRole('listitem').filter({ hasText: address });
    const text = await row.innerText();
    rowText ??= text;
    assert.equal(text, rowText);
  }
  assert.deepEqual(changes.map(({ pageId, ...change }) => change), [
    { email: address, role: 'commenter' }, { email: address, role: 'commenter' },
  ]);
  assert.match(await list.innerText(), /Noémie \(vous\)/);
  assert.match(await list.innerText(), /l••@example\.com/);
  assert.doesNotMatch(await dialog.innerText(), /compte|connexion|expir|envoi/i);

  await page.clock.fastForward(150);
  await field.fill('Léa');
  await page.clock.fastForward(300);
  await dialog.getByRole('option', { name: /Léa Morel/ }).click();
  await share.click();
  await status.filter({ hasText: 'Accès donné à Léa Morel.' }).waitFor();
  assert.deepEqual(lookups, ['Léa']);
  assert.ok('userRef' in changes[2] && changes[2].userRef === 'directory-lea');

  refuse();
  await field.fill('eloise@example.com');
  await share.click();
  await dialog.getByRole('alert').filter({ hasText: "Impossible d'ajouter cette personne." }).waitFor();
  assert.equal(await status.innerText(), '');
});

test('keeping access restores focus and removing access advances it', async (t) => {
  const browser = await chromium.launch(await browserOptions(t));
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const { dialog, changes } = await openShareWindow(page, 'en');
  const remove = dialog.getByRole('button', { name: `Remove ${longAddress}`, exact: true });
  const next = dialog.getByRole('button', { name: 'Remove l••@example.com', exact: true });
  const group = dialog.getByRole('group', { name: `Remove access for ${longAddress}?` });
  const keep = group.getByRole('button', { name: 'Keep', exact: true });
  const role = dialog.getByRole('combobox', { name: `Role for ${longAddress}` });
  const before = await role.boundingBox();
  assert.ok(before);
  await remove.click();
  await keep.and(page.locator(':focus')).waitFor();
  assert.equal((await role.boundingBox())?.x, before.x);
  assert.equal(changes.length, 0);
  await keep.click();
  await remove.and(page.locator(':focus')).waitFor();
  assert.equal(changes.length, 0);
  await remove.click();
  await group.getByRole('button', { name: 'Remove access', exact: true }).click();
  await dialog.getByRole('status').filter({ hasText: `Access removed for ${longAddress}.` }).waitFor();
  await next.and(page.locator(':focus')).waitFor();
  await next.click();
  await dialog.getByRole('button', { name: 'Remove access', exact: true }).click();
  await dialog.getByRole('combobox', { name: 'Name or email' }).and(page.locator(':focus')).waitFor();
  assert.doesNotMatch(await dialog.innerText(), /No results\./);
  assert.deepEqual(changes.map(({ pageId, ...change }) => change), [{ revoke: 'camille' }, { revoke: 'lea' }]);
});
