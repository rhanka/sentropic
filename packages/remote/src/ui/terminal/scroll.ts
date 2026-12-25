import type { Terminal } from '@xterm/xterm/lib/xterm.mjs';

/** As close to the end as this, the person is there. */
const NEAR = 3;
/** A program erases its last lines, then writes them again: the end comes back up only once it is still for this long. */
const STILL_MS = 150;
/** With the shift key, as in any terminal. */
const PAGES = new Map([['PageUp', -1], ['PageDown', 1]]);

/** Where a person is in the lines. The mark goes with the line that it was put on. */
interface Place { readonly following: boolean; readonly top: number; readonly line: number; readonly mark?: ReturnType<Terminal['registerMarker']> }

/**
 * The page scrolls the terminal itself, as any other text: the library follows no finger, and the grid has the size
 * of the workstation, often larger than the frame. One scroller goes from the first line that is kept to the last
 * row. The grid stays at the top of the frame while the lines above it pass. `moved`: other lines are in sight.
 */
export function scrollTerminal(host: HTMLElement, terminal: Terminal, moved: () => void) {
  const events = new AbortController();
  const buffer = () => terminal.buffer.active;
  const row = () => terminal.element?.querySelector<HTMLElement>('.xterm-rows > div')?.style;
  /** The height of a row. None before the first drawing. */
  let cell = 0;
  /** Where the frame is, down and sideways. Out of sight a browser can forget it. */
  let top = 0;
  let left = 0;
  let hidden = false;
  /** Where its end is, and the end that the page went to while the person was there. */
  let end = 0;
  let reached = -1;
  let following = true;
  let still: ReturnType<typeof setTimeout> | undefined;
  /** Since its last step up: how far up the end went, and the end that comes once it is still. */
  let highest = 0;
  let next = 0;
  // The lines move because of the page or of the program, not because of the library.
  let busy = false;
  /** The place of the person while the program writes, and the one that waits under a program that takes the whole screen. */
  let held: Place | undefined;
  let under: Place | undefined;

  /** The last row that holds something, at the foot of the frame, or the one of the cursor at its top when it cannot show both. */
  function foot() {
    const { baseY, cursorY } = buffer();
    let blank = 0;
    for (let at = terminal.rows - 1; at > cursorY && !buffer().getLine(baseY + at)?.translateToString(true); at--) blank++;
    return Math.max(baseY * cell, Math.min((baseY + cursorY) * cell, host.scrollHeight - host.clientHeight - blank * cell));
  }

  /** The library shows the lines of the place where the frame is, and the grid goes up by the part of a row that has passed. */
  function show() {
    const { baseY } = buffer();
    const line = Math.max(0, Math.min(baseY, Math.floor(top / cell)));
    terminal.element!.style.insetBlockStart = (line < baseY ? line * cell - top : 0) + 'px';
    const before = busy;
    busy = true;
    // After a change of size the library goes to the right line at its second step only.
    for (let step = 0; step < 2 && buffer().viewportY !== line; step++) terminal.scrollToLine(line);
    busy = before;
  }

  /** Where the person has put the frame. */
  function look() {
    if (!cell || hidden || !host.clientHeight) return;
    left = host.scrollLeft;
    if (host.scrollTop === top) return;
    top = host.scrollTop;
    following = top >= end - NEAR;
  }

  /** Above the grid no line leaves but the oldest ones: a program that writes takes away those of its grid too. */
  function place(writes: boolean): Place {
    const { baseY, cursorY } = buffer();
    const line = Math.min(Math.floor(top / cell), writes ? baseY - 1 : Infinity);
    return { following, top, line, mark: line >= 0 ? terminal.registerMarker(line - baseY - cursorY) : undefined };
  }
  /** The frame goes with that line, from where a finger can have put it meanwhile. Who is at the end stays there. */
  function bring({ line, mark }: Place) {
    if (mark && !following) top = mark.line < 0 ? 0 : top + (mark.line - line) * cell;
    mark?.dispose();
  }

  /** After any change of the lines or of the frame. */
  function settle() {
    // Also before the first drawing, when no row has a height yet: what is drawn next has no width.
    if (!host.clientHeight) hidden = true;
    const height = parseFloat(row()?.height ?? '') || 0;
    if (!height) return;
    if (height !== cell) {
      top *= cell ? height / cell : 0;
      [cell, end, reached] = [height, 0, -1];
    }
    host.style.setProperty('--remote-grid', Math.round(terminal.rows * cell) + 'px');
    host.style.setProperty('--remote-older', Math.round(buffer().baseY * cell) + 'px');
    if (!host.clientHeight) return;
    if (hidden) {
      hidden = false;
      host.scrollLeft = left;
      // Out of sight a letter has no width: one that is drawn there for the first time takes one cell too many. The library
      // keeps no such width, but by itself it draws a row again only once the program has written. It counts the rows from
      // the first one in sight, however many lines are above it.
      terminal.refresh(0, terminal.rows - 1);
    }
    const now = foot();
    if (now >= end || end > host.scrollHeight - host.clientHeight) {
      end = now;
      clearTimeout(still);
      still = undefined;
    } else if (!still || now < highest) {
      highest = next = now;
      clearTimeout(still);
      still = setTimeout(() => { still = undefined; end = next; settle(); }, STILL_MS);
    } else next = Math.max(next, now);
    if (following && end !== reached) top = reached = end;
    if (Math.abs(host.scrollTop - top) >= 1) host.scrollTop = top;
    show();
    moved();
  }

  /** Sideways only: to the column where the next letter goes. */
  function toColumn() {
    const letter = parseFloat(row()?.width ?? '') / terminal.cols || 0;
    const left = buffer().cursorX * letter;
    if (left < host.scrollLeft || left + 4 * letter > host.scrollLeft + host.clientWidth) host.scrollLeft = left - host.clientWidth / 2;
  }

  host.addEventListener('scroll', () => {
    if (!cell || !host.clientHeight) return;
    look();
    show();
    moved();
  }, { passive: true, signal: events.signal });
  // The wheel scrolls the frame: the library would move its lines alone.
  host.addEventListener('wheel', (event) => event.stopPropagation(), { capture: true, passive: true, signal: events.signal });
  terminal.attachCustomKeyEventHandler((event) => {
    const way = event.shiftKey && PAGES.get(event.key);
    if (!way) return true;
    event.preventDefault();
    if (event.type === 'keydown') host.scrollBy({ top: way * (host.clientHeight - cell) });
    return false;
  });
  const heard = [
    // A selection that goes past the edge moves the lines: the frame follows.
    terminal.onScroll(() => { if (!busy && cell) host.scrollTop = buffer().viewportY * cell; }),
    // A program takes the whole screen, then gives it back as it was: so does the page with the place of the person.
    // At the end of the other screen, or of a new one, which has none of the lines before.
    terminal.buffer.onBufferChange(({ type, baseY }) => {
      const back = type === 'normal' && under && (under.mark?.line ?? -1) < baseY ? under : undefined;
      if (!back) under?.mark?.dispose();
      if (type === 'alternate') under = held;
      else {
        held?.mark?.dispose();
        under = undefined;
      }
      held = back;
      [following, top, end, reached] = [back?.following ?? true, back?.top ?? 0, 0, -1];
    }),
    terminal.onRender(() => { if (parseFloat(row()?.height ?? '') !== cell) settle(); }),
  ];

  return {
    settle,
    /** False while the person reads above the end. */
    get atEnd() { return following; },
    /**
     * Before the program writes, or its screen takes another size. What a person reads above the end stays under their
     * eyes while other lines come, and while the oldest ones leave: the answer is for once that is done.
     */
    hold(writes = true) {
      look();
      busy = true;
      held = place(writes);
      return () => {
        busy = false;
        if (held) bring(held);
        held = undefined;
        settle();
      };
    },
    /** To the end, and to the column where the next letter goes. */
    toEnd() {
      const { baseY, cursorY } = buffer();
      if (!following || (baseY + cursorY) * cell < top) {
        [following, end, reached] = [true, 0, -1];
        settle();
      }
      toColumn();
    },
    toColumn,
    dispose() {
      events.abort();
      clearTimeout(still);
      terminal.attachCustomKeyEventHandler(() => true);
      for (const one of heard) one.dispose();
    },
  };
}
