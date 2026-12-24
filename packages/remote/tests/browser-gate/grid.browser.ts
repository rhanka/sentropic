// The terminal of a workstation on another screen: the page draws the same rows as the program wrote them,
// whatever its own size, and a finger or a wheel brings any part of them into sight.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { BrowserContextOptions, Page } from 'playwright';
import { windowRecords } from '../../src/broker/flow.ts';
import type { ChatEvent } from '../../src/ui/chat/reader.ts';
import { messages } from '../../src/ui/i18n/messages.ts';
import { PHONE, liveBrowser, swipe } from '../fixtures/live/chromium.ts';
import { workstation } from '../fixtures/live/peers.ts';
import { tape } from '../fixtures/ui/tape.ts';

const name = 'Weekly report';
const GRID = { cols: 150, rows: 45 };
const mark = (at: number) => 'end-' + String(at).padStart(4, '0');
const line = (at: number) => `${String(at).padStart(4, '0')} The total of the day, from its first hour to its last one `.padEnd(138, '. ') + mark(at);
const lines = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, at) => line(from + at));

/** The open terminal of a session: what a program draws there, and what the page shows of it. */
async function terminal(t: TestContext, screen?: BrowserContextOptions, conversation?: readonly ChatEvent[]) {
  const { live, page, confirmPasskey } = await liveBrowser(t, {}, 'fr-CA', 'light', screen);
  const desk = await workstation(t, live, ['shell-1'], 'state.active', { workspaceId: 'ws-live', name }, conversation, GRID);
  await page.getByRole('button', { name, exact: true }).click();
  await desk.next('term.open');
  const frame = page.locator('#terminal-output');
  const rows = () => frame.locator('.xterm-rows > div').evaluateAll((all) => all.map((row) => (row.textContent ?? '').trimEnd()));
  /** The next drawing of the page. */
  const drawn = () => page.evaluate(() => new Promise((done) => { requestAnimationFrame(() => requestAnimationFrame(done)); }));
  let written = 0;
  /** The program writes this, and the page has drawn it: it gives the place of each record back once it is on screen. */
  async function write(text: string) {
    desk.output(text);
    written++;
    await desk.next('credit', ({ ch, sendLimitSeq }) => ch !== 1 && Number(sendLimitSeq) >= written + windowRecords);
    await drawn();
  }
  return {
    page, desk, frame, rows, drawn, write, confirmPasskey,
    /** Once the buttons have their last colour. */
    shot: (file: string) => page.screenshot({ path: `/shots/${file}.png`, animations: 'disabled' }),
    /** These lines, one under the other. */
    async tell(from: number, to: number) {
      for (let at = from; at <= to; at += 60) await write(lines(at, Math.min(at + 59, to)).map((text) => text + '\r\n').join(''));
    },
    /** The rows that the frame shows whole, and whether it shows each letter of `words`. */
    seen: (words = '') => frame.evaluate((node, text) => {
      const edge = node.getBoundingClientRect();
      const shown = [...node.querySelectorAll('.xterm-rows > div')].filter((row) => {
        const { top, bottom } = row.getBoundingClientRect();
        return top >= edge.top - 1 && bottom <= edge.bottom + 1;
      });
      const whole = shown.some((row) => {
        const at = row.textContent!.indexOf(text);
        const { left, width } = row.getBoundingClientRect();
        const letter = width / 150;
        return at >= 0 && left + at * letter >= edge.left - 1 && left + (at + text.length) * letter <= edge.right + 1;
      });
      return { rows: shown.map((row) => (row.textContent ?? '').trimEnd()), whole };
    }, words),
  };
}

/** A program that writes more lines than it has rows, then goes back over the last one. */
async function draw({ tell, write }: Awaited<ReturnType<typeof terminal>>) {
  await tell(1, 80);
  await write('Thinking for 3 s, on a line that is longer than the screen of a phone · esc to interrupt');
  await write('\r\x1b[2KDone in 4 s');
}
const screen = [...lines(37, 80), 'Done in 4 s'];

test('should draw the terminal as the workstation does on a phone, and move it with a finger, both ways', async (t) => {
  const opened = await terminal(t, PHONE);
  const { page, frame, rows, seen, shot } = opened;
  await draw(opened);
  assert.deepEqual(await rows(), screen, 'the rows of the workstation');
  assert.equal((await seen('Done in 4 s')).whole, true, 'its last line is in sight');
  await shot('phone-terminal');

  const { x, y, width, height } = (await frame.boundingBox())!;
  /** One finger pulls the terminal by this much, around its middle, until `words` are in sight. */
  const pull = async (by: { readonly x?: number; readonly y?: number }, words: string) => {
    for (let gesture = 0; gesture < 12 && !(await seen(words)).whole; gesture++) {
      await swipe(page, { x: x + width / 2 - (by.x ?? 0) / 2, y: y + height / 2 - (by.y ?? 0) / 2 }, by);
    }
    assert.equal((await seen(words)).whole, true, words);
  };
  await pull({ y: height - 80 }, line(1).slice(0, 24));
  await shot('phone-terminal-first');
  await pull({ x: 80 - width }, mark(1));
  await shot('phone-terminal-side');
  await pull({ y: 80 - height }, mark(80));
  await pull({ x: width - 80 }, 'Done in 4 s');
});

