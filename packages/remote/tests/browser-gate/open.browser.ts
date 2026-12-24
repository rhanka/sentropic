// A session opened in a real browser, on the page as it is built and served: its conversation first,
// then the turns before it, and all of it through a cut. No stand-in of the page takes part.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Page } from 'playwright';
import { messages } from '../../src/ui/i18n/messages.ts';
import type { MessageKey } from '../../src/ui/i18n/messages.ts';
import { liveBrowser, screenshots } from '../fixtures/live/chromium.ts';
import { workstation } from '../fixtures/live/peers.ts';
import { pageOf, tape, weeklyReport } from '../fixtures/ui/tape.ts';

const title = 'Weekly report';
const sid = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const fr = (key: MessageKey) => messages[key].fr;
/** On a phone, nothing goes past the side of the screen, and a command shows whole, inside its card. The code of a tool scrolls in its frame. */
const overflowing = async (page: Page) => {
  await page.setViewportSize({ width: 412, height: 900 });
  const wide = await page.evaluate(() => [document.documentElement, ...document.querySelectorAll('pre')].filter((node) => {
    const [own, card] = [node.getBoundingClientRect(), (node.parentElement ?? node).getBoundingClientRect()];
    const cut = node.scrollWidth > node.clientWidth && !node.matches('.st-chatCode');
    return node.checkVisibility() && (cut || own.left < card.left || own.right > card.right);
  }).map((node) => node.tagName));
  await page.setViewportSize({ width: 1440, height: 900 });
  return wide;
};

for (const theme of ['light', 'dark'] as const) {
  const shoot = (page: Page, screen: string) => screenshots(page, `open-${theme}-${screen}`);

  test(`should open a session on its conversation and keep it through a cut, ${theme}`, async (t) => {
    const { live, page, dropConnections } = await liveBrowser(t, {}, 'fr-CA', theme);
    // The older turns: the site does not serve them yet, its answer is the one of the contract.
    const past = tape('friday');
    past.user('Which report goes out on Friday?');
    past.words('The weekly sales, with one chart. I need the export first.');
    past.tool('export', 'Bash', { command: 'make export REPORT=weekly FROM=2026-01-01 TO=2026-12-31 OUTPUT=reports/weekly.csv' }, 'day,total,'.repeat(40));
    past.done();
    await page.route('**/api/v1/chat/sessions/*/history*', (route) => route.fulfill({ json: { events: pageOf(past.events), before: null, partial: false } }));
    await workstation(t, live, [sid], 'state.active', { workspaceId: 'ws-live', name: title }, weeklyReport());
    const row = page.getByRole('button', { name: title, exact: true });
    await row.waitFor();
    await shoot(page, 'list');

    await row.click();
    const conversation = page.locator('#conversation');
    const said = (text: string) => conversation.getByText(text);
    await said('All three checks passed.').waitFor();
    assert.equal(await conversation.locator('article').count(), 2, 'a question and its answer');
    assert.equal(await page.locator('#terminal-heading').textContent(), title);
    assert.equal(await page.locator('[slot=header-actions] strong').textContent(), title);
    const html = await page.content();
    for (const secret of [sid, sid.slice(0, 8), live.config.nodeId]) assert.equal(html.includes(secret), false, 'no identifier on the page');
    await shoot(page, 'turn');

    // Who goes up to the first turn, on a small phone, reads on: what comes before it loads by itself, once.
    await page.setViewportSize({ width: 412, height: 600 });
    await conversation.getByRole('log').hover();
    await page.mouse.wheel(0, -4_000);
    await said('Which report goes out on Friday?').waitFor({ timeout: 5_000 });
    await page.setViewportSize({ width: 1440, height: 900 });
    assert.equal(await conversation.locator('article').count(), 4);
    await shoot(page, 'older');
    const tools = conversation.getByRole('button', { expanded: false });
    assert.equal(await tools.count(), 5);
    for (let left = 5; left; left--) await tools.first().click();
    assert.ok(await conversation.locator('pre').count() > 5, 'the code of the tools is on screen');
    await shoot(page, 'tools');
    assert.deepEqual(await overflowing(page), []);

    // At rest the page draws nothing: a drawing that calls itself would empty the battery of a phone.
    await page.waitForTimeout(500);
    const drawings = await page.evaluate(async () => {
      const drawn: string[] = [];
      const observer = new MutationObserver((records) => {
        for (const { type, target, attributeName } of records) drawn.push([type, target.nodeName, attributeName, target.textContent?.slice(0, 40)].join(' '));
      });
      for (const part of document.querySelectorAll('#conversation, aside')) observer.observe(part, { attributes: true, characterData: true, childList: true, subtree: true });
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      observer.disconnect();
      return drawn;
    });
    assert.deepEqual(drawings, []);

    const next = page.waitForEvent('websocket', { timeout: 15_000 });
    dropConnections();
    await page.locator('aside').getByText(fr('work.away')).waitFor({ timeout: 5_000 });
    assert.equal(await said('All three checks passed.').isVisible(), true);
    assert.equal(await conversation.locator('article').count(), 4, 'a cut takes nothing off the screen');
    await shoot(page, 'cut');
    await (await next).waitForEvent('framereceived');
    await page.locator('aside').getByText(fr('work.away')).waitFor({ state: 'detached', timeout: 5_000 });
    assert.equal(await conversation.locator('article').count(), 4, 'nothing is told twice');
  });

  test(`should say what to do when no session is shared, ${theme}`, async (t) => {
    const { live, page } = await liveBrowser(t, {}, 'fr-CA', theme);
    await page.locator('aside').getByText(fr('sessions.noWorkstation')).waitFor();
    await shoot(page, 'no-workstation');
    await workstation(t, live, []);
    await page.locator('aside').getByText(fr('sessions.none')).waitFor();
    assert.equal(await page.locator('.st-empty-state code').innerText(), "h2a remote on 'SESSION_NAME' --confirm on");
    await shoot(page, 'no-session');
    assert.deepEqual(await overflowing(page), []);
  });
}
