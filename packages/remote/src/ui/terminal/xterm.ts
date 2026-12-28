import { Terminal } from '@xterm/xterm/lib/xterm.mjs';
import { FitAddon } from '@xterm/addon-fit/lib/addon-fit.mjs';
import { setLabel } from '../i18n/text.ts';
import { scrollTerminal } from './scroll.ts';
import { gridOf } from './size.ts';

export interface TerminalCallbacks {
  key(data: string): void;
  paste(data: string): void;
  /** Other lines are on screen. */
  scrolled(): void;
}

export interface TerminalSurface {
  readonly cols: number;
  readonly rows: number;
  /** The program asked to be told where a paste begins and ends. */
  readonly pasteMode?: boolean;
  /** False while the person reads above the last line. */
  readonly atEnd?: boolean;
  toEnd?(): void;
  /** Sideways only: the column where the next letter goes is in sight. */
  toColumn?(): void;
  write(bytes: Uint8Array, reply: ((data: string) => void) | undefined, done: () => void): void;
  reset(): void;
  /** The size of the program on the workstation: its lines are drawn as it wrote them, whatever the size of the page. */
  hostSize?(cols: number, rows: number): void;
  setInputEnabled(enabled: boolean): void;
  /** The frame has another size, leaves the screen, or is back on it: the lines go to their place, drawn again if they were out of sight. */
  settle?(): void;
  focus(): void;
  dispose(): void;
}

export type MountTerminal = (host: HTMLElement, callbacks: TerminalCallbacks) => TerminalSurface;

export function installOutputPolicy(terminal: Pick<Terminal, 'parser'>, reply: (data: string) => void) {
  terminal.parser.registerOscHandler(52, () => true);
  terminal.parser.registerCsiHandler({ final: 'n' }, (params) => {
    if (params.length === 1 && params[0] === 5) reply('\x1b[0n');
    return true;
  });
  terminal.parser.registerCsiHandler({ final: 'c' }, (params) => {
    if (params.length === 1 && params[0] === 0) reply('\x1b[?1;2c');
    return true;
  });
}

/** The broker streams output on the same channel as chat input. Keep the parser for
 * bracketed paste and flow control, without opening a viewport or a keyboard. */
export const conversationParser: MountTerminal = () => {
  const parser = new Terminal({ cols: 40, rows: 18, scrollback: 0, disableStdin: true });
  installOutputPolicy(parser, () => {});
  return {
    get cols() { return parser.cols; },
    get rows() { return parser.rows; },
    get pasteMode() { return parser.modes.bracketedPasteMode; },
    write(bytes, _reply, done) { parser.write(bytes, done); },
    hostSize(cols, rows) {
      if (gridOf({ cols, rows })) parser.write('', () => parser.resize(cols, rows));
    },
    reset() { parser.write(Uint8Array.of(0x18, 0x1b, 0x63)); },
    setInputEnabled() {},
    focus() {},
    dispose() { parser.dispose(); },
  };
};

