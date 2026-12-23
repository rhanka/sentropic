import type { StreamHubEvent } from '@sentropic/chat-core/runtime/client/streamTypes';
import { createParser } from 'eventsource-parser';

export type Fields = Record<string, unknown>;
export type ChatEvent = Extract<StreamHubEvent, { streamId: string }> & { data: Fields };
export type FeedState = 'connecting' | 'live' | 'offline' | 'unavailable' | 'revoked' | 'gap';
export interface Consumer {
  state(value: FeedState): void;
  reset(continued: boolean): void;
  apply(event: ChatEvent): void;
  receipt?(data: Fields): void;
}

export const sessionPath = (sid: string) => '/api/v1/chat/sessions/' + encodeURIComponent(sid);
const cursorPattern = /^[A-Za-z0-9_-]{1,511}$/;
class Resync extends Error {}

/** How long the page waits for one answer. */
export const REQUEST_LIMIT_MS = 10_000;

async function bounded(response: Response, signal: AbortSignal, limit: number, accept: (chunk: string) => void) {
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
  let stopped = false;
  let attempt = 0;
  let retry: ReturnType<typeof setTimeout>;
  let request: AbortController;
  const apply = (event: ChatEvent) => {
    if (stopped) return;
    try { consumer.apply(event); } catch { throw new Resync(); }
  };

  async function read() {
    request = new AbortController();
    const timer = () => setTimeout(() => request.abort(), bootstrap ? REQUEST_LIMIT_MS : 60000);
    let deadline = timer();
    const get = (endpoint: string, accept: string) => fetcher(sessionPath(sid) + endpoint, {
      signal: request.signal, credentials: 'same-origin', cache: 'no-store', redirect: 'error', mode: 'same-origin',
      headers: { Accept: accept, 'X-Remote-View': view, 'X-Remote-Server-Tool-Approval': '1',
        ...(cursor ? { 'Last-Event-ID': cursor } : {}) },
    });
    const check = (response: Response) => {
      if (stopped) return false;
      if (response.ok) return true;
      if (response.status === 409) throw new Resync();
      if (response.status >= 500) throw new Error('Unavailable');
      consumer.state(response.status === 404 ? 'unavailable' : 'revoked');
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
        consumer.reset(data.continued === true);
        if (data.truncated || data.reason === 'gap') consumer.state('gap');
        for (const frame of data.events) apply({ ...frame, type: frame.eventType });
        if (Array.isArray(data.receipts)) {
          for (const receipt of data.receipts) consumer.receipt?.(receipt);
        }
        cursor = data.cursor;
        bootstrap = false;
      }
      clearTimeout(deadline);
      deadline = timer();
      const response = await get('/stream', 'text/event-stream');
      if (!check(response)) return;
      if (!response.headers.get('content-type')?.startsWith('text/event-stream')) throw new Resync();
      let unsupported = false;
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
            attempt = 0;
            return;
          }
          if (!event || !id || !cursorPattern.test(id)) throw new Resync();
          apply({ ...row, type: event });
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
        consumer.state('gap');
      }
    } finally { clearTimeout(deadline); request.abort(); }
    if (stopped) return;
    consumer.state('offline');
    retry = setTimeout(read, Math.min(15000, 1000 * 2 ** attempt++));
  }
  consumer.state('connecting');
  void read();
  return () => { stopped = true; request.abort(); clearTimeout(retry); return cursor; };
}
