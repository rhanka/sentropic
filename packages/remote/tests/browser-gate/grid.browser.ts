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
  const { end, drawn, seen, tell, shot, pull } = await terminal(t, PHONE);
  const reading = async () => (await seen()).rows.slice(0, 5);
  await tell(1, 120);
  // Less than the grid, then more than the page keeps, which is 2,000 lines above it: the oldest ones leave.
  for (const [from, to] of [[121, 140], [141, 2_100], [2_101, 2_130]]) {
    await pull({ y: 100 });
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
  await tell(2_131, 2_160);
  assert.equal((await seen(line(2_160).slice(0, 24))).whole, true, 'who is at the last line stays there, also when the oldest ones leave');
});

test('should be at its last line when a person comes from the conversation, where a session opens on a phone', async (t) => {
  const turn = tape('totals');
  turn.user('Add up the totals of the week.');
  turn.words('The menu now restores focus to its trigger.');
  turn.done();
  const { page, frame, drawn, seen, astray, tell, pull } = await terminal(t, PHONE, turn.events);
  await page.locator('#conversation').getByText('restores focus').waitFor();
  assert.equal(await frame.isVisible(), false, 'the program writes while nobody sees it');
  await tell(1, 120);
  await page.getByRole('button', { name: fr('pane.terminal'), exact: true }).tap();
  await drawn();
  assert.equal((await seen(line(120).slice(0, 24))).whole, true);
  assert.equal(await astray(), '', 'each letter has its own cell');
  await pull({ y: 200 });
  assert.ok((await seen()).rows[0] < line(95), 'a finger goes up from there');
});

for (const [above, instant] of [[0, ''], [120, ', for an instant']] as const) test(`should give each letter its own cell under ${above} lines, also when the conversation takes the place of the terminal before it draws them${instant}`, async (t) => {
  const turn = tape('totals');
  turn.user('Add up the totals of the week.');
  turn.words('The menu now restores focus to its trigger.');
  turn.done();
  const { page, desk, frame, rows, drawn, read, write, astray, shot } = await terminal(t, PHONE);
  const written = [...lines(1, above), "J'ai lu ce même dossier : « Il faut corriger la virgule »", '─'.repeat(40), '❯ Zoé, 12 % · $ 7 ?'];
  /** The last ones, when its screen has no room for all of them. */
  const last = ['Ready', ...written].slice(-GRID.rows);
  await write('Ready');
  // One image brings both: the conversation takes the place of the terminal, then the lines are drawn. A browser does it at times by itself.
  const image = await page.evaluateHandle(() => {
    const { requestAnimationFrame: next } = window;
    const waiting: FrameRequestCallback[] = [];
    window.requestAnimationFrame = (draw) => waiting.push(draw);
    return { next, waiting };
  });
  for (let at = 0; at < written.length; at += 60) await read(written.slice(at, at + 60).map((text) => '\r\n' + text).join(''));
  await image.evaluate(({ next, waiting }, back) => {
    window.requestAnimationFrame = next;
    const panel = document.querySelector<HTMLElement>('#terminal-panel')!;
    new MutationObserver((_changes, observer) => {
      observer.disconnect();
      for (const draw of waiting) draw(performance.now());
      // Back before the browser has said that it left: the library believes that it was in sight all along.
      if (back) [...document.querySelectorAll('button')].find(({ textContent }) => textContent === back)!.click();
      panel.dataset.drawn = 'true';
    }).observe(panel, { attributeFilter: ['hidden'] });
  }, instant && fr('pane.terminal'));
  desk.share(turn.events);
  await page.locator('#terminal-panel[data-drawn]').waitFor({ state: 'attached', timeout: 5_000 });
  assert.equal(await frame.isVisible(), instant !== '');
  for (const time of ['first', 'second']) {
    if (time === 'second' || !instant) await page.getByRole('button', { name: fr('pane.terminal'), exact: true }).tap();
    await drawn();
    await drawn();
    await shot('phone-terminal-letters');
    assert.deepEqual([(await rows()).slice(0, last.length), await astray()], [last, ''], `the ${time} time that the person sees it`);
    await page.getByRole('button', { name: fr('pane.conversation'), exact: true }).tap();
  }
});

test('should keep the line that a finger went to through a cut, also when the workstation comes back with another size', async (t) => {
  let size = GRID;
  const { end, rows, drawn, seen, tell, write, pull, cut, shot } = await terminal(t, PHONE, undefined, () => size);
  const first = async () => (await seen()).rows[0].slice(0, 4);
  await tell(1, 120);
  await pull({ y: 200 });
  await end.waitFor();
  const read = await first();
  // Its lines are too long for the new size: each one takes two rows there.
  size = { cols: 120, rows: 30 };
  await cut();
  await write(redraw(size));
  assert.equal(await first(), read, 'the line at the top of the frame');
  await shot('phone-terminal-cut');
  await end.tap();
  await drawn();
  assert.deepEqual(await rows(), whole(size), 'the screen of the program');
  assert.equal((await seen('0030')).whole, true, 'the way back leads to its last row, where the next letter goes');
});

