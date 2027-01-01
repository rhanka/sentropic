// SPDX-License-Identifier: Apache-2.0
import type { ConsentTtyPort } from '../../consent/tty-prompt.js';
import { openPosixControllingTty } from '../../consent/tty-posix.js';

/** The keyboard and screen of the owner for one question. */
export interface OwnerTerminal {
  write(text: string): void | Promise<void>;
  /** Drops what was typed before the question, a line without its Enter included. */
  forget(): void | Promise<void>;
  /** One line, or null at the end of the input or after a stop. */
  readLine(signal: AbortSignal): Promise<string | null>;
  close(): void | Promise<void>;
}

/** The part of `process.stdin` that is used. */
export interface KeyboardMode {
  readonly isTTY?: boolean; readonly isRaw?: boolean;
  setRawMode?(raw: boolean): unknown;
  isPaused(): boolean; pause(): unknown; resume(): unknown;
}

const SLICE_MS = 200;

/**
 * Opens `/dev/tty`, never the standard input, which a pipe or another program can fill. The prompt of stp is paused so
 * that both do not read the same keys, and it gets the keyboard back as it was.
 */
export function openOwnerTerminal(open: () => ConsentTtyPort = openPosixControllingTty, keyboard: KeyboardMode = process.stdin): OwnerTerminal {
  const wasRaw = keyboard.isRaw === true, wasReading = !keyboard.isPaused();
  const setRaw = (raw: boolean): void => { if (keyboard.isTTY) keyboard.setRawMode?.(raw); };
  const tty = open();
  keyboard.pause();
  setRaw(false);
  return {
    write: (text) => tty.write(text),
    async forget() {
      // Without raw mode the system keeps a line that has no Enter yet: it would join the answer.
      setRaw(true);
      try { await tty.flushTypeAhead(); } finally { setRaw(false); }
    },
    async readLine(signal) {
      // The line mode is on, so a slice never cuts a line; it only gives a chance to stop.
      while (!signal.aborted) {
        const start = Date.now(), line = await tty.readLine(SLICE_MS);
        if (line !== null) return line;
        if (Date.now() - start < SLICE_MS / 2) return null; // an early null is the end of the input
      }
      return null;
    },
    async close() {
      await tty.close?.();
      if (wasRaw) setRaw(true);
      if (wasReading) keyboard.resume();
    },
  };
}
