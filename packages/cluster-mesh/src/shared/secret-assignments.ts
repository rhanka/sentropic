import { wordEnd, type Passage } from './secret-arguments.js';

export const PASSWORD_NAME = String.raw`pass(?:words?|wd|phrase)|[_-]pass|pwd|mots?[ _-]de[ _-]passes?|mdp`;
export const TOKEN_NAME = String.raw`secret|token|(?:api|secret|access|private)[ _-]?key`;
const NAMES = `(?:client_secret|${PASSWORD_NAME}|${TOKEN_NAME}|authorization|bearer|tokens|motdepasse|jeton|clé (?:api|secrète)|\\bpass)(?:[_-]?(?:base64|base|value))?`;
export const secretField = new RegExp(NAMES + '$', 'i');
const DECORATION = '["\'\x60*\\\\]{0,4}';
const LABEL = NAMES + DECORATION;
const INDIRECT = `\\bname["']?[ \\t]*[:=]\\s*["']?[\\w-]*${NAMES}["']?(?:,\\s*|[ \\t]+#[^\\n]*\\n\\s*|\\s+)["']?value["']?`;
const ASSIGN = new RegExp(`(${INDIRECT}|${LABEL})(\\s*)(?::(?!:)=?|={1,3}>?)\\*{0,2}\\s*`, 'gi');
export const trailingName = new RegExp('(?:' + INDIRECT + '|' + LABEL + ')\\s*$', 'i');
export function lastWord(text: string, start: number, length: number) {
  let end = start + length;
  while (end > start && !/\s/.test(text[end - 1]!)) end--;
  return end;
}
const SCHEME = /(?:bearer|basic|token|negotiate|apikey)\s+/iy;
const CODE = /^\s*[-+]?\s*(?:(?:export|declare|async)\s+)*(?:const|let|var|type|interface|function|class|enum)\s+[\w$]/;
const ANNOTATION = /[\w$.<>[\]|]+[ \t]*=[ \t]*(?=["'\x60])/y;
const PLACEHOLDER = /^(?:…|<token>|your-token|xxx)?$/i;

function lineEnd(text: string, at: number) {
  const end = text.indexOf('\n', at);
  return end < 0 ? text.length : end;
}

function quotedEnd(text: string, at: number, quote: string) {
  for (let i = at + quote.length; i < text.length; i++) {
    if (text.startsWith(quote, i)) return i + quote.length;
    if (text[i] === '\\') i++;
  }
  return text.length;
}

function containerEnd(text: string, at: number) {
  let depth = 0;
  for (let i = at; i < text.length; i++) {
    const c = text[i]!;
    if (c === '"' || c === "'") i = quotedEnd(text, i, c) - 1;
    else if (c === '[' || c === '{') depth++;
    else if ((c === ']' || c === '}') && --depth === 0) return i + 1;
  }
  return text.length;
}

// A YAML scalar includes indented lines and the blanks between them.
function indentedEnd(text: string, at: number, indent: number) {
  let end = at;
  while (end < text.length) {
    const next = lineEnd(text, end + 1);
    const line = text.slice(end + 1, next);
    if (line.trim() && line.search(/\S/) <= indent) break;
    end = next;
  }
  return end;
}

export function* assignments(text: string): Generator<Passage & { hold: number }> {
  const pattern = new RegExp(ASSIGN);
  let line = 0, newline = -1;
  for (let hit; (hit = pattern.exec(text));) {
    // Avoid searching the same long line again for every code property.
    while (newline < hit.index) {
      line = newline + 1;
      newline = lineEnd(text, line);
    }
    const head = text.slice(line, Math.min(hit.index, line + 1024));
    const name = hit[1]!;
    const separate = hit[2]!.includes('\n') && !name.includes(' ');
    const hold = lastWord(text, hit.index, name.length);
    let from = pattern.lastIndex;
    if (/^\s*(?:set-)?cookie:/i.test(head) && /token/i.test(name)) continue;
    if (/^authorization/i.test(name)) {
      SCHEME.lastIndex = from;
      if (SCHEME.exec(text)) from = SCHEME.lastIndex;
    }
    // Only a declaration with a simple, unquoted prefix provides code
    // context. A bare assignment, comment or string is ambiguous.
    const code = hit.index - line < 1024 && CODE.test(head + name) &&
      !/\/\/|\/\*|["'\x60;]/.test(head) && !text.slice(hit.index, from).includes('\n');
    if (code && hit[0].includes(':')) {
      ANNOTATION.lastIndex = from;
      if (ANNOTATION.exec(text)) from = ANNOTATION.lastIndex;
    }
    const first = text.charAt(from);
    const quote = text.startsWith('\\"', from) ? '\\"' :
      /["'\x60]/.test(first) ? (text.startsWith(first.repeat(3), from) ? first.repeat(3) : first) : '';
    const property = /"$/.test(name) && head.endsWith('"') && /[{,]/.test(head);
    if (code && !quote && /[a-z_$]/i.test(first)) continue;
    // Narrow only explicit shell arguments. An ordinary assignment can
    // contain unquoted spaces. Keep the full mask for ambiguous expansions.
    if (line + head.length === hit.index) {
      const option = /(?:^|[ \t])--$/.test(head) && /^password=$/i.test(hit[0]) &&
        quote !== '\\"' && first !== '{' && (first !== '[' || text.startsWith('[masked]', from));
      const header = /^authorization:/i.test(hit[0]) && /(?:^|[ \t])(?:-H[ \t]*|--header(?:[ \t]+|=))["']$/.test(head);
      if (option || header) {
        let end = wordEnd(text, header ? hit.index - 1 : from);
        if (end >= from && !/\$[({]|\x60/.test(text.slice(from, end)) &&
            (end === text.length || /[ \t\r\n]/.test(text[end]!))) {
          if (header && text[end - 1] === head.at(-1)) end--;
          yield { from, to: end, hold };
          pattern.lastIndex = end;
          continue;
        }
      }
    }
    let to = from;
    if (quote) {
      to = quotedEnd(text, from, quote);
      if (code && to >= from + 2 && text.endsWith(quote, to) &&
          PLACEHOLDER.test(text.slice(from + quote.length, to - quote.length))) {
        pattern.lastIndex = to;
        continue;
      }
    } else if ((first === '{' || first === '[') && !text.startsWith('[masked]', from)) {
      to = containerEnd(text, from);
    }
    if (!(code || property) || !quote) {
      to = lineEnd(text, to);
      const value = text.slice(from, to).trimEnd();
      if (/^[|>][+\d-]{0,2}(?:\s+#.*)?$/.test(value) ||
          (hit[0].includes(':') && text.slice(hit.index, from).includes('\n') && !quote)) {
        to = indentedEnd(text, to, (head.match(/^\s*/)?.[0].length ?? 0));
      }
      while (to < text.length && /\\\s*$/.test(text.slice(text.lastIndexOf('\n', to - 1) + 1, to))) to = lineEnd(text, to + 1);
    }
    yield { from: separate ? hit.index : from, to, hold };
    pattern.lastIndex = to;
  }
}
