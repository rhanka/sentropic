// At most three reads run in the comments store at a time in this pod, in arrival order. The queue wait
// is part of the reader's own time (the caller bounds the whole read), but it is not store time: a
// transaction's own deadline starts only when its work is invoked here. The limit is per pod, so two
// pods admit six between them. Writes never come here.
export interface ReadGate {
  /**
   * Runs `work` when a place is free, in arrival order. Aborting `signal` while queued drops the call;
   * once running, the place is held until the work settles or the held limit gives it back for a lost read.
   */
  run<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T>;
  readonly running: number;
  readonly queued: number;
  /** No read running and none waiting: the only state in which a failed read may be made again. */
  idle(): boolean;
}

export function createReadGate(limit = 3, heldMs = 30_000): ReadGate {
  let running = 0;
  const queue: Array<{ start(): void }> = [];
  const pump = () => {
    while (running < limit && queue.length) { running += 1; queue.shift()!.start(); }
  };
  async function runQueued<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) throw signal.reason ?? new DOMException('The operation was aborted', 'AbortError');
    if (running >= limit || queue.length) {
      await new Promise<void>((resolve, reject) => {
        const entry: { start(): void } = { start: () => undefined };
        const onAbort = () => {
          const at = queue.indexOf(entry);
          if (at >= 0) queue.splice(at, 1);
          reject(signal!.reason ?? new DOMException('The operation was aborted', 'AbortError'));
        };
        entry.start = () => { signal?.removeEventListener('abort', onAbort); resolve(); };
        queue.push(entry);
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    } else {
      running += 1;
    }
    let held = true;
    const free = () => { if (held) { held = false; running -= 1; pump(); } };
    const overdue = setTimeout(() => { console.error(JSON.stringify({ event: 'comments_read_place_overdue' })); free(); }, heldMs);
    try { return await work(); } finally { clearTimeout(overdue); free(); }
  }
  // Same tap as the read share: a signal already aborted rejects at once, possibly before
  // the caller attaches its handler a turn later; awaiters still see the rejection.
  function run<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const result = runQueued(work, signal);
    result.catch(() => undefined);
    return result;
  }
  return { run, idle: () => running === 0 && queue.length === 0,
    get running() { return running; }, get queued() { return queue.length } };
}
