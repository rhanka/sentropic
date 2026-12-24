import type { ChatArgument, ChatChoice, ChatLine } from '../ds/contract.ts';
import { exact, plain } from './model.ts';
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

/** A text of one line stands next to its name. */
const argument = (text: string, name?: string): ChatArgument => ({ ...(name ? { name } : {}), ...(text.includes('\n') ? { lines: linesOf(text) } : { text }) });

/** What a call asks for, made to be read: its file first, a change line by line. `file` names the file in the language of the page. */
export function requestOf(json: string, file: string): readonly ChatArgument[] {
  const parts: ChatArgument[] = [];
  const add = (value: unknown, name?: string) => { parts.push(argument(plain(listed(value)), name)); };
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

/** What makes a request wider is read before the rest, unless it is off. */
const WIDENS = ['dangerouslyDisableSandbox', 'run_in_background', 'replace_all'];
/** The requests that are answered here: the texts that each one needs, then all that it can say more. */
const ANSWERED = new Map<string, readonly [texts: readonly string[], more: readonly string[]]>([
  ['Bash', [['command'], ['description', 'timeout', 'run_in_background', 'dangerouslyDisableSandbox']]],
  ['Edit', [['file_path', 'old_string', 'new_string'], ['replace_all']]],
  ['Write', [['file_path', 'content'], []]],
  ['WebFetch', [['url', 'prompt'], ['offset']]],
]);

/** A request on a card with buttons: the whole of it, and the options of a question. */
export interface Asked { readonly args: readonly ChatArgument[]; readonly options?: readonly ChatChoice[] }

const simple = (value: unknown) => ['string', 'number', 'boolean'].includes(typeof value);
/** These texts are there, and nothing that this page does not know. */
const holds = (value: unknown, texts: readonly string[], more: readonly string[]): value is Fields => isObject(value) &&
  texts.every((name) => typeof value[name] === 'string') && Object.keys(value).every((name) => texts.includes(name) || more.includes(name));

/** One question with one choice. Its options keep their order: an answer names the place of one of them. */
function questionOf(asked: unknown): Asked | undefined {
  if (!holds(asked, ['question'], ['header', 'multiSelect', 'options']) || (asked.multiSelect ?? false) !== false) return undefined;
  const { question, header = '', options } = asked;
  if (typeof header !== 'string' || !Array.isArray(options) || !options.length) return undefined;
  const choices = options.map((option: unknown, at) => holds(option, ['label'], ['description']) && simple(option.description ?? '')
    ? { value: String(at), label: exact(String(option.label)), description: exact(String(option.description ?? '')) } : undefined);
  return choices.includes(undefined) ? undefined : { args: [argument(exact(String(question)), exact(header))], options: choices as ChatChoice[] };
}

/**
 * A request that is answered here, read as it is: nothing is mended, and nothing is left out. One that holds anything
 * else than what this page shows is answered in the terminal.
 */
export function askedOf(tool: string, json: string, file: string): Asked | undefined {
  let args: unknown;
  try { args = JSON.parse(json); } catch { return undefined; }
  if (tool === 'AskUserQuestion') return holds(args, [], ['questions']) && Array.isArray(args.questions) && args.questions.length === 1 ? questionOf(args.questions[0]) : undefined;
  const [texts, more] = ANSWERED.get(tool) ?? [];
  if (!texts || !holds(args, texts, more!) || !Object.values(args).every(simple)) return undefined;
  const { old_string: before, new_string: after, ...request } = args;
  const names = Object.keys(request);
  const wide = WIDENS.filter((name) => (request[name] ?? false) !== false);
  const said = (name: string) => argument(exact(String(request[name])), FILES.includes(name) ? file : name);
  return { args: [
    ...wide.map(said), ...texts.filter((name) => names.includes(name)).map(said),
    ...(before === undefined ? [] : [{ lines: changeOf(exact(String(before)), exact(String(after))) }]),
    ...names.filter((name) => !texts.includes(name) && !wide.includes(name)).map(said),
  ] };
}
