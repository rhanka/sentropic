// The terminal of a workstation on another screen: the page draws the same rows as the program wrote them,
// whatever its own size, and a finger or a wheel brings any part of them into sight.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { BrowserContextOptions, Locator, Page } from 'playwright';
import { windowRecords } from '../../src/broker/flow.ts';
import type { ChatEvent } from '../../src/ui/chat/reader.ts';
import { messages } from '../../src/ui/i18n/messages.ts';
import type { MessageKey } from '../../src/ui/i18n/messages.ts';
import type { Grid } from '../../src/ui/terminal/size.ts';
import { SILENT_MS } from '../../src/ui/terminal/opening.ts';
import { PHONE, liveBrowser, swipe } from '../fixtures/live/chromium.ts';
import { workstation } from '../fixtures/live/peers.ts';
import { menuReview, tape } from '../fixtures/ui/tape.ts';

const fr = (key: MessageKey) => messages[key].fr;
const GRID: Grid = { cols: 150, rows: 45 };
const mark = (at: number) => 'end-' + String(at).padStart(4, '0');
const line = (at: number) => `${String(at).padStart(4, '0')} The total of the day, from its first hour to its last one `.padEnd(138, '. ') + mark(at);
const lines = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, at) => line(from + at));
/** Every row of a screen of this size, from its first column to its last one. On another size they run into each other. */
const whole = ({ cols, rows }: Grid) => Array.from({ length: rows }, (_, at) => `Row ${at + 1} of ${cols} columns `.padEnd(cols - 4, '. ') + String(at + 1).padStart(4, '0'));
/** What a program writes to draw them again after a change of size: each one at its place. */
const redraw = (size: Grid) => '\x1b[2J' + whole(size).map((text, at) => `\x1b[${at + 1};1H${text}`).join('');

/** Whether the window shows the whole of it, without a scroll. */
async function inWindow(part: Locator) {
  const [box, window] = [await part.boundingBox(), part.page().viewportSize()!];
  return box !== null && box.x >= 0 && box.y >= 0 && box.x + box.width <= window.width && box.y + box.height <= window.height;
}
/** A phone whose browser keeps a part of the screen for its own bar. */
const SHORT = { ...PHONE, viewport: { width: 412, height: 740 } };
/** Nine records of the past, then the screen of now. */
const PAST = [...Array.from({ length: 9 }, (_, at) => lines(at * 40 + 1, at * 40 + 40).join('\r\n') + '\r\n'), redraw(GRID)];

