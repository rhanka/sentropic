/** Alone in its file: the modules that extend it can load before the router does. */
export class RequestError extends Error {
  readonly status: number;
  readonly code: string;
  /** `retryAfter`: seconds the client should wait. `message`: what the caller can do instead. */
  readonly advice: { retryAfter?: number; message?: string };

  constructor(status: number, code: string, advice: { retryAfter?: number; message?: string } = {}) {
    super(code);
    this.status = status;
    this.code = code;
    this.advice = advice;
  }
}
