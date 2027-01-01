import type { Line } from './types.js';

/** What the Markdown renderer of the host made of an answer. */
export interface MarkdownPart {
  readonly token: { readonly type: string; readonly escaped?: boolean };
  readonly children: readonly MarkdownPart[];
  readonly runs: readonly { readonly text: string }[];
}

const SILENT = new Set<string>(['code', 'table', 'math', 'image', 'html', 'mdx', 'def', 'hr']);
const BLOCKS = new Set<string>(['paragraph', 'heading', 'list', 'list_item', 'blockquote', 'alert', 'descriptionTerm', 'descriptionDetail']);
const COMMON = {
  fr: new Set('le la les l des du de et est un une dans pour que qui qu pas ne je tu il elle nous sur avec ce cette ces sont au aux ou tes ton ta c d j n'.split(' ')),
  en: new Set('the of and to is in that it for with are this was be not you have has by from will can an at your we they were i'.split(' ')),
};
const SITE = /https?:\/\/(?:www\.)?([^\s/?#:]+)\S*?(?=[.,;:!?)\]]*(?:\s|$))/giu;
const PATH = /[~\w@.+-]*(?:\/[\w@.+-]+)+\/?/gu;

const shorter = (text: string) => text.replace(SITE, '$1')
  .replace(PATH, path => /^[~./@]|\.[a-z]\w*\.?$|\/.*[a-z].*\//iu.test(path) ? path.split('/').filter(Boolean).at(-1)! : path)
  .replace(/\p{Extended_Pictographic}|\uFE0F|\u200D/gu, ' ');

/** What an eye reads as a sentence. A text that the page could not parse may hold code: it stays silent. */
function wordsOf({ token, children, runs }: MarkdownPart): string {
  if (SILENT.has(token.type) || (token.type === 'text' && token.escaped)) return ' ';
  const text = children.length ? children.map(wordsOf).join('') : runs.map(run => run.text).join('').replace(/\s+/gu, ' ');
  // A name inside a sentence belongs to it. A command does not.
  if (token.type === 'codespan') return /\s/u.test(text.trim()) ? ' ' : text;
  return token.type === 'br' ? ' ' : BLOCKS.has(token.type) ? '\n' + text + '\n' : text;
}

function languageOf(text: string): keyof typeof COMMON | undefined {
  const found = text.toLowerCase().match(/\p{L}+/gu) ?? [];
  const count = (lang: keyof typeof COMMON) => found.filter(word => COMMON[lang].has(word)).length;
  const lead = count('fr') - count('en');
  return lead ? lead > 0 ? 'fr' : 'en' : undefined;
}

/** The sentences of an answer, each with its language. Empty when nothing of it can be read. */
export function spoken(parts: readonly MarkdownPart[], page: string): Line[] {
  const paragraphs = shorter(parts.map(part => '\n' + wordsOf(part) + '\n').join(''))
    .split('\n').map(paragraph => paragraph.replace(/\s+/gu, ' ').trim()).filter(paragraph => /[\p{L}\p{N}]/u.test(paragraph));
  const whole = languageOf(paragraphs.join(' ')) ?? page;
  return paragraphs.flatMap(paragraph => {
    const lang = languageOf(paragraph) ?? whole;
    const sentences = typeof Intl.Segmenter === 'function'
      ? Array.from(new Intl.Segmenter(lang, { granularity: 'sentence' }).segment(paragraph), ({ segment }) => segment)
      : paragraph.match(/.*?[.!?…]+(?=\s|$)|.+$/gu) ?? [];
    return sentences.flatMap(sentence => {
      const language = sentence.trim().split(/\s+/u).length >= 3 ? languageOf(sentence) ?? lang : lang;
      // At most 240 characters at a time, cut between two words.
      return (sentence.match(/\S.{0,239}(?!\S)|\S{1,240}/gu) ?? []).map(part => ({ text: part.trim(), lang: language }));
    });
  });
}
