// SPDX-License-Identifier: Apache-2.0

/** A reading that began longer ago than this answers no new question. */
export const KEPT_MS = 2_000;

type Reading<T> = { began: number; readers: number; done: boolean; abort: AbortController; value: Promise<T> };

/** The work goes on for its other readers when the signal of this one aborts. */
function until<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const stop = () => reject(signal.reason);
    signal.addEventListener('abort', stop, { once: true });
    void work.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}

/**
 * One reading for all the questions of a short period, and never two at a time.
 * An error reaches those who wait for it and is not kept. The reading is aborted with its last reader.
 */
export function sharedReading<T>(read: (signal: AbortSignal) => Promise<T>, now = () => performance.now()) {
  let current: Reading<T> | undefined;

  function begin(): Reading<T> {
    const abort = new AbortController();
    const reading: Reading<T> = { began: now(), readers: 0, done: false, abort, value: read(abort.signal) };
    current = reading;
    reading.value.then(() => { reading.done = true; }, () => { if (current === reading) current = undefined; });
    return reading;
  }

  async function reading(signal: AbortSignal): Promise<Reading<T>> {
    for (;;) {
      signal.throwIfAborted();
      if (current && !current.abort.signal.aborted && now() - current.began < KEPT_MS) return current;
      if (!current || current.done) return begin();
      await until(current.value.then(() => undefined, () => undefined), signal);
    }
  }

  return async (signal: AbortSignal): Promise<T> => {
    for (;;) {
      const joined = await reading(signal);
      // Its last reader can leave between the choice and this line.
      if (joined.abort.signal.aborted) continue;
      joined.readers++;
      try {
        return await until(joined.value, signal);
      } finally {
        if (--joined.readers === 0 && !joined.done) joined.abort.abort();
      }
    }
  };
}
