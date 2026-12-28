// Conversation behavior while the underlying workstation channel is interrupted.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Page } from 'playwright';
import { GONE_MS } from '../../src/ui/catalogue/absence.ts';
import { messages } from '../../src/ui/i18n/messages.ts';
import type { MessageKey } from '../../src/ui/i18n/messages.ts';
import { liveBrowser, running, screenshots } from '../fixtures/live/chromium.ts';
import { workstation } from '../fixtures/live/peers.ts';
import { tape, menuReview } from '../fixtures/ui/tape.ts';

const name = 'Menu review';
const fr = (key: MessageKey) => messages[key].fr;
const wheel = async (page: Page, place: string, by: number) => {
  await page.locator(place).hover();
  await page.mouse.wheel(0, by);
};

test('should keep the place of who reads above, and lead back to the last line', async (t) => {
  const { live, page } = await liveBrowser(t);
  const before = tape('before');
  before.user('List the files of the report.');
  before.words('One file for each day of the year.\n'.repeat(60));
  before.done();
  const desk = await workstation(t, live, ['shell-1'], 'state.active', { workspaceId: 'ws-live', name }, [...before.events, ...menuReview()]);
  await page.locator('button[data-session-id]:not([aria-disabled])').and(page.getByRole('button', { name, exact: true })).click();
  const answer = page.locator('#conversation').getByText('All three checks passed.');
  await answer.waitFor();
  const log = '#conversation [role=log]';
  const latest = page.getByRole('button', { name: fr('chat.latest'), exact: true });
  await wheel(page, log, -4_000);
  await latest.waitFor();
  await page.waitForFunction(selector => document.querySelector(selector)?.scrollTop === 0, log);
  await desk.opening();
  desk.output('raw output');
  assert.equal(await page.locator(log).evaluate(node => node.scrollTop), 0);
  await latest.click();
  await latest.waitFor({ state: 'hidden' });
  await wheel(page, log, -4_000);
  await latest.waitFor();
  const composer = page.locator('#conversation .compose');
  await composer.locator('textarea').fill('Now the month');
  await composer.getByRole('button').click();
  await composer.getByText(fr('chat.applied')).waitFor();
  await latest.waitFor({ state: 'hidden' });
  assert.ok(await answer.evaluate(node => node.getBoundingClientRect().top >= node.closest('[role=log]')!.getBoundingClientRect().top));
  assert.doesNotMatch(await page.locator('body').innerText(), /raw output/);
  assert.equal(await composer.locator('textarea').inputValue(), '');
  await page.keyboard.type('And the year');
  assert.equal(await composer.locator('textarea').inputValue(), 'And the year', 'the next text can be written');
  await screenshots(page, 'conversation-sent');
});

test('should say why a session does not open, who took control and what a cut does, each with its way out', async (t) => {
  const { live, page } = await liveBrowser(t);
  await page.route('**/api/v1/enrollment/site-connection', (route) => route.fulfill({ json: {
    endpoint: 'wss://remote.example/trunk/v1', meshId: 'mesh-1', tenantId: 'tenant-1', enrolmentRef: 'enrolment-1',
  } }));
  await page.reload();
  const desk = await workstation(t, live, ['shell-1'], 'state.active', { workspaceId: 'ws-live', name });
  const bar = page.locator('[slot=header-actions]');
  const says = (key: MessageKey) => bar.getByText(fr(key)).waitFor({ timeout: 5_000 });
  const offer = (key: MessageKey) => bar.getByRole('button', { name: fr(key), exact: true });
  const screen = page.locator('#terminal-output');
  desk.refuse('capacity');
  await page.locator('button[data-session-id]:not([aria-disabled])').and(page.getByRole('button', { name, exact: true })).click();
  await says('refused.capacity');
  assert.equal(await screen.isVisible(), false, 'nothing dark when nothing opened');
  await screenshots(page, 'terminal-refused');
  desk.refuse();
  await offer('terminal.retry').click();
  await says('control.released');
  assert.equal(await screen.isVisible(), false, 'nor before something is written');
  desk.output('report ready');
  await screen.getByText('report ready').waitFor();

  await offer('control.take').click();
  await says('control.granted');
  desk.takeBack();
  await says('control.taken-back');
  assert.equal(await offer('control.takeAgain').isEnabled(), true);
  await screenshots(page, 'terminal-taken-back');

  await page.clock.install();
  desk.drop();
  await says('workstation.gone');
  assert.equal(await screen.getByText('report ready').isVisible(), true, 'a cut takes nothing off the screen');
  await screenshots(page, 'terminal-cut');
  await page.clock.fastForward(GONE_MS);
  await says('workstation.late');
  assert.equal(await screen.getByText('report ready').isVisible(), true);
  await screenshots(page, 'terminal-late');
  await bar.getByText(fr('empty.guide')).click();
  assert.match(await bar.locator('pre').first().innerText(), /'enrolment-1'\s+h2a remote down\s+h2a remote up --confirm up$/);
  await screenshots(page, 'terminal-commands');
  await page.setViewportSize({ width: 360, height: 780 });
  await page.screenshot({ path: '/shots/terminal-commands-360.png', animations: 'disabled' });
  const cut = await page.evaluate(() => [document.documentElement, ...document.querySelectorAll('.remote-guide, .remote-guide pre')]
    .filter((node) => node.scrollWidth > node.clientWidth).map(({ tagName }) => tagName));
  assert.deepEqual(cut, [], 'every command can be read');
});

