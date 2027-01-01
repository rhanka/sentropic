import type { Line, Message, ReaderHost } from './types.js';

/** Reads the answers of a conversation. Undefined when nothing can speak here. */
export function answerReader({ window: win, voice, phrase, waiting, changed }: ReaderHost) {
  if (!voice) return undefined;
  type Spoken = Line & { readonly id: string };
  let queue: Spoken[] = [];
  let current: Spoken | undefined;
  let started = false;
  let missing = false;
  let automatic = false;
  let turn = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let handsFree = false;
  let screen: WakeLockSentinel | undefined;
  let shown: readonly Message[] = [];
  let writing = false;
  let pending: Message | undefined;
  let announced: string | undefined;
  const over = new Set<string>();
  const tell = () => changed({ reading: current?.id, missing, handsFree });
  function next(tap = false, first = false) {
    clearTimeout(timer);
    const own = ++turn;
    current = queue.shift();
    if (!current && missing) timer = setTimeout(() => { missing = false; tell(); }, 2000);
    tell();
    if (!current) { drain(); return; }
    voice!.say(current, event => {
      if (own !== turn) return;
      if (event === 'started') { started = true; return; }
      if (event === 'refused') { stop(); return; }
      missing ||= event === 'missing';
      next();
    }, tap, first);
  }
  function stop() {
    if (!current && !missing) return;
    clearTimeout(timer);
    turn++;
    [queue, current, missing] = [[], undefined, false];
    voice!.stop();
    tell();
  }
  function stopReading() {
    pending = undefined;
    stop();
  }
  function say(id: string, lines: readonly Line[], tap = false) {
    if (tap) voice!.stop();
    automatic = !tap || !id;
    started = missing = false;
    queue = lines.map(line => ({ ...line, id }));
    next(tap, true);
  }
  function drain() {
    if (current || !handsFree || writing || win.document.visibilityState !== 'visible') return;
    const request = waiting();
    if (request && request !== announced) {
      announced = request;
      say('', [phrase('waiting')]);
    } else if (pending) {
      const { id, lines } = pending;
      pending = undefined;
      say(id, lines!());
    }
  }
  /** A phone that locks stops the voice. */
  async function keepAwake() {
    if (!handsFree || (screen && !screen.released) || win.document.visibilityState !== 'visible') return;
    try {
      const held = await win.navigator.wakeLock.request('screen');
      if (handsFree && (!screen || screen.released) && win.document.visibilityState === 'visible') screen = held; else void held.release();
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
    void keepAwake();
    drain();
  }
  win.addEventListener('pagehide', close);
  win.document.addEventListener('visibilitychange', visibility);
  return {
    stop: stopReading, close,
    toggleHandsFree() {
      if (handsFree) {
        disableHandsFree();
        if (automatic) stop();
        tell();
        return;
      }
      handsFree = true;
      announced = waiting();
      if (!current) say('', [phrase('hands-free')], true);
      void keepAwake();
      tell();
    },
    follow(next: readonly Message[], editing: boolean) {
      const first = shown[0]?.id;
      shown = next;
      writing = editing;
      const start = first === undefined ? next.length : next.findIndex(({ id }) => id === first);
      for (const [index, message] of next.entries()) {
        if (!message.answer || message.answer === 'writing' || over.has(message.id)) continue;
        over.add(message.id);
        if (handsFree && start >= 0 && index >= start && message.answer === 'done' && message.lines) pending = message;
      }
      if (pending && automatic && !started && current?.id) stop();
      drain();
    },
    toggle(id: string, lines: readonly Line[]) { if (current?.id === id) stopReading(); else say(id, lines, true); },
    dispose() {
      close();
      voice!.close();
      win.removeEventListener('pagehide', close);
      win.document.removeEventListener('visibilitychange', visibility);
    },
  };
}
