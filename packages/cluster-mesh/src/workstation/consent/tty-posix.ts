/**
 * Node-only POSIX `/dev/tty` opener implementing `ConsentTtyPort` with real
 * type-ahead buffer flushing (`tcflush`/`O_NONBLOCK` drain) before prompting.
 */

import { closeSync, constants, openSync, readSync, writeSync } from 'node:fs';
import type { ConsentTtyPort } from './tty-prompt.js';

export const CONTROLLING_TTY_PATH = '/dev/tty';

export function drainNonBlockingFd(fd: number): void {
  const buf = Buffer.alloc(1024);
  for (let i = 0; i < 64; i += 1) {
    try {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EAGAIN' || code === 'EWOULDBLOCK') break;
      throw err;
    }
  }
}

export function openPosixControllingTty(ttyPath = CONTROLLING_TTY_PATH): ConsentTtyPort {
  const flags = constants.O_RDWR | constants.O_NOCTTY | (constants.O_NONBLOCK ?? 0);
  const fd = openSync(ttyPath, flags);
  let closed = false;

  return {
    flushTypeAhead: () => {
      drainNonBlockingFd(fd);
    },
    write: (text: string) => {
      const data = Buffer.from(text, 'utf8');
      let offset = 0;
      while (offset < data.length) {
        try {
          const n = writeSync(fd, data, offset, data.length - offset);
          if (n <= 0) break;
          offset += n;
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (code === 'EAGAIN' || code === 'EWOULDBLOCK') continue;
          throw err;
        }
      }
    },
    readLine: async (timeoutMs: number) => {
      const deadline = Date.now() + timeoutMs;
      const chunk = Buffer.alloc(256);
      let acc = '';
      while (Date.now() < deadline) {
        try {
          const n = readSync(fd, chunk, 0, chunk.length, null);
          if (n === 0) return acc.length > 0 ? acc : null;
          acc += chunk.subarray(0, n).toString('utf8');
          const nl = acc.search(/[\r\n]/);
          if (nl >= 0) return acc.slice(0, nl);
          if (acc.length > 256) return acc.slice(0, 256);
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (code !== 'EAGAIN' && code !== 'EWOULDBLOCK') return null;
          await new Promise((r) => setTimeout(r, 20));
        }
      }
      return null;
    },
    close: () => {
      if (closed) return;
      closed = true;
      closeSync(fd);
    },
  };
}
