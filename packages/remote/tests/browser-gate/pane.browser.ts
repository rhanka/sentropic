import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { messages } from '../../src/ui/i18n/messages.ts';
import { PHONE, liveBrowser, swipe } from '../fixtures/live/chromium.ts';
import { workstation } from '../fixtures/live/peers.ts';
import { tape } from '../fixtures/ui/tape.ts';

const screen = { ...PHONE, viewport: { width: 360, height: 640 } };
const storage = 'sentropic.chat-ui.pane.split';
const shares = ['sales', 'audit', 'notes', 'checks', 'summary', 'export', 'review', 'files'];
const names = {
  en: ['Weekly report', 'Review totals', 'Meeting notes', 'Check the export', 'Monthly summary', 'Publish the report', 'Review the chart', 'Archive files'],
  fr: ['Rapport hebdomadaire', 'Vérifier les totaux', 'Notes de réunion', 'Contrôler l’export', 'Bilan du mois', 'Publier le rapport', 'Revoir le graphique', 'Archiver les fichiers'],
};

async function phone(t: TestContext, lang: 'en' | 'fr', theme: 'light' | 'dark') {
  const { page, live } = await liveBrowser(t, {}, lang, theme, screen);
  const turn = tape('weekly');
  turn.user('Report by day');
  turn.words('Daily total, sales and returns.\n'.repeat(60));
  turn.done();
  // Give the fixture's shares distinct published names on their way into the real catalogue.
  await page.addInitScript(({ titles, workspaceName }) => {
    const parse = JSON.parse;
    JSON.parse = (text, reviver) => {
      const frame = parse(text, reviver);
      if (frame?.t === 'cat.snapshot.part') for (const row of frame.rows) Object.assign(row, { name: titles[row.sid], workspaceName });
      return frame;
    };
  }, { titles: Object.fromEntries(shares.map((sid, index) => [sid, names[lang][index]])), workspaceName: lang === 'en' ? 'Sales' : 'Ventes' });
  await page.reload();
  const desk = await workstation(t, live, [...shares].sort(), 'state.active', { workspaceId: 'ws-live' }, turn.events);
  const row = page.getByRole('button', { name: names[lang][0], exact: true });
  await row.waitFor({ timeout: 5000 });
  return { page, row, desk };
}

for (const [lang, theme] of [['en', 'light'], ['fr', 'dark']] as const) {
  test(`should fill a 360 by 640 phone with the shared rail in ${lang}, ${theme}`, async t => {
    const { page } = await phone(t, lang, theme);
    const pane = page.locator('.remote-pane');
    const activity = pane.locator('[data-zone=activity]');
    await page.screenshot({ path: `/shots/pane-360x640-${theme}.png`, animations: 'disabled' });
    assert.equal(await page.getByText('Portfolios', { exact: true }).count(), 1);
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
    assert.deepEqual(await pane.locator('button,[role=separator]').evaluateAll(els => els.filter(el => {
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
  const { page, row } = await phone(t, 'fr', 'light');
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
  await split.waitFor({ timeout: 5000 });
  await checkSize(25);
});

test('should render hostile share text literally under the site policy', async t => {
  const { live, page } = await liveBrowser(t, {}, 'en', 'light', screen);
  const name = '<img src=x onerror="document.title=1"> Sales';
  const workspace = '<b>Reports</b>';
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
  assert.equal(await pane.getByText(name, { exact: true }).count(), 2);
  assert.equal(await pane.locator('img, b').count(), 0);
  assert.equal(await page.title(), 'Sentropic Remote');
});

test('should keep the draft and reading place while changing the selected row in the drawer', async t => {
  const { page, row, desk } = await phone(t, 'en', 'light');
  await row.tap();
  const pane = page.locator('.remote-pane');
  assert.equal(await row.getAttribute('aria-current'), 'true');
  assert.equal(await page.locator('#conversation').isVisible(), false);
  const open = page.getByRole('button', { name: 'Open conversation ' + names.en[0], exact: true });
  await open.tap();
  assert.equal((await desk.next('term.open')).sid, shares[0]);
  const thread = page.locator('#conversation').getByRole('log');
  const draft = page.locator('st-chat-composer textarea');
  await thread.getByText('Daily total, sales and returns.').waitFor({ timeout: 5000 });
  await draft.fill('Still writing', { timeout: 5000 });
  await thread.evaluate(el => { el.scrollTop = 100; });
  const sessions = page.locator('#main-panel').getByRole('button', { name: 'Sessions', exact: true });
  for (const returnBy of ['escape', 'same']) {
    await sessions.tap();
    await pane.getByRole('button', { name: names.en[1], exact: true }).tap();
    assert.equal(await page.locator('#main-panel').evaluate(el => el.inert), true);
    await pane.getByRole('tab').first().focus();
    await page.keyboard.press('Tab');
    assert.equal(await page.locator('aside[slot=side-pane] > .st-navShell__header button:focus').count(), 1);
    if (returnBy === 'escape') await page.keyboard.press('Escape');
    else await open.tap();
    assert.equal(await draft.inputValue(), 'Still writing');
    assert.equal(await thread.evaluate(el => el.scrollTop), 100);
    assert.equal(await sessions.evaluate(el => document.activeElement === el), true);
  }
});
