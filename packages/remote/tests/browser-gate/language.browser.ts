// The language of the page in a real browser: its own by default, then the one chosen by hand.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Locator, Page } from 'playwright';
import { messages } from '../../src/ui/i18n/messages.ts';
import { foreignTexts } from '../fixtures/ui/language.ts';
import { liveBrowser, locked, screenshots } from '../fixtures/live/chromium.ts';
import { workstation } from '../fixtures/live/peers.ts';
import { menuReview } from '../fixtures/ui/tape.ts';
import { words } from '../../src/ui/chat/words.ts';

test('should centre enrolment and keep the whole fingerprint readable on a phone', async t => {
  const { page, origin } = await liveBrowser(t);
  const fingerprint = 'ABCD-EFGH-IJKL-MNOP-QRST-UVWX-YZ23-4567';
  await page.route('**/api/v1/enrollment/view', route => route.fulfill({ json: {
    deviceName: 'Office', publicOrigin: origin, fingerprint, usages: ['sessions.observe', 'sessions.operate'],
  } }));
  await page.goto(origin + '/enrolment/approve?ceremonyRef=fixture123');
  const code = page.getByRole('textbox', { name: messages['enrol.code'].fr });
  const card = page.getByRole('main').locator('section').first();
  await code.waitFor();
  await page.evaluate(() => document.fonts.ready);
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 820 });
    const box = (await card.boundingBox())!;
    const header = (await page.locator('header').boundingBox())!;
    assert.ok(Math.abs(box.x + box.width / 2 - width / 2) <= 1);
    assert.ok(Math.abs(box.y + box.height / 2 - (820 + header.height) / 2) <= 1);
    assert.ok(box.x >= 12 && box.width >= 280 && box.width <= 544);
    assert.equal(await card.evaluate(el => getComputedStyle(el.parentElement!).borderLeftWidth), '0px');
  }
  await code.fill('ABCD234567');
  await code.press('Enter');
  const key = page.getByText(fingerprint, { exact: true });
  await key.waitFor();
  assert.ok(await key.evaluate(el => document.activeElement === el && el.scrollWidth <= el.clientWidth));
  assert.ok(await card.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right < innerWidth));
  const [confirm, cancel] = await card.getByRole('button').evaluateAll(buttons => buttons.map(button => {
    const { x, y, height } = button.getBoundingClientRect();
    return { label: button.textContent, x, y, height };
  }));
  assert.deepEqual([confirm.label, cancel.label], ['Valider', 'Annuler']);
  assert.ok(confirm.x < cancel.x && confirm.y === cancel.y && confirm.height >= 44 && cancel.height >= 44);

  await page.route('**/api/v1/enrollment/view', route => route.fulfill({ status: 410 }));
  await page.reload();
  await code.fill('ABCD234567');
  await code.press('Enter');
  await page.getByText(messages['enrol.expired'].fr, { exact: true }).waitFor();
  const home = page.getByRole('link', { name: messages['enrol.home'].fr });
  assert.ok(await home.evaluate(el => document.activeElement === el && getComputedStyle(el).borderRadius === '0px'));
});

test('should keep stop actions together and cancel safely from the keyboard or touch', async t => {
  const { page } = await liveBrowser(t, {}, 'fr-CA', 'light', { hasTouch: true });
  const sent: string[] = [];
  page.on('request', request => {
    if (new URL(request.url()).pathname === '/api/v1/kill') sent.push(request.method());
  });
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const cancel = button(messages['confirmation.cancel'].fr);
  const confirm = button(messages['confirmation.confirm'].fr);
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 820 });
    const trigger = button(width === 390 ? 'Menu' : messages['account.menu'].fr);
    await trigger.click();
    await button(messages['stop.allName'].fr).click();
    await cancel.waitFor();
    assert.ok(await cancel.evaluate(el => document.activeElement === el));
    const group = page.getByRole('group', { name: messages['stop.remote'].fr });
    await group.getByRole('heading', { name: messages['stop.remote'].fr }).waitFor();
    assert.ok(await confirm.evaluate(el => el.classList.contains('st-button--danger')));
    const panel = (await group.boundingBox())!;
    assert.ok(panel.width <= 544 && panel.x >= 12 && panel.x + panel.width <= width - 12);
    const left = (await confirm.boundingBox())!;
    const right = (await cancel.boundingBox())!;
    assert.ok(left.y === right.y && left.x + left.width < right.x);
    for (const box of [left, right]) {
      assert.ok(box.width < 200 && box.height >= (width === 390 ? 44 : 36));
    }
    if (width === 390) await cancel.tap();
    else {
      await page.keyboard.press('Shift+Tab');
      assert.ok(await confirm.evaluate(el => document.activeElement === el));
      await page.keyboard.press('Escape');
    }
    assert.ok(await confirm.isHidden());
    assert.ok(await trigger.evaluate(el => document.activeElement === el));
  }
  assert.deepEqual(sent, []);
});

