import type { ChatArgument, ChatLine, ChatText } from '../ds/contract.ts';
import { plain, UNSEEN, written } from './model.ts';
import type { Question } from './questions.ts';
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

interface Line extends ChatLine { readonly text: string }
const linesOf = (text: string, change?: ChatLine['change']): Line[] =>
  text ? text.split('\n').map((line) => ({ text: line, ...(change ? { change } : {}) })) : [];

/** The lines that go, then the ones that come, between those that stay. */
function changeOf(before: string, after: string): Line[] {
  const [old, now] = [linesOf(before, 'removed'), linesOf(after, 'added')];
  const most = Math.min(old.length, now.length);
  let [head, tail] = [0, 0];
  while (head < most && old[head].text === now[head].text) head++;
  while (tail < most - head && old.at(-1 - tail)!.text === now.at(-1 - tail)!.text) tail++;
  const stay = (lines: readonly Line[]) => lines.map(({ text }) => ({ text }));
  return [
    ...stay(now.slice(0, head)), ...old.slice(head, old.length - tail),
    ...now.slice(head, now.length - tail), ...stay(now.slice(now.length - tail)),
  ];
}

/** A value inside another one, as a person writes a list: no brace, no quote. */
const listed = (value: unknown, margin = ''): string => !isObject(value) ? String(value) : Object.entries(value).map(([name, inner]) =>
  margin + (Array.isArray(value) ? '-' : name + ':') + (!isObject(inner) ? ' ' + String(inner)
    : margin.length < DEEPEST ? '\n' + listed(inner, margin + '  ') : ' …')).join('\n');

type Spell = (words: string) => ChatText;
const spelled = (lines: readonly Line[], spell: Spell): ChatLine[] => lines.map((line) => ({ ...line, text: spell(line.text) }));
/** A text of one line stands next to its name. */
const argument = (text: string, name?: ChatText, spell: Spell = (words) => words): ChatArgument =>
  ({ ...(name ? { name } : {}), ...(text.includes('\n') ? { lines: spelled(linesOf(text), spell) } : { text: spell(text) }) });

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
type Shape = Readonly<Record<string, (value: unknown) => boolean>>;
const words = (value: unknown) => typeof value === 'string';
const some = (value: unknown) => typeof value === 'string' && value.trim() !== '';
const natural = (value: unknown) => Number.isSafeInteger(value) && Number(value) >= 0;
const flag = (value: unknown) => typeof value === 'boolean';
/** The requests that are answered here, by the rule of the workstation: what each one needs, then all that it can say more, and in which form. */
const ANSWERED = new Map<string, readonly [needs: Shape, more: Shape]>([
  ['Bash', [{ command: some }, { description: words, timeout: natural, run_in_background: flag, dangerouslyDisableSandbox: flag }]],
  ['Edit', [{ file_path: some, old_string: words, new_string: words }, { replace_all: flag }]],
  ['Write', [{ file_path: some, content: words }, {}]],
  ['WebFetch', [{ url: some, prompt: some }, { offset: natural }]],
]);
const QUESTION: Shape = { question: some, header: some, options: Array.isArray };
const OPTION: Shape = { label: some, description: words };
/** One call asks four questions at most. An answer names the place of an option, from 0 to 63. */
const [QUESTIONS, PLACES] = [4, 64];

/** A request on a card with buttons: the whole of it as it is read, and the questions that wait for an answer. */
export interface Asked { readonly args: readonly ChatArgument[]; readonly questions?: readonly Question[] }

/** All that is needed is there, and nothing that this page does not know, nor in another form: "false" is not false. */
const holds = (value: unknown, needs: Shape, more: Shape = {}): value is Fields => isObject(value) && Object.keys(needs).every((name) => Object.hasOwn(value, name)) &&
  Object.entries(value).every(([name, inner]) => [needs, more].some((shape) => Object.hasOwn(shape, name) && shape[name](inner)));

/**
 * A text sign by sign, with the returns of the carriage. What is not seen is written out in a piece of its own, which has a name:
 * the same letters, when they are in the text, are never taken for it.
 */
