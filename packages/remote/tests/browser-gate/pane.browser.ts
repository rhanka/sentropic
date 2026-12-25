import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { messages } from '../../src/ui/i18n/messages.ts';
import { PHONE, liveBrowser } from '../fixtures/live/chromium.ts';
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
    assert.equal(await page.evaluate(key => localStorage.getItem(key), storage), null);
  });
}