test('should send a stop again to the next server before anything opens there, when the first one dies on it', async (t) => {
  const { live, page, dropConnections } = await liveBrowser(t, { controlStateStore: running() });
  const desk = await workstation(t, live, ['shell-1'], 'state.active', { workspaceId: 'ws-live', name });
  await page.locator('button[data-session-id]:not([aria-disabled])').and(page.getByRole('button', { name, exact: true })).click();
  await desk.opening();
  desk.output('before the stop');
  await page.locator('#terminal-output').getByText('before the stop').waitFor();

  // All that leaves the page from here on, on its two ways, in order.
  const sent: string[] = [];
  const bodies: unknown[] = [];
  page.on('websocket', (link) => link.on('framesent', ({ payload }) => {
    const { t: kind } = JSON.parse(String(payload)) as { t: string };
    if (kind === 'term.open' || kind === 'resume') sent.push(kind);
  }));
  // The site is not down for long: it serves again, and gives its list, before it gets the stop.
  const listed = page.waitForEvent('websocket', { timeout: 10_000 })
    .then((link) => link.waitForEvent('framereceived', ({ payload }) => String(payload).includes('cat.snapshot.end')));
  let answer = () => {};
  const waits = new Promise<void>((resolve) => { answer = resolve; });
  await page.route('**/api/v1/kill', async (route) => {
    bodies.push(route.request().postDataJSON());
    if (sent.push(route.request().headers()['idempotency-key']) > 1) { await waits; await route.continue(); return; }
    dropConnections();
    await route.abort();
  });
  await page.getByRole('button', { name: fr('account.menu'), exact: true }).click();
  await page.getByRole('button', { name: fr('stop.allName'), exact: true }).click();
  await page.getByRole('button', { name: fr('stop.confirm'), exact: true }).click();
  await listed;
  const card = page.locator('.remote-latch-banner');
  await page.waitForTimeout(300);
  assert.equal((await card.innerText()).trim(), fr('stop.writing'));
  await screenshots(page, 'stop-not-written');
  const [order] = sent;
  assert.deepEqual(sent, [order, order], 'the same stop leaves with the link, and nothing opens');
  assert.deepEqual(bodies, sent.map((orderId) => ({ orderId, revokeKey: false })));
  answer();
  await card.getByText(/^Tu as tout arrêté à \d\d:\d\d$/).waitFor({ timeout: 5_000 });
  await card.getByRole('button', { name: fr('recover.reactivate'), exact: true }).waitFor({ timeout: 5_000 });
  assert.deepEqual([...new Set(sent)], [order]);
  assert.deepEqual(await page.evaluate(() => Object.keys(localStorage)), [], 'the page forgets it');
});

