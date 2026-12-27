// Reading all the comments of a page walks its whole history. The download and the MCP list share these places.

/** Under the 60 seconds after which a proxy usually gives up. */
export const READ_ALL_MS = 45_000;
const PLACES = 2;

export class CommentsReadError extends Error {
  readonly code: 'busy' | 'timeout' | 'gone';
  constructor(code: 'busy' | 'timeout' | 'gone') {
    super('comments read ' + code);
    this.code = code;
  }
}

/**
 * Runs `work` in one of the places, one at most for the same caller, refused at once when there is none.
 * The caller has its answer as soon as the time is over or `client` aborts. The place is free only when the work itself
 * has ended, so that no more than PLACES ever run: `work` must check its signal between two reads.
 */
export function createReadBudget(ms = READ_ALL_MS) {
  const callers = new Set<string>();
  return async <T>(caller: string, client: AbortSignal | undefined, work: (signal: AbortSignal) => Promise<T>): Promise<T> => {
    if (callers.size >= PLACES || callers.has(caller)) throw new CommentsReadError('busy');
    if (client?.aborted) throw new CommentsReadError('gone');
    callers.add(caller);
    const stop = new AbortController();
    const { signal } = stop;
    const leave = () => stop.abort(new CommentsReadError('gone'));
    client?.addEventListener('abort', leave);
    const running = work(signal);
    const free = () => { callers.delete(caller); };
    running.then(free, free);
    const timer = setTimeout(() => stop.abort(new CommentsReadError('timeout')), ms);
    try {
      return await Promise.race([running, new Promise<never>((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason));
      })]);
    } finally {
      clearTimeout(timer);
      client?.removeEventListener('abort', leave);
    }
  };
}