test('should start over at the size of the workstation, at the last line, when a part of what its program wrote is lost', async (t) => {
  let size = GRID;
  const { page, end, rows, seen, tell, pull, startOver, shot } = await terminal(t, PHONE, undefined, () => size);
  await tell(1, 120);
  await pull({ y: 200 });
  await end.waitFor();
  size = { cols: 100, rows: 50 };
  await startOver(redraw(size));
  assert.deepEqual(await rows(), whole(size));
  assert.equal((await seen('Row 50 of 100')).whole, true);
  assert.equal(await end.isVisible(), false);
  assert.equal(await page.getByText(fr('terminal.outputGap'), { exact: true }).isVisible(), true, 'the page says that lines are missing');
  await pull({ y: 300 });
  await shot('phone-terminal-lost');
  assert.match((await seen()).rows[0], /^Row /, 'nothing is left above it');
});

test('should draw each session at the size of its own terminal, one after the other', async (t) => {
  const sizes: Record<string, Grid> = { 'shell-1': GRID, 'shell-2': { cols: 90, rows: 60 } };
  const { page, open, rows, seen, write } = await terminal(t, PHONE, undefined, (sid) => sizes[sid]);
  for (const next of ['shell-2', 'shell-1']) {
    await page.getByRole('button', { name: fr('sessions.back'), exact: true }).tap();
    await open(next);
    await write(redraw(sizes[next]));
    assert.deepEqual(await rows(), whole(sizes[next]), next);
    assert.equal((await seen(`Row ${sizes[next].rows} of`)).whole, true, 'its last row');
  }
});

test('should say that a size of the workstation is of no use on this page, until it gives a good one', async (t) => {
  // What a terminal says when nobody has given it a size.
  let size: Grid = { cols: 65_535, rows: 65_535 };
  const { page, rows, write, cut, shot } = await terminal(t, PHONE, undefined, () => size);
  const why = page.getByText(fr('terminal.sizeUnusable'), { exact: true });
  await write('Ready');
  assert.equal(await why.isVisible(), true);
  await shot('phone-terminal-size');
  size = { cols: 120, rows: 30 };
  await cut();
  await write(redraw(size));
  assert.equal(await why.isVisible(), false);
  assert.deepEqual(await rows(), whole(size));
});

test('should show the line where a person writes when their keyboard takes a half of the phone', async (t) => {
  const { page, desk, end, frame, drawn, seen, tell, write, takeControl, pull, shot } = await terminal(t, PHONE);
  await tell(1, 120);
  await write('> ');
  await takeControl();
  await frame.tap();
  assert.equal(await page.evaluate(() => document.activeElement!.className), 'xterm-helper-textarea');
  await page.setViewportSize({ width: 412, height: 480 });
  await drawn();
  assert.equal((await seen('>')).whole, true, 'the keyboard is there');
  await shot('phone-terminal-keyboard');

  /** Where the page is around the terminal. */
  const around = () => frame.evaluate((node) => {
    const places = [scrollY];
    for (let part = node.parentElement; part; part = part.parentElement) places.push(part.scrollTop);
    return places;
  });
  const before = await around();
  await pull({ y: 100 });
  await end.waitFor();
  assert.deepEqual(await around(), before, 'the terminal alone follows the finger');
  await page.keyboard.type('x');
  const { dataB64 } = await desk.next('term.in');
  assert.equal(Buffer.from(String(dataB64), 'base64').toString(), 'x');
  await drawn();
  assert.equal((await seen('>')).whole, true, 'a letter leads back to its line');
  assert.equal(await end.isVisible(), false);

  await pull({ y: -160 });
  await shot('phone-terminal-field');
  const [field, panel] = [(await page.getByRole('textbox', { name: fr('terminal.sendLine') }).boundingBox())!, (await page.locator('#terminal-panel').boundingBox())!];
  assert.ok(field.y >= panel.y && field.y + field.height <= panel.y + panel.height, 'past its last line, the finger goes on to the field');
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
  const { page, frame, drawn, seen, write, tell, pull } = await terminal(t, PHONE);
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
  await write('\x1b[2J\x1b[45;1HWorking\x1b[30;1H> ');
  await page.waitForTimeout(300);
  await shows('> ', 'one that writes above its last row');
  await shows('Working', 'and that row too');

  await tell(1, 120);
  await pull({ y: 200 });
  await pull({ x: -100 });
  const place = async () => ({ ...(await frame.evaluate(({ scrollTop, scrollLeft }) => ({ scrollTop, scrollLeft }))), rows: (await seen()).rows });
  const before = await place();
  assert.ok(before.scrollLeft > 50 && before.rows[0] < line(90), 'the finger went up, and to the side');
  await page.getByRole('button', { name: fr('pane.conversation'), exact: true }).tap();
  await frame.waitFor({ state: 'hidden' });
  await tell(121, 130);
  await page.getByRole('button', { name: fr('pane.terminal'), exact: true }).tap();
  await frame.waitFor();
  await drawn();
  assert.deepEqual(await place(), before);
  await write('\x1b[?1049h' + redraw(GRID));
  assert.match((await seen()).rows.at(-1)!, /^Row 45 of 150/, 'a program that takes the whole screen while a person reads');
  await write('\x1b[?1049l');
  assert.deepEqual(await place(), before, 'it gives them their lines back');
});

