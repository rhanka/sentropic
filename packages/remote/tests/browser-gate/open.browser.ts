// A session opened in a real browser, on the page as it is built and served: its conversation first,
// then the turns before it, and all of it through a cut. No stand-in of the page takes part.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Page } from 'playwright';
import { GONE_MS } from '../../src/ui/catalogue/absence.ts';
import { messages } from '../../src/ui/i18n/messages.ts';
import type { MessageKey } from '../../src/ui/i18n/messages.ts';
import { liveBrowser, screenshots } from '../fixtures/live/chromium.ts';
import { workstation } from '../fixtures/live/peers.ts';
import { pageOf, tape, menuReview } from '../fixtures/ui/tape.ts';

const title = 'Menu review';
/** The longest name that a workstation can carry. */
const station = 'Bureau de Zoé 🌻, au fond du couloir à gauche, côté jardin';
const sid = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const fr = (key: MessageKey) => messages[key].fr;
/** On a phone, nothing goes past the side of the screen, and a command shows whole, inside its card. The code of a tool scrolls in its frame. */
const overflowing = async (page: Page, width = 412) => {
  await page.setViewportSize({ width, height: 900 });
  const wide = await page.evaluate(() => [document.documentElement, ...document.querySelectorAll('aside, main, pre, .remote-station')].filter((node) => {
    const [own, card] = [node.getBoundingClientRect(), (node.parentElement ?? node).getBoundingClientRect()];
    const cut = !node.matches('.st-chatCode, .remote-station') && (node.scrollWidth > node.clientWidth || (node.matches('pre') && node.scrollHeight > node.clientHeight));
    return node.checkVisibility() && (cut || own.left < card.left || own.right > card.right);
  }).map((node) => node.tagName));
  await page.setViewportSize({ width: 1440, height: 900 });
  return wide;
};

