/** Fit untrusted text into the closed `sx.event` fields, under the 8 KiB record. */
import { createHash } from 'node:crypto';
import { screened } from './masking.js';

/** Encoded JSON bytes of one text field. The record adds at most 1 KiB around it. */
export const TEXT_FIELD_BYTES = 7_000;

export const wellFormed = (value: string): string => value.replace(/[\ud800-\udfff]/gu, '\ufffd');

/** Bytes of one code point inside a JSON string. */
function encodedSize(code: number): number {
  if (code === 0x22 || code === 0x5c) return 2;
  if (code < 0x20) return code === 8 || code === 9 || code === 10 || code === 12 || code === 13 ? 2 : 6;
  return code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
}

/** End of the longest prefix from `from` that fits, never inside a code point. */
function fitEnd(value: string, from: number, budget: number): number {
  let end = from;
  for (let used = 0; end < value.length;) {
    const point = value.codePointAt(end)!;
    used += encodedSize(point);
    if (used > budget) break;
    end += point > 0xffff ? 2 : 1;
  }
  return end;
}

/** Consecutive pieces. Their concatenation is the whole text. */
export function splitText(value: string, budget = TEXT_FIELD_BYTES): string[] {
  const text = wellFormed(value);
  const pieces: string[] = [];
  for (let from = 0; from < text.length;) {
    const end = fitEnd(text, from, budget);
    if (end === from) throw new RangeError('text budget too small');
    pieces.push(text.slice(from, end));
    from = end;
  }
  return pieces;
}

export type Extract = { text: string; truncated?: true; originalBytes?: number };

/** The beginning of a text that has no continuation record, marked when it is cut. */
export function extractText(value: string, budget = TEXT_FIELD_BYTES): Extract {
  const text = wellFormed(value);
  const end = fitEnd(text, 0, budget);
  if (end === text.length) return { text };
  return { text: text.slice(0, end), truncated: true, originalBytes: Buffer.byteLength(text) };
}

/** The format accepts printable ASCII identifiers of 64 characters at most. */
export function wireId(value: string): string {
  return !value.startsWith('view:') && /^[\x21\x23-\x5b\x5d-\x7e]{1,64}$/.test(value) && screened(value) === value
    ? value : createHash('sha256').update(value).digest('hex').slice(0, 32);
}

export function wireToolName(value: string): string {
  return screened(value).replace(/[^\x21\x23-\x5b\x5d-\x7e]/g, '_').slice(0, 64) || 'tool';
}
