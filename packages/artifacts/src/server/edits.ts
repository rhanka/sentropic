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

/**
 * M4 wiring (R1) — apply only this file's edits, one file at a time, so a
 * reference-based resolver can hold the single base file it is editing and
 * drop it before the next. `editIndex` in a refusal is the operation's
 * position in the whole submission when the caller supplies it.
 */
export function applyEditsToFile(file: EditableFile, edits: readonly IndexedEditOperation[]): EditableFile {
  const result = { ...file };
  for (const [position, edit] of edits.entries()) {
    const editIndex = edit.editIndex ?? position;
    if (result.text === undefined) {
      throw new ArtifactOperationError('edit_mismatch', { edit: { path: edit.path, occurrences: -1,
        editIndex, reason: 'not_text' } });
    }
    const occurrences = countOccurrences(result.text, edit.oldStr);
    if (occurrences !== 1) {
      throw new ArtifactOperationError('edit_mismatch', { edit: { path: edit.path, occurrences,
        editIndex, reason: occurrences === 0 ? 'missing' : 'ambiguous' } });
    }
    result.text = result.text.slice(0, result.text.indexOf(edit.oldStr)) + edit.newStr +
      result.text.slice(result.text.indexOf(edit.oldStr) + edit.oldStr.length);
  }
  return result;
}