function exact(text: string, unseen: (code: string) => string): ChatText {
  const pieces = text.split(UNSEEN).map((part, at) => at % 2 === 0 ? { text: part }
    : { text: part === '\r' ? '\\r' : written(part), name: unseen('U+' + part.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')) });
  return pieces.length > 1 ? pieces.filter((piece) => piece.text) : text;
}

const listOf = (value: unknown) => Array.isArray(value) ? value.filter(isObject) : [];
function optionLines(label: unknown, description: unknown, spell: Spell): ChatLine[] {
  const lines = spelled(linesOf('• ' + label), spell);
  if (!words(description) || !description) return lines;
  const [first, ...rest] = (' — ' + description).split('\n');
  const last = lines.pop()!;
  return [...lines, { ...last, description: spell(first) }, ...rest.map(text => ({ text: '', description: spell(text) }))];
}
/** The questions of a call as a person reads them: each one, then its options, one below the other. */
const told = (call: unknown, spell: Spell): ChatArgument[] => listOf(isObject(call) && call.questions).filter(({ question }) => some(question)).map(({ header, question, options }) => ({
  ...(some(header) ? { name: spell(String(header)) } : {}),
  lines: [...spelled(linesOf(String(question)), spell).map(line => ({ ...line, prompt: true })),
    ...listOf(options).filter(({ label }) => some(label)).flatMap(({ label, description }) => optionLines(label, description, spell))],
}));
/** The questions of a request that is not answered here, or of its call. Whatever can be read of them is read, also when the end is missing. */
export const questionsTold = (json: string, unseen: (code: string) => string) => told(read(json), (text) => exact(text, unseen));

/** One question. Its options keep their order: an answer names their places, and Claude reads their labels. Claude takes a text in their place too. */
function questionOf(asked: unknown, spell: Spell): Question | undefined {
  if (!holds(asked, QUESTION, { multiSelect: flag })) return undefined;
  const { question, header, multiSelect = false, options } = asked as
    { question: string; header: string; multiSelect?: boolean; options: { label: string; description: string }[] };
  if (!options.length || options.length > PLACES || !options.every((option) => holds(option, OPTION))) return undefined;
  const labels = options.map(({ label }) => label.trim());
  // Several labels reach Claude as one text, with commas between them.
  if (new Set(labels).size < labels.length || (multiSelect && labels.some((label) => label.includes(',')))) return undefined;
  return { header: spell(header), question: spell(question), multiSelect, freeText: true,
    options: options.map(({ label, description }, at) => ({ value: String(at), label: spell(label), description: spell(description) })) };
}

/**
 * A request that is answered here, read as it is: nothing is mended, and nothing is left out. One that holds anything
 * else than what this page shows is answered on the workstation. `file` names the file, and `unseen` a sign that no one sees.
 */
export function askedOf(tool: string, json: string, file: string, unseen: (code: string) => string): Asked | undefined {
  let args: unknown;
  try { args = JSON.parse(json); } catch { return undefined; }
  const spell = (text: string) => exact(text, unseen);
  if (tool === 'AskUserQuestion') {
    if (!holds(args, { questions: (list) => Array.isArray(list) && list.length > 0 && list.length <= QUESTIONS })) return undefined;
    const questions = (args.questions as unknown[]).map((question) => questionOf(question, spell));
    // Claude finds each answer by the text of its question.
    const texts = new Set(listOf(args.questions).map(({ question }) => String(question).trim()));
    return texts.size === questions.length && questions.every((question) => question !== undefined) ? { args: told(args, spell), questions } : undefined;
  }
  const [needs, more] = ANSWERED.get(tool) ?? [];
  if (!needs || !holds(args, needs, more)) return undefined;
  const { old_string: before, new_string: after, ...request } = args;
  const names = Object.keys(request);
  const wide = WIDENS.filter((name) => request[name] === true);
  const needed = Object.keys(needs).filter((name) => names.includes(name));
  const said = (name: string) => argument(String(request[name]), FILES.includes(name) ? file : name, spell);
  return { args: [
    ...wide.map(said), ...needed.map(said),
    // The lines are compared as they are: two of them can differ by what is not seen.
    ...(before === undefined ? [] : [{ lines: spelled(changeOf(String(before), String(after)), spell) }]),
    ...names.filter((name) => !needed.includes(name) && !wide.includes(name)).map(said),
  ] };
}
