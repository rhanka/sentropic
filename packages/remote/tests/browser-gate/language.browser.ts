// The language of the page in a real browser: its own by default, then the one chosen by hand.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Locator, Page } from 'playwright';
import { messages } from '../../src/ui/i18n/messages.ts';
import { foreignTexts } from '../fixtures/ui/language.ts';
import { liveBrowser, locked, screenshots } from '../fixtures/live/chromium.ts';
import { workstation } from '../fixtures/live/peers.ts';

// Both themes: the page follows the browser, and its terminal reads its colours when it opens.
for (const [locale, lang, theme] of [
  ['fr-CA', 'fr', 'light'], ['en-US', 'en', 'light'], ['fr-CA', 'fr', 'dark'], ['en-US', 'en', 'dark'],
] as const) {
  const shoot = (page: Page, screen: string) => screenshots(page, `language-${lang}-${theme}-${screen}`);
  const foreign = foreignTexts(lang);
  // What a person reads, and what a screen reader or a tooltip says.
  const spoken = async (part: Locator) => [
    ...(await part.innerText()).split('\n').map((line) => line.trim()),
    ...await part.locator('[aria-label], [title], [placeholder]').evaluateAll((nodes) => nodes.flatMap((node) =>
      ['aria-label', 'title', 'placeholder'].map((name) => node.getAttribute(name) ?? ''))),
  ].filter(Boolean);

  test(`should speak ${lang} from the first screen in a ${locale} browser, ${theme}`, async (t) => {
    const { live, page } = await liveBrowser(t, {}, locale, theme);
    const check = async (screen: string) => {
      assert.deepEqual(foreign(await spoken(page.locator('body'))), [], screen);
      await shoot(page, screen);
    };
    assert.equal(await page.locator('html').getAttribute('lang'), lang);
    await page.getByRole('heading', { name: messages['empty.none'][lang], exact: true }).waitFor();
    await check('empty');
    await page.getByRole('button', { name: messages['stop.allName'][lang], exact: true }).click();
    await page.getByRole('button', { name: messages['stop.confirm'][lang], exact: true }).waitFor();
    await check('stop');
    await page.getByRole('button', { name: messages['stop.cancel'][lang], exact: true }).click();
    await workstation(t, live, ['shell-1'], 'state.active', { workspaceId: 'ws-live', name: 'Weekly report' });
    await page.getByRole('button', { name: 'Weekly report', exact: true }).click();
    await page.getByRole('button', { name: messages['control.take'][lang], exact: true }).waitFor();
    assert.equal(await page.locator('#terminal-panel').isVisible(), true);
    await page.locator('#terminal-heading').getByText('Weekly report', { exact: true }).waitFor();
    await check('session');
    // Site stop has no workstation acknowledgement. Check the receipt and the next connection.
    await page.getByRole('button', { name: messages['stop.allName'][lang], exact: true }).click();
    const stopped = page.waitForResponse(response => new URL(response.url()).pathname === '/api/v1/kill');
    await page.getByRole('button', { name: messages['stop.confirm'][lang], exact: true }).click();
    const reply = await stopped;
    assert.equal(reply.status(), 200);
    const receipt = await reply.json();
    assert.deepEqual([receipt.fenced, receipt.persisted, receipt.enforced], [true, true, true]);
    assert.equal('workstationAcked' in receipt, false);
    await page.locator('.remote-latch-banner').getByText(messages['lock.killed'][lang], { exact: true }).waitFor();
    await check('stopped');
    // The legacy checkbox still submits a site stop in either language.
    await page.getByRole('button', { name: messages['stop.allName'][lang], exact: true }).click();
    await page.getByRole('checkbox', { name: messages['stop.revokeKey'][lang] }).check();
    const checked = page.waitForResponse(response => new URL(response.url()).pathname === '/api/v1/kill');
    await page.getByRole('button', { name: messages['stop.confirmRevoke'][lang], exact: true }).click();
    const legacy = await checked;
    assert.deepEqual(legacy.request().postDataJSON(), { revokeKey: true });
    assert.equal(legacy.status(), 200);
    assert.equal('workstationAcked' in await legacy.json(), false);
    assert.deepEqual(live.controlState.snapshot().revokedNodeFingerprints, []);
    await check('legacy-stop');
  });

  test(`should show the new list without a lock or passkey after restart in ${lang}, ${theme}`, async t => {
    const { page, restart } = await liveBrowser(t, {}, locale, theme);
    await page.getByRole('heading', { name: messages['empty.none'][lang], exact: true }).waitFor();
    const requests: string[] = [];
    page.on('popup', () => requests.push('popup'));
    page.on('request', request => {
      const path = new URL(request.url()).pathname;
      if (path === '/auth/login' || path.startsWith('/auth/step-up/') || path === '/api/v1/reactivate') requests.push(path);
    });
    await workstation(t, await restart(), ['shell-1'], 'state.active', { workspaceId: 'ws-live', name: 'Weekly report' });
    await page.getByRole('button', { name: 'Weekly report', exact: true }).waitFor();
    assert.deepEqual(requests, []);
    assert.equal(await page.locator('.remote-latch-banner').isVisible(), false);
    assert.deepEqual(foreign(await spoken(page.locator('body'))), []);
    await shoot(page, 'restarted');
  });

  test(`should explain an owner stop in ${lang}, ${theme}`, async t => {
    const { page } = await liveBrowser(t, { controlStateStore: locked('killed') }, locale, theme);
    const card = page.locator('.remote-latch-banner');
    await card.getByText(messages['lock.killed'][lang], { exact: true }).waitFor();
    assert.deepEqual(foreign(await spoken(card)), []);
    const recover = card.getByRole('button', { name: messages['recover.reactivate'][lang], exact: true });
    assert.equal(await recover.getAttribute('title'), messages['recover.passkey'][lang]);
    await shoot(page, 'killed');
  });
}

test('should keep the language chosen by hand, in the passkey window too, then follow the browser again', async (t) => {
  const { page, context, origin } = await liveBrowser(t, {}, 'en-US');
  const choose = async (line: string) => {
    await page.locator('header [aria-controls=language-choices]').click();
    await page.locator('#language-choices').getByText(line, { exact: true }).click();
  };
  await choose(messages['language.fr'].en);
  await page.getByRole('heading', { name: messages['empty.none'].fr, exact: true }).waitFor();
  await page.reload();
  await page.getByRole('heading', { name: messages['empty.none'].fr, exact: true }).waitFor();
  assert.equal(await page.locator('html').getAttribute('lang'), 'fr');
  const confirmation = await context.newPage();
  await confirmation.goto(origin + '/auth/step-up/blank');
  await confirmation.getByText(messages['stepUp.page.noOpener'].fr, { exact: true }).waitFor();
  assert.equal(await confirmation.getByRole('heading').innerText(), messages['stepUp.blank.title'].fr);
  assert.equal(await confirmation.title(), messages['stepUp.blank.title'].fr + ' — Sentropic Remote');
  await choose(messages['language.browser'].fr);
  await page.getByRole('heading', { name: messages['empty.none'].en, exact: true }).waitFor();
  await page.reload();
  await page.getByRole('heading', { name: messages['empty.none'].en, exact: true }).waitFor();
});
