// SPDX-License-Identifier: Apache-2.0

import { open, stat } from 'node:fs/promises';

const maxBytes = 300_000;
const gameId = /^[a-z0-9-]{1,128}$/u;

export function readGameIds(raw: string): string[] {
  const document = JSON.parse(raw);
  if (document?.schemaVersion !== 1 || typeof document.version !== 'string' ||
      !/^[A-Za-z0-9._-]{1,32}$/u.test(document.version) ||
      !Array.isArray(document.games) || document.games.length > 2_000 ||
      !document.games.every((id: unknown) => typeof id === 'string' && gameId.test(id)) ||
      new Set(document.games).size !== document.games.length) {
    throw new Error('Invalid Games catalog');
  }
  return document.games;
}

export function catalogSource(path: string) {
  let accepted: string | undefined;
  return async (epoch: string) => {
    const info = await stat(path, { bigint: true });
    const revision = `${epoch}:${info.ino}:${info.ctimeNs}:${info.mtimeNs}:${info.size}`;
    if (revision === accepted) return null;
    const file = await open(path, 'r');
    try {
      const buffer = Buffer.alloc(maxBytes + 1);
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await file.read(buffer, length);
        if (!bytesRead) break;
        length += bytesRead;
      }
      if (length > maxBytes) throw new Error('Games catalog too large');
      const ids = readGameIds(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, length)));
      return { ids, accept: () => { accepted = revision; } };
    } finally {
      await file.close();
    }
  };
}
