// The place of a person in the lines of a terminal, without a browser: the test says the size of each part.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { Terminal } from '@xterm/xterm/lib/xterm.mjs';
import { scrollTerminal } from '../src/ui/terminal/scroll.ts';

/**
 * A frame of 10 rows, of 10 px each, over a screen of 20 with other lines above it. The clock goes on when the test says so.
 * Until it is `visible` for the first time, the library has not measured its rows.
 */
function framed(t: TestContext, above = 0, visible = true) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let [last, cursorY, height] = [19, 19, visible ? '10px' : ''];
  const marks = new Set<{ line: number }>();
  const listeners = new Set<object>();
  /** The rows that the library was asked to draw again. */
  const redrawn: (readonly [number, number])[] = [];
  const listen = () => {
    const one = { dispose() { listeners.delete(one); } };
    listeners.add(one);
    return one;
  };
  const host = Object.assign(new EventTarget(), { style: { setProperty() {} }, scrollTop: 0, scrollLeft: 0, scrollHeight: (above + 20) * 10, clientWidth: 100 });
  Object.defineProperty(host, 'clientHeight', { get: () => visible ? 100 : 0 });
  const terminal = {
    rows: 20, cols: 80, element: { style: {}, querySelector: () => ({ style: { height } }) },
    buffer: {
      active: {
        baseY: above, viewportY: 0, cursorX: 0, get cursorY() { return cursorY; },
        getLine: (at: number) => ({ translateToString: () => at <= above + last ? 'word' : '' }),
      },
      onBufferChange: listen,
    },
    onScroll: listen, onRender: listen, attachCustomKeyEventHandler() {}, scrollToLine() {},
    refresh(from: number, to: number) { redrawn.push([from, to]); },
    registerMarker(from: number) {
      const mark = { line: above + cursorY + from, dispose() { marks.delete(mark); } };
      marks.add(mark);
      return mark;
    },
  };
  const scroll = scrollTerminal(host as unknown as HTMLElement, terminal as unknown as Terminal, () => {});
  scroll.settle();
  return {
    host, listeners, redrawn, scroll, wait: (ms: number) => t.mock.timers.tick(ms),
    /** The program has words down to the row `to`, and its cursor on another one if it says so. */
    write(to: number, cursor = to) {
      const written = scroll.hold();
      [last, cursorY] = [to, cursor];
      written();
    },
    /** So many lines come, and as many of the oldest ones leave: the terminal keeps no more. The person can do something `meanwhile`. */
    pass(lines: number, meanwhile = () => {}) {
      const written = scroll.hold();
      for (const mark of marks) mark.line -= lines;
      meanwhile();
      written();
    },
    go(top: number, left: number) {
      Object.assign(host, { scrollTop: top, scrollLeft: left });
      host.dispatchEvent(new Event('scroll'));
    },
    /** Out of sight, some browsers forget where a frame was. */
    hide() {
      visible = false;
      Object.assign(host, { scrollTop: 0, scrollLeft: 0 });
      scroll.settle();
    },
    show() { [visible, height] = [true, '10px']; },
  };
}

test('should come back up once, after the last line that a program erases', (t) => {
  const { host, write, wait } = framed(t);
  assert.equal(host.scrollTop, 100, 'its last row is at the foot of the frame');
  for (const row of [17, 15, 13, 11]) {
    write(row);
    wait(50);
    assert.equal(host.scrollTop, 100, `row ${row}: it goes on erasing`);
  }
  wait(100);
  assert.equal(host.scrollTop, 20);
  // Its last line comes and goes: there is no end to wait for, and that line has its place.
  for (const row of [9, 10, 9, 10, 9]) {
    write(row);
    wait(50);
  }
  assert.equal(host.scrollTop, 10);
});

test('should stay at the last line, or with the line of a person, when the oldest ones leave', (t) => {
  const { host, go, pass } = framed(t, 100);
  assert.equal(host.scrollTop, 1_100);
  pass(5);
  assert.equal(host.scrollTop, 1_100, 'at the last line');
  go(300, 0);
  pass(5);
  assert.equal(host.scrollTop, 250, 'the same line');
  pass(5, () => go(270, 0));
  assert.equal(host.scrollTop, 220, 'the line that a finger went to meanwhile');
  pass(40);
  assert.equal(host.scrollTop, 0, 'the first one that is left');
});

test('should show what is under the row where a program writes, as far as both fit in the frame', (t) => {
  const { host, write, wait } = framed(t);
  write(19, 12);
  wait(200);
  assert.equal(host.scrollTop, 100, 'its last row, and the one where it writes');
  write(19, 5);
  wait(200);
  assert.equal(host.scrollTop, 50, 'the one where it writes, and what fits under it');
});

test('should find again the line and the column of a person when the terminal is back in sight', (t) => {
  const { host, scroll, go, hide, show, write } = framed(t);
  for (const come of [() => scroll.settle(), () => write(19)]) {
    go(40, 30);
    hide();
    show();
    come();
    assert.deepEqual([host.scrollTop, host.scrollLeft], [40, 30]);
  }
});

test('should draw all its rows again each time that it is back in sight, and at no other time', (t) => {
  const { redrawn, scroll, hide, show, write } = framed(t);
  write(12);
  scroll.settle();
  assert.deepEqual(redrawn, []);
  for (const come of [() => scroll.settle(), () => write(19)]) {
    hide();
    write(15);
    assert.deepEqual(redrawn.splice(0), [], 'out of sight a letter has no width');
    show();
    come();
    scroll.settle();
    assert.deepEqual(redrawn.splice(0), [[0, 19]]);
  }
});

test('should draw all its rows again also when it is in sight for the first time, after its first words', (t) => {
  const { redrawn, scroll, show, write } = framed(t, 0, false);
  write(12);
  show();
  scroll.settle();
  scroll.settle();
  assert.deepEqual(redrawn, [[0, 19]]);
});

test('should listen to nothing any more once the terminal is gone', (t) => {
  const { listeners, scroll } = framed(t);
  assert.equal(listeners.size, 3);
  scroll.dispose();
  assert.equal(listeners.size, 0);
});
