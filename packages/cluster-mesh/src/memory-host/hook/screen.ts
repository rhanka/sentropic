// What may leave the hook. Secrets of a known format and the names of the
// owner's private list are replaced here, before any connection. A private key
// has no end a rule can trust, so a turn that holds one is not sent at all.
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { maskSecretText, SECRET_MASK } from '../../live/protected-payload.js';
import { readPrivateFile } from '../paths.js';

/** One name per line, in the state folder of the memory, mode 0600. A line that starts with `#` is a comment. */
export const MASKED_NAMES_FILE = 'masked-names.txt';
export const MAX_TEXT_BYTES = 65_536;
const CUT = ' [cut]';
/** The rules have a bounded work, so that a hook ends in time: a longer list is refused, and a longer text is cut first. */
export const MAX_NAMES_BYTES = 8_192;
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
const PASSWORD = assigned(String.raw`pass(?:words?|wd|phrase)|[_-]pass|pwd|mots?[ _-]de[ _-]passes?|mdp`, String.raw`(?:[^\S\n]{0,8}\n){0,2}`,
  String.raw`(?:\[masked]|${QUOTED})${VALUE_ENDS}|\S[^\n]*`);
/** One word, or a text in quotes. */
const TOKEN = assigned(String.raw`secret|token|(?:api|secret|access|private)[ _-]?key`, '', String.raw`\[masked]|${QUOTED}|["'${'`'}\\][^\n]*|\S+`);
/** `Authorization: Bearer x`; without a known scheme, the rest of the line or of the quotes. */
const AUTHORIZATION = /(\bauthorization["'\\]{0,2}[^\S\n]{0,8}[:=][^\S\n]{0,8}["'\\]{0,2})(?:((?:bearer|basic|token|negotiate|apikey)[^\S\n]{1,8})[^\s"'\\]+|(?!\s)[^\n"'\\]{8,})/gi;
/** A bearer value alone, when it holds a digit or is long: "bearer authentication" is a sentence. */
const BEARER = /(\bbearer(?:[^\S\n]{1,8}|[:=][^\S\n]{0,8}))(?=[^\s"'\\]*\d|[^\s"'\\]{20})[^\s"'\\]+/gi;

/** From the first `:` to the last `@`, so that a password may hold both. */
const maskBeforeHost = (run: string): string => {
  const [from, to] = [run.indexOf(':') + 1, run.lastIndexOf('@')];
  return from > 0 && to > from ? run.slice(0, from) + SECRET_MASK + run.slice(to) : run;
};
/** The password of `https://user:pass@host` and of `user:pass@host`. Each word is read a fixed number of times, whatever it holds. */
const maskUserInfo = (text: string): string => text.replace(/\S+/g, (word) => {
  const to = word.lastIndexOf('@');
  if (to < 0) return word;
  const scheme = /:\/\/[^\s/:@]*:(?!\d{1,5}(?:[/?#]|$))/.exec(word); // a port is not a password
  const from = scheme === null ? to : scheme.index + scheme[0].length;
  return from < to ? word.slice(0, from) + SECRET_MASK + word.slice(to) : word.replace(/[^/]+/g, maskBeforeHost);
});
/** These rules go before the shared ones, which would take the name away and leave the end of a value with spaces. */
const maskValues = (text: string): string => maskSecretText(maskUserInfo(text
  .replace(AUTHORIZATION, (_all, name: string, scheme = '') => `${name}${scheme}${SECRET_MASK}`)
  .replace(BEARER, `$1${SECRET_MASK}`).replace(PASSWORD, `$1${SECRET_MASK}`).replace(TOKEN, `$1${SECRET_MASK}`))).text;

/** `masked` counts every mark of the text before it is cut, those of an earlier screen included. */
export interface ScreenedText { readonly text: string; readonly masked: number }
/** The masked text, or undefined when nothing of it may leave. */
export type Screen = (text: string) => ScreenedText | undefined;

const MARKS = /\p{M}+/gu;
const plain = (text: string): string => text.normalize('NFD').replace(MARKS, '');
const escaped = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Any case, any accent, any separator between the words: "Acme Corp" also finds "acme-corp" and "AcmeCorp". */
const namePattern = (list: string): RegExp | undefined => {
  const names = list.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0 && !line.startsWith('#'))
    .map((name) => plain(name).split(/[\s._/·\\-]+/).filter((word) => word.length > 0))
    .filter((words) => words.length > 0)
    .map((words) => words.map((word) => [...word].map((letter) => `${escaped(letter)}\\p{M}*`).join('')).join('[\\s._/·\\\\-]*'))
    .sort((a, b) => b.length - a.length);
  return names.length === 0 ? undefined : new RegExp(names.join('|'), 'giu');
};

const isLetter = (text: string): boolean => /^[\p{L}\p{M}]$/u.test(text);
const isUpper = (text: string): boolean => /^\p{Lu}$/u.test(text);
/** A whole word, or a part of an identifier such as "AcmePortal" or "theAcme". "Total" is not in "subtotal". */
const isWholeName = (text: string, from: number, name: string): boolean => {
  const [before, after] = [text.charAt(from - 1), text.charAt(from + name.length)];
  return (!isLetter(before) || (isUpper(name.charAt(0)) && !isUpper(before))) && (!isLetter(after) || isUpper(after));
};

/** The longest start of `text` that fits, never ending inside a character. */
const cutToFit = (text: string): string => {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= MAX_TEXT_BYTES) return text;
  let end = MAX_TEXT_BYTES - CUT.length;
  while ((bytes[end]! & 0xc0) === 0x80) end -= 1;
  return bytes.toString('utf8', 0, end) + CUT;
};

/** The start of a text too long to scan. It ends at a space, so that no value is cut in two before the rules see it. */
export const scannedPart = (text: string): string => {
  if (text.length <= MAX_SCAN) return text;
  let end = MAX_SCAN;
  while (end > 0 && !/\s/.test(text[end]!)) end -= 1;
  return text.slice(0, end) + CUT;
};

/** Reads the private list once. A list that is not private is an error: without it, no text may leave. */
export const createScreen = (stateDir: string): Screen => {
  const file = join(stateDir, MASKED_NAMES_FILE);
  if ((lstatSync(file, { throwIfNoEntry: false })?.size ?? 0) > MAX_NAMES_BYTES) throw new Error('the list of names is too long');
  const names = namePattern(readPrivateFile(stateDir, file) ?? '');
  return (raw) => {
    // The form the service stores: a rule must see what will be on the disk.
    const stored = raw.normalize('NFC');
    if (holdsPrivateKey(stored)) return undefined;
    let text = maskValues(scannedPart(stored));
    if (names !== undefined) {
      // Decomposed letters let one pattern see "É" and "E".
      text = text.normalize('NFD').replace(names, (name: string, from: number, whole: string) => (isWholeName(whole, from, name) ? SECRET_MASK : name)).normalize('NFC');
    }
    return { text: cutToFit(text), masked: text.split(SECRET_MASK).length - 1 };
  };
};

/** The same screen for the service, as its `screenText`: null refuses the text. The list is read for each text, so a new name applies at once. */
export const createServiceScreen = (stateDir: string) => (text: string): string | null => {
  try { return createScreen(stateDir)(text)?.text ?? null; } catch { return null; }
};
