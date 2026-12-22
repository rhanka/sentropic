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

/** Also PGP and cut headers, which the shared rule does not name. */
const PRIVATE_KEY = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY/;
/**
 * A value given to the name of a password: `DB_PWD=x`, `password: x`, `"token": "x y"`. The shared rules know only some of
 * these names, and long values. It also masks the word after "token:" in a sentence: that loss is accepted.
 */
const ASSIGNED = /((?:password|passwd|pwd|passphrase|mot[ _-]de[ _-]passe|mdp|secret|token|api[ _-]?key)["'`*\\]{0,4}[^\S\n]{0,8}(?::(?!:)=?|={1,3}>?)\*{0,2}[^\S\n]{0,8})(\[masked]|\\"[^\n]*?\\"|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`[^`\n]*`|\S+)/gi;
/** `Authorization: Bearer x`, and a bearer value alone when it holds a digit: "bearer authentication" is a sentence. */
const BEARER = /(\bauthorization["'\\]{0,2}[^\S\n]{0,8}[:=][^\S\n]{0,8}["'\\]{0,2}(?:bearer|basic|token|digest|negotiate|apikey)[^\S\n]{1,8}|\bbearer[^\S\n]{1,8}(?=[a-z._~+/-]{0,200}\d))([^\s"'\\]+)/gi;
/** `https://user:pass@host`, and `user:pass@host` without a scheme. */
const USER_INFO = /((?<![\w.-])(?:[a-z][a-z0-9+.-]{0,20}:\/\/)?[\w.%+-]{0,64}:)([^\s/@]{1,256}(?:@[^\s/@]{1,256}){0,3})(?=@[a-z0-9[])/gi;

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
const toScan = (text: string): string => {
  if (text.length <= MAX_SCAN) return text;
  let end = MAX_SCAN;
  while (end > MAX_SCAN / 2 && !/\s/.test(text[end]!)) end -= 1;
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
    if (PRIVATE_KEY.test(stored)) return undefined;
    let { text } = maskSecretText(toScan(stored));
    for (const rule of [BEARER, ASSIGNED, USER_INFO]) text = text.replace(rule, `$1${SECRET_MASK}`);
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