/** The open terminal of a session: what a program draws there, and what the page shows of it. `size`: the one of a session when it opens. */
async function terminal(t: TestContext, screen?: BrowserContextOptions, conversation?: readonly ChatEvent[], size = (_sid: string) => GRID) {
  const { live, page, context, dropConnections } = await liveBrowser(t, {}, 'fr-CA', 'light', screen);
  const desk = await workstation(t, live, ['shell-1', 'shell-2'], 'state.active', undefined, conversation, size);
  let sid = '';
  /** Another session, by its name in the list. */
  async function open(next: string) {
    sid = next;
    await page.locator('button[data-session-id]:not([aria-disabled])').and(page.getByRole('button', { name: 'Work in ' + sid, exact: true })).click();
    await desk.opening();
  }
  await open('shell-1');
  const frame = page.locator('#terminal-output');
  const rows = () => frame.locator('.xterm-rows > div').evaluateAll((all) => all.map((row) => (row.textContent ?? '').trimEnd()));
  /** The next drawing of the page. */
  const drawn = () => page.evaluate(() => new Promise((done) => { requestAnimationFrame(() => requestAnimationFrame(done)); }));
  const bar = page.locator('[slot=header-actions]');
  /** The page has read this record, and gives its place back. It draws it at its next image. */
  const taken = ({ ch, count }: ReturnType<typeof desk.output>) =>
    desk.next('credit', (credit) => credit.ch === ch && Number(credit.sendLimitSeq) >= count + windowRecords);
  async function shown(record: ReturnType<typeof desk.output>) {
    await taken(record);
    await drawn();
  }
  const write = (text: string) => shown(desk.output(text));
  return {
    page, desk, open, frame, rows, drawn, write,
    /** What the page has read, and not drawn yet. */
    read: (text: string) => taken(desk.output(text)),
    /** The letters that take more or less than their own cell: all those after them on the row are out of place too. */
    astray: () => frame.evaluate((node, cols) => {
      const found = new Set<string>();
      for (const row of node.querySelectorAll('.xterm-rows > div')) {
        const cell = row.getBoundingClientRect().width / cols;
        const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
        for (let part = walker.nextNode() as Text | null; part; part = walker.nextNode() as Text | null) {
          for (let at = 0; at < part.length; at++) {
            const range = document.createRange();
            range.setStart(part, at);
            range.setEnd(part, at + 1);
            if (Math.abs(range.getBoundingClientRect().width / cell - 1) > 0.2) found.add(part.data[at]);
          }
        }
      }
      return [...found].join('');
    }, size(sid).cols),
    /** The way back to the last line. */
    end: page.locator('.remote-screen-end'),
    /** The workstation has lost a part of what the program wrote: the terminal starts over with this. */
    startOver: (text: string) => shown(desk.lose(40, text)),
    /** The workstation sends again what the program wrote before the page came, up to this record. */
    replay: (through: number, ends?: boolean) => shown(desk.replay(through, ends)),
    /** The phone is without a network for a moment. The page asks for its terminal again by itself. */
    async cut() {
      await context.setOffline(true);
      dropConnections();
      await bar.getByText(fr('terminal.resuming')).waitFor({ timeout: 5_000 });
      await context.setOffline(false);
      await desk.opening();
    },
    /** `typing`: the terminal takes keys at once. */
    async takeControl(typing = true) {
      await page.getByRole('button', { name: fr('control.take'), exact: true }).click();
      await page.getByRole('button', { name: fr('control.release'), exact: true }).waitFor({ timeout: 5_000 });
      if (typing) await bar.getByText(fr('control.granted')).waitFor({ timeout: 5_000 });
    },
    /** One finger pulls the terminal by this much, from the first third of its frame. */
    async pull(by: { readonly x?: number; readonly y?: number }) {
      const { x, y, width, height } = (await frame.boundingBox())!;
      await swipe(page, { x: x + width / 2, y: y + height / 3 }, by);
    },
    /** Once the buttons have their last colour. */
    shot: (file: string) => page.screenshot({ path: `/shots/${file}.png`, animations: 'disabled' }),
    /** These lines, one under the other. */
    async tell(from: number, to: number) {
      for (let at = from; at <= to; at += 60) await write(lines(at, Math.min(at + 59, to)).map((text) => text + '\r\n').join(''));
    },
    /** The rows that the frame shows whole on the screen, and whether it shows each letter of `words`. */
    seen: (words = '') => frame.evaluate((node, { text, cols }) => {
      const [{ top, bottom, left, right }, panel] = [node, node.closest('#terminal-panel')!].map((box) => box.getBoundingClientRect());
      const edge = { top: Math.max(top, panel.top), bottom: Math.min(bottom, panel.bottom, innerHeight), left, right };
      const shown = [...node.querySelectorAll('.xterm-rows > div')].filter((row) => {
        const { top, bottom } = row.getBoundingClientRect();
        return top >= edge.top - 1 && bottom <= edge.bottom + 1;
      });
      const whole = shown.some((row) => {
        const at = row.textContent!.indexOf(text);
        const { left, width } = row.getBoundingClientRect();
        const letter = width / cols;
        return at >= 0 && left + at * letter >= edge.left - 1 && left + (at + text.length) * letter <= edge.right + 1;
      });
      return { rows: shown.map((row) => (row.textContent ?? '').trimEnd()), whole };
    }, { text: words, cols: size(sid).cols }),
  };
}

