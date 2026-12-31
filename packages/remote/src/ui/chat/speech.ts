import type { ChatMessage } from '../ds/contract.ts';
import type { Locale } from '../i18n/text.ts';
import { markdownParts, type MarkdownPart } from './markdown.ts';
import { words } from './words.ts';

interface Line { readonly text: string; readonly lang: Locale }
export interface Speaking {
  /** The answer that is read. Empty for a sentence of the page itself. */
  readonly reading?: string;
  /** A part was left out: the device has no voice of its own for it. */
  readonly missing: boolean;
  readonly handsFree?: boolean;
}

const SILENT = new Set<string>(['code', 'table', 'math', 'image', 'html', 'mdx', 'def', 'hr']);
const BLOCKS = new Set<string>(['paragraph', 'heading', 'list', 'list_item', 'blockquote', 'alert', 'descriptionTerm', 'descriptionDetail']);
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
    // At most 240 characters at a time, cut between two words.
    return [...new Intl.Segmenter(lang, { granularity: 'sentence' }).segment(paragraph)]
      .flatMap(({ segment }) => segment.match(/\S.{0,239}(?!\S)|\S{1,240}/gu) ?? []).map(part => ({ text: part.trim(), lang }));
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
  let handsFree = false;
  let screen: WakeLockSentinel | undefined;
  let shown: readonly ChatMessage[] = [];
  let waited = false;
  const over = new Set<string>();
  const tell = () => changed({ reading: current?.id, missing, handsFree });
  const waits = () => shown.some(({ blocks }) => blocks.some(block =>
    block.type === 'permission' ? block.labels.title : block.type === 'tool-call' && block.question));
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
    utterance.onerror = ({ error }) => own !== turn ? undefined
      : ['not-allowed', 'interrupted', 'canceled'].includes(error) ? stop() : next();
    // iPhone can lose the end of a sentence: the next ones then wait for `cancel`.
    timer = setTimeout(() => { turn++; synth.cancel(); next(); }, 4000 + text.length * 150);
    synth.speak(utterance);
  }
  function stop() {
    if (!current && !missing) return;
    clearTimeout(timer);
    turn++;
    [queue, current, missing] = [[], undefined, false];
    synth.cancel();
    tell();
  }
  /** Call it in the tap itself: a phone refuses the first sound otherwise. */
  function say(id: string, text: string, after = false) {
    const lines = spoken(text, page()).map(line => ({ ...line, id, voice: voiceFor(line.lang) }));
    const ready = lines.filter((line): line is Spoken => !!line.voice);
    if (after && current) { queue.push(...ready); return; }
    turn++;
    synth.cancel();
    missing = ready.length < lines.length;
    queue = ready;
    next();
  }
  /** A phone that locks stops the voice. */
  async function keepAwake() {
    if (!handsFree || win.document.visibilityState !== 'visible') return;
    try {
      const held = await win.navigator.wakeLock.request('screen');
      if (handsFree) screen = held; else void held.release();
    } catch { /* The screen may turn off. */ }
  }
  function close() {
    handsFree = false;
    void screen?.release();
    screen = undefined;
    stop();
    tell();
  }
  win.addEventListener('pagehide', close);
  win.document.addEventListener('visibilitychange', keepAwake);
  return {
    stop, close,
    toggleHandsFree() {
      if (handsFree) return close();
      say('', words(page()).handsFreeOn);
      handsFree = !!current;
      void keepAwake();
      tell();
    },
    /** What came before, what failed and what ends while the person writes is never read. */
    follow(next: readonly ChatMessage[], writing: boolean) {
      const first = shown[0]?.id;
      shown = next;
      if (!next.length) stop();
      if (handsFree && first !== undefined && !writing) {
        const answer = next.slice(Math.max(0, next.findIndex(({ id }) => id === first))).filter(({ role }) => role === 'assistant').at(-1);
        const text = answer?.blocks.flatMap(block => block.type === 'text' ? block.text : []).at(-1);
        if (!waited && waits()) say('', words(page()).asks, true);
        else if (answer && text && answer.status === 'completed' && !answer.outcome && !over.has(answer.id)) say(answer.id, text, true);
      }
      waited = waits();
      for (const { id, status } of next) if (status !== 'processing') over.add(id);
    },
    toggle(id: string, text: string) { if (current?.id === id) stop(); else say(id, text); },
    dispose() {
      close();
      win.removeEventListener('pagehide', close);
      win.document.removeEventListener('visibilitychange', keepAwake);
    },
  };
}
