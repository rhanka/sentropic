/**
 * Private files through nginx (DESIGN sections 6, 7 and 12) — the page survey.
 *
 * Once per start the worker applies the insertion-mark rule to the first
 * 64 KiB of every distinct HTML content of the ready releases of pages that
 * are not deleted, one file at a
 * time, and drops each prefix after use. Only totals, page identifiers and
 * store header names leave this module: no value, title, text or address is
 * ever reported. An empty page counts as served (section 6 answers it with
 * the scripts alone), so it is not a `no-text` case.
 */
import type { FilesReport } from '../app.ts';
import { insertionMark } from '../insertion-mark.ts';

export interface SurveyEntry {
  pageId: string;
  hex: string;
  size: number;
  current: boolean;
  /** No usable size or digest in the manifest: counted in `unread`, never read. */
  unusable?: boolean;
}

export interface PageSurveyDeps {
  list(): Promise<SurveyEntry[]>;
  readPrefix(entry: SurveyEntry, signal?: AbortSignal): Promise<Buffer>;
  report(event: FilesReport): void;
  names(): Iterable<string>;
}

/** A store header name, or `other` when it is not lower-case letters, digits and hyphens within 64 characters. */
export function surveyHeaderName(name: string): string {
  return /^[a-z0-9-]{1,64}$/.test(name) ? name : 'other';
}

const utf16 = (bytes: Buffer) =>
  bytes.length >= 2 && ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff));

export function createPageSurvey(deps: PageSurveyDeps) {
  let stopped = false;
  const halted = (signal?: AbortSignal) => stopped || signal?.aborted === true;

  async function run(signal?: AbortSignal): Promise<void> {
    if (halted(signal)) return;
    const distinct = new Map<string, SurveyEntry>();
    let unread = 0;
    for (const entry of await deps.list()) {
      if (entry.unusable) { unread += 1; continue; }
      if (!distinct.has(entry.hex)) distinct.set(entry.hex, entry);
    }
    let files = 0, ok = 0, utf16Count = 0, noText = 0;
    for (const entry of distinct.values()) {
      if (halted(signal)) return;
      files += 1;
      let bytes: Buffer;
      try {
        bytes = await deps.readPrefix(entry, signal);
      } catch {
        if (halted(signal)) return;
        unread += 1;
        continue;
      }
      if (halted(signal)) return;
      if (bytes.length === 0) ok += 1;
      else if (utf16(bytes)) {
        utf16Count += 1;
        deps.report({ kind: 'no-place', pageId: entry.pageId, reason: 'utf-16', current: entry.current });
      } else if (insertionMark(bytes) === undefined) {
        noText += 1;
        deps.report({ kind: 'no-place', pageId: entry.pageId, reason: 'no-text', current: entry.current });
      } else ok += 1;
    }
    if (halted(signal)) return;
    deps.report({ kind: 'survey', files, ok, utf16: utf16Count, no_text: noText, unread,
      names: [...new Set([...deps.names()].map(surveyHeaderName))].sort() });
  }

  return { run, stop() { stopped = true; } };
}
