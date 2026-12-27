// SPDX-License-Identifier: Apache-2.0

import { createHash } from 'node:crypto';

type Fields = Record<string, unknown>;
export const obj = (value: unknown): Fields =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Fields : {};
export const array = (value: unknown): unknown[] => {
  if (!Array.isArray(value)) throw new Error('Invalid Vibe history');
  return value;
};
export const digest = (body: string | Buffer) => createHash('sha256').update(body).digest('hex');
export const decode = (body: Buffer): unknown => JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
export const hex = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
export function sequence(value: unknown, minimum = 0): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum) throw new Error('Invalid Vibe sequence');
  return value;
}

const DIGEST_FIELD = Buffer.from(',"record_sha256":"');
const known = new Set(['log_header', 'checkpoint', 'turn', 'command_reserved', 'core_input',
  'action_intent', 'action_result', 'process_operation_dispatched', 'process_state_changed',
  'process_notification_submitted', 'callback_registered', 'callback_resolved', 'receipt_succeeded',
  'receipt_failed', 'projection_advanced', 'projection_delta', 'session_relocated']);

export function journal(bytes: Buffer, first: number, chained = true) {
  let offset = 0;
  let last: string | null = null;
  const records: { type: string; payload: Fields; sequence: number }[] = [];
  for (let newline = bytes.indexOf(10); newline >= 0; newline = bytes.indexOf(10, offset)) {
    const raw = bytes.subarray(offset, newline);
    offset = newline + 1;
    const marker = raw.lastIndexOf(DIGEST_FIELD);
    const end = marker + DIGEST_FIELD.length + 64;
    const record = obj(decode(raw));
    const hash = record.record_sha256;
    if (marker < 0 || raw[end] !== 34 || !hex(hash) ||
      digest(Buffer.concat([raw.subarray(0, marker), raw.subarray(end + 1)])) !== hash ||
      (chained && record.previous_record_sha256 !== last) ||
      record.recovery_journal_record_version !== 1 || record.sequence !== first + records.length ||
      typeof record.type !== 'string' || !known.has(record.type)) throw new Error('Invalid Vibe journal');
    if (records.length === 8192) throw new Error('Vibe capture limit');
    records.push({ type: record.type, payload: obj(record.payload), sequence: first + records.length });
    last = hash;
  }
  return { records, offset };
}

export function projection(snapshot: unknown, entries: unknown[], nativeId: string) {
  const state = obj(snapshot);
  const session = obj(state.session);
  if (state.format !== 'harness.public-session-state/v1' || session.id !== nativeId ||
    session.parentSessionId !== null || (session.rootSessionId !== nativeId && session.rootSessionId !== null)) {
    throw new Error('Unbound Vibe projection');
  }
  return { state, entries };
}

export type Projection = ReturnType<typeof projection>;

export function apply(value: Projection, records: ReturnType<typeof journal>['records'], nativeId: string): Projection {
  let { state, entries } = value;
  for (const { type, payload } of records) {
    if (type === 'projection_advanced') {
      ({ state, entries } = projection(payload.snapshot, array(obj(obj(payload.snapshot).history).entries), nativeId));
    }
    if (type !== 'projection_delta' && type !== 'session_relocated') continue;
    for (const raw of array(payload.delta)) {
      const op = obj(raw);
      switch (op.op) {
        case 'append_entry': entries.push(op.entry); break;
        case 'replace_entry':
        case 'remove_entry': {
          const index = entries.findIndex(entry => obj(entry).id === op.id);
          if (index < 0) throw new Error('Missing Vibe entry');
          if (op.op === 'remove_entry') entries.splice(index, 1);
          else entries[index] = op.entry;
          break;
        }
        case 'set_envelope': state = projection(op.state, entries, nativeId).state; break;
        case 'set_history_entries': entries = array(op.entries); break;
        default: throw new Error('Unknown Vibe projection operation');
      }
    }
  }
  return { state, entries };
}
