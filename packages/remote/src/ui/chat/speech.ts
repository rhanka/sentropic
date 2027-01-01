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

/** Reads with the voices of the device alone. Undefined in a browser that has no speech. */
export function speaker(win: Window & typeof globalThis, page: () => Locale, changed: (now: Speaking) => void) {
  const synth = win.speechSynthesis;
  if (!synth || !win.SpeechSynthesisUtterance) return undefined;
  let voices = synth.getVoices();
  const ios = /iPhone|iPad|iPod/u.test(win.navigator.userAgent) ||
    (win.navigator.platform === 'MacIntel' && win.navigator.maxTouchPoints > 1);
  type Spoken = Line & { readonly id: string };
  let queue: Spoken[] = [];
  let current: Spoken | undefined;
  // Chrome forgets the end of a sentence that nothing holds.
  let utterance: SpeechSynthesisUtterance | undefined;
  let missing = false;
  let waitingForVoice = false;
  let useDefault = false;
  let automatic = false;
  let turn = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let handsFree = false;
  let screen: WakeLockSentinel | undefined;
  let shown: readonly ChatMessage[] = [];
  let writing = false;
  let pending: { id: string; text: string } | undefined;
  let announced: string | undefined;
  const over = new Set<string>();
  const tell = () => changed({ reading: current?.id, missing, handsFree });
  const request = () => shown.at(-1)?.blocks.findLast(block => block.type === 'permission' &&
    block.labels.title && !block.chosen && !block.outcome && (block.expiresAt ?? 0) > Date.now())?.id;
  function voiceFor(lang: Locale) {
    const tag = (value: string) => value.replace('_', '-').toLowerCase();
    const mine = win.navigator.languages.map(tag);
    const rank = (voice: SpeechSynthesisVoice) => (mine.includes(tag(voice.lang)) ? 2 : 0) + (voice.default ? 1 : 0);
    // Any other voice would send the answer to a server.
    return voices.filter(voice => voice.localService && tag(voice.lang).split('-')[0] === lang)
      .sort((a, b) => rank(b) - rank(a))[0];
  }
  function next(wait = true) {
    clearTimeout(timer);
    waitingForVoice = false;
    const own = ++turn;
    if (queue.length && !voices.length && !ios && wait) {
      current = queue[0];
      waitingForVoice = true;
      timer = setTimeout(() => next(false), 2000);
      tell();
      return;
    }
    missing = false;
    while ((current = queue.shift())) {
      const { text, lang } = current;
      const voice = voiceFor(lang);
      if (!voice && !useDefault) { missing = true; continue; }
      utterance = Object.assign(new win.SpeechSynthesisUtterance(text), { voice: voice ?? null, lang: voice?.lang ?? lang });
      utterance.onend = () => { if (own === turn) next(); };
      utterance.onerror = ({ error }) => own !== turn ? undefined
        : ['not-allowed', 'interrupted', 'canceled'].includes(error) ? stop() : next();
      // iPhone can lose the end of a sentence: the next ones then wait for `cancel`.
      timer = setTimeout(() => { turn++; synth.cancel(); next(); }, 4000 + text.length * 150);
      tell();
      synth.speak(utterance);
      return;
    }
    utterance = undefined;
    if (missing) timer = setTimeout(() => { missing = false; tell(); }, 2000);
    tell();
    drain();
  }
  function voicesChanged() {
    voices = synth.getVoices();
    if (voices.length) useDefault = false;
    if (waitingForVoice && voices.length) next();
  }
  function stop() {
    if (!current && !missing) return;
    clearTimeout(timer);
    turn++;
    [queue, current, missing, waitingForVoice, utterance] = [[], undefined, false, false, undefined];
    synth.cancel();
    tell();
  }
  function say(id: string, text: string, gesture = false) {
    if (gesture) {
      turn++;
      synth.cancel();
      voices = synth.getVoices();
      useDefault = ios && !voices.length;
    }
    automatic = !gesture || !id;
    queue = spoken(text, page()).map(line => ({ ...line, id }));
    next();
  }
  function drain() {
    if (current || !handsFree || writing || win.document.visibilityState !== 'visible') return;
    const waiting = request();
    if (waiting && waiting !== announced) {
      announced = waiting;
      say('', words(page()).asks);
    } else if (pending) {
      const { id, text } = pending;
      pending = undefined;
      say(id, text);
    }
  }
  /** A phone that locks stops the voice. */
  async function keepAwake() {
    if (!handsFree || win.document.visibilityState !== 'visible') return;
    try {
      const held = await win.navigator.wakeLock.request('screen');
      if (handsFree && win.document.visibilityState === 'visible') screen = held; else void held.release();
    } catch { /* The screen may turn off. */ }
  }
  function disableHandsFree() {
    handsFree = false;
    pending = undefined;
    void screen?.release();
    screen = undefined;
  }
  function close() {
    disableHandsFree();
    stop();
    tell();
  }
  function visibility() {
    if (win.document.visibilityState !== 'visible') { stop(); return; }
    announced = request() ?? announced;
    void keepAwake();
    drain();
  }
  win.addEventListener('pagehide', close);
  win.document.addEventListener('visibilitychange', visibility);
  synth.addEventListener('voiceschanged', voicesChanged);
  return {
    stop, close,
    toggleHandsFree() {
      if (handsFree) {
        disableHandsFree();
        if (automatic) stop();
        tell();
        return;
      }
      handsFree = true;
      announced = request();
      if (!current) say('', words(page()).handsFreeOn, true);
      void keepAwake();
      tell();
    },
    follow(next: readonly ChatMessage[], editing: boolean) {
      const first = shown[0]?.id;
      shown = next;
      writing = editing;
      const start = first === undefined ? 0 : next.findIndex(({ id }) => id === first);
      for (const [index, answer] of next.entries()) {
        if (answer.role !== 'assistant' || answer.status === 'processing' || over.has(answer.id)) continue;
        over.add(answer.id);
        if (!handsFree || start < 0 || index < start || answer.status !== 'completed' || answer.outcome) continue;
        const text = answer.blocks.findLast(block => block.type === 'text')?.text;
        if (text) pending = { id: answer.id, text };
      }
      if (pending && automatic && waitingForVoice && current?.id) stop();
      drain();
    },
    toggle(id: string, text: string) { if (current?.id === id) stop(); else say(id, text, true); },
    dispose() {
      close();
      win.removeEventListener('pagehide', close);
      win.document.removeEventListener('visibilitychange', visibility);
      synth.removeEventListener('voiceschanged', voicesChanged);
    },
  };
}