test('should let nothing in from the lines of the past, by any way of the terminal, until the output of now is there', async (t) => {
  const { page, desk, open, frame, takeControl, replay, shot } = await terminal(t, SHORT);
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  const past = [...PAST.slice(0, -1), ...PAST];
  desk.keep('shell-2', past);
  await page.getByRole('button', { name: fr('terminal.close'), exact: true }).tap();
  await open('shell-2');
  await replay(5);
  await takeControl(false);
  await page.getByRole('button', { name: fr('terminal.pastShow'), exact: true }).tap({ timeout: 5_000 });
  await frame.waitFor();
  const panel = page.locator('#terminal-panel');
  const button = (name: string) => panel.getByRole('button', { name, exact: true });
  const field = panel.getByRole('textbox', { name: fr('terminal.sendLine'), exact: true });
  const confirm = button(fr('terminal.pasteSend'));
  /** The output of now is there. */
  let now = false;
  /** A finger goes there, also when the button is closed. */
  const press = async (place: Locator) => {
    await place.scrollIntoViewIfNeeded();
    const { x, y, width, height } = (await place.boundingBox())!;
    await page.touchscreen.tap(x + width / 2, y + height / 2);
  };
  /** Each way in, with what the program gets from it. */
  const ways: Record<string, readonly [string, () => Promise<void>]> = {
    'a key of the bar': ['1', () => press(button('1'))],
    'the return of the bar': ['\r', () => press(button(fr('key.enter')))],
    'the keyboard of the terminal': ['k', async () => { await frame.tap(); await page.keyboard.press('k'); }],
    // An input event alone, without a key: what a dictation or a suggestion of the phone does.
    'a dictation': ['three words said', async () => { await frame.tap(); await page.keyboard.insertText('three words said'); }],
    'a paste': ['from elsewhere', async () => {
      await page.evaluate(() => navigator.clipboard.writeText('from elsewhere'));
      await frame.tap();
      // A terminal takes Control+V for a key of its program.
      await page.keyboard.press('Shift+Insert');
      if (now) await confirm.tap();
    }],
    'the button of the field': ['a text\r', async () => { await field.fill('a text'); await press(button(fr('terminal.send'))); }],
    'the return of the field': ['a line\r', async () => { await button(fr('terminal.send')).waitFor(); await field.fill('a line'); await field.press('Enter'); }],
  };
  let at = 5;
  for (const [name, [, use]] of Object.entries(ways)) {
    await use();
    // What had left would be at the workstation before the page asks for what comes after this record.
    await replay(++at);
    assert.deepEqual([desk.typed(), await confirm.isVisible()], ['', false], name);
  }
  await shot('phone-terminal-old');
  assert.equal(at < past.length, true, 'the past goes on');

  await replay(past.length);
  await page.locator('[slot=header-actions]').getByText(fr('control.granted')).waitFor({ timeout: 1_000 });
  now = true;
  for (const [name, [text, use]] of Object.entries(ways)) {
    await use();
    let typed = '';
    while (typed.length < text.length) typed += Buffer.from(String((await desk.next('term.in')).dataB64), 'base64').toString();
    assert.equal(typed, text, `${name} is a way in once the output of now is there`);
  }
});

test('should take a stop and a message of the conversation while its terminal brings the past again, and no message over a question of Claude', async (t) => {
  const day = tape('day');
  day.user('Check the menu focus.');
  day.words('The menu now restores focus to its trigger.');
  day.done();
  const { page, desk, open, replay, shot } = await terminal(t, SHORT, day.events);
  desk.keep('shell-2', PAST);
  // The conversation can be there already: beside it a phone does not offer to close the terminal.
  await page.getByRole('button', { name: fr('pane.navigation'), exact: true }).tap();
  await open('shell-2');
  await replay(5);
  const conversation = page.locator('#conversation');
  const button = (name: MessageKey) => conversation.getByRole('button', { name: fr(name), exact: true });
  const field = conversation.getByRole('textbox', { name: fr('chat.messageTo').replace('{agent}', 'Claude'), exact: true });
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
  const release = page.getByRole('button', { name: fr('control.release'), exact: true, includeHidden: true });
  await release.and(page.locator(':not([hidden])')).waitFor({ state: 'attached', timeout: 5_000 });
  await conversation.getByText(fr('chat.approval'), { exact: true }).waitFor({ timeout: 5_000 });
  assert.equal(await field.inputValue(), 'Yes', 'the pending question keeps the draft in the field');
  await shot('phone-chat-opening-question');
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
  assert.equal(await page.locator('[slot=header-actions]').getByText(fr('terminal.opening')).isVisible(), true, 'the past is still on its way');
});

