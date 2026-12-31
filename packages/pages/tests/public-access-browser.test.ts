import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openPagesBrowser } from './fixtures/v0/browser.ts';
import { openShare, pagePath, publicAccessBrowser, publicAccessStack, visibilityPath } from './fixtures/v0/public-access.ts';
import { site } from './fixtures/v0/server-http.ts';

test('the owner can open and close a page from sharing and the list, and the named reader cannot', publicAccessBrowser, async (t) => {
  const fixture = await publicAccessStack(t, 'pages_public_access_browser');
  const title = 'Garden notes';
  const id = await fixture.publish(title);
  const viewer = await fixture.sign('viewer', 'Named Reader');
  await fixture.grant(id, 'viewer@example.test', 'viewer');
  await fixture.consent(id);
  await fixture.consent(id, viewer);

  const page = await openPagesBrowser(t, fixture.port, fixture.owner, { width: 1440, height: 900 });
  let writes = 0;
  page.on('request', (request) => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === visibilityPath(id)) writes++;
  });
  const share = await openShare(page, id, 'en');
  const select = share.getByRole('combobox', { name: 'General access' });
  const hint = share.getByText('Only the people listed can open this link.');
  const opening = page.getByRole('alertdialog', { name: 'Make public?' });
  const closing = page.getByRole('alertdialog', { name: 'Make private?' });
  assert.equal(await select.inputValue(), 'private');
  await hint.waitFor();
  // selectOption dispatches a change without moving focus from the share dialog’s close button.
  await share.getByRole('button', { name: 'Close', exact: true }).focus();
  await select.selectOption({ label: 'Everyone' });
  const cancel = opening.getByRole('button', { name: 'Cancel' });
  await cancel.waitFor();
  assert.deepEqual((await opening.getByRole('button').allTextContents()).map((text) => text.trim()), ['Confirm', 'Cancel']);
  assert.equal(await cancel.evaluate((el) => el === document.activeElement), true);
  await page.keyboard.press('Shift+Tab');
  assert.equal(await opening.getByRole('button', { name: 'Confirm' }).evaluate((el) => el === document.activeElement), true);
  await page.keyboard.press('Tab');
  assert.equal(await cancel.evaluate((el) => el === document.activeElement), true);
  await page.keyboard.press('Escape');
  await opening.waitFor({ state: 'detached' });
  await select.waitFor();
  assert.equal(await select.evaluate((el) => el === document.activeElement), true);
  assert.equal(await select.inputValue(), 'private');
  assert.equal(writes, 0);

  await select.selectOption({ label: 'Everyone' });
  await opening.getByRole('button', { name: 'Confirm' }).click();
  await select.waitFor();
  assert.equal((await fixture.read(id)).publicState, 'open');
  assert.equal(await select.inputValue(), 'neutral');
  assert.equal(await hint.count(), 0);
  await share.getByRole('img', { name: 'Public' }).waitFor();

  await select.selectOption({ label: 'Private' });
  await closing.getByRole('button', { name: 'Cancel' }).waitFor();
  assert.deepEqual((await closing.getByRole('button').allTextContents()).map((text) => text.trim()), ['Confirm', 'Cancel']);
  await closing.getByRole('button', { name: 'Cancel' }).click();
  await select.waitFor();
  assert.equal(await select.inputValue(), 'neutral');
  assert.equal(writes, 1);
  await select.selectOption({ label: 'Private' });
  await closing.getByRole('button', { name: 'Confirm' }).click();
  await hint.waitFor();
  assert.equal(await select.inputValue(), 'private');
  assert.equal((await fixture.read(id)).visibility, 'private');

  await page.goto(site + '/');
  const menu = page.getByRole('button', { name: `Actions, ${title}` });
  const globe = page.getByRole('img', { name: 'Public' });
  await menu.click();
  await page.getByRole('menuitem', { name: 'Make public' }).click();
  await opening.getByRole('button', { name: 'Confirm' }).click();
  await globe.waitFor();
  assert.equal((await fixture.read(id)).visibility, 'neutral');
  await menu.click();
  await page.getByRole('menuitem', { name: 'Make private' }).click();
  await closing.getByRole('button', { name: 'Confirm' }).click();
  await globe.waitFor({ state: 'detached' });
  assert.equal((await fixture.read(id)).visibility, 'private');
  assert.equal(writes, 4);

  const namedReader = await openPagesBrowser(t, fixture.port, viewer, { width: 1440, height: 900 });
  await namedReader.goto(site + pagePath(id));
  const actions = namedReader.getByRole('button', { name: 'Page actions', exact: true });
  await actions.click();
  await namedReader.getByRole('menuitem', { name: 'Copy link' }).waitFor();
  assert.equal(await namedReader.getByRole('button', { name: 'Share', exact: true }).count(), 0);
  assert.equal(await namedReader.getByRole('combobox', { name: 'General access' }).count(), 0);
  assert.equal(await namedReader.getByRole('menuitem', { name: /^Make (public|private)$/ }).count(), 0);
});
