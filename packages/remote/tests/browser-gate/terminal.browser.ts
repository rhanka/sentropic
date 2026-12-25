// An open terminal and its conversation in a real browser: a place where the person reads is never taken
// from them, one tap, or a text that leaves, leads back to the last line, and what goes wrong is said
// with its way out.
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
  await desk.opening();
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

test('should leave a way out of a repair that goes nowhere: one tap, and the terminal is there with its screen of now', async (t) => {
  const { live, page, confirmPasskey } = await liveBrowser(t);
  const desk = await workstation(t, live, ['shell-1'], 'state.active', { workspaceId: 'ws-live', name }, weeklyReport());
  const bar = page.locator('[slot=header-actions]');
  const offer = (key: MessageKey) => bar.getByRole('button', { name: fr(key), exact: true });
  const screen = page.locator('#terminal-output');
  const granted = () => bar.getByText(fr('control.granted')).waitFor({ timeout: 5_000 });
  await page.getByRole('button', { name, exact: true }).click();
  await desk.opening();
  desk.output(lines(20));
  await screen.getByText('line 20', { exact: true }).waitFor();
  const popup = page.waitForEvent('popup', { timeout: 5_000 });
  await offer('control.take').click();
  await confirmPasskey(await popup);
  await granted();
  // Some of its output is lost, its program never stops writing, and the workstation says nothing of it.
  desk.repair(400, 'recent');
  await screen.click();
  await page.keyboard.type('l');
  await page.locator('#terminal-panel').getByText(fr('terminal.inputMissed')).waitFor({ timeout: 2_000 });
  const since = Date.now();
  const scroll = setInterval(() => desk.output('\r\nit scrolls'), 500);
  t.after(() => clearInterval(scroll));
  await bar.getByText(fr('terminal.behindKeys')).waitFor({ timeout: 12_000 });
  assert.ok(Date.now() - since > 9_000, 'a repair has its time first');
  await screenshots(page, 'terminal-behind');
  clearInterval(scroll);
  await offer('terminal.retry').click();
  await desk.opening();
  desk.lose(400, '\x1b[2J\x1b[Hthe screen of now ');
  await screen.getByText('the screen of now').waitFor({ timeout: 2_000 });
  assert.deepEqual([await offer('terminal.retry').isVisible(), desk.typed()], [false, '']);
  // The passkey is still good: one more tap gives control.
  await offer('control.take').click();
  await granted();
  await screen.click();
  await page.keyboard.type('ls');
  await desk.next('term.in', ({ dataB64 }) => dataB64 === 'cw==');
  assert.equal(desk.typed(), 'ls', 'the keys go to the program again');
});

test('should say why a session does not open, who took control and what a cut does, each with its way out', async (t) => {
  const { live, page, confirmPasskey } = await liveBrowser(t);
  const desk = await workstation(t, live, ['shell-1'], 'state.active', { workspaceId: 'ws-live', name });
  const bar = page.locator('[slot=header-actions]');
  const says = (key: MessageKey) => bar.getByText(fr(key)).waitFor({ timeout: 5_000 });
  const offer = (key: MessageKey) => bar.getByRole('button', { name: fr(key), exact: true });
  const screen = page.locator('#terminal-output');
  desk.refuse('capacity');
  await page.getByRole('button', { name, exact: true }).click();
  await says('refused.capacity');
  assert.equal(await screen.isVisible(), false, 'nothing dark when nothing opened');
  await screenshots(page, 'terminal-refused');
  desk.refuse();
  await offer('terminal.retry').click();
  await says('control.released');
  assert.equal(await screen.isVisible(), false, 'nor before something is written');
  desk.output('report ready');
  await screen.getByText('report ready').waitFor();

  const popup = page.waitForEvent('popup', { timeout: 5_000 });
  await offer('control.take').click();
  await confirmPasskey(await popup);
  await says('control.granted');
  desk.takeBack();
  await says('control.taken-back');
  assert.equal(await offer('control.takeAgain').isEnabled(), true);
  await screenshots(page, 'terminal-taken-back');

  desk.drop();
  await bar.getByText(fr('terminal.cut')).waitFor({ timeout: 1_000 });
  await bar.getByText('depuis 2 s').waitFor({ timeout: 5_000 });
  assert.equal(await screen.getByText('report ready').isVisible(), true, 'a cut takes nothing off the screen');
  await screenshots(page, 'terminal-cut');
});
