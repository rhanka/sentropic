import { secretField } from './secret-assignments.js';
import type { Passage } from './secret-arguments.js';

type Cell = Passage & { value: string };
const field = (cell: Cell) => cell.value.replace(/^["'\x60*]{1,4}|["'\x60*]{1,4}$/g, '').trim();

// Offsets are in the original string. Quoted CSV fields may contain
// commas, doubled quotes and line breaks. Markdown has escaped pipes.
function row(text: string, start: number, separator: string) {
  const cells: Cell[] = [];
  let quote = false, leading = true, from = start;
  const pipe = separator === '|';
  for (let i = start; ; i++) {
    const c = text[i];
    if (pipe && c === '\\' && text[i + 1] === '|') { i++; continue; }
    if (!pipe && c === '"' && (quote || leading)) {
      if (quote && text[i + 1] === '"') i++;
      else quote = !quote;
    }
    if (c !== ' ' && c !== '\t') leading = false;
    if (c !== undefined && (quote || (c !== separator && c !== '\n'))) continue;
    const part = text.slice(from, i);
    const value = part.trim();
    const left = i - part.trimStart().length;
    if (!(pipe && !value && (from === start || c !== separator))) {
      if (cells.length >= 4096) throw new RangeError();
      cells.push({ from: left, to: left + value.length, value });
    }
    if (c !== separator) return { cells, end: i };
    from = i + 1;
    leading = true;
  }
}

type Header = { separator: string; columns: boolean[]; divider: boolean };
export function* tableSecrets(text: string): Generator<Passage & { pending?: boolean }> {
  if (!text.includes('\n') || !/[,|;]/.test(text)) return;
  let header: Header | undefined;
  for (let start = 0; start < text.length;) {
    const newline = text.indexOf('\n', start);
    const line = text.slice(start, newline < 0 ? undefined : newline);
    const separator = header?.separator ?? (line.includes('|') ? '|' : line.includes(',') ? ',' : ';');
    if (!header && (newline < 0 || !line.includes(separator))) { start = newline < 0 ? text.length : newline + 1; continue; }
    const { cells, end } = row(text, start, separator);
    if (header && end === text.length) yield { from: start, to: start, pending: true };
    start = end + 1;
    if (!header) {
      if (cells.length < 2) continue;
      const columns = cells.map(cell => secretField.test(field(cell)));
      if (columns.some(Boolean) || separator === '|') header = { separator, columns, divider: separator === '|' };
      continue;
    }
    if (cells.length !== header.columns.length) { header = undefined; continue; }
    if (header.divider) {
      if (!cells.every(cell => /^:?-+:?$/.test(cell.value))) header = undefined;
      else header.divider = false;
      continue;
    }
    const named = separator === '|' && secretField.test(field(cells[0]!));
    for (let i = 0; i < cells.length; i++) {
      if (header.columns[i] || (named && i === 1)) yield cells[i]!;
    }
  }
}