test('should keep the lines that a finger went to while others come under them', async (t) => {
  const { page, frame, drawn, seen, tell, shot } = await terminal(t, PHONE);
  const { x, y, width, height } = (await frame.boundingBox())!;
  const end = page.locator('.remote-screen-end');
  const reading = async () => (await seen()).rows.slice(0, 5);
  await tell(1, 120);
  // Less than the grid, then more than the page keeps, which is 2,000 lines above it: the oldest ones leave.
  for (const [from, to] of [[121, 140], [141, 2_100], [2_101, 2_130]]) {
    await swipe(page, { x: x + width / 2, y: y + height / 3 }, { y: 100 });
    await end.waitFor();
    const read = await reading();
    await tell(from, to);
    assert.deepEqual(await reading(), read, `while the lines ${from} to ${to} come`);
    await shot('phone-terminal-above');
    await end.tap();
    await drawn();
    assert.equal((await seen(line(to).slice(0, 24))).whole, true, 'the way back leads to the last line');
    assert.equal(await end.isVisible(), false);
  }
});

test('should be at its last line when a person comes from the conversation, where a session opens on a phone', async (t) => {
  const turn = tape('totals');
  turn.user('Add up the totals of the week.');
  turn.words('The seven days add up to 1,284 sales.');
  turn.done();
  const { page, frame, drawn, seen, tell } = await terminal(t, PHONE, turn.events);
  await page.locator('#conversation').getByText('1,284 sales').waitFor();
  assert.equal(await frame.isVisible(), false, 'the program writes while nobody sees it');
  await tell(1, 120);
  await page.getByRole('button', { name: messages['pane.terminal'].fr, exact: true }).tap();
  await drawn();
  assert.equal((await seen(line(120).slice(0, 24))).whole, true);
  const { x, y, width, height } = (await frame.boundingBox())!;
  await swipe(page, { x: x + width / 2, y: y + height / 3 }, { y: height / 2 });
  assert.ok((await seen()).rows[0] < line(95), 'a finger goes up from there');
});

test('should draw the terminal as the workstation does on a wide screen, and move it with a wheel', async (t) => {
  const opened = await terminal(t);
  const { page, frame, rows, seen, shot } = opened;
  await draw(opened);
  assert.deepEqual(await rows(), screen);
  assert.equal((await seen('Done in 4 s')).whole, true);
  await shot('wide-terminal');
  await frame.hover();
  const turn = async (across: number, down: number, words: string) => {
    for (let notch = 0; notch < 40 && !(await seen(words)).whole; notch++) { await page.mouse.wheel(across, down); await page.waitForTimeout(50); }
    assert.equal((await seen(words)).whole, true, words);
  };
  await turn(0, -120, line(1).slice(0, 24));
  await turn(120, 0, mark(1));
  await turn(0, 120, mark(80));
  await turn(-120, 0, 'Done in 4 s');
});

test('should show the place where the program writes, and find again the lines of who comes back', async (t) => {
  const { page, frame, drawn, seen, write, tell } = await terminal(t, PHONE);
  const shows = async (words: string, message: string) => assert.equal((await seen(words)).whole, true, message);
  await write('Ready\r\n> ');
  await shows('Ready', 'a program that begins at the top of its screen');
  await tell(1, 60);
  await write('\x1b[2J\x1b[HOnly this');
  await page.waitForTimeout(300);
  await shows('Only this', 'one that has erased all of it');
  await write('\x1b[?1049h\x1b[45;1HAt the foot');
  await shows('At the foot', 'one that takes the whole screen');
  await write('\x1b[?1049l');
  await page.waitForTimeout(300);
  await shows('Only this', 'one that gives it back');

  await tell(1, 120);
  const { x, y, width, height } = (await frame.boundingBox())!;
  await swipe(page, { x: x + width / 2, y: y + height / 3 }, { y: height / 2 });
  await swipe(page, { x: x + width / 2, y: y + height / 3 }, { x: -100 });
  const place = async () => ({ ...(await frame.evaluate(({ scrollTop, scrollLeft }) => ({ scrollTop, scrollLeft }))), rows: (await seen()).rows });
  const before = await place();
  assert.ok(before.scrollLeft > 50 && before.rows[0] < line(90), 'the finger went up, and to the side');
  await page.getByRole('button', { name: messages['pane.conversation'].fr, exact: true }).tap();
  await frame.waitFor({ state: 'hidden' });
  await tell(121, 130);
  await page.getByRole('button', { name: messages['pane.terminal'].fr, exact: true }).tap();
  await frame.waitFor();
  await drawn();
  assert.deepEqual(await place(), before);
});

test('should follow the keyboard: a page up, a page down, and the column where the next letter goes', async (t) => {
  const { page, frame, drawn, seen, tell, write, confirmPasskey, shot } = await terminal(t);
  await tell(1, 120);
  await write('> ' + 'word '.repeat(26));
  const popup = page.waitForEvent('popup', { timeout: 5_000 });
  await page.getByRole('button', { name: messages['control.take'].fr, exact: true }).click();
  await confirmPasskey(await popup);
  await frame.click();
  const first = async () => (await seen()).rows[0].slice(0, 4);
  const [before, count] = [await first(), (await seen()).rows.length];
  await page.keyboard.press('Shift+PageUp');
  await drawn();
  assert.ok(Math.abs(Number(before) - Number(await first()) - count) <= 2, 'one frame, not one screen of the workstation');
  await page.keyboard.press('Shift+PageDown');
  await drawn();
  assert.equal(await first(), before);
  assert.equal((await seen('> word word')).whole, true);
  await page.keyboard.type('x');
  await drawn();
  await shot('wide-terminal-typed');
  assert.equal((await seen('word word word word')).whole, false);
  assert.ok(await frame.evaluate((node) => node.scrollLeft > 100), 'the end of the line is in sight');
});