for (const theme of ['light', 'dark'] as const) {
  const shoot = (page: Page, screen: string) => screenshots(page, `open-${theme}-${screen}`);

  test(`should open a session on its conversation and keep it through a cut, ${theme}`, async (t) => {
    const { live, page, dropConnections } = await liveBrowser(t, {}, 'fr-CA', theme);
    // The site does not send the name of a workstation yet: it comes at the end of its list.
    await page.addInitScript((workstationName) => {
      const parse = JSON.parse;
      JSON.parse = (text, reviver) => { const value = parse(text, reviver); return value?.t === 'cat.snapshot.end' ? { ...value, workstationName } : value; };
    }, station);
    await page.reload();
    // The older turns: the site does not serve them yet, its answer is the one of the contract.
    const past = tape('friday');
    past.user('What happens when Escape closes the menu?');
    past.words('The menu loses keyboard focus. I need to check the event sequence.');
    past.tool('export', 'Bash', { command: 'make test-ui SCOPE=menu-focus' }, 'keydown,Escape,'.repeat(40));
    past.done();
    let releaseHistory!: () => void;
    const historyReady = new Promise<void>(resolve => { releaseHistory = resolve; });
    await page.route('**/api/v1/chat/sessions/*/history*', async route => {
      await historyReady;
      await route.fulfill({ json: { events: pageOf(past.events), before: null, partial: false } });
    });
    await workstation(t, live, [sid], 'state.active', { workspaceId: 'ws-live', name: title }, menuReview());
    const row = page.getByRole('button', { name: new RegExp('^' + title + ' · ') });
    await row.waitFor();
    assert.equal(await page.locator('.remote-station').innerText(), station);
    assert.deepEqual(await overflowing(page), []);
    await shoot(page, 'list');

    await page.locator('button[data-session-id]:not([aria-disabled])').and(page.getByRole('button', { name: new RegExp('^' + title + ' · ') })).click();
    const conversation = page.locator('#conversation');
    const said = (text: string) => conversation.getByText(text);
    await said('All three checks passed.').waitFor();
    // Tool calls split one answer across several text articles.
    const transcript = () => conversation.locator('article [data-message]').evaluateAll(parts => ({
      messages: new Set(parts.map(part => part.getAttribute('data-message'))).size,
      text: parts.map(part => part.textContent),
    }));
    const current = await transcript();
    assert.equal(current.messages, 2, 'a question and its answer');
    assert.equal(current.text.length, 5);
    assert.equal(await conversation.getByRole('heading', { name: title, level: 1, exact: true }).count(), 1);
    assert.equal(await page.locator('#terminal-heading').count(), 0);
    assert.equal(await page.locator('[slot=header-actions] strong').textContent(), title);
    const html = await page.content();
    for (const secret of [sid, sid.slice(0, 8), live.config.nodeId]) assert.equal(html.includes(secret), false, 'no identifier on the page');
    await shoot(page, 'turn');

    // The first turn is on screen: what comes before it loads by itself, once.
    releaseHistory();
    await said('What happens when Escape closes the menu?').waitFor();
    const full = await transcript();
    assert.equal(full.messages, 4);
    assert.deepEqual(full.text.slice(2), current.text);
    await shoot(page, 'older');
    const tools = conversation.getByRole('button', { expanded: false });
    assert.equal(await tools.count(), 5);
    for (let left = 5; left; left--) await tools.first().click();
    assert.equal(await conversation.locator('pre:visible').count(), 5, 'all tool results are on screen');
    assert.ok((await conversation.locator('.argument code:visible').allTextContents()).includes('make test-ui SCOPE=menu-focus'));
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

    // The first frame can come while the cut is captured: it is awaited from the start.
    const received = page.waitForEvent('websocket', { timeout: 15_000 }).then((socket) => socket.waitForEvent('framereceived'));
    // A failure before the await below is told there, and not as an unhandled one.
    received.catch(() => {});
    dropConnections();
    await page.locator('aside[slot=side-pane]').getByText(fr('work.away')).waitFor({ timeout: 5_000 });
    assert.equal(await said('All three checks passed.').isVisible(), true);
    assert.deepEqual(await transcript(), full, 'a cut takes nothing off the screen');
    await shoot(page, 'cut');
    await received;
    await page.locator('aside[slot=side-pane]').getByText(fr('work.away')).waitFor({ state: 'detached', timeout: 5_000 });
    assert.deepEqual(await transcript(), full, 'nothing is told twice');
  });

  test(`should say what to do when no workstation is there, then when it shares no session, ${theme}`, async (t) => {
    const { live, page } = await liveBrowser(t, {}, 'fr-CA', theme);
    const panel = page.locator('.st-empty-state');
    const commands = panel.locator('pre');
    await page.clock.install();
    await page.reload();
    await panel.getByText(fr('workstation.gone')).waitFor();
    await shoot(page, 'gone');
    // Like production, this site does not give the reference of the workstation: no command.
    await page.clock.fastForward(GONE_MS);
    await panel.getByText(fr('workstation.late')).waitFor();
    assert.equal(await commands.count(), 0);
    await shoot(page, 'late');
    // With every value of a real site, all of the commands can be read on the smallest phone.
    await page.route('**/api/v1/enrollment/site-connection', (route) => route.fulfill({ json: {
      endpoint: 'wss://preprod.remote.sent-tech.ca/trunk/v1', meshId: 'mesh-' + sid, tenantId: 'tenant-' + sid, enrolmentRef: 'enrolment-' + sid + sid,
    } }));
    await page.reload();
    await panel.getByText(fr('workstation.gone')).waitFor();
    assert.equal(await commands.count(), 0);
    await page.clock.fastForward(GONE_MS);
    await panel.getByText(fr('empty.redo')).waitFor();
    assert.match(await commands.first().innerText(), /H2A_REMOTE_ENROLMENT_REF='[^']+'\s+h2a remote down\s+h2a remote up --confirm up$/);
    assert.equal(await commands.last().innerText(), "h2a remote on 'SESSION_NAME' --confirm on");
    for (const width of [412, 360]) {
      assert.deepEqual(await overflowing(page, width), [], `${width} px`);
      await page.setViewportSize({ width, height: 900 });
      const lines = await commands.locator('.remote-option').evaluateAll((options) => options.map((option) => [option.textContent, option.getClientRects().length]));
      assert.deepEqual(lines, [['--confirm up', 1], ['--confirm on', 1]], `${width} px: no option goes over two lines`);
    }
    await shoot(page, 'commands');
    await page.setViewportSize({ width: 360, height: 780 });
    await page.screenshot({ path: `/shots/open-${theme}-commands-360.png`, animations: 'disabled' });
    await commands.last().scrollIntoViewIfNeeded();
    await page.screenshot({ path: `/shots/open-${theme}-commands-360-end.png`, animations: 'disabled' });
    await workstation(t, live, []);
    await page.locator('aside[slot=side-pane]').getByText(fr('sessions.none')).waitFor();
    assert.equal(await page.locator('.st-empty-state code').innerText(), "h2a remote on 'SESSION_NAME' --confirm on");
    await shoot(page, 'no-session');
    assert.deepEqual(await overflowing(page), []);
  });
}
