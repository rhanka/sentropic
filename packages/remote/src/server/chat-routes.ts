import type { Hono } from 'hono';
import type { ChatView } from '../broker/broker.ts';
import type { BrowserSession } from '../broker/protocol.ts';
import type { ChatFeed } from '../chat/feed.ts';
import { isPlace } from '../chat/history.ts';
import type { OlderPage, OlderRefusal } from '../chat/history.ts';
import type { ChatViews } from '../chat/views.ts';
import type { Receipt } from '../chat/reservations.ts';

export interface ChatReader {
  request: Request;
  feed: ChatFeed;
  approvals: boolean;
  cursor?: string;
  authorized(): boolean;
}

interface Options {
  origin: string;
  now(): number;
  views: ChatViews;
  receipts?(view: ChatView): Receipt[];
  verifyOwnerSession(request: Request): Promise<BrowserSession | null>;
  resolveChatView(session: BrowserSession, ref: string, sid: string): ChatView | undefined;
  start(session: BrowserSession, view: ChatView, feed: ChatFeed): boolean;
  stream(reader: ChatReader): Response;
  /** Older turns from `place`: '' for the first page, else the `before` of the last one. */
  older(view: ChatView, place: string, signal?: AbortSignal): Promise<OlderPage | OlderRefusal>;
  /** The owner keeps every right, but the terminal of the view moved or lost its workstation. */
  moved?(session: BrowserSession, view: ChatView): boolean;
}

const headers = { 'Cache-Control': 'no-store, no-transform', 'Sentropic-Chat-Protocol': '1' };
function refuse(status: number, reason?: string) {
  return reason ? Response.json({ reason }, { status, headers }) : new Response(null, { status, headers });
}
// What the page does with each one: `src/ui/chat/history.ts`.
const olderStatus: Readonly<Record<OlderRefusal, number>> = {
  'not-live': 409, 'stale-cursor': 409, replaced: 409, timeout: 504, 'invalid-reply': 502, limit: 404, busy: 503, forbidden: 403,
};

function bootstrap(feed: ChatFeed, now: number, approvals: boolean, continued: boolean, receipts: Receipt[]): Response {
  const { store, reason, capabilities } = feed;
  const events = feed.snapshot(now, approvals);
  return Response.json({
    events, receipts, cursor: store.head.cursor, continued, truncated: store.truncated, reason,
    mode: reason !== 'live' ? 'terminal-only' : feed.controllerEpoch?.() === undefined ? 'observe' : 'control',
    capabilities, revision: capabilities?.revision, liveBoundary: capabilities?.liveBoundary,
    pending: feed.pending(now).map(({ entry }) => feed.render(entry, now, approvals).data.displayId),
    clientCapabilities: { serverToolApproval: approvals },
  }, { headers });
}

export function mountChatRoutes(app: Hono, options: Options) {
  for (const action of ['bootstrap', 'stream', 'history']) {
    app.get('/api/v1/chat/sessions/:sessionId/' + action, async context => {
      const request = context.req.raw;
      if (request.method !== 'GET') return refuse(405);
      const origin = request.headers.get('origin');
      const site = request.headers.get('sec-fetch-site');
      if ((origin !== null && origin !== options.origin) || (site !== null && site !== 'same-origin')) return refuse(403);
      const session = await options.verifyOwnerSession(request);
      if (!session) return refuse(401);
      const sid = context.req.param('sessionId');
      const ref = request.headers.get('X-Remote-View');
      if (!sid || !ref || request.signal.aborted) return refuse(403);
      const view = options.resolveChatView(session, ref, sid);
      if (!view) return refuse(403);
      const authorized = () => !request.signal.aborted && options.resolveChatView(session, ref, sid) === view;
      const approvals = request.headers.get('X-Remote-Server-Tool-Approval') === '1';
      const cursor = request.headers.get('Last-Event-ID') ?? undefined;
      if (action === 'stream') {
        const feed = options.views.get(view);
        if (!feed) return refuse(409);
        return options.stream({ request, feed, cursor, approvals, authorized });
      }
      if (action === 'history') {
        const place = context.req.query('before');
        if (place !== undefined && !isPlace(place)) return refuse(400, 'invalid-request');
        const page = await options.older(view, place ?? '', request.signal);
        // The share, the view or the session can end during the wait: no text after either. A terminal that
        // moved, or lost its workstation, starts again from the live conversation; a right that ended is 403.
        if (!authorized()) return !request.signal.aborted && options.moved?.(session, view) ? refuse(409, 'replaced') : refuse(403);
        return typeof page === 'string' ? refuse(olderStatus[page], page) : Response.json(page, { headers });
      }
      const result = options.views.open(session, view, options.now(), cursor);
      if (!result) return refuse(503);
      if (result.fresh && !options.start(session, view, result.feed)) {
        options.views.remove(view);
        return refuse(503);
      }
      if (!authorized() || result.feed.closed) return refuse(403);
      return bootstrap(result.feed, options.now(), approvals, result.continued, options.receipts?.(view) ?? []);
    });
  }
}
