import { lex, type Extension } from 'svelte-streamdown';

export type MarkdownLabel = ThisParameterType<Extension['tokenizer']>['lexer']['inlineTokens'];

export const MAX_MARKDOWN_DEPTH = 32;
const deepContainer = /^ {0,3}(?:(?:>|(?:[-+*]|\d{1,9}[.)])(?=[ \t]))[ \t]*){24}/u;
const listLines = /^ {0,3}(?:[-+*]|\d{1,9}[.)])[ \t]+[^\n]*(?:\n[ \t]*(?:[-+*]|\d{1,9}[.)])[ \t]+[^\n]*)*/u;

export function literalMarkdown(raw: string) {
  return { type: 'text' as const, raw, text: raw, escaped: true };
}

function exceedsInlineBudget(source: string): boolean {
  // Inline matching can scan the rest of the segment for each marker.
  let remaining = Math.min(128, Math.max(16, Math.floor(512_000 / source.length)));
  let brackets = 0;
  for (const [marker] of source.matchAll(/[*_~`\[\]<\\]/gu)) {
    if (marker === ']') brackets = Math.max(0, brackets - 1);
    else if (--remaining < 0 || (marker === '[' && ++brackets > MAX_MARKDOWN_DEPTH)) return true;
  }
  return false;
}

export function boundedMarkdown(source: string) {
  const prefix = '\u0000\n\n';
  let label: MarkdownLabel = () => [];
  let initialized = false;
  const budget: Extension = {
    name: 'remote-markdown-budget',
    level: 'block',
    tokenizer(rest) {
      if (initialized) {
        const block = deepContainer.test(rest) && /^[^\n]+(?:\n[ \t]*>[^\n]*)*/u.exec(rest);
        if (block) return literalMarkdown(block[0]);
        const list = listLines.exec(rest)?.[0];
        return list && /^[ \t]{48,}\S/mu.test(list) ? literalMarkdown(list) : undefined;
      }

      // Initialize on a synthetic block before Streamdown can tokenize a list or table.
      initialized = true;
      const lexer = this.lexer;
      const guards = lexer.options.extensions?.block;
      const position = guards?.indexOf(budget.tokenizer) ?? -1;
      if (guards && position > 0) guards.unshift(...guards.splice(position, 1));
      // Some Streamdown versions report any future citation at index zero, forcing
      // Marked to parse the preceding prose one character at a time.
      const starts = lexer.options.extensions?.startInline;
      const citation = starts?.findIndex(start => start.call({ lexer }, 'a[b]') === 0
        && start.call({ lexer }, 'a') === -1) ?? -1;
      if (starts && citation >= 0) starts[citation] = text => text.indexOf('[');
      const inline = lexer.inlineTokens.bind(lexer);
      const blocks = lexer.blockTokens.bind(lexer);
      lexer.inlineTokens = (text, tokens = []) => {
        if (!exceedsInlineBudget(text)) return inline(text, tokens);
        tokens.push(literalMarkdown(text));
        return tokens;
      };
      let depth = 0;
      lexer.blockTokens = ((text: string, tokens: ReturnType<MarkdownLabel> = [], clipped?: boolean) => {
        if (depth < MAX_MARKDOWN_DEPTH) {
          depth++;
          try { return blocks(text, tokens, clipped); } finally { depth--; }
        }
        tokens.push(literalMarkdown(text));
        lexer.state.top = true;
        return tokens;
      }) as typeof lexer.blockTokens;
      label = lexer.inlineTokens;
      return { type: 'space', raw: prefix };
    },
  };
  return { tokens: lex(prefix + source, [budget]), label };
}
