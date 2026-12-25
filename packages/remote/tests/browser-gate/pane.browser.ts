import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { messages } from '../../src/ui/i18n/messages.ts';
import { PHONE, liveBrowser, swipe } from '../fixtures/live/chromium.ts';
import { workstation } from '../fixtures/live/peers.ts';
import { tape } from '../fixtures/ui/tape.ts';

const screen = { ...PHONE, viewport: { width: 360, height: 640 } };
const storage = 'sentropic.chat-ui.pane.split';
const shares = ['menu', 'terminal', 'tokens', 'checks', 'trace', 'dialog', 'keyboard', 'files'];
const names = {
  en: ['Menu review', 'Terminal missing after reconnect', 'Clean up spacing tokens', 'Run the browser suite', 'Read the reconnect trace', 'Check dialog focus', 'Review keyboard navigation', 'Split the save tests'],
  fr: ['Relecture du menu', 'Terminal non rouvert après reprise', 'Nettoyer les tokens d’espacement', 'Relancer la suite navigateur', 'Lire la trace de reprise', 'Vérifier le focus du dialogue', 'Relire la navigation clavier', 'Isoler les tests de sauvegarde'],
};
const projects = ['sent-tech-design-system', 'sentropic', 'sent-tech-design-system', 'h2a', 'h2a', 'stp-games', 'stp-games', 'sentropic'];

async function paneFixture(t: TestContext, lang: 'en' | 'fr', theme: 'light' | 'dark', capture?: 'phone' | 'desktop') {
  const { page, live } = await liveBrowser(t, {}, lang, theme, capture === 'desktop' ? undefined : screen);
  const turn = tape('resume');
  if (capture) {
    turn.user(lang === 'fr' ? 'Après une reprise, le fil revient mais le terminal reste vide. Tu peux regarder ?' : 'After reconnecting, the thread comes back but the terminal stays empty. Can you check?');
    turn.words(lang === 'fr' ? 'La reprise garde le curseur du terminal. J’ai ajouté un test qui coupe le broker et vérifie que la sortie reprend au bon endroit.' : 'Reconnect keeps the terminal cursor. I added a test that replaces the broker and verifies that output resumes at the right offset.');
  } else {
    turn.user('Review the menu with the keyboard');
    turn.words('Escape restores focus to the menu button.\n'.repeat(60));
  }
  turn.done();
  // Give the fixture's shares distinct published names on their way into the real catalogue.
  await page.addInitScript((titles) => {
    const parse = JSON.parse;
    JSON.parse = (text, reviver) => {
      const frame = parse(text, reviver);
      if (frame?.t === 'cat.snapshot.part') for (const row of frame.rows) Object.assign(row, titles[row.sid]);
      return frame;
    };
  }, Object.fromEntries(shares.map((sid, index) => [sid, {
    name: names[lang][index], workspaceName: capture ? projects[index] : 'sentropic',
    workspaceId: capture ? projects[index] : 'ws-live',
  }])));
  await page.reload();
  const desk = await workstation(t, live, [...shares].sort(), 'state.active', { workspaceId: 'ws-live' }, turn.events);
  const row = page.getByRole('button', { name: names[lang][0], exact: true });
  await row.waitFor({ timeout: 5000 });
  return { page, row, desk };
}

