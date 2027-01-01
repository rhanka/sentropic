// SPDX-License-Identifier: Apache-2.0
import type { Hand } from '../types.js';
import { decode, locate, readInside, type Folder } from './folder.js';
import { defineHand, result, sha256 } from './hand.js';
import { createMatcher, globSource, literal } from './match.js';
import { byteLength, headBytes, makeVisible, maskText } from './text.js';
import { entriesOf, walk, type WalkEntry } from './walk.js';

/** Fingerprint of each file at the time the model last read or wrote it, by real relative path. */
export type ReadLedger = Map<string, string>;

const MAX_LINE = 2_000, DEFAULT_LINES = 400, MAX_NAMES = 1_000, MAX_MATCHES = 200, SEARCH_MS = 20_000, BODY_BYTES = 60 * 1024;

const shownPath = (rel: string): string => makeVisible(rel || '.');

const nameLine = (entry: WalkEntry, name: string): string =>
  makeVisible(name) + (entry.kind === 'folder' ? '/' : entry.kind === 'link' ? ' (link)' : '') + (entry.secret ? ' (secret: not readable)' : '');

export function createListHand(folder: Folder): Hand {
  return defineHand({
    name: 'list', verb: 'list', asks: 'nothing',
    description: 'Lists a folder of the repository. With `files`, a pattern such as `**/*.spec.ts`, lists matching files in all its folders.',
    properties: { path: { type: 'string', description: 'Folder, the root by default.' }, files: { type: 'string', description: 'File pattern.' } },
    required: [],
    preview: (args) => ({ target: shownPath(locate(folder, String(args['path'] ?? '.')).rel), ...(args['files'] ? { detail: makeVisible(String(args['files'])) } : {}) }),
    async run(args, _verdict, signal) {
      const { rel } = locate(folder, String(args['path'] ?? '.'));
      if (args['files'] === undefined) {
        const lines = entriesOf(folder, rel).map((entry) => nameLine(entry, entry.name));
        return result('ok', lines.length > 0 ? lines.join('\n') : 'The folder is empty.');
      }
      const files = String(args['files']), matches = createMatcher(globSource(files), ''), skipped = new Set<string>(), lines: string[] = [];
      for await (const entry of walk(folder, rel, signal, skipped)) {
        const tested = files.includes('/') ? entry.rel.slice(rel ? rel.length + 1 : 0) : entry.name;
        if (entry.kind === 'folder' || matches([tested]).length === 0) continue;
        if (lines.length === MAX_NAMES) { lines.push(`[... more than ${MAX_NAMES} files: narrow the pattern ...]`); break; }
        lines.push(nameLine(entry, entry.rel));
      }
      return result('ok', `${lines.join('\n') || 'No file matches.'}${notSearched(skipped)}`);
    },
  });
}

const notSearched = (skipped: ReadonlySet<string>): string =>
  skipped.size > 0 ? `\nNot entered: ${[...skipped].sort().join(', ')}. Give one as \`path\` to enter it.` : '';

export function createReadHand(folder: Folder, ledger: ReadLedger): Hand {
  return defineHand({
    name: 'read', verb: 'read', asks: 'nothing',
    description: 'Reads a text file of the repository, with line numbers. Read a file before you edit it. Hidden characters are written <U+200B>; known secret forms are written [masked].',
    properties: {
      path: { type: 'string' },
      from: { type: 'integer', minimum: 1, maximum: 10_000_000, description: 'First line, 1 by default.' },
      lines: { type: 'integer', minimum: 1, maximum: 5_000, description: `Number of lines, ${DEFAULT_LINES} by default.` },
    },
    required: ['path'],
    preview(args) {
      const from = Number(args['from'] ?? 1), count = Number(args['lines'] ?? DEFAULT_LINES);
      return { target: shownPath(locate(folder, String(args['path'])).rel), detail: `${from}-${from + count - 1}` };
    },
    async run(args) {
      const { rel } = locate(folder, String(args['path']));
      const { bytes } = readInside(folder, rel);
      const text = decode(bytes, rel), crlf = text.includes('\r\n');
      const all = maskText(text).split(/\r?\n/);
      if (all.at(-1) === '') all.pop();
      const from = Number(args['from'] ?? 1), wanted = all.slice(from - 1, from - 1 + Number(args['lines'] ?? DEFAULT_LINES));
      const out: string[] = [];
      let size = 0;
      for (const [i, line] of wanted.entries()) {
        const shown = `${from + i}\t${makeVisible(line.length > MAX_LINE ? `${line.slice(0, MAX_LINE)}[... line cut ...]` : line)}`;
        if ((size += byteLength(shown) + 1) > BODY_BYTES) break;
        out.push(shown);
      }
      ledger.set(rel, sha256(bytes));
      const last = from + out.length - 1;
      const head = all.length === 0 ? 'The file is empty.' : out.length === 0 ? `The file has ${all.length} lines.` : `Lines ${from}-${last} of ${all.length}${crlf ? ', CRLF line ends' : ''}.`;
      return { ...result('ok', [head, ...out].join('\n')), truncated: out.length < wanted.length };
    },
  });
}

