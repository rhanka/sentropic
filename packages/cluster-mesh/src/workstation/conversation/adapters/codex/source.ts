// SPDX-License-Identifier: Apache-2.0

import { createHmac, randomBytes } from 'node:crypto';
import type { FileHandle } from 'node:fs/promises';
import type { Binding, Caps, Page, Source } from '../contract.js';
import { readBack, readRange } from '../../transcript-file.js';
import { digest, project, readMarker } from './rollout.js';

const WINDOW = 1024 * 1024;
const RECORDS = 128;
const CAPS: Caps = { history: true, follow: true, pieces: false, waits: false,
  context: false, reply: false, typed: false };

/** The two functions that know the records of one tool. */
export type Projector = { readMarker: typeof readMarker; project: typeof project };

type Read = <T>(use: (fd: FileHandle, size: number) => Promise<T>) => Promise<T>;

export function rolloutSource(binding: Binding, abort: AbortController, read: Read, now: () => number,
  projector: Projector = { readMarker, project }): Source {
  const { signal } = abort;
  let pending: Promise<unknown> = Promise.resolve();
  let maximumSize = 0;
  let liveCursor = '';
  const secret = randomBytes(32);

  function serial<T>(work: () => Promise<T>) {
    const result = pending.then(work);
    pending = result.catch(() => undefined);
    return result;
  }

  const sign = (value: string) => createHmac('sha256', secret).update(value).digest('hex');

  function unpack(cursor: string, type: 'history' | 'follow') {
    if (cursor.length > 160) throw new Error('Invalid Codex cursor');
    const [kind, offset, hash, mac, extra] = cursor.split(':');
    if (kind !== type || !/^(0|[1-9]\d{0,14})$/.test(offset ?? '') || extra !== undefined ||
        sign(`${kind}:${offset}:${hash}`) !== mac) throw new Error('Invalid Codex cursor');
    return { offset: Number(offset), hash };
  }

  async function bytes(fd: FileHandle, start: number, end: number) {
    signal.throwIfAborted();
    const data = await readRange(fd, start, end);
    signal.throwIfAborted();
    if (data.length !== end - start) throw new Error('Codex rollout changed');
    return data;
  }

  const anchor = async (fd: FileHandle, end: number) => digest(await bytes(fd, Math.max(0, end - 256), end));

  async function cursor(fd: FileHandle, end: number, type: 'history' | 'follow') {
    const value = `${type}:${end}:${await anchor(fd, end)}`;
    return `${value}:${sign(value)}`;
  }

  async function scan(mode: 'latest' | 'older' | 'follow', token?: string) {
    signal.throwIfAborted();
    const position = token === undefined ? undefined : unpack(token, mode === 'older' ? 'history' : 'follow');
    const deadline = now() + 2000;
    const expired = () => signal.aborted || now() >= deadline;
    return read(async (fd, size) => {
      if (size < maximumSize || (position &&
          (position.offset > size || await anchor(fd, position.offset) !== position.hash))) {
        throw new Error('Codex rollout changed');
      }
      maximumSize = size;
      let start: number;
      let end: number;
      const lines: { start: number; text: string }[] = [];
      if (mode === 'follow' && position) {
        start = end = position.offset;
        const data = await bytes(fd, start, Math.min(size, start + WINDOW));
        for (let from = 0; lines.length < RECORDS;) {
          const newline = data.indexOf(10, from);
          if (newline < 0) break;
          lines.push({ start: start + from, text: data.subarray(from, newline).toString('utf8') });
          from = newline + 1;
          end = start + from;
        }
        if (end === start && data.length === WINDOW) throw new Error('Codex rollout record exceeds read budget');
        if (end === start) return { items: [], state: 'unknown' as const, cursor: token!, partial: false };
      } else {
        const tail = position ? undefined : await bytes(fd, Math.max(0, size - WINDOW), size);
        if (tail && tail.lastIndexOf(10) === -1) throw new Error('Missing Codex rollout boundary');
        end = position?.offset ?? size - tail!.length + tail!.lastIndexOf(10) + 1;
        const page = await readBack(fd, end, line => {
          if (line.oversized) throw new Error('Codex rollout record exceeds read budget');
          lines.push(line);
          return lines.length < RECORDS;
        }, WINDOW, expired);
        if (page.fragment) throw new Error('Missing Codex rollout boundary');
        start = page.before;
        lines.reverse();
      }
      let seed: ReturnType<typeof readMarker>;
      if (start > 0) {
        await readBack(fd, start, line => {
          if (line.oversized) return false;
          seed = projector.readMarker(line.text);
          return !seed;
        }, WINDOW, expired);
      }
      const view = projector.project(lines, seed ?? { state: 'unknown' }, binding.sourceKey, binding.nativeId);
      const before = mode !== 'follow' && start > 0 ? await cursor(fd, start, 'history') : undefined;
      const next = mode === 'older' ? liveCursor : await cursor(fd, end, 'follow');
      if (expired()) throw new Error('Codex rollout read stopped');
      return { ...view, cursor: next, before, partial: view.partial || before !== undefined };
    });
  }

  async function page(mode: 'latest' | 'older' | 'follow', token?: string): Promise<Page> {
    if (token !== undefined) unpack(token, mode === 'older' ? 'history' : 'follow');
    try {
      const { state: _, ...page } = await scan(mode, token);
      if (mode === 'latest') liveCursor = page.cursor;
      return page;
    } catch {
      abort.abort();
      return { items: [{ kind: 'gap', key: 'codex-gap', turn: 'codex-gap' }], cursor: '', partial: true };
    }
  }

  return {
    caps: () => signal.aborted ? { ...CAPS, history: false, follow: false } : { ...CAPS },
    summary: () => serial(async () => {
      try {
        const view = await scan('latest');
        const line = view.items.reverse().find(item => item.kind === 'text' || item.kind === 'user');
        return { state: view.state, ...(line && 'text' in line ? { line: line.text.split('\n', 1)[0].slice(0, 240) } : {}) };
      } catch {
        abort.abort();
        return { state: 'unknown' };
      }
    }),
    snapshot: before => serial(() => page(before === undefined ? 'latest' : 'older', before)),
    poll: token => serial(() => page('follow', token)),
    close: async () => { abort.abort(); await pending; },
  };
}
