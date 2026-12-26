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
  await phone.getByRole('button', { name: messages['account.menu'].fr, exact: true }).click();
  await phone.getByRole('button', { name: messages['stop.allName'].fr, exact: true }).click();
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

test('should give control of a session once the passkey is confirmed', async (t) => {
  const { live, page, confirmPasskey } = await liveBrowser(t);
  await workstation(t, live, ['shell-1'], 'state.active', { workspaceId: 'ws-live', name: 'Menu review' });
  await page.getByRole('button', { name: messages['pane.open'].fr + ' Menu review', exact: true }).click();
  const status = page.locator('#terminal-panel > section p[role="status"]').first();
  const take = page.getByRole('button', { name: 'Prendre le contrôle', exact: true });
  const popup = await passkeyOf(page, () => take.click());
  const waiting = await status.textContent();
  await confirmPasskey(popup);
  await page.getByRole('button', { name: 'Rendre le contrôle', exact: true }).waitFor({ timeout: 5_000 })
    .catch(async () => assert.fail(`no control, while waiting: ${waiting}, now: ${await status.textContent()}`));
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

test('should ask to take control again when the connection changes during the confirmation', async (t) => {
  const { live, dropConnections, page } = await liveBrowser(t, {}, 'en-US');
  await workstation(t, live, ['shell-1'], 'state.active', { workspaceId: 'ws-live', name: 'Menu review' });
  await page.getByRole('button', { name: messages['pane.open'].en + ' Menu review', exact: true }).click();
  await passkeyOf(page, () => page.getByRole('button', { name: 'Take control', exact: true }).click());
  const back = reconnection(page);
  dropConnections();
  // One visible place says the state of the session, the bar: a hidden status is not found by its role.
  const message = page.getByRole('status').filter({ hasText: 'The connection changed during the confirmation. Take control again.' });
  await message.waitFor({ timeout: 5_000 });
  await back;
  await page.waitForTimeout(1_000);
  assert.equal(await message.isVisible(), true, 'the new connection does not erase it');
  assert.equal(await page.getByRole('button', { name: 'Take control', exact: true }).isEnabled(), true);
});