for (const [lang, theme] of [['en', 'light'], ['fr', 'dark']] as const) {
  test(`should fill a 360 by 640 phone with the shared rail in ${lang}, ${theme}`, async t => {
    const { page } = await paneFixture(t, lang, theme);
    const pane = page.locator('.remote-pane');
    const activity = pane.locator('[data-zone=activity]');
    assert.equal(await page.getByText(lang === 'fr' ? 'Portefeuilles' : 'Portfolios', { exact: true }).count(), 1);
    const toggle = pane.getByRole('button', { name: messages['pane.activity'][lang], exact: true });
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
    assert.equal((await toggle.boundingBox())!.height, 44);
    const tree = pane.locator('[data-zone=tree]');
    assert.equal(await tree.locator('.st-chatSessionList__title').first().evaluate(node => getComputedStyle(node).fontSize), '12px');
    assert.equal(await tree.locator('.st-chatSessionList__meta').first().evaluate(node => getComputedStyle(node).fontSize), '11px');
    assert.equal(await tree.getByText("agent", { exact: true }).filter({ visible: true }).count(), 0);
    const last = tree.locator('[data-row]').last();
    const edge = (await toggle.boundingBox())!.y;
    const bottom = () => last.evaluate(el => el.getBoundingClientRect().bottom);
    assert.ok(await bottom() > edge);
    const cue = () => tree.evaluate(el => getComputedStyle(el, '::after').opacity);
    assert.equal(await cue(), '1');
    await swipe(page, { x: 165, y: edge - 32 }, { y: -320 });
    assert.ok(await tree.evaluate(el => el.scrollTop > 0));
    t.diagnostic(`Last row bottom ${await bottom()}px, panel top ${edge}px`);
    assert.ok(await bottom() <= edge);
    assert.equal(await cue(), '0');
    assert.ok(await last.evaluate(el => el.getBoundingClientRect().top) >= (await tree.boundingBox())!.y);
    await toggle.tap();
    assert.deepEqual(await activity.getByRole('tab').allInnerTexts(), [messages['pane.decisions'][lang], messages['pane.tracking'][lang]]);
    assert.equal(await activity.getByRole('status').innerText(), messages['pane.decisionsUnavailable'][lang]);
    await activity.getByRole('tab').last().tap();
    assert.equal(await activity.getByRole('status').innerText(), messages['pane.trackingUnavailable'][lang]);
    assert.equal(await page.locator('aside[slot=side-pane]').evaluate(node => node.getBoundingClientRect().bottom), 640);
    const colors = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
    assert.match(colors, theme === 'dark' ? /^oklch\(0\.15 / : /^rgb\(255, 255, 255\)$/);
    assert.equal(await pane.evaluate(node => node.clientWidth), 360);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 360);
    const widths = await pane.locator('[data-row]').evaluateAll(rows => rows.slice(0, 3).map(el => el.getBoundingClientRect().left));
    assert.ok(widths[2] > widths[1] && widths[1] > widths[0]);
    assert.equal(await pane.getByRole('button', { name: messages['pane.expand'][lang] + ' ' + names[lang][0], exact: true }).count(), 0);
    assert.deepEqual(await pane.locator('button:visible,[role=separator]:visible').evaluateAll(els => els.filter(el => {
      const rect = el.getBoundingClientRect();
      return rect.height < 44 || rect.width < 44;
    }).map(el => el.outerHTML)), []);
    const collapse = pane.getByRole('button', { name: messages['pane.collapse'][lang] + ' ' + messages['pane.shared'][lang], exact: true });
    await collapse.tap();
    assert.equal(await pane.locator('[data-session-id]').count(), 0);
    assert.equal(await page.locator('aside[slot=side-pane]').evaluate(node => node.getBoundingClientRect().bottom), 640);
    assert.equal(await page.evaluate(key => localStorage.getItem(key), storage), null);
  });
}

