/** What became of what was sent: `refused` when nothing arrived, `uncertain` when some of it may have. */
export type Outcome = 'sent' | 'refused' | 'uncertain';

/** A program takes what follows within about 100 ms for the same paste: the return waits longer. */
export const RETURN_PAUSE_MS = 150;
export const RETURN = Uint8Array.of(0x0d);
/**
 * What stops an answer: the Escape key, after a space that goes once it is over. Stopped before its first word,
 * Claude gives the question back when its input area is empty, and the next text would follow it there.
 */
export const STOP: readonly (readonly Uint8Array[])[] = [[Uint8Array.of(0x20, 0x1b)], [Uint8Array.of(0x7f)]];

const encoder = new TextEncoder();

/** A text in records of `max` bytes at most, never cut inside a character: each one is read alone. */
export function records(text: string, max: number): Uint8Array[] {
  const bytes = encoder.encode(text);
  const parts: Uint8Array[] = [];
  for (let from = 0; from < bytes.length;) {
    let to = Math.min(from + max, bytes.length);
    while (to < bytes.length && (bytes[to] & 0xc0) === 0x80) to--;
    parts.push(bytes.subarray(from, to));
    from = to;
  }
  return parts;
}

/**
 * What one tap sends to the program of a terminal, in steps, one tap at a time. In one block, a text
 * and its return read as a paste, and the text waits in the input area of the program. So the return
 * is a step of its own: it leaves once the workstation has written the text, whatever the link takes.
 *
 * `write` sends one record and gives its number, or nothing when it did not leave. `changed` follows
 * what happens by itself: the next step.
 */
export function createSubmission(write: (bytes: Uint8Array) => number | undefined, changed: () => void) {
  let sending: {
    readonly waits: Set<number>;
    done(outcome: Outcome, reason?: string): void;
    readonly steps: (readonly Uint8Array[])[];
    arrived: boolean;
    failed: boolean;
    /** Why the workstation refused, in its own code. */
    reason?: string;
    pause?: ReturnType<typeof setTimeout>;
  } | undefined;

  function settle(outcome: Outcome) {
    const { done, pause, reason } = sending!;
    clearTimeout(pause);
    sending = undefined;
    done(outcome, reason);
  }

  function next() {
    for (const part of sending!.steps.shift()!) {
      const number = write(part);
      if (number === undefined) { lose(); return; }
      sending!.waits.add(number);
    }
  }

  /** The control or the link is gone: what has no answer stays unknown, and nothing more leaves. */
  function lose() {
    if (sending) settle(sending.arrived || sending.waits.size ? 'uncertain' : 'refused');
  }

  return {
    get active() { return sending !== undefined; },
    start(steps: readonly (readonly Uint8Array[])[], done: (outcome: Outcome, reason?: string) => void) {
      sending = { waits: new Set(), done, steps: [...steps], arrived: false, failed: false };
      next();
    },
    answered(number: number, result: 'applied' | 'refused' | 'uncertain', reason?: string) {
      if (!sending?.waits.delete(number)) return;
      if (result !== 'refused') sending.arrived = true;
      if (result === 'refused') sending.reason ??= reason;
      if (result !== 'applied') sending.failed = true;
      if (sending.waits.size) return;
      if (sending.failed) lose();
      else if (!sending.steps.length) settle('sent');
      else sending.pause = setTimeout(() => { next(); changed(); }, RETURN_PAUSE_MS);
    },
    lose,
  };
}
