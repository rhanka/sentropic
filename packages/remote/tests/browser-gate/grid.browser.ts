// The terminal of a workstation on another screen: the page draws the same rows as the program wrote them,
// whatever its own size, and a finger or a wheel brings any part of them into sight.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { BrowserContextOptions, Page } from 'playwright';
import { PHONE, liveBrowser, swipe } from '../fixtures/live/chromium.ts';
import { workstation } from '../fixtures/live/peers.ts';

const name = 'Weekly report';
const GRID = { cols: 150, rows: 45 };
const mark = (at: number) => 'end-' + String(at).padStart(4, '0');
const line = (at: number) => `${String(at).padStart(4, '0')} The total of the day, from its first hour to its last one `.padEnd(138, '. ') + mark(at);
const lines = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, at) => line(from + at));

/** The open terminal of a session: what a program draws there, and what the page shows of it. */
async function terminal(t: TestContext, screen?: BrowserContextOptions) {
  const { live, page } = await liveBrowser(t, {}, 'fr-CA', 'light', screen);
  const desk = await workstation(t, live, ['shell-1'], 'state.active', { workspaceId: 'ws-live', name }, undefined, GRID);
  await page.getByRole('button', { name, exact: true }).click();
  await desk.next('term.open');
  const frame = page.locator('#terminal-output');
  const rows = () => frame.locator('.xterm-rows > div').evaluateAll((all) => all.map((row) => (row.textContent ?? '').trimEnd()));
  return {
    page, desk, frame, rows,
    /** The program writes these lines, one under the other. */
    async write(from: number, to: number) {
      for (let at = from; at <= to; at += 60) desk.output(lines(at, Math.min(at + 59, to)).map((text) => text + '\r\n').join(''));
      await page.waitForFunction((text) => document.querySelector('#terminal-output .xterm-rows')?.textContent?.includes(text), mark(to));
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
async function draw({ desk, write, frame }: Awaited<ReturnType<typeof terminal>>) {
  await write(1, 120);
  desk.output('Thinking for 3 s, on a line that is longer than the screen of a phone · esc to interrupt');
  desk.output('\r\x1b[2KDone in 4 s');
  await frame.getByText('Done in 4 s').waitFor();
}
const drawn = [...lines(77, 120), 'Done in 4 s'];

test('should draw the terminal as the workstation does on a phone, and move it with a finger, both ways', async (t) => {
  const opened = await terminal(t, PHONE);
  const { page, frame, rows, seen } = opened;
  await draw(opened);
  assert.deepEqual(await rows(), drawn, 'the rows of the workstation');
  assert.equal((await seen('Done in 4 s')).whole, true, 'its last line is in sight');
  await page.screenshot({ path: '/shots/phone-terminal.png' });

  const { x, y, width, height } = (await frame.boundingBox())!;
  /** One finger pulls the terminal by this much, around its middle, until `words` are in sight. */
  const pull = async (by: { readonly x?: number; readonly y?: number }, words: string) => {
    for (let gesture = 0; gesture < 12 && !(await seen(words)).whole; gesture++) {
      await swipe(page, { x: x + width / 2 - (by.x ?? 0) / 2, y: y + height / 2 - (by.y ?? 0) / 2 }, by);
    }
    assert.equal((await seen(words)).whole, true, words);
  };
  await pull({ y: height - 80 }, line(1).slice(0, 24));
  await page.screenshot({ path: '/shots/phone-terminal-first.png' });
  await pull({ x: 80 - width }, mark(1));
  await page.screenshot({ path: '/shots/phone-terminal-side.png' });
  await pull({ y: 80 - height }, mark(120));
  await pull({ x: width - 80 }, 'Done in 4 s');
});

test('should keep the lines that a finger went to while others come under them', async (t) => {
  const { page, frame, seen, write } = await terminal(t, PHONE);
  const { x, y, width, height } = (await frame.boundingBox())!;
  const end = page.locator('.remote-screen-end');
  const reading = async () => (await seen()).rows.slice(0, 5);
  await write(1, 120);
  // Less than the grid, then more than the page keeps: 2,000 lines above it.
  for (const [from, to] of [[121, 140], [141, 2_400], [2_401, 2_430]]) {
    await swipe(page, { x: x + width / 2, y: y + height / 3 }, { y: 100 });
    await end.waitFor();
    const read = await reading();
    await write(from, to);
    assert.deepEqual(await reading(), read, `while the lines ${from} to ${to} come`);
    await page.screenshot({ path: '/shots/phone-terminal-above.png' });
    await end.tap();
    assert.equal((await seen(line(to).slice(0, 24))).whole, true, 'the way back leads to the last line');
    assert.equal(await end.isVisible(), false);
  }
});

test('should draw the terminal as the workstation does on a wide screen, and move it with a wheel', async (t) => {
  const opened = await terminal(t);
  const { page, frame, rows, seen } = opened;
  await draw(opened);
  assert.deepEqual(await rows(), drawn);
  assert.equal((await seen('Done in 4 s')).whole, true);
  await page.screenshot({ path: '/shots/wide-terminal.png' });
  await frame.hover();
  const turn = async (across: number, down: number, words: string) => {
    for (let notch = 0; notch < 40 && !(await seen(words)).whole; notch++) { await page.mouse.wheel(across, down); await page.waitForTimeout(50); }
    assert.equal((await seen(words)).whole, true, words);
  };
  await turn(0, -120, line(1).slice(0, 24));
  await turn(120, 0, mark(1));
  await turn(0, 120, mark(120));
  await turn(-120, 0, 'Done in 4 s');
});