test('should leave space around a failed sign-out below the site header', async t => {
  const { page } = await liveBrowser(t);
  await page.route('**/auth/logout', route => route.fulfill({ status: 503 }));
  await page.getByRole('button', { name: messages['account.menu'].fr, exact: true }).click();
  await page.getByRole('button', { name: messages['account.signOut'].fr, exact: true }).click();
  const error = page.getByRole('alert').filter({ hasText: messages['account.signOutFailed'].fr });
  await error.waitFor();
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 820 });
    const box = (await error.boundingBox())!;
    assert.ok(box.x >= 12 && box.x + box.width <= width - 12);
  }
});

// Both themes, including the conversation and the recovery controls.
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
    await page.getByRole('button', { name: messages['account.menu'][lang], exact: true }).click();
    await page.getByRole('button', { name: messages['stop.allName'][lang], exact: true }).click();
    await page.getByRole('button', { name: messages['confirmation.confirm'][lang], exact: true }).waitFor();
    await check('stop');
    await page.getByRole('button', { name: messages['confirmation.cancel'][lang], exact: true }).click();
    await workstation(t, live, ['shell-1'], 'state.active', { workspaceId: 'ws-live', name: 'Menu review' }, menuReview());
    await page.locator('button[data-session-id]:not([aria-disabled])').and(page.getByRole('button', { name: /^Menu review · / })).click();
    await page.getByRole('log').getByText('All three checks passed.').waitFor();
    await page.getByRole('textbox', { name: words(lang).write }).waitFor();
    await page.getByRole('button', { name: messages['chat.send'][lang], exact: true }).waitFor();
    await page.locator('.remote-name').getByText('Menu review', { exact: true }).waitFor();
    await check('session');
    // The stop that was just sent, then what the next connection says of it.
    await page.getByRole('button', { name: messages['account.menu'][lang], exact: true }).click();
    await page.getByRole('button', { name: messages['stop.allName'][lang], exact: true }).click();
    const stopped = page.waitForResponse(response => new URL(response.url()).pathname === '/api/v1/kill');
    await page.getByRole('button', { name: messages['confirmation.confirm'][lang], exact: true }).click();
    const reply = await stopped;
    assert.equal(reply.status(), 200);
    const receipt = await reply.json();
    assert.deepEqual([receipt.fenced, receipt.persisted, receipt.enforced], [true, true, true]);
    assert.equal('workstationAcked' in receipt, false);
    const card = page.locator('.remote-latch-banner');
    await card.getByText(messages['stop.doneAt'][lang].split('{')[0]).waitFor();
    assert.equal(await page.locator('#conversation textarea:enabled, #conversation .compose button:enabled').count(), 0);
    await check('stopped');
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
    await workstation(t, await restart(), ['shell-1'], 'state.active', { workspaceId: 'ws-live', name: 'Menu review' });
    await page.getByRole('button', { name: /^Menu review · / }).waitFor();
    assert.deepEqual(requests, []);
    assert.equal(await page.locator('.remote-latch-banner').isVisible(), false);
    assert.deepEqual(foreign(await spoken(page.locator('body'))), []);
    await shoot(page, 'restarted');
  });

  for (const [latch, text, op] of [['quarantined', 'lock.quarantined', 'unquarantine'], ['killed', 'stop.done', 'reactivate']] as const) {
    test(`should explain a locked site in ${lang}, ${theme}: ${latch}`, async (t) => {
      const { page } = await liveBrowser(t, { controlStateStore: locked(latch) }, locale, theme);
      const card = page.locator('.remote-latch-banner');
      await card.getByText(messages[text][lang], { exact: true }).waitFor();
      assert.deepEqual(foreign(await spoken(card)), []);
      const recover = card.getByRole('button', { name: messages[`recover.${op}`][lang], exact: true });
      assert.equal(await recover.getAttribute('title'), messages['recover.passkey'][lang]);
      await shoot(page, latch);
    });
  }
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
