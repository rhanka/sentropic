// An open terminal and its conversation in a real browser: a place where the person reads is never taken
// from them, and one tap, or a text that leaves, leads back to the last line.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Page } from 'playwright';
import { messages } from '../../src/ui/i18n/messages.ts';
import type { MessageKey } from '../../src/ui/i18n/messages.ts';
import { liveBrowser, screenshots } from '../fixtures/live/chromium.ts';
import { workstation } from '../fixtures/live/peers.ts';
import { tape, weeklyReport } from '../fixtures/ui/tape.ts';

const name = 'Weekly report';
const fr = (key: MessageKey) => messages[key].fr;
const lines = (count: number) => Array.from({ length: count }, (_, at) => '\r\nline ' + (at + 1)).join('');
const wheel = async (page: Page, place: string, by: number) => {
  await page.locator(place).hover();
  await page.mouse.wheel(0, by);
};

test('should keep the place of who reads above, and lead back to the last line', async (t) => {
  const { live, page, confirmPasskey } = await liveBrowser(t);
  const before = tape('before');
  before.user('List the files of the report.');
  before.words('One file for each day of the year.\n'.repeat(60));
  before.done();
  const desk = await workstation(t, live, ['shell-1'], 'state.active', { workspaceId: 'ws-live', name }, [...before.events, ...weeklyReport()]);
  await page.getByRole('button', { name, exact: true }).click();
  const line = (text: string) => page.locator('#terminal-output .xterm-rows > div').getByText(text, { exact: true });
  const end = page.locator('.remote-screen-end');
  await desk.next('term.open');
  desk.output(lines(200));
  await line('line 200').waitFor();
  assert.equal(await end.isVisible(), false, 'the last line is on screen');

  await wheel(page, '#terminal-output', -2_000);
  await end.waitFor();
  assert.equal(await end.innerText(), fr('terminal.toEnd'));
  assert.equal(await line('line 200').count(), 0);
  const read = await page.locator('#terminal-output .xterm-rows').innerText();
  desk.output('\r\nlast words');
  await end.getByText(fr('terminal.newOutput')).waitFor();
  assert.equal(await page.locator('#terminal-output .xterm-rows').innerText(), read, 'what the person reads stays');
  // On a phone the terminal has the page for itself.
  await page.setViewportSize({ width: 412, height: 900 });
  await page.getByRole('button', { name: fr('pane.terminal'), exact: true }).click();
  await screenshots(page, 'terminal-above');
  await end.click();
  await line('last words').waitFor();
  assert.equal(await end.isVisible(), false);

  // A text that leaves leads back to the end, in the terminal and in the conversation.
  await wheel(page, '#terminal-output', -2_000);
  await wheel(page, '#conversation [role=log]', -4_000);
  const answer = page.locator('#conversation').getByText('All three checks passed.');
  await end.waitFor();
  await page.locator('.st-chatThread__newMessages').waitFor();
  const composer = page.locator('st-chat-composer');
  await composer.locator('textarea').fill('Now the month');
  const popup = page.waitForEvent('popup', { timeout: 5_000 });
  await composer.getByRole('button').click();
  await confirmPasskey(await popup);
  await line('last words').waitFor();
  await end.waitFor({ state: 'hidden' });
  await page.locator('.st-chatThread__newMessages').waitFor({ state: 'detached' });
  assert.equal(await answer.isVisible(), true);
  await composer.locator('p').getByText(fr('chat.applied')).waitFor();
  assert.equal(await composer.locator('textarea').inputValue(), '');
  await page.keyboard.type('And the year');
  assert.equal(await composer.locator('textarea').inputValue(), 'And the year', 'the next text can be written');
  await screenshots(page, 'terminal-sent');
});
