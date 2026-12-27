// SPDX-License-Identifier: Apache-2.0

import { randomUUID } from 'node:crypto';
import type { Binding, Caps, Item, Page, Source } from '../contract.js';
import type { List, Read } from './files.js';
import { digest } from './journal.js';
import type { Owner } from './process.js';
import { project } from './project.js';
import { load } from './store.js';

const PAGE_SIZE = 64;

export async function openSource(
  binding: Binding, external: AbortSignal, ports: { read: Read; list: List },
  owner: (binding: Binding, signal: AbortSignal) => Promise<Owner>,
): Promise<Source> {
  binding = { ...binding, root: { ...binding.root } };
  const lifetime = new AbortController();
  const signal = lifetime.signal;
  const abort = () => lifetime.abort(external.reason);
  external.throwIfAborted();
  external.addEventListener('abort', abort, { once: true });
  const verify = () => owner(binding, signal);
  async function capture(prior?: Awaited<ReturnType<typeof load>>['watermark']) {
    const raw = await load(await verify(), ports, signal, prior);
    const scope = JSON.stringify([binding.root.sid, binding.root.identity, binding.sourceKey]);
    const result = project(raw, binding.nativeId, scope);
    await verify();
    return { ...result, watermark: raw.watermark, continuous: raw.continuous };
  }
  const session = randomUUID();
  let revision = 0;
  let live: Awaited<ReturnType<typeof capture>> | undefined;
  let history: { snapshot: NonNullable<typeof live>; cursor: string } | undefined;
  let cursor = '';
  let available = true;
  let queue = Promise.resolve();
  signal.addEventListener('abort', () => { live = history = undefined; }, { once: true });

  function ordered<T>(work: () => Promise<T>): Promise<T> {
    const operation = queue.then(() => {
      signal.throwIfAborted();
      return work();
    });
    queue = operation.then(() => {}, () => {});
    return operation;
  }
  function gap(): Page {
    live = history = undefined;
    available = false;
    cursor = `${session}:${++revision}`;
    return { items: [{ key: digest(cursor).slice(0, 32), turn: digest(session).slice(0, 32), kind: 'gap' }],
      cursor, partial: true };
  }
  function page(end: number): Page {
    if (!history) throw new Error('Vibe history unavailable');
    const { items, partial } = history.snapshot;
    let start = Math.max(0, end - PAGE_SIZE);
    if (items[start]?.kind === 'result') --start;
    return { items: items.slice(start, end).map(item => ({ ...item })), cursor: history.cursor,
      ...(start ? { before: `${history.cursor}:${start}` } : {}), partial: partial || start > 0 };
  }
  try { await verify(); }
  catch (error) {
    external.removeEventListener('abort', abort);
    throw error;
  }
  const source: Source = {
    caps(): Caps {
      const enabled = available && !signal.aborted;
      return { history: enabled, follow: enabled, pieces: false, waits: false, context: false, reply: false, typed: false };
    },
    summary: () => ordered(async () => {
      try { return (await capture()).summary; }
      catch { signal.throwIfAborted(); return { state: 'unknown' }; }
    }),
    snapshot: before => ordered(async () => {
      if (before !== undefined) {
        const offset = Number(before.slice(before.lastIndexOf(':') + 1));
        if (!history || !Number.isSafeInteger(offset) || offset <= 0 || offset >= history.snapshot.items.length ||
          before !== `${history.cursor}:${offset}`) throw new Error('Invalid Vibe history cursor');
        try {
          const latest = await capture(history.snapshot.watermark);
          if (!extendsHistory(latest, history.snapshot.items)) return gap();
        } catch { signal.throwIfAborted(); return gap(); }
        return page(offset);
      }
      try {
        live = await capture();
        cursor = `${session}:${++revision}`;
        available = true;
        history = { snapshot: live, cursor };
        return page(live.items.length);
      } catch { signal.throwIfAborted(); return gap(); }
    }),
    poll: after => ordered(async () => {
      if (!live || after !== cursor) return gap();
      try {
        const next = await capture(live.watermark);
        const offset = live.items.length;
        if (!extendsHistory(next, live.items) || next.items.length - offset > PAGE_SIZE) return gap();
        live = next;
        const items = next.items.slice(offset).map(item => ({ ...item }));
        if (items.length) cursor = `${session}:${++revision}`;
        return { items, cursor, partial: next.partial };
      } catch { signal.throwIfAborted(); return gap(); }
    }),
    async close() {
      external.removeEventListener('abort', abort);
      lifetime.abort();
      await queue;
    },
  };
  return source;
}

function extendsHistory(next: { continuous: boolean; items: Item[] }, prior: Item[]) {
  return next.continuous && prior.every((item, i) => JSON.stringify(item) === JSON.stringify(next.items[i]));
}
