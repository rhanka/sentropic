import type { ChatArgument, ChatLine } from '../ds/contract.ts';
import { plain } from './model.ts';
import type { Fields } from './reader.ts';

const FILES = ['file_path', 'notebook_path'];
/** The margin of the last level that is listed, at two signs for each. A person reads no further down. */
const DEEPEST = 16;
const isObject = (value: unknown): value is Fields => typeof value === 'object' && value !== null;

/**
 * The arguments of a call. Their end can be missing, because it was cut or because it is on its way: an
 * unfinished text stops there. A name without its value goes away, and so does a number that can go on.
 */
function read(json: string): unknown {
  const ends: string[] = [];
  let depth = 0;
  // The last place after which nothing opens. What closes below it is still in `ends`.
  let whole = { to: 0, depth };
  let to = json.length;
  let quoted = false;
  for (let at = 0; at < json.length; at++) {
    const sign = json[at];
    if (quoted && sign === '\\') {
      const last = at + (json[at + 1] === 'u' ? 5 : 1);
      if (last >= json.length) to = at;
      at = last;
    } else if (sign === '"') quoted = !quoted;
    else if (quoted) continue;
    else if (sign === '}' || sign === ']') depth = Math.max(0, depth - 1);
    else if (sign === ',') whole = { to: at, depth };
    else if (sign === '{' || sign === '[') {
      ends[depth++] = sign === '{' ? '}' : ']';
      whole = { to: at + 1, depth };
    }
  }
  const closed = (text: string, levels: number) => text + ends.slice(0, levels).reverse().join('');
  const texts = [closed(json.slice(0, whole.to), whole.depth)];
  if (quoted || !/\d$/.test(json)) texts.unshift(closed(json.slice(0, to) + (quoted ? '"' : ''), depth));
  for (const text of texts) {
    try { return JSON.parse(text); } catch { /* the last name has no value */ }
  }
  return undefined;
}

const linesOf = (text: string, change?: ChatLine['change']): ChatLine[] =>
  text ? text.split('\n').map((line) => ({ text: line, ...(change ? { change } : {}) })) : [];

/** The lines that go, then the ones that come, between those that stay. */
function changeOf(before: string, after: string): ChatLine[] {
  const [old, now] = [linesOf(before, 'removed'), linesOf(after, 'added')];
  const most = Math.min(old.length, now.length);
  let [head, tail] = [0, 0];
  while (head < most && old[head].text === now[head].text) head++;
  while (tail < most - head && old.at(-1 - tail)!.text === now.at(-1 - tail)!.text) tail++;
  const stay = (lines: readonly ChatLine[]) => lines.map(({ text }) => ({ text }));
  return [
    ...stay(now.slice(0, head)), ...old.slice(head, old.length - tail),
    ...now.slice(head, now.length - tail), ...stay(now.slice(now.length - tail)),
  ];
}

/** A value inside another one, as a person writes a list: no brace, no quote. */
const listed = (value: unknown, margin = ''): string => !isObject(value) ? String(value) : Object.entries(value).map(([name, inner]) =>
  margin + (Array.isArray(value) ? '-' : name + ':') + (!isObject(inner) ? ' ' + String(inner)
    : margin.length < DEEPEST ? '\n' + listed(inner, margin + '  ') : ' …')).join('\n');

/** What a call asks for, made to be read: its file first, a change line by line. `file` names the file in the language of the page. */
export function requestOf(json: string, file: string): readonly ChatArgument[] {
  const parts: ChatArgument[] = [];
  const add = (value: unknown, name?: string) => {
    const text = plain(listed(value));
    parts.push({ ...(name ? { name } : {}), ...(text.includes('\n') ? { lines: linesOf(text) } : { text }) });
  };
  function tell({ old_string: before, new_string: after, replace_all: everywhere, ...others }: Fields) {
    for (const name of FILES) if (others[name] !== undefined) add(others[name], file);
    for (const [name, value] of Object.entries(others)) if (!FILES.includes(name)) add(value, plain(name));
    if (everywhere) add(everywhere, 'replace_all');
    if (before !== undefined || after !== undefined) parts.push({ lines: changeOf(plain(listed(before ?? '')), plain(listed(after ?? ''))) });
  }
  const args = read(json);
  if (isObject(args)) {
    const { edits, ...call } = args;
    if (Array.isArray(edits)) for (const edit of [call, ...edits]) tell(isObject(edit) ? edit : { edit });
    else tell(args);
  } else if (json) add(json);
  return parts;
}
