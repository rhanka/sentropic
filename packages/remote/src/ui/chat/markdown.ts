import { decodeHTMLStrict } from 'entities/decode';
import type { StreamdownToken } from 'svelte-streamdown';
import { boundedMarkdown, literalMarkdown, MAX_MARKDOWN_DEPTH, type MarkdownLabel } from './markdown-budget.ts';

type TextRun = { readonly text: string; readonly offset: number; readonly sourceLength?: number };
export type MarkdownPart = {
  readonly token: StreamdownToken;
  readonly children: MarkdownPart[];
  readonly runs: TextRun[];
};

function referenceLinks(text: string, destinations: ReadonlyMap<string, string>,
  label: MarkdownLabel): StreamdownToken[] {
  const tokens: StreamdownToken[] = [];
  const literal = (value: string): StreamdownToken => ({ type: 'text', raw: value, text: value });
  let start = 0;
  for (const match of text.matchAll(/\[([^\[\]]+)\]/gu)) {
    const name = match[1].trim().replace(/\s+/gu, ' ').toLowerCase();
    const href = destinations.get(name);
    if (!href) continue;
    if (match.index > start) tokens.push(literal(text.slice(start, match.index)));
    tokens.push({ type: 'link', raw: match[0], text: match[1], href, title: null, tokens: label(match[1]) });
    start = match.index + match[0].length;
  }
  if (start && start < text.length) tokens.push(literal(text.slice(start)));
  return tokens;
}

