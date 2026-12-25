import { maskSecretText, SECRET_MASK } from './secret-text.js';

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
const PASSWORD_NAME = String.raw`pass(?:words?|wd|phrase)|[_-]pass|pwd|mots?[ _-]de[ _-]passes?|mdp`;
const PASSWORD = assigned(PASSWORD_NAME, String.raw`(?:[^\S\n]{0,8}\n){0,2}`,
  String.raw`(?:\[masked]|${QUOTED})${VALUE_ENDS}|\S[^\n]*`);
/** One word, or a text in quotes. */
const TOKEN_NAME = String.raw`secret|token|(?:api|secret|access|private)[ _-]?key`;
const TOKEN = assigned(TOKEN_NAME, '', String.raw`\[masked]|${QUOTED}|["'${'`'}\\][^\n]*|\S+`);

// Hold from the last word of the name. Earlier words in a spaced name
// remain visible even when the value is masked. JSON keys can be escaped.
const LEAD = new RegExp(String.raw`${PASSWORD_NAME}|${TOKEN_NAME}|authorization|bearer|-----BEGIN|[\[\\{]`, 'i');
export function beforeSecret(text: string): string {
  const lead = LEAD.exec(text);
  return lead ? text.slice(0, lead.index + lead[0].lastIndexOf(' ') + 1) : text;
}

/** The property is an assignment of its entire value, including containers. */
export const secretField = new RegExp(`(?:${PASSWORD_NAME}|${TOKEN_NAME}|authorization|bearer)$`, 'i');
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
const maskUserInfo = (text: string): string => !text.includes('@') ? text : text.replace(/\S+/g, (word) => {
  const to = word.lastIndexOf('@');
  if (to < 0) return word;
  const scheme = /:\/\/[^\s/:@]*:(?!\d{1,5}(?:[/?#]|$))/.exec(word); // a port is not a password
  const from = scheme === null ? to : scheme.index + scheme[0].length;
  return from < to ? word.slice(0, from) + SECRET_MASK + word.slice(to) : word.replace(/[^/]+/g, maskBeforeHost);
});
/** These rules go before the shared ones, which would take the name away and leave the end of a value with spaces. */
export const maskValues = (text: string): string => maskSecretText(maskUserInfo(text
  .replace(AUTHORIZATION, (_all, name: string, scheme = '') => `${name}${scheme}${SECRET_MASK}`)
  .replace(BEARER, `$1${SECRET_MASK}`).replace(PASSWORD, `$1${SECRET_MASK}`).replace(TOKEN, `$1${SECRET_MASK}`))).text;

/** The start of a text too long to scan. It ends at a space, so that no value is cut in two before the rules see it. */
export const scannedPart = (text: string): string => {
  if (text.length <= MAX_SCAN) return text;
  let end = MAX_SCAN;
  while (end > 0 && !/\s/.test(text[end]!)) end -= 1;
  return text.slice(0, end) + CUT;
};