export const createXterm: MountTerminal = (host, callbacks) => {
  const tokens = host.ownerDocument.defaultView!.getComputedStyle(host);
  const token = (name: string) => tokens.getPropertyValue('--st-terminal-' + name).trim();
  const foreground = token('fg') || tokens.getPropertyValue('--st-semantic-text-inverse').trim();
  const ansi = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white',
    'brightBlack', 'brightRed', 'brightGreen', 'brightYellow', 'brightBlue', 'brightMagenta', 'brightCyan', 'brightWhite'];
  const palette = Object.fromEntries(ansi.flatMap((name, index) => {
    const color = token('ansi-' + index);
    return color ? [[name, color]] : [];
  }));
  const terminal = new Terminal({
    cols: 40, rows: 18, scrollback: 2000, fontSize: 13, disableStdin: true,
    fontFamily: tokens.getPropertyValue('--st-font-mono').trim(),
    theme: {
      ...palette, background: token('bg') || tokens.getPropertyValue('--st-semantic-surface-inverse').trim(),
      foreground, cursor: token('cursor') || foreground, selectionBackground: token('selection') || undefined,
    },
    linkHandler: { activate() {} },
  });
  const fit = new FitAddon();
  terminal.loadAddon(fit);
  let replyToOutput: ((data: string) => void) | undefined;
  installOutputPolicy(terminal, (data) => replyToOutput?.(data));
  const grid = host.appendChild(host.ownerDocument.createElement('div'));
  grid.className = 'remote-grid';
  terminal.open(grid);
  const textarea = terminal.textarea!;
  fit.fit();
  const scroll = scrollTerminal(host, terminal, callbacks.scrolled);
  function settle() {
    if (!host.dataset.hostGrid && host.clientWidth && host.clientHeight) fit.fit();
    scroll.settle();
  }
  let height = host.clientHeight;
  const resize = new ResizeObserver(() => {
    const next = host.clientHeight;
    const shrank = next > 0 && next < height;
    height = next;
    settle();
    // A keyboard can shrink the pane around the focused terminal and clip the
    // cursor even after the terminal itself has followed its last line.
    if (shrank && scroll.atEnd && host.ownerDocument.activeElement === textarea) {
      textarea.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  });
  resize.observe(host);

  // onData also carries device responses. Only source input from DOM events.
  terminal.onKey(({ key, domEvent }) => {
    if (!domEvent.isTrusted) return;
    domEvent.preventDefault();
    callbacks.key(key);
  });
  const events = new AbortController();
  setLabel(textarea, 'terminal.keyboard');
  textarea.autocomplete = 'off';
  textarea.addEventListener('compositionend', (event) => {
    if (event.isTrusted && event.data) {
      callbacks.key(event.data);
      textarea.value = '';
    }
  }, { signal: events.signal });
  textarea.addEventListener('input', (event) => {
    const input = event as InputEvent;
    if (!input.isTrusted || input.isComposing) return;
    if (input.inputType === 'insertText' && input.data) callbacks.key(input.data);
    textarea.value = '';
  }, { capture: true, signal: events.signal });
  host.addEventListener('paste', (event) => {
    event.preventDefault();
    event.stopImmediatePropagation();
    if (event.isTrusted) callbacks.paste(event.clipboardData?.getData('text/plain') ?? '');
  }, { capture: true, signal: events.signal });

  // Serialize writes so an asynchronous parser never inherits a later chunk's policy.
  const queue: { bytes: Uint8Array; reply?: (data: string) => void; done?: () => void }[] = [];
  let writing = false;
  function drain() {
    if (writing) return;
    const item = queue.shift();
    if (!item) return;
    writing = true;
    replyToOutput = item.reply;
    const written = scroll.hold();
    terminal.write(item.bytes, () => {
      // The library goes on with what it holds when the terminal is gone.
      if (events.signal.aborted) return;
      writing = false;
      replyToOutput = undefined;
      written();
      item.done?.();
      drain();
    });
  }
  return {
    get cols() { return terminal.cols; },
    get rows() { return terminal.rows; },
    get pasteMode() { return terminal.modes.bracketedPasteMode; },
    get atEnd() { return scroll.atEnd; },
    toEnd() { scroll.toEnd(); },
    toColumn() { scroll.toColumn(); },
    write(bytes, reply, done) { queue.push({ bytes, reply, done }); drain(); },
    hostSize(cols, rows) {
      if (!gridOf({ cols, rows })) return;
      // What came before it is drawn at the former size.
      queue.push({ bytes: new Uint8Array(), done() {
        host.dataset.hostGrid = 'true';
        const resized = scroll.hold(false);
        terminal.resize(cols, rows);
        resized();
      } });
      drain();
    },
    reset() {
      // CAN cancels a partial escape sequence before RIS resets the display.
      replyToOutput = undefined;
      for (const item of queue) item.reply = undefined;
      queue.push({ bytes: Uint8Array.of(0x18, 0x1b, 0x63) });
      drain();
    },
    setInputEnabled(enabled) {
      textarea.readOnly = !enabled;
      if (!enabled) textarea.value = '';
    },
    settle,
    focus() { terminal.focus(); },
    dispose() {
      events.abort();
      resize.disconnect();
      scroll.dispose();
      replyToOutput = undefined;
      queue.length = 0;
      terminal.dispose();
      host.replaceChildren();
    },
  };
};