function textRuns(text: string, offset: number, decode: boolean, escapedPipes = false): TextRun[] {
  const runs: TextRun[] = [];
  let start = 0;
  if ((decode && text.includes('&')) || (escapedPipes && text.includes('\\|'))) {
    for (const match of text.matchAll(/\\\||&(?:#[0-9]+|#[xX][\da-fA-F]+|[a-zA-Z][\da-zA-Z]*);/gu)) {
      const value = match[0] === '\\|' && escapedPipes ? '|' : decode ? decodeHTMLStrict(match[0]) : match[0];
      if (value === match[0]) continue;
      if (match.index > start) runs.push({ text: text.slice(start, match.index), offset: offset + start });
      runs.push({ text: value, offset: offset + match.index, sourceLength: match[0].length });
      start = match.index + match[0].length;
    }
  }
  if (start < text.length) runs.push({ text: text.slice(start), offset: offset + start });
  return runs;
}

// Marked normalizes newlines before producing tokens. Keep offsets in the wire text.
export function markdownParts(raw: string, tokenize?: (source: string) => StreamdownToken[]): MarkdownPart[] {
  const plain = (text: string, offset: number): MarkdownPart => ({
    token: literalMarkdown(text), children: [], runs: [{ text, offset }],
  });
  const source = raw.replace(/\r\n?/gu, '\n');
  const carriageReturns = [...raw.matchAll(/\r\n/gu)].map((match, index) => match.index - index);
  const destinations = new Map<string, string>();
  let label: MarkdownLabel = () => [];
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

  function place(tokens: readonly StreamdownToken[], start: number, end: number, depth = 0, inTable = false): MarkdownPart[] {
    let cursor = start;
    function find(text: string, from: number, to: number, escapedPipes: boolean) {
      if (escapedPipes && text.includes('|')) {
        const pieces = text.split('|').map(piece => piece.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'));
        const pattern = new RegExp(pieces.join(String.raw`\\?\|`), 'gu');
        pattern.lastIndex = from;
        const match = pattern.exec(source);
        if (match && pattern.lastIndex <= to) return { start: match.index, end: pattern.lastIndex };
        return undefined;
      }
      const offset = source.indexOf(text, from);
      return offset >= from && offset + text.length <= to ? { start: offset, end: offset + text.length } : undefined;
    }
    function part(token: StreamdownToken, nesting: number, escapedPipes: boolean): MarkdownPart {
      if (nesting > MAX_MARKDOWN_DEPTH) throw new RangeError('Markdown depth');
      // Table rows and sections have no raw string. Their cells share the table's cursor.
      let raw = 'raw' in token ? token.raw : '';
      let location = raw ? find(raw, cursor, end, escapedPipes) : undefined;
      if (!location && raw !== raw.trimEnd()) {
        raw = raw.trimEnd();
        if (raw) location = find(raw, cursor, end, escapedPipes);
      }
      const from = location?.start ?? cursor;
      const to = location?.end ?? end;
      const text = 'text' in token && typeof token.text === 'string' ? token.text : '';
      if (token.type === 'text' && token.escaped) {
        if (location) cursor = to;
        return plain(location ? rawText(from, to) : text, rawOffset(from));
      }
      let body = from;
      if (location) {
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
      if (location) cursor = to;
      if (token.type === 'inline-citations' && destinations.size) {
        const links = referenceLinks(text, destinations, label);
        if (links.length) return { token, children: place(links, body, to, nesting + 1, escapedPipes), runs: [] };
      }
      if ('tokens' in token && token.tokens?.length && token.type !== 'image') {
        // Inline children start after their opening Markdown markers and end before a link destination.
        const first = text ? find(text, body, to, escapedPipes) : undefined;
        const table = escapedPipes || token.type === 'table';
        const children = location || first
          ? place(token.tokens as StreamdownToken[], first?.start ?? body, first?.end ?? to, nesting + 1, table)
          : (token.tokens as StreamdownToken[]).map(child => part(child, nesting + 1, table));
        if (!location && first) cursor = first.end;
        return { token, children, runs: [] };
      }

      // Dedented code and quoted lines may no longer be contiguous in the source.
      let scan = body;
      const decode = token.type !== 'code' && token.type !== 'codespan' && token.type !== 'math';
      const lines = text.includes('\n') ? text.split(/(?<=\n)/u) : [text];
      const runs: TextRun[] = [];
      for (const line of lines) {
        const words = line.endsWith('\n') ? line.slice(0, -1) : line;
        const match = find(words, scan, to, escapedPipes);
        const newline = line.slice(words.length);
        const offset = match?.start ?? scan;
        scan = match ? match.end + newline.length : Math.min(to, scan + line.length);
        const written = match ? source.slice(match.start, match.end) + newline : line;
        for (const run of textRuns(written, rawOffset(offset), decode, escapedPipes && match !== undefined)) runs.push(run);
      }
      if (!location) cursor = scan;
      return { token, children: [], runs };
    }
    return tokens.map(token => {
      if (depth > 0) return part(token, depth, inTable);
      const start = cursor;
      try {
        return part(token, depth, inTable);
      } catch {
        const text = 'raw' in token ? token.raw : '';
        const location = find(text, start, end, false);
        cursor = location?.end ?? start;
        const from = location?.start ?? start;
        return plain(location ? rawText(from, cursor) : text, rawOffset(from));
      }
    });
  }

  const rawText = (from: number, to: number) => raw.slice(rawOffset(from), rawOffset(to));
  try {
    const parsed = tokenize ? { tokens: tokenize(source), label } : boundedMarkdown(source);
    const { tokens } = parsed;
    label = parsed.label;
    for (const token of tokens) {
      if (token.type === 'def' && !destinations.has(token.tag)) destinations.set(token.tag, token.href);
    }
    return place(tokens, 0, source.length);
  } catch {
    return [plain(raw, 0)];
  }
}

export function markdownUrl(value: string, base: string): string | undefined {
  try {
    const address = decodeHTMLStrict(value);
    // Validate a scheme hidden by leading percent-encoded whitespace as well.
    const candidate = address.replace(/^(?:[\x00-\x20]|%[01][\da-f]|%20)+/iu, '');
    const url = new URL(address, base);
    const protocols = ['http:', 'https:'];
    if (!protocols.includes(url.protocol)) return undefined;
    if (candidate !== address && !protocols.includes(new URL(candidate, base).protocol)) return undefined;
    return url.href;
  } catch {
    return undefined;
  }
}

function hasLabel(part: MarkdownPart): boolean {
  if (part.token.type === 'html' || part.token.type === 'mdx' || part.token.type === 'def') return false;
  return part.runs.some(run => run.text.trim()) || part.children.some(hasLabel);
}

export function markdownHref(part: MarkdownPart, base: string): string | undefined {
  const { token } = part;
  if ((token.type === 'link' || token.type === 'image') && token.href && hasLabel(part)) {
    return markdownUrl(token.href, base);
  }
}
