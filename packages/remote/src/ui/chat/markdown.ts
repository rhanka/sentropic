import { lex, type StreamdownToken } from 'svelte-streamdown';

type TextRun = { readonly text: string; readonly offset?: number };
export type MarkdownPart = {
  readonly token: StreamdownToken;
  readonly children: MarkdownPart[];
  readonly runs: TextRun[];
};

const MAX_MARKDOWN_LENGTH = 16 * 1024;
const MAX_MARKDOWN_DEPTH = 32;
const deepMarkup = /(?:^[ \t]{64}|(?:>[ \t]*){33}|[*_~`]{65}|\[{33})/mu;

// Marked normalizes newlines before producing tokens. Keep offsets in the wire text.
export function markdownParts(raw: string, tokenize = lex): MarkdownPart[] {
  const plain = (): MarkdownPart[] => [{
    token: { type: 'text', raw, text: raw }, children: [], runs: [{ text: raw, offset: 0 }],
  }];
  if (raw.length > MAX_MARKDOWN_LENGTH || deepMarkup.test(raw)) return plain();

  const source = raw.replace(/\r\n?/gu, '\n');
  const carriageReturns = [...raw.matchAll(/\r\n/gu)].map((match, index) => match.index - index);
  function rawOffset(offset: number): number {
    let low = 0;
    let high = carriageReturns.length;
    while (low < high) {
      const at = (low + high) >>> 1;
      if (carriageReturns[at] < offset) low = at + 1;
      else high = at;
    }
    return offset + low;
  }

  function place(tokens: readonly StreamdownToken[], start: number, end: number, depth = 0): MarkdownPart[] {
    let cursor = start;
    function find(text: string, from: number, to: number): number {
      const offset = source.indexOf(text, from);
      return offset >= from && offset + text.length <= to ? offset : -1;
    }
    function part(token: StreamdownToken, nesting: number): MarkdownPart {
      if (nesting > MAX_MARKDOWN_DEPTH) throw new RangeError('Markdown depth');
      // Table rows and sections have no raw string. Their cells share the table's cursor.
      let raw = 'raw' in token ? token.raw : '';
      let at = raw ? find(raw, cursor, end) : -1;
      if (at < 0 && raw !== raw.trimEnd()) {
        raw = raw.trimEnd();
        at = raw ? find(raw, cursor, end) : -1;
      }
      const from = at < 0 ? cursor : at;
      const to = at < 0 ? end : at + raw.length;
      const text = 'text' in token && typeof token.text === 'string' ? token.text : '';
      let body = from;
      if (at >= 0) {
        if (token.type === 'code' && /^ {0,3}(?:`{3,}|~{3,})/u.test(raw)) {
          body += raw.indexOf('\n') + 1;
        } else if (token.type === 'heading') {
          body += raw.match(/^ {0,3}#{1,6}[ \t]+/u)?.[0].length ?? 0;
        } else if (token.type === 'list_item') {
          body += raw.match(/^[ \t]*\S+[ \t]+(?:\[[ xX]\][ \t]+)?/u)?.[0].length ?? 0;
        } else if (token.type === 'image' || token.type === 'link') {
          body += raw.match(/^!?\[/u)?.[0].length ?? 0;
        }
      }
      const first = text ? find(text, body, to) : -1;
      if (at >= 0) cursor = to;
      if ('tokens' in token && token.tokens?.length && token.type !== 'image') {
        // Inline children start after their opening Markdown markers and end before a link destination.
        const children = at >= 0 || first >= 0
          ? place(token.tokens as StreamdownToken[], first < 0 ? body : first, first < 0 ? to : first + text.length, nesting + 1)
          : (token.tokens as StreamdownToken[]).map(child => part(child, nesting + 1));
        if (at < 0 && first >= 0) cursor = first + text.length;
        return { token, children, runs: [] };
      }

      // Dedented code and quoted lines may no longer be contiguous in the source.
      let scan = body;
      const runs = text.split(/(?<=\n)/u).map(line => {
        const words = line.replace(/\n$/u, '');
        const offset = find(words, scan, to);
        if (offset < 0) return { text: line };
        scan = offset + line.length;
        return { text: line, offset: rawOffset(offset) };
      });
      if (at < 0) cursor = scan;
      return { token, children: [], runs };
    }
    return tokens.map(token => part(token, depth));
  }

  try {
    return place(tokenize(source), 0, source.length);
  } catch {
    return plain();
  }
}

export function markdownUrl(value: string, base: string): string | undefined {
  try {
    const url = new URL(value, base);
    if (url.protocol === 'https:' || url.protocol === 'http:') return url.href;
  } catch {
    return undefined;
  }
}
