import type { StreamHubEvent } from '@sentropic/chat-core/runtime/client/streamTypes';
import { createParser } from 'eventsource-parser';

export type Fields = Record<string, unknown>;
export type ChatEvent = Extract<StreamHubEvent, { streamId: string }> & { data: Fields };
/** `unavailable`: this session gives no conversation. `closed`: this view of it is over. */
export type FeedState = 'connecting' | 'live' | 'offline' | 'unavailable' | 'closed';
export interface Start {
  /** The site goes on from the last event of this page. */
  readonly continued: boolean;
  /** What happened before the first event is lost on the site. */
  readonly truncated: boolean;
  readonly events: readonly ChatEvent[];
}
export interface Consumer {
  /** True once a part of what was told is thrown away: the next try reads from the start, and not from its place. */
  state(value: FeedState): boolean | void;
  /** The answer of the site to a page that opens the conversation, or that lost its place in it. */
  start(from: Start): void;
  apply(event: ChatEvent): void;
  receipt?(data: Fields): void;
}

export const sessionPath = (sid: string) => '/api/v1/chat/sessions/' + encodeURIComponent(sid);
/** What each request of the conversation carries. The view is a secret of this page. */
export const requestOptions = (view: string): RequestInit & { headers: Record<string, string> } => ({
  credentials: 'same-origin', cache: 'no-store', redirect: 'error', mode: 'same-origin', headers: { 'X-Remote-View': view },
});
const cursorPattern = /^[A-Za-z0-9_-]{1,511}$/;
class Resync extends Error {}

/** How long the page waits for one answer. */
export const REQUEST_LIMIT_MS = 10_000;
// A stream that ends at once is not a sound one: the wait before the next try goes on growing.
const SOUND_MS = 10_000;
const FIRST_RETRY_MS = 250;

export async function bounded(response: Response, signal: AbortSignal, limit: number, accept: (chunk: string) => void) {
  if (!response.body) throw new Error('No body');
  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  if (signal.aborted) { cancel(); return; }
  signal.addEventListener('abort', cancel, { once: true });
  const decoder = new TextDecoder('utf-8', { fatal: true });
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) { accept(decoder.decode()); return; }
      if ((limit -= value.byteLength) < 0) throw new Resync();
      accept(decoder.decode(value, { stream: true }));
    }
  } finally { signal.removeEventListener('abort', cancel); cancel(); }
}

export function connectChat(fetcher: typeof fetch, sid: string, view: string, consumer: Consumer, previous?: string) {
  let cursor = previous;
  let bootstrap = true;
  let unsupported = false;
  let stopped = false;
  let attempt = 0;
  let retry: ReturnType<typeof setTimeout>;
  let request: AbortController;
  // What the page refuses is not read: the cursor stays, and the conversation is asked for again.
  const give = (run: () => void) => {
    if (stopped) return;
    try { run(); } catch { throw new Resync(); }
  };

  async function read() {
    request = new AbortController();
    let since = Infinity;
    const timer = () => setTimeout(() => request.abort(), bootstrap ? REQUEST_LIMIT_MS : 60000);
    let deadline = timer();
    const get = (endpoint: string, accept: string) => {
      const { headers, ...options } = requestOptions(view);
      return fetcher(sessionPath(sid) + endpoint, { ...options, signal: request.signal,
        headers: { ...headers, Accept: accept, 'X-Remote-Server-Tool-Approval': '1',
          ...(cursor ? { 'Last-Event-ID': cursor } : {}) } });
    };
    const check = (response: Response) => {
      if (stopped) return false;
      if (response.ok) return true;
      if (response.status === 409) throw new Resync();
      if (response.status >= 500) throw new Error('Unavailable');
      consumer.state(response.status === 404 ? 'unavailable' : 'closed');
      return false;
    };
    try {
      if (bootstrap) {
        const response = await get('/bootstrap', 'application/json');
        if (!check(response)) return;
        let body = '';
        await bounded(response, request.signal, 2 ** 21, chunk => { body += chunk; });
        if (stopped || request.signal.aborted) throw new Error();
        const data = JSON.parse(body);
        if (!data.cursor || !cursorPattern.test(data.cursor) || !Array.isArray(data.events) || data.events.length > 512) {
          consumer.state('unavailable');
          return;
        }
        const events = data.events.map(({ eventType, ...frame }: Fields) => ({ ...frame, type: eventType }) as ChatEvent);
        give(() => consumer.start({ continued: data.continued === true, truncated: data.truncated === true, events }));
        if (Array.isArray(data.receipts)) {
          for (const receipt of data.receipts) consumer.receipt?.(receipt);
        }
        cursor = data.cursor;
        bootstrap = false;
        unsupported = data.reason === 'unsupported';
        if (unsupported) consumer.state('unavailable');
      }
      clearTimeout(deadline);
      deadline = timer();
      const response = await get('/stream', 'text/event-stream');
      if (!check(response)) return;
      if (!response.headers.get('content-type')?.startsWith('text/event-stream')) throw new Resync();
      const parser = createParser({
        maxBufferSize: 65536,
        onError() { throw new Resync(); },
        onEvent({ event, id, data }) {
          if (stopped) return;
          if (new TextEncoder().encode(data).length > 65536) throw new Resync();
          const row = JSON.parse(data);
          if (event === 'ping') {
            if (row.data?.reason === 'unsupported' && !unsupported) {
              unsupported = true;
              consumer.state('unavailable');
            }
            return;
          }
          if (event === 'stream_ready') {
            if (row.resync || row.data?.resync) throw new Resync();
            unsupported = row.data?.reason === 'unsupported';
            consumer.state(unsupported ? 'unavailable' : 'live');
            since = Date.now();
            return;
          }
          if (!event || !id || !cursorPattern.test(id)) throw new Resync();
          give(() => consumer.apply({ ...row, type: event }));
          cursor = id;
          if (unsupported && event === 'status' && row.data?.state === 'capabilities' &&
              row.data.structuredDeltas === 'installed-qualified') {
            unsupported = false;
            consumer.state('live');
          }
        },
      });
      await bounded(response, request.signal, Infinity, chunk => {
        clearTimeout(deadline);
        deadline = timer();
        parser.feed(chunk);
      });
    } catch (error) {
      if (stopped) return;
      if (error instanceof Resync || error instanceof SyntaxError) {
        bootstrap = true;
        cursor = undefined;
      }
    } finally { clearTimeout(deadline); request.abort(); }
    if (stopped) return;
    if (Date.now() - since >= SOUND_MS) attempt = 0;
    const delay = attempt ? Math.min(15000, 1000 * 2 ** (attempt - 1)) : FIRST_RETRY_MS;
    attempt++;
    // Before the state is told: who hears it can stop this reader, and with it the next try.
    retry = setTimeout(read, delay);
    if (consumer.state('offline')) { bootstrap = true; cursor = undefined; }
  }
  consumer.state('connecting');
  void read();
  return () => { stopped = true; request.abort(); clearTimeout(retry); return cursor; };
}
