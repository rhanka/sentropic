/**
 * Parity P0 — small old/new edits on publish.
 *
 * Edits apply to the current release's text files without resending the
 * whole file set. `oldStr` must occur exactly once in the file text; any
 * other count (or an unknown/non-text path) raises a typed `edit_mismatch`
 * before anything is staged, so a failed call changes nothing. The edited
 * files then become the new release through the same commit path.
 */
import { ArtifactOperationError } from './failures.js';

export interface EditableFile {
  readonly path: string;
  readonly mimeType: string;
  /** Decoded text for text mime types; undefined for binary files (not editable). */
  text?: string;
  readonly bytes: Uint8Array;
}

export interface EditOperation {
  readonly path: string;
  readonly oldStr: string;
  readonly newStr: string;
}

function countOccurrences(haystack: string, needle: string): number {
  if (needle.length === 0) return 0;
  let count = 0;
  let index = haystack.indexOf(needle);
  while (index !== -1) {
    count += 1;
    index = haystack.indexOf(needle, index + Math.max(1, needle.length));
  }
  return count;
}

/** One edit operation with its position in the caller's edit list. */
export interface IndexedEditOperation extends EditOperation {
  readonly editIndex?: number;
}

/**
 * Apply edits to a copy of the file list. Throws ArtifactOperationError
 * ('edit_mismatch') on the first violation; the input files are never mutated.
 */
export function applyEdits(files: readonly EditableFile[], edits: readonly EditOperation[]): EditableFile[] {
  const result = files.map((file) => ({ ...file }));
  for (const [editIndex, edit] of edits.entries()) {
    const index = result.findIndex((entry) => entry.path === edit.path);
    if (index === -1) {
      throw new ArtifactOperationError('edit_mismatch', { edit: { path: edit.path, occurrences: -1,
        editIndex, reason: 'file_missing' } });
    }
    result[index] = applyEditsToFile(result[index]!, [{ ...edit, editIndex }]);
  }
  return result;
}

/** UTF-8 byte length of a string without allocating its encoded form. */
function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (const char of text) {
    const codePoint = char.codePointAt(0)!;
    bytes += codePoint < 0x80 ? 1 : codePoint < 0x800 ? 2 : codePoint < 0x10000 ? 3 : 4;
  }
  return bytes;
}

/**
 * M4 (N4) — apply edits to decoded text only, bounding every intermediate
 * result BEFORE it is allocated: an edit whose projected result would exceed
 * `maxBytes` is refused as a budget failure and allocates nothing, even when
 * a later edit would have shrunk the text back inside the bound. The text is
 * the one representation held; no byte copy is made here.
 */
export function applyTextEdits(path: string, text: string, edits: readonly IndexedEditOperation[],
  maxBytes?: number): string {
  let result = text;
  let byteLength = utf8ByteLength(text);
  for (const [position, edit] of edits.entries()) {
    const editIndex = edit.editIndex ?? position;
    const occurrences = countOccurrences(result, edit.oldStr);
    if (occurrences !== 1) {
      throw new ArtifactOperationError('edit_mismatch', { edit: { path: edit.path, occurrences,
        editIndex, reason: occurrences === 0 ? 'missing' : 'ambiguous' } });
    }
    if (maxBytes !== undefined) {
      const projected = byteLength - utf8ByteLength(edit.oldStr) + utf8ByteLength(edit.newStr);
      if (projected > maxBytes) {
        throw new ArtifactOperationError('verification_failed',
          { publicDetails: { asset: { path, reason: 'release budget exceeded' } } });
      }
      byteLength = projected;
    }
    const at = result.indexOf(edit.oldStr);
    result = result.slice(0, at) + edit.newStr + result.slice(at + edit.oldStr.length);
  }
  return result;
}

/**
 * M4 wiring (R1) — apply only this file's edits, one file at a time, so a
 * reference-based resolver can hold the single base file it is editing and
 * drop it before the next. `editIndex` in a refusal is the operation's
 * position in the whole submission when the caller supplies it. The returned
 * file shares the caller's `bytes` reference (never copied); `maxBytes`
 * bounds each intermediate text result before allocation (N4).
 */
export function applyEditsToFile(file: EditableFile, edits: readonly IndexedEditOperation[],
  maxBytes?: number): EditableFile {
  if (edits.length === 0) return { ...file };
  if (file.text === undefined) {
    throw new ArtifactOperationError('edit_mismatch', { edit: { path: file.path, occurrences: -1,
      editIndex: edits[0]!.editIndex ?? 0, reason: 'not_text' } });
  }
  return { ...file, text: applyTextEdits(file.path, file.text, edits, maxBytes) };
}
