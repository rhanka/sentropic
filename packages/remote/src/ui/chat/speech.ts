import { answerReader, spoken, type Line, type ReaderHost, type Voice } from '@sentropic/chat-ui/speech';
import type { ChatMessage } from '../ds/contract.ts';
import type { Locale } from '../i18n/text.ts';
import { markdownParts } from './markdown.ts';
import { words } from './words.ts';

export const linesOf = (text: string, locale: Locale): Line[] => spoken(markdownParts(text), locale);

/** What the shared reader needs to know of a message of Remote. */
function heard({ id, role, status, outcome, blocks }: ChatMessage, locale: () => Locale) {
  const text = blocks.findLast(block => block.type === 'text')?.text;
  return { id, lines: text ? () => linesOf(text, locale()) : undefined, answer: role !== 'assistant' ? undefined
    : status === 'processing' ? 'writing' as const : status === 'completed' && !outcome ? 'done' as const : 'failed' as const };
}

export function conversationReader(window: Window, voice: Voice | undefined, locale: () => Locale, changed: ReaderHost['changed']) {
  let shown: readonly ChatMessage[] = [];
  const reader = answerReader({ window, voice, changed,
    phrase: what => ({ text: words(locale())[what === 'waiting' ? 'asks' : 'handsFreeOn'], lang: locale() }),
    waiting: () => shown.at(-1)?.blocks.findLast(block => block.type === 'permission' &&
      block.labels.title && !block.chosen && !block.outcome && (block.expiresAt ?? 0) > Date.now())?.id });
  return reader && { ...reader, follow(next: readonly ChatMessage[], editing: boolean) {
    shown = next;
    reader.follow(next.map(message => heard(message, locale)), editing);
  } };
}

export interface Speaking {
  /** The answer that is read. Empty for a sentence of the page itself. */
  readonly reading?: string;
  /** A part was left out: the device has no voice of its own for it. */
  readonly missing: boolean;
  readonly handsFree?: boolean;
}

export const spoken = linesOf;

/** Reads with the voices of the device alone. Undefined in a browser that has no speech. */
export function speaker(win: Window & typeof globalThis, voice: Voice | undefined, page: () => Locale, changed: (now: Speaking) => void) {
  if (!voice) return undefined;
  type Spoken = Line & { readonly id: string };
  let queue: Spoken[] = [];
  let current: Spoken | undefined;
  let missing = false;
  let waitingForVoice = false;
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
  function next(tap = false) {
    clearTimeout(timer);
    const own = ++turn;
    current = queue.shift();
    if (!current && missing) timer = setTimeout(() => { missing = false; tell(); }, 2000);
    tell();
    if (!current) { drain(); return; }
    waitingForVoice = true;
    voice!.say(current, event => {
      if (own !== turn) return;
      waitingForVoice = false;
      if (event === 'started') return;
      if (event === 'refused') { stop(); return; }
      missing ||= event === 'missing';
      next();
    }, tap);
  }
  function stop() {
    if (!current && !missing) return;
    clearTimeout(timer);
    turn++;
    [queue, current, missing, waitingForVoice] = [[], undefined, false, false];
    voice!.stop();
    tell();
  }
  function say(id: string, text: string, gesture = false) {
    if (gesture) voice!.stop();
    missing = false;
    automatic = !gesture || !id;
    queue = linesOf(text, page()).map(line => ({ ...line, id }));
    next(gesture);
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
      voice!.close();
    },
  };
}
