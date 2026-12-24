import { turnsOf } from './model.ts';
import type { Message } from './model.ts';
import { REQUEST_LIMIT_MS, bounded, requestOptions, sessionPath } from './reader.ts';
import type { ChatEvent, Fields } from './reader.ts';

/**
 * What the site answers to a page that asks for older turns.
 * `restart`: its place in the past is over, the next request starts from the live conversation.
 * `none`: this view gives no older turn. `later`: nothing came, the same can be asked again.
 */
export type Older =
  | { readonly kind: 'page'; readonly messages: readonly Message[]; readonly before: string | null }
  | { readonly kind: 'restart' | 'none' | 'later' };

/** What the top of the conversation offers. `unknown`: nobody said whether something came before. `refused`: older turns cannot be read here. */
export type OlderState = 'none' | 'unknown' | 'offered' | 'loading' | 'failed' | 'refused';

const PLACE = /^[0-9a-f]{16}$/;
const EVENTS = 48;
const BYTES = 2 ** 18;
const isObject = (value: unknown): value is Fields => typeof value === 'object' && value !== null;

function read(text: string): Fields {
  try {
    const value: unknown = JSON.parse(text);
    return isObject(value) ? value : {};
  } catch { return {}; }
}

function pageOf({ events, before, partial }: Fields): Older {
  const whole = Array.isArray(events) && events.length <= EVENTS && events.every((event: unknown) =>
    isObject(event) && typeof event.streamId === 'string' && typeof event.eventType === 'string' && isObject(event.data));
  // Half a page would pass for the whole past: it is dropped.
  if (!whole || !(before === null || (typeof before === 'string' && PLACE.test(before)))) return { kind: 'later' };
  const messages = turnsOf(events.map(({ streamId, eventType, data }) => ({ streamId, type: eventType as ChatEvent['type'], data })));
  // The past ends inside a turn: its beginning will not come.
  if (before === null && partial === true && messages[0]?.role === 'assistant') messages[0].gap = true;
  return { kind: 'page', messages, before };
}

/** One page, oldest turn first. It never touches the live conversation. */
export async function olderTurns(fetcher: typeof fetch, sid: string, view: string, before: string | undefined, signal: AbortSignal): Promise<Older> {
  const request = new AbortController();
  const stop = () => request.abort();
  signal.addEventListener('abort', stop, { once: true });
  const deadline = setTimeout(stop, REQUEST_LIMIT_MS);
  try {
    const response = await fetcher(sessionPath(sid) + '/history' + (before ? '?before=' + before : ''), {
      ...requestOptions(view), signal: request.signal,
    });
    let text = '';
    if (response.body) await bounded(response, request.signal, BYTES, (chunk) => { text += chunk; });
    if (request.signal.aborted) return { kind: 'later' };
    const data = read(text);
    if (response.ok) return pageOf(data);
    if (response.status === 400 || (response.status === 409 && data.reason !== 'not-live')) return { kind: 'restart' };
    return { kind: response.status === 404 || response.status === 405 || data.reason === 'invalid-reply' ? 'none' : 'later' };
  } catch { return { kind: 'later' }; } finally {
    clearTimeout(deadline);
    signal.removeEventListener('abort', stop);
  }
}
