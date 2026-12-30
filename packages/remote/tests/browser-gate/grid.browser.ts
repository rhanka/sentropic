// The workstation still sends its grid while Remote shows only the conversation.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { windowRecords } from '../../src/broker/flow.ts';
import type { ChatEvent } from '../../src/ui/chat/reader.ts';
import { messages } from '../../src/ui/i18n/messages.ts';
import type { MessageKey } from '../../src/ui/i18n/messages.ts';
import type { Grid } from '../../src/ui/terminal/size.ts';
import { PHONE, liveBrowser } from '../fixtures/live/chromium.ts';
import { workstation } from '../fixtures/live/peers.ts';
import { tape } from '../fixtures/ui/tape.ts';

const fr = (key: MessageKey) => messages[key].fr;
const GRID: Grid = { cols: 150, rows: 45 };
const mark = (at: number) => 'end-' + String(at).padStart(4, '0');
const line = (at: number) => `${String(at).padStart(4, '0')} The total of the day, from its first hour to its last one `.padEnd(138, '. ') + mark(at);
const lines = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, at) => line(from + at));
/** Every row of a screen of this size, from its first column to its last one. On another size they run into each other. */
const whole = ({ cols, rows }: Grid) => Array.from({ length: rows }, (_, at) => `Row ${at + 1} of ${cols} columns `.padEnd(cols - 4, '. ') + String(at + 1).padStart(4, '0'));
/** What a program writes to draw them again after a change of size: each one at its place. */
const redraw = (size: Grid) => '\x1b[2J' + whole(size).map((text, at) => `\x1b[${at + 1};1H${text}`).join('');

/** A phone whose browser keeps a part of the screen for its own bar. */
const SHORT = { ...PHONE, viewport: { width: 412, height: 740 } };
/** Nine records of the past, then the screen of now. */
const PAST = [...Array.from({ length: 9 }, (_, at) => lines(at * 40 + 1, at * 40 + 40).join('\r\n') + '\r\n'), redraw(GRID)];

/** Deliver the grid in stages so a request can arrive during replay. */
async function terminal(t: TestContext, conversation: readonly ChatEvent[]) {
  const { live, page } = await liveBrowser(t, {}, 'fr-CA', 'light', SHORT);
  const desk = await workstation(t, live, ['shell-1', 'shell-2'], 'state.active', undefined, conversation, () => GRID);
  /** Another session, by its name in the list. */
  async function open(sid: string) {
    await page.locator('button[data-session-id]:not([aria-disabled])').and(page.getByRole('button', { name: new RegExp('^Work in ' + sid + ' · ') })).click();
    await desk.opening();
  }
  await open('shell-1');
  /** The page has read this record, and gives its place back. It draws it at its next image. */
  const taken = ({ ch, count }: ReturnType<typeof desk.output>) =>
    desk.next('credit', (credit) => credit.ch === ch && Number(credit.sendLimitSeq) >= count + windowRecords);
  return { page, desk, open, replay: (through: number) => taken(desk.replay(through)) };
}

test('should block a draft on a new request and allow a stop and fresh message during grid replay', async (t) => {
  const day = tape('day');
  day.user('Check the menu focus.');
  day.words('The menu now restores focus to its trigger.');
  day.done();
  const { page, desk, open, replay } = await terminal(t, day.events);
  desk.keep('shell-2', PAST);
  // The conversation can be there already: beside it a phone does not offer to close the terminal.
  await page.getByRole('button', { name: fr('pane.navigation'), exact: true }).tap();
  await open('shell-2');
  await replay(5);
  const conversation = page.locator('#conversation');
  const button = (name: MessageKey) => conversation.getByRole('button', { name: fr(name), exact: true });
  const field = conversation.getByRole('textbox');
  let got = '';
  /** The program gets this, and nothing else came before it. */
  const gets = async (words: string) => {
    got += words;
    while (desk.typed().length < got.length) await desk.next('term.in');
    assert.equal(desk.typed(), got);
  };
  await conversation.getByText('restores focus').waitFor({ timeout: 5_000 });

  await field.fill('Yes');
  desk.says.control = 'later';
  await button('chat.send').tap();
  await desk.next('term.ctl', ({ action }) => action === 'acquire');
  // The question comes while the workstation is deciding on control.
  const save = tape('save');
  save.user('Save the menu focus test.');
  save.emit('status', {
    state: 'approval_required', displayId: 'save', toolName: 'Write', toolCallId: 'save', detail: 'Create the menu focus test?',
    target: 'tests/menu-focus.spec.ts', scope: 'tests/', argsDigest: 'example', expiresAt: Date.now() + 86_400_000,
  });
  desk.goOn(save.events);
  await conversation.getByText('Create the menu focus test?').waitFor({ timeout: 5_000 });
  desk.grant();
  await conversation.getByPlaceholder(fr('chat.approval'), { exact: true }).waitFor({ timeout: 5_000 });
  assert.equal(await field.inputValue(), 'Yes', 'the pending question keeps the draft in the field');
  await page.screenshot({ path: '/shots/phone-chat-opening-question.png' });
  await gets('');
  // On a slow machine too: a past that stays silent for long would end by itself.
  await replay(6);
  await button('chat.stop').tap();
  await gets(' \x1b\x7f');
  await replay(7);

  const told = save.events.length;
  save.emit('status', { state: 'approval_resolved', displayId: 'save', outcome: 'cancelled' });
  save.done('cancelled');
  desk.goOn(save.events.slice(told));
  await field.fill('Now the month');
  await button('chat.send').tap({ timeout: 5_000 });
  await gets('Now the month\r');
  assert.equal(desk.all('term.ctl').filter(frame => frame.action === 'acquire').length, 1);
  await field.fill('Local draft');
  await replay(PAST.length);
  assert.equal(await field.inputValue(), 'Local draft');
  assert.ok(await field.evaluate(node => node === document.activeElement));
  assert.equal(await page.locator('#terminal-panel, .xterm').count(), 0);
  assert.doesNotMatch(await page.locator('body').innerText(), /end-0001|Row 1 of 150 columns/);
});
