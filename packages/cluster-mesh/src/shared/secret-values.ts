import { maskPassages, maskSecretText, SECRET_MASK } from './secret-text.js';
import { tableSecrets } from './secret-tables.js';
import { assignments, lastWord, PASSWORD_NAME, TOKEN_NAME, trailingName } from './secret-assignments.js';
import { argumentsToMask } from './secret-arguments.js';
export { secretField } from './secret-assignments.js';

export const CUT = ' [cut]';
const MAX_SCAN = 98_304;

/** Also PGP, cut and lower-case headers, which the shared rule does not name. */
const PRIVATE_KEY = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY/i;
/** It looks at the whole text, also after the part that is scanned for the other rules. */
export const holdsPrivateKey = (text: string): boolean => PRIVATE_KEY.test(text);

const QUOTED = String.raw`\\"[^\n]*?\\"|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|${'`'}[^${'`'}\n]*${'`'}`;
const VALUE_ENDS = String.raw`(?=[^\S\n]{0,8}(?:[,;)}\]"'\\\n]|$))`;
/** A value given to a name with `=` or `:`, as in `DB_PWD=x`, `password: x` or `"token": "x y"`. The shared rules know only some names, and long values. */
const assigned = (names: string, gap: string, value: string): RegExp =>
  new RegExp(String.raw`((?:${names})["'${'`'}*\\]{0,4}[^\S\n]{0,8}(?::(?!:)=?|={1,3}>?)\*{0,2}${gap}[^\S\n]{0,8})(${value})`, 'gi');
/** A password may hold spaces, or stand on the next line: without quotes that close, all the line is masked. A sentence after "password:" is lost, and that is accepted. */
const PASSWORD = assigned(PASSWORD_NAME, String.raw`(?:[^\S\n]{0,8}\n){0,2}`,
  String.raw`(?:\[masked]|${QUOTED})${VALUE_ENDS}|\S[^\n]*`);
/** One word, or a text in quotes. */
const TOKEN = assigned(TOKEN_NAME, '', String.raw`\[masked]|${QUOTED}|["'${'`'}\\][^\n]*|\S+`);

// A JSON document is decoded as a whole. Ordinary links and task lists
// cease being possible arrays as soon as their first item is prose.
const JSON_START = /^\s*(?:$|\{\s*(?:$|["}])|\[\s*(?:$|[[{"\]\d-]|true|false|null|(?:t|tr|tru|f|fa|fal|fals|n|nu|nul)$))/;
const PENDING = /-----BEGIN|\b(?:curl|wget|httpie|mysql|psql|sshpass|redis-cli)\b|(?:set-)?cookie:|--(?:password|token)\b/i;

const USER_INFO = /:\/\/[^\s/:@]*:(?!\d{1,5}(?:[/?#]|$))/;
// A physical wrap can divide one credential into two adjacent words.
// A completed token or URL must never consume the next line of prose.
function wrapStart(word: string) {
  const token = /\bghp_(\w{0,19})$/.exec(word);
  const user = USER_INFO.exec(word);
  const password = user && !word.includes('@', user.index) ? user.index + user[0].length : undefined;
  if (token || password !== undefined) return { token, password };
}

function wrappedValues(text: string, spans: [number, number][]) {
  if (!text.includes('\n') || !(text.includes('ghp_') || text.includes('://'))) return;
  const next = /\S+/y;
  for (const match of text.matchAll(/\S+/g)) {
    const end = match.index! + match[0].length;
    const lf = text[end] === '\r' ? end + 1 : end;
    if (text[lf] !== '\n') continue;
    const start = wrapStart(match[0]);
    if (!start) continue;
    next.lastIndex = lf + 1;
    const tail = next.exec(text)?.[0];
    if (!tail) continue;
    if (start.password !== undefined) {
      const at = tail.lastIndexOf('@');
      if (at >= 0) spans.push([match.index! + start.password, lf + 1 + at]);
    }
    if (start.token) {
      const length = /^\w+/.exec(tail)?.[0].length ?? 0;
      if (start.token[1]!.length + length >= 20) spans.push([match.index! + start.token.index, lf + 1 + length]);
    }
  }
}

export function beforeSecret(text: string): string {
  if (JSON_START.test(text) || (/^\s*"/.test(text) && !/^\s*"\s*"\s*"/.test(text))) return '';
  const line = text.lastIndexOf('\n') + 1;
  const pending = PENDING.exec(text.slice(line));
  let end = pending ? line + pending.index : text.length;
  // complete() already holds the next unfinished word. Hold its possible
  // first half too, including the cut between CR and LF.
  if (/[\r\n]$/.test(text)) {
    const stop = text.length - (text.endsWith('\r\n') ? 2 : 1);
    const start = lastWord(text, 0, stop);
    if (wrapStart(text.slice(start, stop))) end = Math.min(end, start);
  }
  const name = trailingName.exec(text);
  if (name) end = Math.min(end, lastWord(text, name.index, name[0].trimEnd().length));
  for (const span of assignments(text)) {
    if (span.to === text.length) end = Math.min(end, span.hold);
  }
  for (const span of argumentsToMask(text, true)) {
    if (span.to === text.length) end = Math.min(end, span.from);
  }
  for (const span of tableSecrets(text)) if (span.pending) end = Math.min(end, span.from);
  return text.slice(0, end);
}
/** `Authorization: Bearer x`; without a known scheme, the rest of the line or of the quotes. */
const AUTHORIZATION = /(\bauthorization["'\\]{0,2}[^\S\n]{0,8}[:=][^\S\n]{0,8}["'\\]{0,2})(?:((?:bearer|basic|token|negotiate|apikey)[^\S\n]{1,8})[^\s"'\\]+|(?!\s)[^\n"'\\]{8,})/gi;
/** A bearer value alone, when it holds a digit or is long: "bearer authentication" is a sentence. */
const BEARER = /(\bbearer(?:[^\S\n]{1,8}|[:=][^\S\n]{0,8}))(?=[^\s"'\\]*\d|[^\s"'\\]{20})[^\s"'\\]+/gi;

// Collect spans before replacing anything. A second rule could otherwise
// remove the final @ and leave the beginning of the password visible.
function userInfo(text: string, spans: [number, number][]) {
  if (!text.includes('@')) return;
  for (const match of text.matchAll(/\S+/g)) {
    const word = match[0], to = word.lastIndexOf('@');
    if (to < 0) continue;
    const scheme = USER_INFO.exec(word);
    const from = scheme === null ? to : scheme.index + scheme[0].length;
    if (from < to) spans.push([match.index! + from, match.index! + to]);
    else for (const run of word.matchAll(/[^/]+/g)) {
      const start = run[0].indexOf(':') + 1, end = run[0].lastIndexOf('@');
      const offset = match.index! + run.index!;
      if (start > 0 && end > start) spans.push([offset + start, offset + end]);
    }
  }
}
/** These rules go before the shared ones, which would take the name away and leave the end of a value with spaces. */
function redact(text: string, conversation: boolean, spans: [number, number][]): string {
  userInfo(text, spans);
  for (const { from, to } of argumentsToMask(text)) if (to > from) spans.push([from, to]);
  if (conversation) {
    wrappedValues(text, spans);
    for (const { from, to } of assignments(text)) if (to > from) spans.push([from, to]);
    for (const m of text.matchAll(BEARER)) spans.push([m.index! + m[1]!.length, m.index! + m[0].length]);
    for (const { from, to } of tableSecrets(text)) if (to > from) spans.push([from, to]);
    return maskPassages(text, spans).text;
  }
  const extra = spans.length ? maskPassages(text, spans).text : text;
  return maskSecretText(extra
    .replace(AUTHORIZATION, (_all, name: string, scheme = '') => `${name}${scheme}${SECRET_MASK}`)
    .replace(BEARER, `$1${SECRET_MASK}`).replace(PASSWORD, `$1${SECRET_MASK}`).replace(TOKEN, `$1${SECRET_MASK}`)).text;
}

/** A split can hide a token boundary even when a different match already
 * changed the joined text. Merge both sets of matches in source offsets. */
export function maskValues(text: string, conversation = false, blocks?: readonly string[]): string {
  const spans: [number, number][] = [];
  const safe = redact(text, conversation, spans);
  if (!blocks?.length || safe === text) return safe;
  const lines: [number, number][] = [];
  redact(blocks.join('\n'), true, lines);
  if (!lines.length) return safe;
  // maskPassages sorted the ranges by start. Count inserted newlines once.
  let index = 0, next = blocks[0]!.length;
  for (const [from, to] of lines) {
    while (next < from && index + 1 < blocks.length) next += 1 + blocks[++index]!.length;
    // Keep only independent in-block matches. The exact join already
    // accounts for assignments crossing a boundary, without a fake newline.
    if (to <= next) spans.push([from - index, to - index]);
  }
  return maskPassages(text, spans).text;
}

/** The start of a text too long to scan. It ends at a space, so that no value is cut in two before the rules see it. */
export const scannedPart = (text: string): string => {
  if (text.length <= MAX_SCAN) return text;
  let end = MAX_SCAN;
  while (end > 0 && !/\s/.test(text[end]!)) end -= 1;
  return text.slice(0, end) + CUT;
};