test('should resize by finger or keyboard, remember a gesture and scroll both zones independently', async t => {
  const { page, row } = await paneFixture(t, 'fr', 'light');
  const split = page.getByRole('separator', { name: messages['pane.resize'].fr });
  const share = () => split.getAttribute('aria-valuenow');
  const saved = () => page.evaluate(key => localStorage.getItem(key), storage);
  const activity = page.locator('[data-zone=activity]');
  const tree = page.locator('[data-zone=tree]');
  const checkSize = async (percent: number) => {
    const height = (await page.locator('.remote-pane').boundingBox())!.height;
    assert.ok(Math.abs((await activity.boundingBox())!.height - height * percent / 100) < 1);
    assert.equal(await share(), String(percent));
  };
  const toggle = page.getByRole('button', { name: messages['pane.activity'].fr });
  await toggle.tap();
  await checkSize(30);
  await split.tap();
  assert.equal(await saved(), null);
  await row.tap();
  const box = (await split.boundingBox())!;
  await swipe(page, { x: box.x + 120, y: box.y + 22 }, { y: -200 });
  await checkSize(50);
  assert.equal(await saved(), '50');
  await split.press('Home');
  await checkSize(20);
  const read = await tree.evaluate(el => { el.scrollTop = 75; return el.scrollTop; });
  assert.ok(read > 0);
  const scrolled = await activity.evaluate(el => { el.scrollTop = 60; return el.scrollTop; });
  assert.ok(scrolled > 0);
  assert.equal(await tree.evaluate(el => el.scrollTop), read);
  await tree.evaluate(el => { el.scrollTop = 0; });
  assert.equal(await activity.evaluate(el => el.scrollTop), scrolled);
  await split.press('ArrowUp');
  assert.equal(await saved(), '25');
  await page.reload();
  await toggle.tap({ timeout: 5000 });
  await split.waitFor({ timeout: 5000 });
  await checkSize(25);
});

test('should render hostile share text literally under the site policy', async t => {
  const { live, page } = await liveBrowser(t, {}, 'en', 'light', screen);
  const name = '<img src=x onerror="document.title=1"> Review';
  const workspace = '<b>sentropic</b>';
  await page.addInitScript(label => {
    const parse = JSON.parse;
    JSON.parse = (text, reviver) => {
      const frame = parse(text, reviver);
      if (frame?.t === 'cat.snapshot.part') for (const row of frame.rows) row.workspaceName = label;
      return frame;
    };
  }, workspace);
  await page.reload();
  await workstation(t, live, ['shell-1'], 'state.active', { workspaceId: 'ws-live', name });
  await page.getByRole('button', { name, exact: true }).tap({ timeout: 5000 });
  const pane = page.locator('.remote-pane');
  assert.equal(await pane.getByText(workspace, { exact: true }).count(), 1);
  await pane.getByRole('button', { name: messages['pane.activity'].en }).tap();
  assert.equal(await pane.getByText(name, { exact: true }).count(), 2);
  assert.equal(await pane.locator('img, b').count(), 0);
  assert.equal(await page.title(), 'Sentropic Remote');
});

test('should keep the draft and reading place while changing the selected row in the drawer', async t => {
  const { page, row, desk } = await paneFixture(t, 'en', 'light');
  await row.tap();
  const pane = page.locator('.remote-pane');
  assert.equal(await row.getAttribute('aria-current'), 'true');
  assert.equal(await page.locator('#conversation').isVisible(), false);
  const open = page.getByRole('button', { name: 'Open conversation ' + names.en[0], exact: true });
  await open.tap();
  assert.equal((await desk.next('term.open')).sid, shares[0]);
  const thread = page.locator('#conversation').getByRole('log');
  const draft = page.locator('st-chat-composer textarea');
  await thread.getByText('Escape restores focus to the menu button.').waitFor({ timeout: 5000 });
  assert.deepEqual(await thread.locator('.st-chatMessage__text').evaluateAll(nodes => [...new Set(nodes.map(node => getComputedStyle(node).fontSize))]), ['12px']);
  assert.equal(await draft.evaluate(node => getComputedStyle(node).fontSize), '16px');
  await draft.fill('Still writing', { timeout: 5000 });
  await thread.evaluate(el => { el.scrollTop = 100; });
  const sessions = page.locator('#main-panel').getByRole('button', { name: messages['sessions.back'].en, exact: true });
  for (const returnBy of ['escape', 'same']) {
    await sessions.tap();
    await pane.getByRole('button', { name: names.en[1], exact: true }).tap();
    assert.equal(await page.locator('#main-panel').evaluate(el => el.inert), true);
    await pane.getByRole('button', { name: messages['pane.activity'].en }).focus();
    await page.keyboard.press('Tab');
    assert.equal(await page.locator('aside[slot=side-pane] > .st-navShell__header button:focus').count(), 1);
    if (returnBy === 'escape') await page.keyboard.press('Escape');
    else await open.tap();
    assert.equal(await draft.inputValue(), 'Still writing');
    assert.equal(await thread.evaluate(el => el.scrollTop), 100);
    assert.equal(await sessions.evaluate(el => document.activeElement === el), true);
  }
});

