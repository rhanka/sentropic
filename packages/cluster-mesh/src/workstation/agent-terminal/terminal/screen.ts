import type { Approver, LineKind, Screen, Status } from '../types.js';
import { TEXTS } from './texts.js';
import { visible, visibleLine } from './visible.js';

export interface Output { write(text: string): unknown; readonly isTTY?: boolean; readonly columns?: number }
export interface PlainScreen extends Screen {
  /** Removes a waiting line, so that the next text starts on a clean line. */
  settle(): void;
  /** Text of stp itself: a help page, a list. */
  text(text: string): void;
}
export interface ScreenOptions {
  readonly out: Output;
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Hides the known forms of secrets. The loop does it for its own lines; the messages and the causes come here directly. */
  readonly mask?: (text: string) => string;
  /** For `-p`: the answer goes to the output of the script, not here. */
  readonly withoutAnswer?: boolean;
}

const PREFIX: Readonly<Record<Exclude<LineKind, 'progress'>, string>> = {
  assistant: '', tool: '  ', diff: '    ', notice: '  ', warning: '! ', error: '! ', memory: `  ${TEXTS.memoryPrefix} `, message: '| ',
};
const COLOR: Readonly<Partial<Record<LineKind, string>>> = { tool: '36', notice: '2', warning: '33', error: '31', memory: '2', message: '35', progress: '2' };

/** Plain lines, no window: the same in tmux and in Remote. All text is untrusted here, so it is made visible first. */
export function createScreen({ out, env = process.env, mask = (text) => text, withoutAnswer = false }: ScreenOptions): PlainScreen {
  const terminal = out.isTTY === true, colored = terminal && !env.NO_COLOR && env.TERM !== 'dumb';
  let waiting = false, writing = false, lastStatus = '';
  const paint = (code: string | undefined, text: string): string => (colored && code && text ? `\u001b[${code}m${text}\u001b[0m` : text);
  const settle = (): void => {
    if (waiting) out.write('\r\u001b[2K');
    if (writing) out.write('\n');
    waiting = writing = false;
  };
  const diffColor = (line: string): string | undefined => (line.startsWith('+') ? '32' : line.startsWith('-') ? '31' : line.startsWith('@@') ? '36' : undefined);

  return {
    settle,
    fragment(text) {
      if (withoutAnswer) return;
      if (waiting) settle();
      out.write(visible(mask(text)));
      writing = !text.endsWith('\n');
    },
    text(text) { settle(); out.write(`${visible(mask(text))}\n`); },
    line(kind, text) {
      if (withoutAnswer && kind === 'assistant') return;
      settle();
      if (kind === 'progress') {
        // Without a terminal nothing could replace this line.
        if (!terminal) return;
        const width = Math.max(10, (out.columns || 80) - 6);
        out.write(paint(COLOR.progress, `  ${[...visibleLine(mask(text))].slice(0, width).join('')}...`));
        waiting = true;
        return;
      }
      for (const line of visible(mask(text)).replace(/\n+$/, '').split('\n')) {
        out.write(`${paint(kind === 'diff' ? diffColor(line) : COLOR[kind], `${PREFIX[kind]}${line}`)}\n`);
      }
    },
    status(status: Status) {
      const line = visibleLine(TEXTS.status(status));
      if (line === lastStatus) return;
      settle();
      lastStatus = line;
      out.write(`${paint('1', line)}\n`);
    },
  };
}

/** The question of the approval writes on the terminal itself: the waiting line must be gone before it. */
export const askingOn = (screen: Pick<PlainScreen, 'settle'>, approver: Approver): Approver => ({
  ask: (preview, signal) => {
    if (preview.asks !== 'nothing') screen.settle();
    return approver.ask(preview, signal);
  },
});
