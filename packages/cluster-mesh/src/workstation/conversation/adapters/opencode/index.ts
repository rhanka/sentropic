// SPDX-License-Identifier: Apache-2.0

import { randomUUID } from 'node:crypto';
import type { Caps, Item, Source } from '../contract.js';
import { captureAdapter, sourceLifetime, type CaptureLease, type Verify } from '../muse/authority.js';
import { assertMainSession, readMessages, SESSION_ID, type Get, type Message } from './messages.js';

const VERSION = '1.17.15';
const CAPS: Caps = {
  history: true, follow: true, pieces: false, waits: false, context: false, reply: false, typed: false,
};

export interface OpenCodeServerLease extends CaptureLease {
  /** Authenticated, pinned local transport from the launcher. Accepts only
   * relative GET paths, with redirects disabled and no endpoint discovery. */
  get: Get;
}

function prefix(messages: Message[]): Message[] {
  const pending = messages.findIndex(message => !message.complete);
  return pending === -1 ? messages : messages.slice(0, pending);
}

function items(messages: Message[]): Item[] {
  return messages.flatMap(message => message.items);
}

function unchanged(left: Message, right: Message): boolean {
  return left.id === right.id && left.created === right.created &&
    JSON.stringify(left.items) === JSON.stringify(right.items);
}

function openServer(lease: OpenCodeServerLease, verify: Verify, parent: AbortSignal): Source {
  const { signal, check, close } = sourceLifetime(parent, verify, 'OpenCode capture authority lost');
  const { nativeId, cwd } = lease.binding;
  let cursor = '';
  let committed: Message[] = [];
  let older: { token: string; native: string } | undefined;
  signal.addEventListener('abort', () => { cursor = ''; committed = []; older = undefined; }, { once: true });

  async function read(before?: string) {
    await check();
    const get: Get = (path, active) => lease.get(path, active);
    await assertMainSession(get, nativeId, cwd, signal);
    await check();
    const page = await readMessages(get, nativeId, before, signal);
    await check();
    return page;
  }

  return {
    caps: () => ({ ...CAPS }),
    async summary() {
      const page = await read();
      const line = items(prefix(page.messages)).reverse().find(item => 'text' in item);
      return { state: 'unknown', ...(line && 'text' in line ? { line: line.text } : {}) };
    },
    async snapshot(before) {
      const current = cursor;
      if (before !== undefined && before !== older?.token) throw new Error('Invalid OpenCode history cursor');
      const native = before === undefined ? undefined : older?.native;
      if (native) older = undefined;
      const page = await read(native);
      if (current !== cursor) throw new Error('OpenCode capture cursor changed');
      const ready = prefix(page.messages);
      if (before === undefined) {
        committed = ready;
        cursor = randomUUID();
      }
      older = page.next ? { token: randomUUID(), native: page.next } : undefined;
      return { items: items(ready), cursor, before: older?.token, partial: !!older || ready.length < page.messages.length };
    },
    async poll(value) {
      if (!cursor || value !== cursor) throw new Error('Invalid OpenCode follow cursor');
      const page = await read();
      if (value !== cursor) throw new Error('OpenCode capture cursor changed');
      const ready = prefix(page.messages);
      const anchor = committed.at(-1);
      const index = anchor ? ready.findIndex(message => message.id === anchor.id) : -1;
      const overlap = ready.slice(0, index + 1);
      const past = committed.slice(-overlap.length);
      if ((anchor && (index < 0 || (!page.next && overlap.length < committed.length) ||
          !overlap.every((message, i) => past[i] && unchanged(message, past[i]!)))) ||
          (!anchor && page.next)) {
        return { items: [{ key: `gap:${value}`, turn: '', kind: 'gap' }], cursor, partial: true };
      }
      const fresh = ready.slice(index + 1);
      committed = ready;
      if (fresh.length) cursor = randomUUID();
      return { items: items(fresh), cursor, partial: ready.length < page.messages.length };
    },
    async close() { close(); },
  };
}

export function createOpenCodeAdapter() {
  return captureAdapter<OpenCodeServerLease>('opencode', VERSION, SESSION_ID, openServer);
}

export const { adapter, attach: attachOpenCodeServer } = createOpenCodeAdapter();