for (const lang of ['fr', 'en'] as const) for (const theme of ['light', 'dark'] as const) {
  for (const device of ['phone', 'desktop'] as const) {
    test(`should open a conversation from the ${device} list in ${lang}, ${theme}`, async t => {
      const { page, desk } = await paneFixture(t, lang, theme, device);
      const capture = async (state: string) => {
        await page.mouse.move(0, 0);
        await page.evaluate(() => document.fonts.ready.then(() => undefined));
        await page.screenshot({ path: `/shots/${device}-${state}-${lang}-${theme}.png`, animations: 'disabled' });
      };
      if (device === 'phone') await capture('list');
      const open = page.getByRole('button', { name: messages['pane.open'][lang] + ' ' + names[lang][1], exact: true });
      await open.click({ timeout: 2000 });
      assert.equal((await desk.next('term.open')).sid, shares[1]);
      await page.locator('#conversation').getByText(lang === 'fr' ? /La reprise garde le curseur/ : /Reconnect keeps the terminal cursor/).waitFor({ timeout: 5000 });
      if (device === 'desktop') await page.getByRole('button', { name: messages['pane.hideTerminal'][lang], exact: true }).click({ timeout: 2000 });
      await capture('conversation');
      if (device === 'phone') {
        await page.locator('#main-panel').getByRole('button', { name: messages['sessions.back'][lang], exact: true }).click();
        await open.waitFor({ timeout: 2000 });
        await capture('drawer');
      }
      assert.equal(await page.locator('.remote-pane').isVisible(), true);
    });
  }
}

test('should keep one-sided accents off rounded controls', async t => {
  const { page, row } = await paneFixture(t, 'fr', 'light');
  await row.tap();
  assert.equal(await row.getAttribute('aria-current'), 'true');
  await page.getByRole('button', { name: messages['pane.activity'].fr, exact: true }).tap();

  const accents = await page.locator('body *').evaluateAll(elements => elements.flatMap(element => {
    if (element.getClientRects().length === 0) return [];
    const style = getComputedStyle(element);
    const corners = [style.borderTopLeftRadius, style.borderTopRightRadius,
      style.borderBottomRightRadius, style.borderBottomLeftRadius];
    if (!corners.some(radius => Number.parseFloat(radius) > 0)) return [];
    const flatShadows = style.boxShadow.replace(/\([^)]*\)/g, '').split(',');
    const insetStripe = flatShadows.some(shadow => {
      const [x, y, blur, spread] = [...shadow.matchAll(/(-?[\d.]+)px/g)].map(match => Number(match[1]));
      return shadow.includes('inset') && Boolean(x) !== Boolean(y) && !blur && !spread;
    });
    const sides = ['top', 'right', 'bottom', 'left'].filter(side => {
      const color = style.getPropertyValue('border-' + side + '-color');
      return Number.parseFloat(style.getPropertyValue('border-' + side + '-width')) > 0 &&
        color !== 'transparent' && color !== 'rgba(0, 0, 0, 0)';
    });
    return insetStripe || sides.length === 1
      ? [{ element: element.outerHTML.slice(0, 175), shadow: style.boxShadow, sides }]
      : [];
  }));
  assert.deepEqual(accents, []);
});
