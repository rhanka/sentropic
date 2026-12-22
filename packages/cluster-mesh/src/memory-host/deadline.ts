/** Wait for `task` until its time is over or `closing` aborts, whichever comes
 * first. The signal then aborts; a task that ignores it is left behind and what
 * it answers later is ignored. */
export const withDeadline = <T>(task: (signal: AbortSignal) => Promise<T>, closing: AbortSignal, timeoutMs?: number): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const own = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settle = (): void => {
      clearTimeout(timer);
      closing.removeEventListener('abort', stop);
    };
    const stop = (): void => {
      settle();
      own.abort();
      reject(new Error('stopped waiting'));
    };
    if (closing.aborted) return stop();
    closing.addEventListener('abort', stop, { once: true });
    if (timeoutMs !== undefined) timer = setTimeout(stop, timeoutMs);
    Promise.resolve().then(() => task(own.signal)).then(resolve, reject).finally(settle);
  });
