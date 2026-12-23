// The language of the page in a real browser: its own by default, then the one chosen by hand.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Locator } from 'playwright';
import { messages } from '../../src/ui/i18n/messages.ts';
import { foreignTexts } from '../fixtures/ui/language.ts';
import { liveBrowser, locked, screenshots } from '../fixtures/live/chromium.ts';
import { workstation } from '../fixtures/live/peers.ts';

for (const [locale, lang] of [['fr-CA', 'fr'], ['en-US', 'en']] as const) {
  const foreign = foreignTexts(lang);
  // What a person reads, and what a screen reader or a tooltip says.
  const spoken = async (part: Locator) => [
    ...(await part.innerText()).split('\n').map((line) => line.trim()),
    ...await part.locator('[aria-label], [title], [placeholder]').evaluateAll((nodes) => nodes.flatMap((node) =>
      ['aria-label', 'title', 'placeholder'].map((name) => node.getAttribute(name) ?? ''))),
  ].filter(Boolean);

  test(`should speak ${lang} from the first screen in a ${locale} browser`, async (t) => {
    const { live, page } = await liveBrowser(t, {}, locale);
    const check = async (screen: string) => {
      assert.deepEqual(foreign(await spoken(page.locator('body'))), [], screen);
      await screenshots(page, `language-${lang}-${screen}`);
    };
    assert.equal(await page.locator('html').getAttribute('lang'), lang);
    await page.getByRole('heading', { name: messages['empty.connect'][lang], exact: true }).waitFor();
    await check('empty');
    await page.getByRole('button', { name: messages['stop.all'][lang], exact: true }).click();
    await page.getByRole('button', { name: messages['stop.confirm'][lang], exact: true }).waitFor();
    await check('stop');
    await page.getByRole('button', { name: messages['stop.cancel'][lang], exact: true }).click();
    await workstation(t, live, ['shell-1']);
    await page.getByRole('button', { name: 'shell-1', exact: true }).click();
    await page.getByRole('button', { name: messages['control.take'][lang], exact: true }).waitFor();
    assert.equal(await page.locator('#terminal-panel').isVisible(), true);
    await page.getByText(messages['work.idle'][lang], { exact: true }).waitFor();
    await check('session');
  });

  test(`should explain a locked site in ${lang}`, async (t) => {
    const { page } = await liveBrowser(t, { controlStateStore: locked('recoveryRequired') }, locale);
    const card = page.locator('.remote-latch-banner');
    await card.getByText(messages['lock.recoveryRequired'][lang], { exact: true }).waitFor();
    assert.deepEqual(foreign(await spoken(card)), []);
    const resume = card.getByRole('button', { name: messages['recover.resume-after-unclean'][lang], exact: true });
    assert.equal(await resume.getAttribute('title'), messages['recover.passkey'][lang]);
    await screenshots(page, `language-${lang}-locked`);
  });
}

test('should keep the language chosen by hand, in the passkey window too', async (t) => {
  const { page, context, origin } = await liveBrowser(t, {}, 'en-US');
  await page.locator('header select').selectOption('fr');
  await page.getByRole('heading', { name: messages['empty.connect'].fr, exact: true }).waitFor();
  await page.reload();
  await page.getByRole('heading', { name: messages['empty.connect'].fr, exact: true }).waitFor();
  assert.equal(await page.locator('html').getAttribute('lang'), 'fr');
  const confirmation = await context.newPage();
  await confirmation.goto(origin + '/auth/step-up/blank');
  await confirmation.getByText(messages['stepUp.page.noOpener'].fr, { exact: true }).waitFor();
  assert.equal(await confirmation.getByRole('heading').innerText(), messages['stepUp.blank.title'].fr);
  assert.equal(await confirmation.title(), messages['stepUp.blank.title'].fr + ' — Sentropic Remote');
});