test('should end the terminal with the general stop, and open its session again once the workstation shares it anew', async (t) => {
  const { live, page, confirmPasskey } = await liveBrowser(t, { controlStateStore: running() });
  const share = (sids: readonly string[], shareRevision: string) => workstation(t, live, sids, 'state.active', { workspaceId: 'ws-live', name, shareRevision });
  const bar = page.locator('[slot=header-actions]');
  const says = (key: MessageKey) => bar.getByText(fr(key)).waitFor({ timeout: 5_000 });
  const press = (key: MessageKey) => page.getByRole('button', { name: fr(key), exact: true }).click();
  const session = page.locator('button[data-session-id]:not([aria-disabled])').and(page.getByRole('button', { name, exact: true }));
  const screen = page.locator('#terminal-output');
  const desk = await share(['shell-1'], '1');
  await session.click();
  await desk.opening();
  desk.output('before the stop');
  await screen.getByText('before the stop').waitFor();

  // The site cuts its pages at once, and again as it answers: the passkey goes with the link that lasts.
  const lasts = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/v1/kill')
    .then(() => page.waitForEvent('websocket')).then((link) => link.waitForEvent('framereceived'));
  await press('account.menu');
  await press('stop.allName');
  await press('stop.confirm');
  await says('terminal.closedByStop');
  await lasts;
  await page.locator('.remote-latch-banner').getByText(/^Tu as tout arrêté à \d\d:\d\d$/).waitFor({ timeout: 5_000 });
  assert.equal(await screen.isVisible(), false);
  await screenshots(page, 'terminal-stopped');
  const popup = page.waitForEvent('popup', { timeout: 5_000 });
  await press('recover.reactivate');
  await confirmPasskey(await popup);
  await page.getByText(fr('recover.done'), { exact: true }).waitFor({ timeout: 5_000 });
  await says('terminal.closedByStop');
  assert.equal(await bar.getByRole('button', { name: fr('terminal.reopen'), exact: true }).count(), 0, 'its workstation is not back');
  await screenshots(page, 'terminal-stop-lifted');

  // The person starts it again there. Its shares are gone, then this one comes back as a new one.
  const back = await share([], '2');
  await page.locator('aside[slot=side-pane]').getByText(fr('sessions.none')).waitFor({ timeout: 5_000 });
  back.list(['shell-1']);
  await session.click();
  await back.opening();
  back.output('shared again');
  await screen.getByText('shared again').waitFor();
  await says('control.released');
});

test('should keep the buttons, and what is under them, in their place through a cut, its return and the conversation that follows', async (t) => {
  const { live, page, context, dropConnections } = await liveBrowser(t);
  const desk = await workstation(t, live, ['shell-1'], 'state.active', { workspaceId: 'ws-live', name }, menuReview());
  const bar = page.locator('[slot=header-actions]');
  await page.locator('button[data-session-id]:not([aria-disabled])').and(page.getByRole('button', { name, exact: true })).click();
  await desk.opening();
  desk.output('report ready');
  await bar.getByRole('button', { name: fr('control.take'), exact: true }).click();
  await bar.getByText(fr('control.granted')).waitFor({ timeout: 5_000 });
  for (const [width, view] of [[412, 'conversation'], [768, 'conversation'], [412, 'terminal'], [1440, 'terminal']] as const) {
    await page.setViewportSize({ width, height: 900 });
    // From 1200 px on both have their place.
    if (width < 1200) await bar.getByRole('button', { name: fr(`pane.${view}`), exact: true }).click();
    // Each place where the buttons are drawn and where the bar ends, with what it says then.
    await page.evaluate(() => new Promise<void>((seen) => {
      const places = new Map<string, string>();
      const bar = document.querySelector('[slot=header-actions]')!;
      const look = () => {
        const { top } = bar.querySelector('.st-filterBar')!.getBoundingClientRect();
        places.set([top, bar.getBoundingClientRect().bottom].map(Math.round).join(), bar.querySelector('[role=status]')!.textContent!);
        seen();
        requestAnimationFrame(look);
      };
      Object.assign(window, { places });
      // The page takes its new width in the next frame: what shows before it is not of the cut.
      requestAnimationFrame(look);
    }));
    await context.setOffline(true);
    dropConnections();
    await bar.getByText(fr('terminal.resuming')).waitFor({ timeout: 5_000 });
    if (width === 412) await page.screenshot({ path: `/shots/terminal-resuming-412-${view}.png`, animations: 'disabled' });
    const told = page.waitForResponse((response) => response.url().endsWith('/bootstrap') && response.ok(), { timeout: 15_000 });
    await context.setOffline(false);
    await told;
    // Beside its conversation a phone takes control from the field alone.
    await (width === 412 && view === 'conversation' ? page.locator('#conversation').getByRole('button', { name: fr('chat.send'), exact: true })
      : bar.getByRole('button', { name: fr('control.takeAgain'), exact: true }).and(page.locator(':enabled'))).waitFor({ timeout: 5_000 });
    await page.locator('#conversation').getByText('All three checks passed.').waitFor({ state: 'attached', timeout: 5_000 });
    await page.screenshot({ path: `/shots/terminal-returned-${width}-${view}.png`, animations: 'disabled' });
    const places = await page.evaluate(() => [...(window as unknown as { places: Map<string, string> }).places]);
    assert.equal(places.length, 1, `${width}, ${view}: ${JSON.stringify(places)}`);
  }
});
