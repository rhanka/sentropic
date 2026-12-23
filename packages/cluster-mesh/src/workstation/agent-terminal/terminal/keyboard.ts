import { createInterface } from 'node:readline';
import { TEXTS } from './texts.js';

export type Typed = { readonly kind: 'line'; readonly text: string } | { readonly kind: 'interrupt' } | { readonly kind: 'end' };
export interface Keyboard {
  /** One message of the owner. A paste of several lines is one message. */
  read(prompt: string): Promise<Typed>;
  /** Calls `action` at each Ctrl-C while no line is read. Gives the function that ends this. */
  onInterrupt(action: () => void): () => void;
}
export interface KeyboardOptions {
  readonly input: NodeJS.ReadStream;
  readonly output: NodeJS.WriteStream;
  readonly signals?: Pick<NodeJS.Process, 'on' | 'off'>;
}

/** Lines that arrive together were pasted: a person does not type so fast. */
const PASTE_MS = 25;
const HISTORY = 200;

/**
 * The line editor lives only during a question. During a turn the terminal is in its normal mode: Ctrl-C is a signal,
 * and the question of an approval reads the keyboard alone.
 */
export function createKeyboard({ input, output, signals = process }: KeyboardOptions): Keyboard {
  let history: string[] = [];
  return {
    read: (prompt) => new Promise((resolve) => {
      const lines: string[] = [];
      let timer: NodeJS.Timeout | undefined, over = false;
      const editor = createInterface({ input, output, prompt, history, historySize: HISTORY, removeHistoryDuplicates: true, terminal: input.isTTY === true && output.isTTY === true });
      const finish = (typed: Typed): void => {
        if (over) return;
        over = true;
        clearTimeout(timer);
        editor.close();
        resolve(typed);
      };
      editor.on('history', (kept: string[]) => { history = [...kept]; });
      editor.on('line', (line) => {
        clearTimeout(timer);
        lines.push(line);
        if (line.endsWith('\\')) {
          lines[lines.length - 1] = line.slice(0, -1);
          editor.setPrompt(TEXTS.continuationPrompt);
          editor.prompt();
          return;
        }
        // The end of a paste without its line feed stays in the editor: it waits for Enter.
        timer = setTimeout(() => { if (!editor.line) finish({ kind: 'line', text: lines.join('\n') }); }, PASTE_MS);
      });
      editor.on('SIGINT', () => {
        if (!editor.line && lines.length === 0) { output.write('\n'); finish({ kind: 'interrupt' }); return; }
        // A started line is dropped, as in a shell.
        lines.length = 0;
        editor.write(null, { ctrl: true, name: 'e' });
        editor.write(null, { ctrl: true, name: 'u' });
        output.write('\n');
        editor.setPrompt(prompt);
        editor.prompt();
      });
      editor.on('close', () => finish(lines.length > 0 ? { kind: 'line', text: lines.join('\n') } : { kind: 'end' }));
      editor.prompt();
    }),
    onInterrupt(action) {
      signals.on('SIGINT', action);
      return () => { signals.off('SIGINT', action); };
    },
  };
}
