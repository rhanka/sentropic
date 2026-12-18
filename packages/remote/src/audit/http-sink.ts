import type { AuditSinkPort } from '../ports/remote.ts';

export type AuditFetch = (request: Request) => Promise<Response>;

export interface AuditHttpSinkOptions<Receipt> {
  readonly url: string;
  readonly credential: string;
  readonly fetch?: AuditFetch;
  readonly timeoutMs?: number;
  readonly serialize?: (receipt: Receipt) => string;
}

const defaultTimeoutMs = 5000;

function usableHttpsUrl(value: string): boolean {
  const url = URL.parse(value);
  return value.startsWith('https://') && !/[\\?#]/u.test(value)
    && !!url && !url.username && !url.password
    && (value === url.href || value + '/' === url.href);
}

export class AuditHttpSink<Receipt> implements AuditSinkPort<Receipt> {
  readonly #fetch: AuditFetch;
  readonly #url: string;
  readonly #credential: string;
  readonly #timeoutMs: number;
  /**
   * The URL and the credential are never part of an error. Messages carry the
   * fixed sink label only, because the target and the bearer token are both
   * secrets when a transport throws.
   */
  readonly #serialize: (receipt: Receipt) => string;
  #failed = false;

  constructor(options: AuditHttpSinkOptions<Receipt>) {
    // Fail closed: an empty or non-HTTPS target would otherwise only fail
    // per-append while readiness stays true. The message names no value.
    // A whitespace-only credential is empty: a trimmed file must not pass.
    if (!usableHttpsUrl(options.url) || !options.credential.trim()) {
      throw new Error('Remote audit sink requires a canonical HTTPS url and credential');
    }
    this.#url = options.url;
    this.#credential = options.credential;
    this.#timeoutMs = options.timeoutMs ?? defaultTimeoutMs;
    this.#fetch = options.fetch ?? ((request) => fetch(request));
    this.#serialize = options.serialize ?? ((receipt) => JSON.stringify(receipt));
  }

  /**
   * Configured is enough until an append fails: no synthetic traffic is sent,
   * but a failed append fences readiness until a later append succeeds.
   */
  isReady(): boolean {
    return !this.#failed;
  }

  async append(receipt: Receipt): Promise<void> {
    let response: Response;
    // `new Request` and `AbortSignal.timeout` both throw on a bad timeoutMs,
    // and a TypeError can quote the url. The fixed message below stands for
    // every failure, so nothing leaks either way.
    try {
      const request = new Request(this.#url, {
        method: 'POST',
        headers: {
          'authorization': 'Bearer ' + this.#credential,
          'content-type': 'application/json',
        },
        body: this.#serialize(receipt),
        signal: AbortSignal.timeout(this.#timeoutMs),
        redirect: 'error',
      });
      response = await this.#fetch(request);
    } catch {
      this.#failed = true;
      throw new Error('Remote audit append failed');
    }
    try {
      if (!response.ok) {
        this.#failed = true;
        throw new Error('Remote audit append was refused');
      }
      this.#failed = false;
    } finally {
      // Always release the body, accepted or refused: a retained socket costs
      // a connection. The rejection below carries no status, url or credential.
      await response.body?.cancel().catch(() => undefined);
    }
  }
}
