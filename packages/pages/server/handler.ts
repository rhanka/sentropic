import type { IncomingMessage, ServerResponse } from 'node:http';
export interface PagesConfig {
  readonly origin: string;
  readonly host: string;
  readonly rawBase: string;
  readonly oidcIssuer: string;
}
const tierOrigins = new Set(['https://pages.sent-tech.ca', 'https://preprod.pages.sent-tech.ca']);
export function pagesOrigin(origin = '') {
  if (!tierOrigins.has(origin)) throw new Error('PUBLIC_URL');
  return origin;
}

export function parsePagesConfig(env: Record<string, string | undefined>): PagesConfig {
  const origin = pagesOrigin(env.PUBLIC_URL);
  const host = new URL(origin).host;
  if (env.PAGES_RAW_BASE !== host) throw new Error('PAGES_RAW_BASE');
  if (!env.OIDC_ISSUER) throw new Error('OIDC_ISSUER');
  if ((env.OIDC_CLIENT_ID ?? 'pages') !== 'pages') throw new Error('OIDC_CLIENT_ID');
  if ((env.SESSION_TTL_HOURS ?? '168') !== '168') throw new Error('SESSION_TTL_HOURS');
  return Object.freeze({ origin, host, rawBase: host, oidcIssuer: env.OIDC_ISSUER });
}
export type PagesHandler = (req: IncomingMessage, res: ServerResponse) => void;
export interface PagesLifecycle { close(): Promise<void> }
// Runs each adapter shutdown exactly once; concurrent and later close() calls
// share one cached promise. A synchronous throw becomes that step's rejection,
// so every step is attempted. One failure rejects with its original error;
// several failures reject with an AggregateError holding every reason.
export function createPagesLifecycle(steps: readonly (() => Promise<void> | void)[]): PagesLifecycle {
  let closing: Promise<void> | undefined;
  return Object.freeze({
    close: () => {
      if (closing) return closing;
      let settle!: { resolve: () => void; reject: (reason: unknown) => void };
      closing = new Promise<void>((resolve, reject) => { settle = { resolve, reject }; });
      void (async () => {
        const results = await Promise.allSettled(steps.map((step) => {
          try { return step(); } catch (error) { return Promise.reject(error); }
        }));
        const failures = results.flatMap((r) => r.status === 'rejected' ? [r.reason] : []);
        if (failures.length === 1) settle.reject(failures[0]);
        else if (failures.length > 1) settle.reject(new AggregateError(failures, 'Pages lifecycle shutdown failed'));
        else settle.resolve();
      })();
      return closing;
    },
  });
}

export type OnClose = (step: () => Promise<void> | void) => void;

export function constructPages<T>(build: (onClose: OnClose, shutdown: PagesLifecycle) => T) {
  const steps: (() => Promise<void> | void)[] = [];
  const shutdown = createPagesLifecycle(steps);
  try {
    return build(step => steps.unshift(step), shutdown);
  } catch {
    void shutdown.close().catch(() => undefined);
    throw new Error('Pages service construction failed');
  }
}

export function createPagesDrain(stopAdmission: () => void, shutdown: PagesLifecycle) {
  const pending = new Set<Promise<void>>();
  let closing = false;

  function track(work: Promise<void>) {
    const request = work.finally(() => { pending.delete(request); });
    pending.add(request);
    return request;
  }

  function stop() {
    if (closing) return;
    closing = true;
    stopAdmission();
  }

  const lifecycle = createPagesLifecycle([async () => {
    stop();
    // A disconnected caller can leave a handler running after its socket closes.
    await Promise.allSettled(pending);
    await shutdown.close();
  }]);
  return { track, stop, close: lifecycle.close, closing: () => closing };
}
