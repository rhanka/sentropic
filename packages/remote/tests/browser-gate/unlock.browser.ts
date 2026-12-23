// Every passkey action of the page, against a provider that cuts the popup from its
// opener as the real one does (`Cross-Origin-Opener-Policy: same-origin`).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { BrowserContext, Page } from 'playwright';
import { InMemoryControlStateStore } from '../../src/server/control-state-store.ts';
import { liveBrowser } from '../fixtures/live/chromium.ts';
import { workstation } from '../fixtures/live/peers.ts';

// A locked state, on the row the claimed generation of the live runtime writes.
const locked = (latch: 'recoveryRequired' | 'killed' | 'quarantined') => new InMemoryControlStateStore({
  initial: { brokerGeneration: 1, bootId: 'boot-test', runState: 'running', [latch]: true },
});
const shoot = async (page: Page, name: string) => {
  for (const width of [1440, 412]) {
    await page.setViewportSize({ width, height: 900 });
    await page.screenshot({ path: `/shots/unlock-${name}-${width}.png` });
  }
  await page.setViewportSize({ width: 1440, height: 900 });
};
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
const chromeText = (page: Page) => page.locator('.st-appShell__topChrome').innerText();

for (const [latch, path] of [
  ['recoveryRequired', '/api/v1/reactivate'], ['killed', '/api/v1/reactivate'], ['quarantined', '/api/v1/quarantine/recover'],
] as const) {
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
    await confirmPasskey(popup);
    await card.waitFor({ state: 'hidden', timeout: 5_000 }).catch(async () => {
      const popupPage = popup.isClosed() ? 'closed' : new URL(popup.url()).pathname + ' ' + await popup.locator('body').innerText();
      const state = `still locked, answers ${statuses}, popup: ${popupPage}, while waiting: ${waiting}, now: ${await chromeText(page)}`;
      console.log(state); // At once: the reporter keeps the reasons for the end of the run.
      assert.fail(state);
    });
    assert.equal(statuses.at(-1), 200);
    assert.ok(statuses.slice(0, -1).every((status) => status === 202), String(statuses));
    assert.match(await chromeText(page), /Verrou levé/);
    await shoot(page, latch + '-done');
    t.diagnostic('waiting: ' + waiting.replaceAll('\n', ' | ') + ' / popup closed itself: ' + popup.isClosed());
  });
}

test('should give control of a session once the passkey is confirmed', async (t) => {
  const { live, page, confirmPasskey } = await liveBrowser(t);
  await workstation(t, live, ['shell-1']);
  await page.getByRole('button', { name: 'shell-1', exact: true }).click();
  const status = page.locator('#terminal-panel > section p[role="status"]').first();
  const take = page.getByRole('button', { name: 'Prendre le contrôle', exact: true });
  const popup = await passkeyOf(page, () => take.click());
  const waiting = await status.textContent();
  await confirmPasskey(popup);
  await page.getByRole('button', { name: 'Rendre le contrôle', exact: true }).waitFor({ timeout: 5_000 })
    .catch(async () => assert.fail(`no control, while waiting: ${waiting}, now: ${await status.textContent()}`));
});

test('should say to start over when the connection changes during the confirmation', async (t) => {
  const { dropConnections, page } = await liveBrowser(t, {
    controlStateStore: locked('recoveryRequired'),
  });
  const card = page.locator('.remote-latch-banner');
  await card.waitFor();
  await passkeyOf(page, () => card.getByRole('button').first().click());
  dropConnections();
  await page.getByText('la connexion a changé pendant la confirmation').waitFor({ timeout: 5_000 });
  // The new connection must not erase it, and offers a fresh confirmation.
  await page.locator('.st-badge', { hasText: 'en ligne' }).waitFor({ timeout: 15_000 });
  await page.waitForTimeout(1_000);
  assert.match(await chromeText(page), /la connexion a changé pendant la confirmation/);
  await shoot(page, 'connection-changed');
  await passkeyOf(page, () => page.getByRole('button', { name: 'Recommencer', exact: true }).click());
  assert.match(await chromeText(page), /Vérification de ta clé/);
});

test('should ask to take control again when the connection changes during the confirmation', async (t) => {
  const { live, dropConnections, page } = await liveBrowser(t, {}, 'en-US');
  await workstation(t, live, ['shell-1']);
  await page.getByRole('button', { name: 'shell-1', exact: true }).click();
  await passkeyOf(page, () => page.getByRole('button', { name: 'Take control', exact: true }).click());
  dropConnections();
  const message = page.getByText('The connection changed during the confirmation. Take control again.').last();
  await message.waitFor({ timeout: 5_000 });
  await page.locator('.st-badge', { hasText: 'live' }).waitFor({ timeout: 15_000 });
  await page.waitForTimeout(1_000);
  assert.equal(await message.isVisible(), true, 'the new connection does not erase it');
  assert.equal(await page.getByRole('button', { name: 'Take control', exact: true }).isEnabled(), true);
});
