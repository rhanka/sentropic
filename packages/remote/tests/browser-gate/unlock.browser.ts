// Every passkey action of the page, against a provider that cuts the popup from its
// opener as the real one does (`Cross-Origin-Opener-Policy: same-origin`).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { BrowserContext, Page } from 'playwright';
import { messages } from '../../src/ui/i18n/messages.ts';
import type { MessageKey } from '../../src/ui/i18n/messages.ts';
import { fakeClaimedBrokerGeneration } from '../fixtures/broker/claimed-generation.ts';
import { Clock } from '../fixtures/broker/scenario.ts';
import { liveBrowser, locked, screenshots } from '../fixtures/live/chromium.ts';
import { workstation } from '../fixtures/live/peers.ts';
import { menuReview } from '../fixtures/ui/tape.ts';

const fr = (key: MessageKey) => messages[key].fr;
const shoot = (page: Page, name: string) => screenshots(page, 'unlock-' + name);
const answers = (context: BrowserContext, path: string) => {
  const seen: number[] = [];
  context.on('response', (response) => { if (new URL(response.url()).pathname === path) seen.push(response.status()); });
  return seen;
};
const passkeyOf = async (page: Page, click: () => Promise<void>) => {
  const opened = page.waitForEvent('popup', { timeout: 5_000 });
  await click();
  const popup = await opened;
  await popup.getByRole('button', { name: 'Passkey', exact: true }).waitFor();
  // Longer than the page needs to read a cut popup as closed.
  await page.waitForTimeout(1_500);
  return popup;
};
/** The next connection of the page, once the site has spoken on it. */
const reconnection = (page: Page) => page.waitForEvent('websocket', { timeout: 15_000 }).then((socket) => socket.waitForEvent('framereceived'));
const chromeText = (page: Page) => page.locator('.st-appShell__topChrome').innerText();

test('a fresh phone visit with the owner cookie can send a stop before the database claim', async t => {
  const { page, context, origin, restart } = await liveBrowser(t);
  await page.close();
  const clock = new Clock();
  const pending = await restart({ clock, brokerGeneration: {
    ...fakeClaimedBrokerGeneration(clock), claim: async () => ({ kind: 'unavailable' }), barrierComplete: () => false,
  } });
  const phone = await context.newPage();
  phone.setDefaultTimeout(3_000);
  await phone.setViewportSize({ width: 412, height: 900 });
  assert.equal((await phone.goto(origin + '/'))?.status(), 200);
  await phone.getByRole('button', { name: 'Menu', exact: true }).click();
  await phone.getByRole('button', { name: messages['stop.remote'].fr, exact: true }).click();
  const stop = phone.waitForResponse(response => new URL(response.url()).pathname === '/api/v1/kill');
  await phone.getByRole('button', { name: messages['stop.confirm'].fr, exact: true }).click();
  const reply = await stop;
  assert.equal(reply.status(), 503);
  assert.equal(reply.headers()['retry-after'], '2');
  assert.equal(pending.controlState.snapshot().killed, true);
  await phone.close();
});

test('lease loss asks for nothing and the next confirmed connection shows the sessions', async t => {
  const clock = new Clock();
  let confirmed = true;
  const { live, page, context, dropConnections } = await liveBrowser(t, {
    clock, brokerGeneration: {
      ...fakeClaimedBrokerGeneration(clock), isConfirmed: () => confirmed, authorityValid: () => confirmed,
    },
  });
  const statuses = answers(context, '/api/v1/reactivate');
  const popups: Page[] = [];
  page.on('popup', popup => popups.push(popup));
  await page.getByRole('heading', { name: messages['empty.none'].fr, exact: true }).waitFor();
  confirmed = false;
  const held = reconnection(page);
  dropConnections();
  await held;
  const card = page.locator('.remote-latch-banner');
  await page.getByRole('heading', { name: messages['terminal.resuming'].fr, exact: true }).waitFor();
  const empty = page.locator('#main-panel > [slot=empty]');
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 820 });
    assert.ok(await empty.evaluate(el => {
      const content = el.parentElement!.getBoundingClientRect();
      const box = el.getBoundingClientRect();
      return getComputedStyle(el).borderLeftWidth === '0px' && box.left - content.left >= 12 &&
        content.right - box.right >= 12 && Math.abs(box.left + box.right - content.left - content.right) <= 1;
    }), `unframed resumption with gutters at ${width}px`);
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  assert.equal(await card.getByRole('button').count(), 0);
  confirmed = true;
  const back = reconnection(page);
  dropConnections();
  await back;
  await workstation(t, live, ['shell-1'], 'state.active', { workspaceId: 'ws-live', name: 'Menu review' });
  await page.getByRole('button', { name: 'Menu review', exact: true }).waitFor();
  assert.equal(await card.isVisible(), false);
  assert.deepEqual(statuses, []);
  assert.deepEqual(popups, []);
});