test('should take no key and no text while the terminal shows nothing yet, even with control', async (t) => {
  const { page, desk, open, frame, takeControl, replay, shot } = await terminal(t, PHONE);
  desk.keep('shell-2', PAST);
  await page.getByRole('button', { name: fr('terminal.close'), exact: true }).tap();
  await open('shell-2');
  await replay(5);
  await takeControl(false);
  const panel = page.locator('#terminal-panel');
  const named = (name: string) => panel.getByRole('button', { name, exact: true });
  const doors = [named('1'), named(fr('key.enter')), named(fr('terminal.send'))];
  const doorsOpen = () => Promise.all(doors.map((door) => door.isEnabled()));
  const field = panel.getByRole('textbox', { name: fr('terminal.sendLine'), exact: true });
  await field.fill('Yes');
  await field.press('Enter');
  const why = panel.getByText(fr('chat.late'));
  await why.waitFor({ timeout: 1_000 });
  for (const door of doors) {
    const { x, y, width, height } = (await door.boundingBox())!;
    await page.touchscreen.tap(x + width / 2, y + height / 2);
  }
  await shot('phone-terminal-closed');
  assert.deepEqual([await frame.isVisible(), desk.count('term.in'), await doorsOpen()], [false, 0, [false, false, false]]);
  assert.equal(await page.locator('[slot=header-actions]').getByText(fr('terminal.opening')).isVisible(), true);
  await replay(10);
  await frame.waitFor();
  assert.deepEqual([await doorsOpen(), await why.count()], [[true, true, true], 0]);
  await doors[0].tap();
  const { dataB64 } = await desk.next('term.in');
  assert.equal(Buffer.from(String(dataB64), 'base64').toString(), '1', 'the first key that leaves is the one of a person who sees the screen of now');
});

test('should show what came of a terminal whose last record never ends, and say that its end can be missing', async (t) => {
  const { page, desk, open, frame, takeControl, replay, seen, shot } = await terminal(t, SHORT);
  desk.keep('shell-2', PAST);
  await page.getByRole('button', { name: fr('terminal.close'), exact: true }).tap();
  await page.clock.install();
  await open('shell-2');
  await replay(8);
  await replay(10, false);
  assert.equal(await frame.isVisible(), false);
  await page.clock.fastForward(SILENT_MS);
  await frame.waitFor({ timeout: 2_000 });
  const said = page.locator('#terminal-panel').getByText(fr('terminal.outputPartial'), { exact: true });
  assert.equal(await inWindow(said), true);
  assert.equal((await seen(whole(GRID).at(-1)!.slice(0, 20))).whole, true, 'its last line');
  await shot('phone-terminal-partial');
  await takeControl();
  await page.locator('#terminal-panel').getByRole('button', { name: '1', exact: true }).tap();
  const { dataB64 } = await desk.next('term.in');
  assert.equal(Buffer.from(String(dataB64), 'base64').toString(), '1', 'the terminal can be used');
});

test('should give the keyboard to the terminal at the end of its opening when control came before', async (t) => {
  const { page, desk, open, frame, takeControl, replay } = await terminal(t, undefined, menuReview());
  desk.keep('shell-2', PAST);
  await page.getByRole('button', { name: fr('terminal.close'), exact: true }).click();
  await open('shell-2');
  await replay(5);
  await page.locator('#conversation').getByText('All three checks passed.').waitFor({ timeout: 5_000 });
  await takeControl(false);
  await page.keyboard.type('y');
  await replay(10);
  await frame.waitFor();
  await page.keyboard.type('x');
  const { dataB64 } = await desk.next('term.in');
  assert.equal(Buffer.from(String(dataB64), 'base64').toString(), 'x', 'without a click, and nothing before');
});

test('should leave the keyboard to a person who went elsewhere while the terminal opened', async (t) => {
  const { page, desk, open, frame, takeControl, replay } = await terminal(t);
  desk.keep('shell-2', PAST);
  await page.getByRole('button', { name: fr('terminal.close'), exact: true }).click();
  await open('shell-2');
  await replay(5);
  await takeControl(false);
  // They choose a word of the page, to copy it.
  await page.locator('[slot=header-actions]').getByText(fr('terminal.opening')).dblclick();
  await replay(10);
  await frame.waitFor();
  await page.keyboard.press('Control+C');
  await frame.click();
  await page.keyboard.type('x');
  const { dataB64 } = await desk.next('term.in');
  assert.equal(Buffer.from(String(dataB64), 'base64').toString(), 'x', 'the copy of a word does not stop the program');
});
