// What may leave the hook. Secrets of a known format and the names of the
// owner's private list are replaced here, before any connection. A private key
// has no end a rule can trust, so a turn that holds one is not sent at all.
import { join } from 'node:path';
import { maskSecretText, SECRET_MASK } from '../../live/protected-payload.js';
import { readPrivateFile } from '../paths.js';

/** One name per line, in the state folder of the memory, mode 0600. A line that starts with `#` is a comment. */
export const MASKED_NAMES_FILE = 'masked-names.txt';
export const MAX_TEXT_BYTES = 65_536;
const CUT = ' [cut]';

/** Also PGP and cut headers, which the shared rule does not name. */
const PRIVATE_KEY = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY/;
/** `NAME_PWD=value`, as in a shell or a `.env` file. The shared rules know only some of these names, and long values. */
const ASSIGNED = /((?:password|passwd|pwd|passphrase|secret|token|api[_-]?key)=)("[^"\n]*"|'[^'\n]*'|\S+)/gi;

export interface ScreenedText { readonly text: string; readonly masked: number }
/** The masked text, or undefined when nothing of it may leave. */
export type Screen = (text: string) => ScreenedText | undefined;

const MARKS = /\p{M}+/gu;
const plain = (text: string): string => text.normalize('NFD').replace(MARKS, '');
const escaped = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Any case, any accent, any separator between the words: "Acme Corp" also finds "acme-corp" and "AcmeCorp". */
const namePattern = (list: string): RegExp | undefined => {
  const names = list.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0 && !line.startsWith('#'))
    .map((name) => plain(name).split(/[\s_-]+/).filter((word) => word.length > 0))
    .filter((words) => words.length > 0)
    .map((words) => words.map((word) => [...word].map((letter) => `${escaped(letter)}\\p{M}*`).join('')).join('[\\s_-]*'))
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

/** Reads the private list once. A list that is not private is an error: without it, no text may leave. */
export const createScreen = (stateDir: string): Screen => {
  const names = namePattern(readPrivateFile(stateDir, join(stateDir, MASKED_NAMES_FILE)) ?? '');
  return (text) => {
    const secrets = maskSecretText(text);
    if (secrets.privateKey || PRIVATE_KEY.test(text)) return undefined;
    let masked = secrets.masked;
    let out = secrets.text.replace(ASSIGNED, (_found, name: string, value: string) => { if (value !== SECRET_MASK) masked += 1; return name + SECRET_MASK; });
    if (names !== undefined) {
      // Decomposed letters let one pattern see "É" and "E"; the text changes only when a name is found.
      let found = 0;
      const replaced = out.normalize('NFD').replace(names, (name: string, from: number, whole: string) => {
        if (!isWholeName(whole, from, name)) return name;
        found += 1;
        return SECRET_MASK;
      });
      if (found > 0) [out, masked] = [replaced.normalize('NFC'), masked + found];
    }
    return { text: cutToFit(out), masked };
  };
};

/** The same screen for the service, as its `screenText`: null refuses the text. The list is read for each text, so a new name applies at once. */
export const createServiceScreen = (stateDir: string) => (text: string): string | null => {
  try { return createScreen(stateDir)(text)?.text ?? null; } catch { return null; }
};