test('should follow the keyboard: a page up, a page down, and the column where the next letter goes', async (t) => {
  const { page, frame, drawn, seen, tell, write, takeControl, shot } = await terminal(t);
  await tell(1, 120);
  await write('> ' + 'word '.repeat(26));
  await takeControl();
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

test('should show the end of a line that a person says at once, and leave the lines where their finger has put them', async (t) => {
  const { page, desk, frame, seen, tell, write, takeControl, pull, shot } = await terminal(t, PHONE);
  await tell(1, 80);
  await write('> ');
  await takeControl();
  await frame.tap();
  const says = async (words: string) => {
    await page.keyboard.insertText(words);
    assert.equal(Buffer.from(String((await desk.next('term.in')).dataB64), 'base64').toString(), words);
  };
  /** What the program writes, once it rests. */
  const draws = async (text: string) => { await write(text); await page.waitForTimeout(150); };
  const said = 'Check how Escape closes the menu and restores focus to its trigger';
  await says(said);
  await draws(said);
  assert.equal((await seen('to its trigger')).whole, true, 'the program has written it, and its end is in sight');
  await shot('phone-terminal-said');

  await says(' for me');
  await pull({ x: 200 });
  const place = await frame.evaluate((node) => node.scrollLeft);
  await draws(' for me');
  assert.equal(await frame.evaluate((node) => node.scrollLeft), place, 'who goes back to its beginning stays there');
});

test('should show a terminal once the output of now is there, say how far a long opening is, and show its lines to who asks', async (t) => {
  const { page, desk, open, frame, rows, seen, replay, shot } = await terminal(t, SHORT);
  const says = (key: MessageKey) => page.locator('[slot=header-actions]').getByText(fr(key));
  const far = (percent: number, key: MessageKey = 'terminal.past') =>
    page.locator('#terminal-panel').getByText(fr(key).replace('{percent}', String(percent)), { exact: true });
  desk.keep('shell-2', PAST);
  const openAgain = async () => {
    await page.getByRole('button', { name: fr('terminal.close'), exact: true }).tap();
    await open('shell-2');
  };
  await openAgain();
  await replay(8);
  assert.deepEqual([await frame.isVisible(), await says('terminal.opening').isVisible()], [false, true], 'the lines of the past are not on screen');
  await replay(10);
  await frame.waitFor();
  assert.deepEqual([await rows(), await says('control.released').isVisible()], [whole(GRID), true]);

  await openAgain();
  await replay(5);
  await far(50).waitFor({ timeout: 5_000 });
  const keys = page.getByRole('group', { name: fr('terminal.keys') });
  const place = await keys.boundingBox();
  const together = await far(50).evaluate(({ firstChild }) => {
    const text = firstChild as Text;
    const top = (at: number) => {
      const range = document.createRange();
      range.setStart(text, at);
      range.setEnd(text, at + 1);
      return range.getBoundingClientRect().top;
    };
    return [...text.data.matchAll(/\s[:%]/g)].map(({ index = 0 }) => top(index + 1) === top(index - 1));
  });
  assert.deepEqual(together, [true, true], 'no sign goes alone to the next line');
  await shot('phone-terminal-opening');
  await replay(8);
  await far(80).waitFor({ timeout: 1_000 });
  assert.equal(await frame.isVisible(), false);
  const show = page.getByRole('button', { name: fr('terminal.pastShow'), exact: true });
  assert.deepEqual([await inWindow(far(80)), await inWindow(show)], [true, true], 'how far it is, and the way to its lines');
  await show.tap();
  await frame.waitFor();
  assert.equal((await seen(line(320).slice(0, 24))).whole, true, 'the last line that came');
  assert.deepEqual([await far(80).isVisible(), await says('terminal.opening').isVisible()], [false, true], 'it is still not the screen of now');
  assert.equal(await inWindow(far(80, 'terminal.pastSeen')), true, 'and the page says so over its lines');
  assert.deepEqual(await keys.boundingBox(), place, 'the keys did not move');
  await shot('phone-terminal-past');
  await replay(10);
  await says('control.released').waitFor({ timeout: 1_000 });
  assert.deepEqual(await rows(), whole(GRID));
  assert.deepEqual([await page.locator('.remote-screen-wait').isVisible(), await keys.boundingBox()], [false, place]);
});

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
  await page.getByRole('button', { name: fr('sessions.back'), exact: true }).tap();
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
