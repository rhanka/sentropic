// SPDX-License-Identifier: Apache-2.0

import type { Caps, Source } from '../contract.js';
import { captureAdapter, sourceLifetime, type Verify } from './authority.js';
import { isCaptureGap, project, type MuseHookLease } from './hooks.js';

export { createMuseHookSpool, type MuseHookFrame, type MuseHookLease } from './hooks.js';

const VERSION = '1.5.5-R11585.1';
const PAGE = 32;
const CAPS: Caps = {
  history: true, follow: true, pieces: false, waits: false, context: false, reply: false, typed: false,
};

function cursor(value: string): number {
  const result = Number(value);
  if (!Number.isSafeInteger(result) || result < 0 || String(result) !== value) throw new Error('Invalid Muse cursor');
  return result;
}

function openHooks(lease: MuseHookLease, verify: Verify, parent: AbortSignal): Source {
  const { signal, check, close } = sourceLifetime(parent, verify, 'Muse capture authority lost');
  let liveCursor: string | undefined;
  const older = new Set<string>();
  signal.addEventListener('abort', () => { liveCursor = undefined; older.clear(); }, { once: true });

  async function read(range: { before?: number; after?: number }) {
    await check();
    const page = await lease.read({ ...range, limit: PAGE }, signal);
    await check();
    if (!Number.isSafeInteger(page.high) || page.high < 0 || page.frames.length > PAGE) {
      throw new Error('Invalid Muse hook watermark');
    }
    const first = page.frames[0]?.sequence;
    const last = page.frames.at(-1)?.sequence;
    if (first !== undefined && (!Number.isSafeInteger(first) || first < 1 ||
        page.frames.some((frame, index) => frame.sequence !== first + index) ||
        last! > page.high || (range.before !== undefined && last! >= range.before))) {
      throw new Error('Invalid Muse hook range');
    }
    return { ...page, first, last };
  }

  return {
    caps: () => ({ ...CAPS }),
    async summary() {
      const page = await read({});
      const frame = page.frames.at(-1);
      const line = frame?.sequence === page.high ? project(lease, frame)[0] : undefined;
      return { state: 'unknown', ...(line && 'text' in line ? { line: line.text } : {}) };
    },
    async snapshot(before) {
      if (before !== undefined && !older.delete(before)) throw new Error('Invalid Muse history cursor');
      const current = liveCursor;
      const boundary = before === undefined ? undefined : cursor(before);
      const page = await read({ before: boundary });
      const expected = boundary === undefined ? page.high : boundary - 1;
      const complete = expected === 0 || page.last === expected;
      const next = complete && page.first && page.first > 1 ? String(page.first) : undefined;
      const items = complete ? page.frames.flatMap(frame => project(lease, frame)) : [];
      if (current !== liveCursor) throw new Error('Muse capture cursor changed');
      if (before === undefined) liveCursor = String(page.high);
      older.clear();
      if (next) older.add(next);
      return {
        items, cursor: liveCursor!, before: next,
        partial: !complete || !!next || page.frames.some(isCaptureGap),
      };
    },
    async poll(value) {
      if (value !== liveCursor) throw new Error('Invalid Muse follow cursor');
      const after = cursor(value);
      const page = await read({ after });
      if (value !== liveCursor) throw new Error('Muse capture cursor changed');
      if (after > page.high || (after < page.high && page.first !== after + 1) ||
          (after === page.high && page.frames.length)) {
        return { items: [{ key: `gap:${value}`, turn: '', kind: 'gap' }], cursor: value, partial: true };
      }
      const next = page.last ?? after;
      const items = page.frames.flatMap(frame => project(lease, frame));
      liveCursor = String(next);
      return { items, cursor: liveCursor, partial: next < page.high || page.frames.some(isCaptureGap) };
    },
    async close() { close(); },
  };
}

export function createMuseAdapter() {
  return captureAdapter<MuseHookLease>('muse', VERSION, /^[a-z\d][a-z\d_-]{7,127}$/i, openHooks);
}

export const { adapter, attach: attachMuseHooks } = createMuseAdapter();
