import type { Terminal } from '@xterm/xterm/lib/xterm.mjs';

/** As close to the end as this, the person is there. */
const NEAR = 3;
/** A program erases its last lines, then writes them again: the end comes back up only once it is still for this long. */
const STILL_MS = 150;
/** With the shift key, as in any terminal. */
const PAGES = new Map([['PageUp', -1], ['PageDown', 1]]);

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
  /** Where the frame is. Out of sight a browser forgets it. */
  let top = 0;
  /** Where its end is, and the end that the page went to while the person was there. */
  let end = 0;
  let reached = -1;
  let following = true;
  let still: ReturnType<typeof setTimeout> | undefined;
  let furthest = 0;
  // The lines move because of the page or of the program, not because of the library.
  let busy = false;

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
    if (!cell || !host.clientHeight || host.scrollTop === top) return;
    top = host.scrollTop;
    following = top >= end - NEAR;
  }

  /** After any change of the lines or of the frame. */
  function settle() {
    const height = parseFloat(row()?.height ?? '') || 0;
    if (!height) return;
    if (height !== cell) {
      top *= cell ? height / cell : 0;
      [cell, end, reached] = [height, 0, -1];
    }
    host.style.setProperty('--remote-grid', terminal.rows * cell + 'px');
    host.style.setProperty('--remote-older', buffer().baseY * cell + 'px');
    if (!host.clientHeight) return;
    const now = foot();
    if (now >= end || end > host.scrollHeight - host.clientHeight) {
      end = now;
      clearTimeout(still);
      still = undefined;
    } else if (still) furthest = Math.max(furthest, now);
    else {
      furthest = now;
      still = setTimeout(() => { still = undefined; end = furthest; settle(); }, STILL_MS);
    }
    if (following && end !== reached) top = reached = end;
    if (Math.abs(host.scrollTop - top) >= 1) host.scrollTop = top;
    show();
    moved();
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
  // A selection that goes past the edge moves the lines: the frame follows.
  terminal.onScroll(() => { if (!busy && cell) host.scrollTop = buffer().viewportY * cell; });
  // Another screen of the program, or a new one: the person is at its end.
  terminal.buffer.onBufferChange(() => { [following, end, reached] = [true, 0, -1]; });
  terminal.onRender(() => { if (parseFloat(row()?.height ?? '') !== cell) settle(); });

  return {
    settle,
    /** False while the person reads above the end. */
    get atEnd() { return following; },
    /**
     * Before the program writes. What a person reads above the end stays under their eyes while other lines come,
     * and while the oldest ones leave: the answer is for once it has written.
     */
    hold() {
      look();
      busy = true;
      const { baseY, cursorY } = buffer();
      // Above the grid no line leaves but the oldest ones: a program takes away those of its grid too.
      const line = Math.min(Math.floor(top / cell), baseY - 1);
      const mark = line >= 0 ? terminal.registerMarker(line - baseY - cursorY) : undefined;
      return () => {
        busy = false;
        if (mark) top = mark.line < 0 ? 0 : top + (mark.line - line) * cell;
        mark?.dispose();
        settle();
      };
    },
    /** To the end, and to the column where the next letter goes. */
    toEnd() {
      const { baseY, cursorX, cursorY } = buffer();
      if (!following || (baseY + cursorY) * cell < top) {
        [following, end, reached] = [true, 0, -1];
        settle();
      }
      const letter = parseFloat(row()?.width ?? '') / terminal.cols || 0;
      const left = cursorX * letter;
      if (left < host.scrollLeft || left + 4 * letter > host.scrollLeft + host.clientWidth) host.scrollLeft = left - host.clientWidth / 2;
    },
    dispose() {
      events.abort();
      clearTimeout(still);
    },
  };
}
