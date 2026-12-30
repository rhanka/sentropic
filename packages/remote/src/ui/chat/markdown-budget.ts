import { lex, type Extension } from 'svelte-streamdown';

export const MAX_MARKDOWN_DEPTH = 32;
const deepContainer = /^[ \t]*(?:(?:>|(?:[-+*]|\d{1,9}[.)])(?=[ \t]))[ \t]*){24}/u;
const listLines = /^[ \t]*(?:[-+*]|\d{1,9}[.)])[ \t]+[^\n]*(?:\n[ \t]*(?:[-+*]|\d{1,9}[.)])[ \t]+[^\n]*)*/u;

export function literalMarkdown(raw: string) {
  return { type: 'text' as const, raw, text: raw, escaped: true };
}

function exceedsInlineBudget(source: string): boolean {
  // Inline matching can scan the rest of the segment for each marker.
  let remaining = Math.min(128, Math.max(16, Math.floor(512_000 / source.length)));
  for (const _ of source.matchAll(/[*_~`\[<\\]/gu)) {
    if (--remaining < 0) return true;
  }
  return false;
}

export function boundedMarkdown(source: string) {
  const prefix = '\u0000\n\n';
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
      const inline = lexer.inlineTokens.bind(lexer);
      const blocks = lexer.blockTokens.bind(lexer);
      lexer.inlineTokens = (text, tokens = []) => {
        if (!exceedsInlineBudget(text)) return inline(text, tokens);
        tokens.push(literalMarkdown(text));
        return tokens;
      };
      let depth = 0;
      lexer.blockTokens = ((text: string, tokens: ReturnType<typeof inline> = [], clipped?: boolean) => {
        if (depth < MAX_MARKDOWN_DEPTH) {
          depth++;
          try { return blocks(text, tokens, clipped); } finally { depth--; }
        }
        tokens.push(literalMarkdown(text));
        lexer.state.top = true;
        return tokens;
      }) as typeof lexer.blockTokens;
      return { type: 'space', raw: prefix };
    },
  };
  return lex(prefix + source, [budget]);
}
