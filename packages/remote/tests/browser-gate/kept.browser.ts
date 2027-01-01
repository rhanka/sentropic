// Kept Remote messages in a real Chromium with real IndexedDB: browser tab keeps nothing;
// installed app keeps prepared drafts across restarts without auto-sending, marks outgoing
// sends as may-have-arrived if closed before confirmation, and returns texts when re-shared.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { BrowserContext, Page } from 'playwright';
import { messages } from '../../src/ui/i18n/messages.ts';
import type { MessageKey } from '../../src/ui/i18n/messages.ts';
import { liveBrowser } from '../fixtures/live/chromium.ts';
import { workstation } from '../fixtures/live/peers.ts';
import { menuReview } from '../fixtures/ui/tape.ts';

const name = 'Menu review';
const fr = (key: MessageKey) => messages[key].fr;

async function enableStandalone(context: BrowserContext) {
  await context.addInitScript(() => {
    const orig = window.matchMedia.bind(window);
    window.matchMedia = (q: string) => q === '(display-mode: standalone)'
      ? ({
        matches: true, media: q, onchange: null,
        addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false,
      } as MediaQueryList)
      : orig(q);
  });
}

const openRow = (page: Page) => page.locator('button[data-session-id]:not([aria-disabled])')
  .and(page.getByRole('button', { name: new RegExp('^' + name + ' · ') }));

const waitKeptCount = (page: Page, expected: number) => page.waitForFunction((want) => new Promise<boolean>((resolve) => {
  const req = indexedDB.open('kept', 1);
  req.onerror = () => resolve(false);
  req.onsuccess = () => {
    const db = req.result;
    if (!db.objectStoreNames.contains('texts')) { db.close(); return resolve(want === 0); }
    const count = db.transaction('texts', 'readonly').objectStore('texts').count();
    count.onsuccess = () => { db.close(); resolve(count.result === want); };
    count.onerror = () => { db.close(); resolve(false); };
  };
}), expected, { timeout: 5_000 });

test('browser tab keeps nothing; installed app restores typed draft without sending and sends once on tap', async (t) => {
  const { live, page, context, origin } = await liveBrowser(t, {}, 'fr-CA');
  const desk = await workstation(t, live, ['shell-1'], 'state.active', { workspaceId: 'ws-live', name, shareRevision: 'rev-1' }, menuReview());

  // 1. Plain browser tab keeps nothing and never creates the kept IndexedDB store.
  await openRow(page).click();
  await page.getByText('All three checks passed.').waitFor();
  await page.clock.install();
  await page.locator('#conversation textarea').fill('Tab only');
  await page.clock.runFor(500);
  assert.equal(await page.evaluate(async () => (await indexedDB.databases()).some((db) => db.name === 'kept')), false);
  await page.reload();
  await openRow(page).click();
  await page.getByText('All three checks passed.').waitFor();
  assert.equal(await page.locator('#conversation textarea').inputValue(), '');

  // 2. Installed app keeps typed text across close/reopen without sending anything automatically.
  await enableStandalone(context);
  await page.reload();
  await openRow(page).click();
  await page.getByText('All three checks passed.').waitFor();
  await page.locator('#conversation textarea').fill('Prepare the release');
  await waitKeptCount(page, 1);
  await page.close();

  const reopened = await context.newPage();
  await reopened.goto(origin + '/');
  await openRow(reopened).click();
  await reopened.getByText('All three checks passed.').waitFor();
  const field = reopened.locator('#conversation textarea');
  await reopened.waitForFunction(() =>
    document.querySelector<HTMLTextAreaElement>('#conversation textarea')?.value === 'Prepare the release');
  assert.deepEqual([desk.typed(), desk.all('term.ctl').length], ['', 0]);

  // One tap sends one message and settles the kept record.
  await reopened.getByRole('button', { name: fr('chat.send'), exact: true }).click();
  await reopened.locator('#conversation [role=log] .st-chatMessage--user')
    .filter({ has: reopened.getByText('Prepare the release', { exact: true }) })
    .getByText(fr('chat.received'), { exact: true }).waitFor();
  assert.equal(desk.typed(), 'Prepare the release\r');
  assert.equal(await field.inputValue(), '');
  await waitKeptCount(reopened, 0);
});

test('installed app closed after tap restores may-have-arrived and returns text when shared again', async (t) => {
  const { live, page, context, origin } = await liveBrowser(t, {}, 'fr-CA');
  await enableStandalone(context);
  await page.reload();
  const share = (shareRevision: string) =>
    workstation(t, live, ['shell-1'], 'state.active', { workspaceId: 'ws-live', name, shareRevision }, menuReview());
  const desk = await share('rev-1');

  await openRow(page).click();
  await page.getByText('All three checks passed.').waitFor();
  const field = page.locator('#conversation textarea');
  await field.fill('Check after tap');
  desk.holdReturn();
  await page.getByRole('button', { name: fr('chat.send'), exact: true }).click();
  await desk.next('term.in', (frame) => frame.dataB64 === 'DQ==');
  const sentBeforeClose = desk.all('term.in').length;
  await page.close();

  // Reopen before confirmation: text returns with may-have-arrived notice and nothing leaves by itself.
  const reopened = await context.newPage();
  await reopened.goto(origin + '/');
  await openRow(reopened).click();
  await reopened.getByText('All three checks passed.').waitFor();
  const warning = reopened.locator('#conversation [role="status"]').getByText(fr('chat.mayHaveArrived'), { exact: true });
  await warning.waitFor();
  assert.equal(await warning.count(), 1);
  assert.equal(await reopened.locator('#conversation textarea').inputValue(), 'Check after tap');
  assert.equal(desk.all('term.in').length, sentBeforeClose);
  await reopened.close();

  // Shared again under a new shareRevision: text is given back to copy, never moved to the new share.
  desk.drop();
  await share('rev-2');
  const afterReshare = await context.newPage();
  await afterReshare.goto(origin + '/');
  await afterReshare.getByText(fr('empty.textOf').replace('{name}', name), { exact: true }).waitFor();
  await afterReshare.getByRole('button', { name: fr('chat.takeBack'), exact: true }).waitFor();
  await openRow(afterReshare).click();
  await afterReshare.getByText('All three checks passed.').waitFor();
  assert.equal(await afterReshare.locator('#conversation textarea').inputValue(), '');
  await waitKeptCount(afterReshare, 1);
  await afterReshare.reload();
  await afterReshare.getByText(fr('empty.textOf').replace('{name}', name), { exact: true }).waitFor();
  await afterReshare.getByRole('button', { name: fr('empty.dismissText'), exact: true }).click();
  await waitKeptCount(afterReshare, 0);
});
