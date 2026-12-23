/** Requests of `site-enrolment.ts`: their time limit, and what may be said of a failure. */
const REQUEST_MS = 10_000;

/** Bounds each request. A poll is sent again when no answer came; an opening is not, it would leave two requests. */
export function bounded(network: typeof fetch, deadline: AbortSignal, attempts: number): typeof fetch {
  return async (input, init) => {
    for (let left = attempts - 1; ; left -= 1) {
      const request = new AbortController();
      const stop = () => { request.abort(); };
      deadline.addEventListener('abort', stop, { once: true });
      const timer = setTimeout(stop, REQUEST_MS);
      try {
        deadline.throwIfAborted();
        const response = await network(input, { ...init, signal: request.signal });
        // Read here: the limit covers the whole answer, not only its headers.
        return new Response(await response.arrayBuffer(), { status: response.status });
      } catch (error) {
        if (left <= 0 || deadline.aborted) throw error;
      } finally {
        clearTimeout(timer);
        deadline.removeEventListener('abort', stop);
      }
    }
  };
}

/** Our own codes only: a transport error can quote an address or an answer. */
export function reasonOf(error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  return /^(?:enrolment|ceremony)-[a-z0-9:_-]{1,96}$/u.test(message) ? message : 'site-unreachable';
}