export function createSearchHand(folder: Folder): Hand {
  return defineHand({
    name: 'search', verb: 'search', asks: 'nothing',
    description: 'Searches a text in the files of the repository, line by line. `regex` makes the text a JavaScript regular expression.',
    properties: {
      text: { type: 'string' }, path: { type: 'string', description: 'File or folder, the root by default.' },
      files: { type: 'string', description: 'File pattern, such as `*.ts`.' },
      regex: { type: 'boolean' }, ignore_case: { type: 'boolean' },
    },
    required: ['text'],
    preview(args) {
      createMatcher(args['regex'] ? String(args['text']) : literal(String(args['text'])), '');
      return { target: `"${makeVisible(headBytes(String(args['text']), 200))}"`, detail: shownPath(locate(folder, String(args['path'] ?? '.')).rel) };
    },
    async run(args, _verdict, signal) {
      const text = String(args['text']), { rel } = locate(folder, String(args['path'] ?? '.'));
      if (text.length === 0 || text.length > 1_000) return result('error', 'a text of 1 to 1000 characters is needed');
      const matches = createMatcher(args['regex'] ? text : literal(text), args['ignore_case'] ? 'i' : '');
      const glob = args['files'] === undefined ? null : String(args['files']);
      const named = glob === null ? null : createMatcher(globSource(glob), '');
      const skipped = new Set<string>(), lines: string[] = [], end = Date.now() + SEARCH_MS;
      let files = 0, stop = '';
      for await (const file of filesOf(folder, rel, signal, skipped)) {
        if (named && named([glob!.includes('/') ? file : file.slice(file.lastIndexOf('/') + 1)]).length === 0) continue;
        if (Date.now() > end) { stop = '\n[... stopped after 20 seconds: narrow the search ...]'; break; }
        let content: string;
        try { content = decode(readInside(folder, file).bytes, file); } catch { continue; }
        if (matches(content.split(/\r?\n/)).length === 0) continue;
        // Matched again after masking: a search must not tell whether a masked value holds the text.
        const masked = maskText(content).split(/\r?\n/), found = matches(masked);
        if (found.length > 0) files += 1;
        for (const i of found) lines.push(`${makeVisible(file)}:${i + 1}: ${makeVisible(masked[i]!.trim().slice(0, 300))}`);
        if (lines.length >= MAX_MATCHES) { stop = `\n[... more than ${MAX_MATCHES} matches: narrow the search ...]`; break; }
      }
      const cut = lines.slice(0, MAX_MATCHES);
      const head = lines.length === 0 ? 'No match.' : `${cut.length} lines in ${files} files.`;
      return { ...result('ok', `${[head, ...cut].join('\n')}${stop}${notSearched(skipped)}`), truncated: stop !== '' };
    },
  });
}

async function* filesOf(folder: Folder, rel: string, signal: AbortSignal, skipped: Set<string>): AsyncGenerator<string> {
  let isFolder = true;
  try { entriesOf(folder, rel); } catch { isFolder = false; }
  if (!isFolder) { yield rel; return; }
  for await (const entry of walk(folder, rel, signal, skipped)) if (entry.kind === 'file' && !entry.secret) yield entry.rel;
}