for (const [latch, path] of [['killed', '/api/v1/reactivate'], ['quarantined', '/api/v1/quarantine/recover']] as const) {
  test('should unlock the open page once the passkey is confirmed: ' + latch, async (t) => {
    const { page, context, confirmPasskey } = await liveBrowser(t, {
      controlStateStore: locked(latch),
    });
    const statuses = answers(context, path);
    const card = page.locator('.remote-latch-banner');
    await card.waitFor();
    const popup = await passkeyOf(page, () => card.getByRole('button').first().click());
    assert.equal(await card.isVisible(), true, 'locked until the passkey is confirmed');
    const waiting = await chromeText(page);
    await shoot(page, latch + '-waiting');
    // conn.state can hide the banner before the recovery POST answers.
    // The success notice also requires the page to have validated the body.
    const limit = { timeout: 5_000 };
    await Promise.all([
      page.waitForResponse((response) => new URL(response.url()).pathname === path &&
        response.request().method() === 'POST' && response.status() !== 202, limit),
      card.waitFor({ ...limit, state: 'hidden' }),
      page.getByText(fr('recover.done'), { exact: true }).waitFor(limit),
      confirmPasskey(popup),
    ]).catch(async (error) => {
      const popupPage = popup.isClosed() ? 'closed' : new URL(popup.url()).pathname + ' ' + await popup.locator('body').innerText();
      const state = `unlock incomplete (${error}), answers ${statuses}, popup: ${popupPage}, while waiting: ${waiting}, now: ${await chromeText(page)}`;
      console.log(state); // At once: the reporter keeps the reasons for the end of the run.
      assert.fail(state);
    });
    assert.equal(statuses.at(-1), 200);
    assert.ok(statuses.slice(0, -1).every((status) => status === 202), String(statuses));
    await page.getByRole('heading', { name: fr('empty.none'), exact: true }).waitFor(limit);
    await shoot(page, latch + '-done');
    t.diagnostic('waiting: ' + waiting.replaceAll('\n', ' | ') + ' / popup closed itself: ' + popup.isClosed());
  });
}

async function draft(page: Page, lang: 'en' | 'fr') {
  await page.locator('button[data-session-id]:not([aria-disabled])').and(page.getByRole('button', { name: 'Menu review', exact: true })).click();
  const conversation = page.locator('#conversation');
  await conversation.getByText('All three checks passed.').waitFor();
  const input = conversation.getByRole('textbox');
  await input.fill('Check focus');
  const send = conversation.getByRole('button', { name: messages['chat.send'][lang], exact: true });
  const sending = conversation.getByRole('button', { name: messages['chat.sending'][lang], exact: true });
  return { input, send, sending };
}

test('should take control from the signed-in session only when the workstation grants it', async (t) => {
  const { live, page } = await liveBrowser(t);
  const desk = await workstation(t, live, ['shell-1'], 'state.active', { workspaceId: 'ws-live', name: 'Menu review' }, menuReview());
  desk.says.control = 'later';
  const popups: Page[] = [];
  page.on('popup', (popup) => popups.push(popup));
  const { input, send, sending } = await draft(page, 'fr');
  assert.equal(desk.count('term.ctl'), 0);
  await send.click();
  await desk.next('term.ctl', ({ action }) => action === 'acquire');
  await sending.and(page.locator(':disabled')).waitFor({ timeout: 5_000 });
  assert.equal(await input.inputValue(), 'Check focus');
  assert.equal(desk.count('term.in'), 0);
  desk.grant();
  await desk.next('term.in');
  await page.getByText(fr('chat.applied')).waitFor({ timeout: 5_000 });
  assert.equal(desk.typed(), 'Check focus\r');
  assert.equal(await input.inputValue(), '');
  assert.deepEqual(popups, []);
});

test('should say to start over when the connection changes during owner reactivation', async (t) => {
  const { dropConnections, page } = await liveBrowser(t, {
    controlStateStore: locked('killed'),
  });
  const card = page.locator('.remote-latch-banner');
  await card.waitFor();
  await passkeyOf(page, () => card.getByRole('button').first().click());
  const back = reconnection(page);
  dropConnections();
  await page.getByText(`${fr('recover.now.reactivate')} ${fr('recover.connection-lost')}`, { exact: true }).waitFor({ timeout: 5_000 });
  // The new connection must not erase it, and offers a fresh confirmation.
  await back;
  await page.waitForTimeout(1_000);
  assert.ok((await chromeText(page)).includes(fr('recover.connection-lost')));
  await shoot(page, 'connection-changed');
  await passkeyOf(page, () => page.getByRole('button', { name: 'Recommencer', exact: true }).click());
  assert.match(await chromeText(page), /Vérification de ta passkey/);
});

test('should require a fresh request when the connection changes before the control grant', async (t) => {
  const { live, dropConnections, page } = await liveBrowser(t, {}, 'en-US');
  const desk = await workstation(t, live, ['shell-1'], 'state.active', { workspaceId: 'ws-live', name: 'Menu review' }, menuReview());
  desk.says.control = 'later';
  const { input, send, sending } = await draft(page, 'en');
  await send.click();
  await desk.next('term.ctl', ({ action }) => action === 'acquire');
  await sending.and(page.locator(':disabled')).waitFor({ timeout: 5_000 });
  const back = reconnection(page);
  dropConnections();
  await back;
  await send.and(page.locator(':enabled')).waitFor({ timeout: 5_000 });
  assert.equal(await input.inputValue(), 'Check focus');
  assert.deepEqual(desk.all('term.open').map(frame => frame.mode), ['observe', 'observe']);
  assert.equal(desk.all('term.ctl').filter(({ action }) => action === 'acquire').length, 1);
  assert.equal(desk.count('term.in'), 0);
  desk.says.control = 'granted';
  await send.click();
  await page.getByText(messages['chat.applied'].en).waitFor({ timeout: 5_000 });
  assert.equal(desk.all('term.ctl').filter(({ action }) => action === 'acquire').length, 2);
  assert.equal(desk.typed(), 'Check focus\r');
  assert.equal(await input.inputValue(), '');
});
