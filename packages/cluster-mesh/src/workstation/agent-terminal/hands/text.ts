import { SECRET_MASK, maskSecretText } from '../../../live/protected-payload.js';

export { SECRET_MASK };

/** Characters that a terminal obeys or does not show: controls, direction, zero width, fillers, tags. */
const HIDDEN = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\u3164\ufeff\uffa0\ufff0-\ufffb]|\udb40[\udc00-\udfff]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

/** Writes each hidden character as `<U+202E>`. Line feeds and tabs stay. */
export const makeVisible = (text: string): string =>
  text.replace(HIDDEN, (c) => `<U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}>`);

export const countHidden = (text: string): number => text.match(HIDDEN)?.length ?? 0;

/** Output of a program: colours are dropped, a carriage return ends a line, the rest is made visible. */
export const cleanOutput = (text: string): string => makeVisible(
  text.replace(/\u001b\[[0-9;:]*[mK]/g, '').replace(/\r+\n/g, '\n').replace(/\r/g, '\n'));

/** From the header to the end line, or to the first character that a key, quoted or not, cannot hold. */
const PRIVATE_KEY = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\w+/=\s\\,:.'"-]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$|(?=[^\w+/=\s\\,:.'"-]))/g;
/** Forms that the shared rules do not know: other providers, quoted JSON names, passwords inside a URL. */
const OTHER_SECRETS: readonly RegExp[] = [
  /\bAIza[0-9A-Za-z_-]{30,}/g,
  /\b(?:npm_|glpat-|hf_|dckr_pat_)[A-Za-z0-9_-]{20,}/g,
  /(?<=["'](?:api_?key|api_?secret|secret_?key|private_?key|auth_?token|access_?token|refresh_?token|client_?secret|password)["']\s{0,4}:\s{0,4}["'])[^"'\s]{12,}(?=["'])/gi,
  /(?<=\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s/:@]{0,64}:)[^\s/@]{12,}(?=@)/gi,
  /(?<=\bauthorization\s{0,4}[:=]\s{0,4}(?:bearer|basic)\s{1,4})[A-Za-z0-9+/_.=-]{12,}/gi,
];

/** Masks the known secret forms and keeps the number of lines of a private key. */
export function maskText(text: string): string {
  let out = text.replace(PRIVATE_KEY, (key) => SECRET_MASK + '\n'.repeat(key.split('\n').length - 1));
  for (const rule of OTHER_SECRETS) out = out.replace(rule, SECRET_MASK);
  return maskSecretText(out).text;
}

export const byteLength = (text: string): number => Buffer.byteLength(text, 'utf8');

/** First bytes of a text, without a cut character. */
export const headBytes = (text: string, max: number): string => {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= max) return text;
  let end = Math.max(0, max);
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end -= 1;
  return bytes.subarray(0, end).toString('utf8');
};

export const tailBytes = (text: string, max: number): string => {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= max) return text;
  let start = bytes.length - Math.max(0, max);
  while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start += 1;
  return bytes.subarray(start).toString('utf8');
};

/** Keeps the start and the end of a long text: the end of a test run holds its result. */
export function clip(text: string, max: number): { readonly text: string; readonly truncated: boolean } {
  if (byteLength(text) <= max) return { text, truncated: false };
  const room = Math.max(0, max - 80), head = Math.floor(room / 4);
  return { text: `${headBytes(text, head)}\n[... output cut here ...]\n${tailBytes(text, room - head)}`, truncated: true };
}
