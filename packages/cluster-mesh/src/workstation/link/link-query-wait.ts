export const LINK_QUERY_TIMEOUT_MS = 2_000;

interface Clock {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

// One wait per socket. The early hello and the answer each have their own
// budget. A delayed timer must not allow an answer received after suspend.
export class LinkQueryWait {
  readonly #clock: Clock;
  readonly #start: number;
  #timer: unknown;

  constructor(clock: Clock, start: number, timeout: () => void) {
    this.#clock = clock;
    this.#start = start;
    this.#timer = clock.setTimeout(timeout, LINK_QUERY_TIMEOUT_MS);
  }

  expired(now: number | null): boolean {
    return now === null || now < this.#start || now - this.#start >= LINK_QUERY_TIMEOUT_MS;
  }

  cancel(): void {
    this.#clock.clearTimeout(this.#timer);
  }
}
