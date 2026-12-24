/** What became of a text: `refused` when nothing of it arrived, `uncertain` when some of it may have. */
export type Outcome = 'sent' | 'refused' | 'uncertain';

/** A program takes what follows within about 100 ms for the same paste: the return waits longer. */
export const RETURN_PAUSE_MS = 150;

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
 * One text on its way to the program of a terminal, one at a time. In one block, a text and its
 * return read as a paste, and the text waits in the input area of the program. So the return goes
 * alone, and only once the workstation has written the text, whatever the link takes.
 *
 * `write` sends one record and gives its number, or nothing when it did not leave. `changed` follows
 * what happens by itself: the return.
 */
export function createSubmission(write: (bytes: Uint8Array) => number | undefined, changed: () => void) {
  let sending: {
    readonly waits: Set<number>;
    done(outcome: Outcome): void;
    arrived: boolean;
    failed: boolean;
    returned: boolean;
    pause?: ReturnType<typeof setTimeout>;
  } | undefined;

  function settle(outcome: Outcome) {
    const { done, pause } = sending!;
    clearTimeout(pause);
    sending = undefined;
    done(outcome);
  }

  function put(parts: readonly Uint8Array[]) {
    for (const part of parts) {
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
    start(parts: readonly Uint8Array[], done: (outcome: Outcome) => void) {
      sending = { waits: new Set(), done, arrived: false, failed: false, returned: false };
      put(parts);
    },
    answered(number: number, result: 'applied' | 'refused' | 'uncertain') {
      if (!sending?.waits.delete(number)) return;
      if (result !== 'refused') sending.arrived = true;
      if (result !== 'applied') sending.failed = true;
      if (sending.waits.size) return;
      if (sending.failed) lose();
      else if (sending.returned) settle('sent');
      else {
        sending.pause = setTimeout(() => {
          sending!.returned = true;
          put([Uint8Array.of(0x0d)]);
          changed();
        }, RETURN_PAUSE_MS);
      }
    },
    lose,
  };
}
