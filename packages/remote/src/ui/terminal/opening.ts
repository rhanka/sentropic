import { setText } from '../i18n/text.ts';
import { action } from '../session-controls/view.ts';

/** An opening that lasts longer than this says how far it is. */
export const LATE_MS = 2_000;
/** Nothing more came for this long: what is missing does not come by itself. */
export const SILENT_MS = 10_000;

/**
 * The workstation sends all the output that it kept, then the one of now. Until the second is there, the lines of
 * another hour would pass for it. `place` is the one of the screen: nothing moves when what is said there comes or
 * goes. `show` is for who wants to see the lines as they come: they are told over them that these are old, and that
 * nothing can be typed yet. `changed` says that there is something to offer. `silent` says that nothing more comes: the
 * last record can have lost its end, and the program can wait at its prompt.
 */
export function mountOpening(place: HTMLElement, show: () => void, changed: () => void, silent: () => void) {
  const doc = place.ownerDocument;
  const wait = Object.assign(doc.createElement('div'), { className: 'remote-screen-wait', hidden: true });
  const far = wait.appendChild(doc.createElement('p'));
  far.setAttribute('role', 'status');
  const ask = action(wait, 'terminal.pastShow', show);
  ask.classList.add('remote-touch');
  place.append(wait);
  /** Where the output that was kept starts, how far it is, and where it ends. */
  let past: { from?: number; at: number; end: number } | undefined;
  let late = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let silence: ReturnType<typeof setTimeout> | undefined;

  function say({ from, at, end }: NonNullable<typeof past>) {
    // The share that changes is for the eyes: the sentence was heard when it came.
    if (!wait.hidden) far.setAttribute('aria-live', 'off');
    // The first record can be beyond the place where the page goes on.
    const share = from === undefined || from >= end ? 0 : Math.max(0, (at - from) / (end - from));
    setText(far, ask.hidden ? 'terminal.pastSeen' : 'terminal.past', { percent: Math.floor(100 * share) });
  }
  /** Something came, or can come again. */
  function goOn() {
    clearTimeout(silence);
    if (!past) return;
    silence = setTimeout(silent, SILENT_MS);
    (silence as unknown as { unref?: () => void }).unref?.();
  }
  function stop(): boolean {
    clearTimeout(timer);
    clearTimeout(silence);
    late = false;
    const began = past?.from !== undefined;
    past = undefined;
    return began;
  }

  return {
    /** The output of now is not there yet. */
    get going() { return past !== undefined; },
    /** The terminal is open. It has the output up to `at`, and what was kept goes on to `end`. */
    start(at: number, end: number) {
      const from = past?.from;
      stop();
      if (!(at < end)) return;
      say(past = { from, at, end });
      goOn();
      timer = setTimeout(() => { late = true; changed(); }, LATE_MS);
      (timer as unknown as { unref?: () => void }).unref?.();
    },
    goOn,
    /** This record is on the terminal. True once the output of now is there. */
    written({ firstSeq, lastSeq, segLast }: { firstSeq: number; lastSeq: number; segLast: boolean }): boolean {
      if (!past) return true;
      past.from ??= firstSeq - 1;
      if (segLast) past.at = Math.max(past.at, lastSeq);
      if (past.at < past.end) { say(past); goOn(); return false; }
      stop();
      return true;
    },
    /** Nothing more of it comes. True when a part of it came. */
    stop,
    /**
     * Says how far an opening is: over its `lines`, as long as they are on screen, or on the empty one when it lasts, if
     * it `can` be said there. True when the person was on the button as it went.
     */
    offer(can: boolean, lines: boolean): boolean {
      const hidden = !past || !(lines || (can && late));
      const left = (hidden || lines) && doc.activeElement === ask;
      const anew = wait.hidden || ask.hidden !== lines;
      wait.hidden = hidden;
      ask.hidden = lines;
      for (const name of ['st-alert', 'st-alert--warning']) wait.classList.toggle(name, lines);
      if (past && !hidden && anew) {
        say(past);
        far.setAttribute('aria-live', 'polite');
      }
      return left;
    },
  };
}
