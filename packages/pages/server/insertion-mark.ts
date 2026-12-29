/**
 * Private files through nginx (contract `private-files/1`) — the insertion mark of a page.
 *
 * The place stays `readerAgentInsertion`: an offset N from the first 64 KiB.
 * The mark mirrors the proven bench text (DESIGN section 6): the longest
 * usable text of at most 64 bytes ending at N, else the longest usable text
 * starting at N, when its first occurrence in the page is at that place; a
 * shorter text than a failed candidate appears at least as early, so the
 * search moves to the other side instead of shrinking. Usable means 1 to 64
 * bytes, no control character, no space at either end. Comparison folds
 * ASCII letters only, as nginx `sub_filter` does. A UTF-8 byte order mark
 * is skipped; UTF-16 pages are refused by their first bytes (their caller
 * answers 422 and counts them, C17). No usable text means undefined: the
 * page is never sent without the scripts.
 */
import { readerAgentInsertion } from './router.ts';

/** `after` says on which side of the place Find lies: false = Find ends at `offset`, true = Find starts at `offset`. */
export interface InsertionMark { offset: number; find: Buffer; after: boolean; }

const MAX_FIND = 64;

function foldAscii(bytes: Buffer): Buffer {
  const folded = Buffer.from(bytes);
  for (let i = 0; i < folded.length; i++) {
    const byte = folded[i];
    if (byte >= 0x41 && byte <= 0x5a) folded[i] = byte + 0x20;
  }
  return folded;
}

function usable(bytes: Buffer, start: number, end: number): boolean {
  if (end <= start || bytes[start] === 0x20 || bytes[end - 1] === 0x20) return false;
  for (let i = start; i < end; i++) if (bytes[i] < 0x20 || bytes[i] === 0x7f) return false;
  return true;
}

/** Mark at a known byte offset, by the bench text rule above. */
export function findInsertionMark(bytes: Buffer, offset: number): InsertionMark | undefined {
  if (offset < 0 || offset > bytes.length) return undefined;
  const folded = foldAscii(bytes);
  for (const after of [false, true]) {
    for (let size = MAX_FIND; size >= 1; size--) {
      const start = after ? offset : offset - size;
      const from = Math.max(0, start);
      const to = Math.min(bytes.length, start + size);
      if (to - from < size || !usable(bytes, from, to)) continue;
      if (folded.indexOf(folded.subarray(from, to)) === start) {
        // Own backing store: a pool slice would retain Node's shared 8 KiB pool for 24 hours.
        const find = Buffer.allocUnsafeSlow(to - from);
        find.set(bytes.subarray(from, to));
        return { offset, find, after };
      }
      break; // a shorter text appears at least as early
    }
  }
  return undefined;
}

/** UTF-16, known by its first two bytes. */
export const isUtf16 = (bytes: Buffer) => /^(?:fffe|feff)$/.test(bytes.subarray(0, 2).toString('hex'));

/** Mark of a page prefix; UTF-16 refused by its first bytes, UTF-8 BOM skipped. */
export function insertionMark(bytes: Buffer): InsertionMark | undefined {
  if (isUtf16(bytes)) return undefined;
  const prefix = bytes.subarray(0, 3).toString('hex');
  const bom = prefix === 'efbbbf' ? 3 : 0;
  // The place sits in the first 64 KiB and Find reaches at most 64 bytes past it:
  // fold and search only that window, never the whole page.
  const window = bytes.subarray(bom, bom + 64 * 1024 + 64);
  const mark = findInsertionMark(window, readerAgentInsertion(bytes).offset - bom);
  return mark === undefined ? undefined : { offset: mark.offset + bom, find: mark.find, after: mark.after };
}
