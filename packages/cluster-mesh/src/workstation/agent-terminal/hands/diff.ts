// SPDX-License-Identifier: Apache-2.0
type Op = readonly [kind: ' ' | '-' | '+', line: string];

/** Above this product, a changed zone is shown as removed then added: the same change, in more lines. */
const MAX_CELLS = 4_000_000;
const NO_END = '\n\\ No newline at end of file';

const linesOf = (text: string): string[] => {
  if (text === '') return [];
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  else lines[lines.length - 1] += NO_END;
  return lines;
};

function changes(a: readonly string[], b: readonly string[]): Op[] {
  if (a.length * b.length > MAX_CELLS) return [...a.map((l): Op => ['-', l]), ...b.map((l): Op => ['+', l])];
  const width = b.length + 1, common = new Uint32Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      common[i * width + j] = a[i] === b[j] ? common[(i + 1) * width + j + 1]! + 1
        : Math.max(common[(i + 1) * width + j]!, common[i * width + j + 1]!);
    }
  }
  const ops: Op[] = [];
  let i = 0, j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) { ops.push([' ', a[i]!]); i += 1; j += 1; }
    else if (i < a.length && (j === b.length || common[(i + 1) * width + j]! >= common[i * width + j + 1]!)) ops.push(['-', a[i++]!]);
    else ops.push(['+', b[j++]!]);
  }
  return ops;
}

export interface TextDiff { readonly text: string; readonly added: number; readonly removed: number }

/** Unified diff with three lines around each change. Every changed line is in it, whatever its size. */
export function unifiedDiff(before: string, after: string, context = 3): TextDiff {
  const a = linesOf(before), b = linesOf(after);
  let start = 0, end = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end += 1;
  const ops: Op[] = [...a.slice(0, start).map((l): Op => [' ', l]),
    ...changes(a.slice(start, a.length - end), b.slice(start, b.length - end)), ...a.slice(a.length - end).map((l): Op => [' ', l])];
  const changed = ops.flatMap(([kind], i) => (kind === ' ' ? [] : [i]));
  const out: string[] = [];
  let added = 0, removed = 0, oldLine = 1, newLine = 1, next = 0;
  for (let c = 0; c < changed.length;) {
    let last = c;
    while (last + 1 < changed.length && changed[last + 1]! - changed[last]! <= context * 2 + 1) last += 1;
    const from = Math.max(next, changed[c]! - context), to = Math.min(ops.length, changed[last]! + context + 1);
    for (; next < from; next += 1) { oldLine += 1; newLine += 1; }
    const hunk = ops.slice(from, to), olds = hunk.filter(([k]) => k !== '+').length, news = hunk.filter(([k]) => k !== '-').length;
    out.push(`@@ -${olds ? oldLine : oldLine - 1},${olds} +${news ? newLine : newLine - 1},${news} @@`, ...hunk.map(([k, l]) => k + l));
    added += hunk.filter(([k]) => k === '+').length;
    removed += hunk.filter(([k]) => k === '-').length;
    oldLine += olds; newLine += news; next = to; c = last + 1;
  }
  return { text: out.join('\n'), added, removed };
}
