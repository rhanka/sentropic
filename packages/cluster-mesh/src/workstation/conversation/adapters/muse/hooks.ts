// SPDX-License-Identifier: Apache-2.0

import { screened } from '../../masking.js';
import type { Item } from '../contract.js';
import type { CaptureLease } from './authority.js';

const MAX_TEXT_BYTES = 12 * 1024;
const RETAINED_FRAMES = 128;

export interface MuseHookFrame {
  /** Contiguous one-based sequence assigned by the authenticated hook publisher. */
  sequence: number;
  /** Main turn ordinal assigned by the publisher from the native hook lifecycle. */
  turn: number;
  payload: unknown;
}

export interface MuseHookLease extends CaptureLease {
  /** A bounded atomic range from one authenticated main-session hook spool.
   * Total sequence includes records already evicted. Read at most limit records
   * before the exclusive boundary, or after it for follow. */
  read(options: { before?: number; after?: number; limit: number },
    signal: AbortSignal): Promise<{ high: number; frames: MuseHookFrame[] }>;
}

export function screenMuseText(raw: string): string {
  const safe = Buffer.byteLength(raw) <= MAX_TEXT_BYTES ? screened(raw) : '';
  return safe && Buffer.byteLength(safe) <= MAX_TEXT_BYTES ? safe : raw ? '[hidden: message too large]' : '';
}

function hook(lease: CaptureLease, frame: MuseHookFrame) {
  const payload = frame.payload as Record<string, unknown> | null;
  if (!Number.isSafeInteger(frame.turn) || frame.turn < 1 || !payload ||
      payload.session_id !== lease.binding.nativeId || payload.cwd !== lease.binding.cwd ||
      payload.agent_id || payload.agent_type) throw new Error('Invalid Muse hook identity');
  const event = payload.hook_event_name;
  if (event === 'CaptureGap') return { event } as const;
  if (event !== 'UserPromptSubmit' && event !== 'Stop') throw new Error('Unexpected Muse hook');
  const raw = event === 'UserPromptSubmit' ? payload.prompt : payload.last_assistant_message;
  if (typeof raw !== 'string') throw new Error('Incomplete Muse hook');
  return { event, text: screenMuseText(raw) } as const;
}

export function project(lease: CaptureLease, frame: MuseHookFrame): Item[] {
  const record = hook(lease, frame);
  const key = String(frame.sequence);
  const turn = String(frame.turn);
  if (record.event === 'CaptureGap') return [
    { key, turn, kind: 'text', text: '[hidden: Muse hook too large]' },
    { key: `${key}:stop`, turn, kind: 'end', reason: 'unknown' },
  ];
  const message: Item = { key, turn, kind: record.event === 'UserPromptSubmit' ? 'user' : 'text', text: record.text };
  return record.event === 'Stop'
    ? [message, { key: `${key}:stop`, turn, kind: 'end', reason: 'unknown' }]
    : [message];
}

export function isCaptureGap(frame: MuseHookFrame): boolean {
  return (frame.payload as { hook_event_name?: unknown } | null)?.hook_event_name === 'CaptureGap';
}

/** Retain completed hooks for the lifetime of an authenticated launcher.
 * Only the launcher's authenticated main-session hook receiver calls publish. */
export function createMuseHookSpool(owner: CaptureLease) {
  const frames: MuseHookFrame[] = [];
  let high = 0;
  let closed = false;
  const lease: MuseHookLease = {
    binding: { ...owner.binding, root: { ...owner.binding.root } },
    async verify(signal) { return !closed && await owner.verify(signal) && !closed; },
    async read({ before, after, limit }, signal) {
      if (!await lease.verify(signal)) throw new Error('Muse hook spool unavailable');
      signal.throwIfAborted();
      if (closed || !Number.isSafeInteger(limit) || limit < 1 || limit > RETAINED_FRAMES) {
        throw new Error('Muse hook spool unavailable');
      }
      const range = after === undefined
        ? frames.filter(frame => before === undefined || frame.sequence < before).slice(-limit)
        : frames.filter(frame => frame.sequence > after).slice(0, limit);
      return { high, frames: structuredClone(range) };
    },
  };
  async function publishBatch(batch: readonly MuseHookFrame[], signal: AbortSignal) {
    if (!(await lease.verify(signal))) throw new Error('Muse hook spool unavailable');
    signal.throwIfAborted();
    const records = batch.map((frame, index) => {
      if (!Number.isSafeInteger(frame.sequence) || frame.sequence !== high + index + 1) {
        throw new Error('Muse hook sequence changed');
      }
      const record = hook(lease, frame);
      const { nativeId, cwd } = lease.binding;
      return { sequence: frame.sequence, turn: frame.turn, payload: {
        session_id: nativeId, cwd, hook_event_name: record.event,
        ...(record.event === 'CaptureGap' ? {} :
          record.event === 'UserPromptSubmit' ? { prompt: record.text } : { last_assistant_message: record.text }),
      } };
    });
    if (closed) throw new Error('Muse hook spool unavailable');
    frames.push(...records);
    high += records.length;
    frames.splice(0, Math.max(0, frames.length - RETAINED_FRAMES));
  }
  return {
    lease, publishBatch,
    publish: (frame: MuseHookFrame, signal: AbortSignal) => publishBatch([frame], signal),
    close() { closed = true; frames.length = 0; },
  };
}
