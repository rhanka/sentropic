import type { Locale } from '../i18n/text.ts';
import { markdownParts, type MarkdownPart } from './markdown.ts';

interface Line { readonly text: string; readonly lang: Locale }
export interface Speaking {
  /** The answer that is read. Empty for a sentence of the page itself. */
  readonly reading?: string;
  /** A part was left out: the device has no voice of its own for it. */
  readonly missing: boolean;
}

const LONGEST = 240;
const SILENT = new Set<string>(['code', 'table', 'math', 'image', 'html', 'mdx', 'def', 'hr']);
const BLOCKS = new Set<string>(['paragraph', 'heading', 'list', 'list_item', 'blockquote', 'alert', 'descriptionTerm', 'descriptionDetail']);
// Words that the other language does not have.
const COMMON: Readonly<Record<Locale, ReadonlySet<string>>> = {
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

function languageOf(text: string): Locale | undefined {
  const found = text.toLowerCase().match(/\p{L}+/gu) ?? [];
  const count = (lang: Locale) => found.filter(word => COMMON[lang].has(word)).length;
  const lead = count('fr') - count('en');
  return lead ? lead > 0 ? 'fr' : 'en' : undefined;
}

/** The sentences of an answer, each with its language. Empty when nothing of it can be read. */
export function spoken(text: string, page: Locale): Line[] {
  const paragraphs = shorter(markdownParts(text).map(part => '\n' + wordsOf(part) + '\n').join(''))
    .split('\n').map(paragraph => paragraph.replace(/\s+/gu, ' ').trim()).filter(paragraph => /[\p{L}\p{N}]/u.test(paragraph));
  const whole = languageOf(paragraphs.join(' ')) ?? page;
  return paragraphs.flatMap(paragraph => {
    const lang = languageOf(paragraph) ?? whole;
    const lines: Line[] = [];
    for (const { segment } of new Intl.Segmenter(lang, { granularity: 'sentence' }).segment(paragraph)) {
      let rest = segment.trim();
      while (rest.length > LONGEST) {
        const space = rest.lastIndexOf(' ', LONGEST);
        const end = space > 0 ? space : LONGEST;
        lines.push({ text: rest.slice(0, end), lang });
        rest = rest.slice(end).trim();
      }
      if (rest) lines.push({ text: rest, lang });
    }
    return lines;
  });
}

/** Reads with the voices of the device alone. Undefined in a browser that has no speech. */
export function speaker(win: Window & typeof globalThis, page: () => Locale, changed: (now: Speaking) => void) {
  const synth = win.speechSynthesis;
  if (!synth || !win.SpeechSynthesisUtterance) return undefined;
  synth.getVoices(); // Chrome loads them after the first call.
  type Spoken = Line & { readonly id: string; readonly voice: SpeechSynthesisVoice };
  let queue: Spoken[] = [];
  let current: Spoken | undefined;
  // Chrome forgets the end of a sentence that nothing holds.
  let utterance: SpeechSynthesisUtterance | undefined;
  let missing = false;
  let turn = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tell = () => changed({ reading: current?.id, missing });

  function voiceFor(lang: Locale) {
    const tag = (value: string) => value.replace('_', '-').toLowerCase();
    const mine = win.navigator.languages.map(tag);
    const rank = (voice: SpeechSynthesisVoice) => (mine.includes(tag(voice.lang)) ? 2 : 0) + (voice.default ? 1 : 0);
    // Any other voice would send the answer to a server.
    return synth.getVoices().filter(voice => voice.localService && tag(voice.lang).split('-')[0] === lang)
      .sort((a, b) => rank(b) - rank(a))[0];
  }
  function next() {
    clearTimeout(timer);
    const own = ++turn;
    current = queue.shift();
    tell();
    if (!current) return;
    const { text, voice } = current;
    utterance = Object.assign(new win.SpeechSynthesisUtterance(text), { voice, lang: voice.lang });
    utterance.onend = () => { if (own === turn) next(); };
    utterance.onerror = ({ error }) => {
      if (own === turn) { if (['not-allowed', 'interrupted', 'canceled'].includes(error)) stop(); else next(); }
    };
    // iPhone can lose the end of a sentence: the next ones then wait for `cancel`.
    timer = setTimeout(() => { turn++; synth.cancel(); next(); }, 4000 + text.length * 150);
    synth.speak(utterance);
  }
  function stop() {
    if (!current && !missing) return;
    clearTimeout(timer);
    turn++;
    queue = [];
    current = undefined;
    missing = false;
    synth.cancel();
    tell();
  }
  /** Call it in the tap itself: a phone refuses the first sound otherwise. */
  function say(id: string, text: string) {
    const lines = spoken(text, page()).map(line => ({ ...line, id, voice: voiceFor(line.lang) }));
    const ready = lines.filter((line): line is Spoken => !!line.voice);
    turn++;
    synth.cancel();
    missing = ready.length < lines.length;
    queue = ready;
    next();
  }
  win.addEventListener('pagehide', stop);
  return {
    stop,
    toggle(id: string, text: string) { if (current?.id === id) stop(); else say(id, text); },
    dispose() { stop(); win.removeEventListener('pagehide', stop); },
  };
}
