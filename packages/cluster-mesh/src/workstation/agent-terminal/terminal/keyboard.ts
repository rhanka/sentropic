// SPDX-License-Identifier: Apache-2.0
import { Writable } from 'node:stream';
import { createInterface, type Interface } from 'node:readline';
import { TEXTS } from './texts.js';

export type Typed = { readonly kind: 'line'; readonly text: string } | { readonly kind: 'interrupt' } | { readonly kind: 'end' }
  /** The `wake` of the question was aborted first. What the owner had typed comes back at the next question with a `wake`. */
  | { readonly kind: 'wake' };
export interface Keyboard {
  readSecret?(prompt: string, wake?: AbortSignal): Promise<Typed>;
  /** One message of the owner. A paste of several lines is one message. */
  read(prompt: string, wake?: AbortSignal, waitForLine?: boolean, cancelDraft?: () => void): Promise<Typed>;
  /** Lets `write` show lines while a question is open: the question and what is typed come back under them. */
  aside(write: () => void): void;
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
/** A line that the owner is typing is not taken away from him before this silence. */
const TYPING_MS = 10_000;

/**
 * The line editor lives only during a question. During a turn the terminal is in its normal mode: Ctrl-C is a signal,
 * and the question of an approval reads the keyboard alone.
 */
export function createKeyboard({ input, output, signals = process }: KeyboardOptions): Keyboard {
  let history: string[] = [], draft = '', open: Interface | null = null;
  return {
    read: (prompt, wake, waitForLine, cancelDraft) => new Promise((resolve) => {
      const lines: string[] = [];
      let timer: NodeJS.Timeout | undefined, waiting: NodeJS.Timeout | undefined, over = false, typedAt = 0;
      const editor = createInterface({ input, output, prompt, history, historySize: HISTORY, removeHistoryDuplicates: true, terminal: input.isTTY === true && output.isTTY === true });
      open = editor;
      const finish = (typed: Typed): void => {
        if (over) return;
        over = true;
        clearTimeout(timer);
        clearTimeout(waiting);
        wake?.removeEventListener('abort', giveWay);
        input.off('keypress', touched);
        open = null;
        editor.close();
        resolve(typed);
      };
      const touched = (): void => { typedAt = Date.now(); };
      const giveWay = (): void => {
        // An instruction can wait indefinitely. Even a long pause in a draft is not consent to interrupt.
        if (waitForLine && (lines.length || editor.line)) { waiting = setTimeout(giveWay, 1_000); return; }
        const rest = lines.length > 0 || editor.line ? typedAt + TYPING_MS - Date.now() : 0;
        if (rest > 0 || lines.length > 0) { waiting = setTimeout(giveWay, Math.max(rest, 1_000)); return; }
        draft = editor.line;
        editor.write(null, { ctrl: true, name: 'e' });
        editor.write(null, { ctrl: true, name: 'u' });
        output.write('\r\u001b[2K');
        finish({ kind: 'wake' });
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
        cancelDraft?.();
        lines.length = 0;
        editor.write(null, { ctrl: true, name: 'e' });
        editor.write(null, { ctrl: true, name: 'u' });
        output.write('\n');
        editor.setPrompt(prompt);
        editor.prompt();
      });
      editor.on('close', () => finish(lines.length > 0 ? { kind: 'line', text: lines.join('\n') } : { kind: 'end' }));
      editor.prompt();
      if (!wake) return;
      input.on('keypress', touched);
      if (draft) editor.write(draft);
      draft = '';
      if (wake.aborted) giveWay();
      else wake.addEventListener('abort', giveWay, { once: true });
    }),
    readSecret: (prompt, wake) => new Promise((resolve) => {
      if (!input.isTTY || !output.isTTY) { resolve({ kind: 'end' }); return; }
      const silent = new Writable({ write(_chunk, _encoding, done) { done(); } });
      const editor = createInterface({ input, output: silent, terminal: true, historySize: 0 });
      let typed: Typed = { kind: 'end' };
      output.write(prompt);
      editor.once('line', (text) => { typed = { kind: 'line', text }; editor.close(); });
      editor.once('SIGINT', () => { typed = { kind: 'interrupt' }; editor.close(); });
      const giveWay = () => { typed = { kind: 'wake' }; editor.close(); };
      editor.once('close', () => {
        wake?.removeEventListener('abort', giveWay);
        output.write('\n');
        resolve(typed);
      });
      if (wake?.aborted) giveWay();
      else wake?.addEventListener('abort', giveWay, { once: true });
    }),
    aside(write) {
      if (open) output.write('\r\u001b[J');
      write();
      open?.prompt(true);
    },
    onInterrupt(action) {
      signals.on('SIGINT', action);
      return () => { signals.off('SIGINT', action); };
    },
  };
}
