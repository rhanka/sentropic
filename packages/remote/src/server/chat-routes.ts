import type { Hono } from 'hono';
import type { ChatView } from '../broker/broker.ts';
import type { BrowserSession } from '../broker/protocol.ts';
import type { ChatFeed } from '../chat/feed.ts';
import type { ChatViews } from '../chat/views.ts';
import type { Receipt } from '../chat/reservations.ts';

export interface ChatReader {
  request: Request;
  feed: ChatFeed;
  approvals: boolean;
  claude?: boolean;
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
}

const headers = { 'Cache-Control': 'no-store, no-transform', 'Sentropic-Chat-Protocol': '1' };
function refuse(status: number) { return new Response(null, { status, headers }); }

function bootstrap(feed: ChatFeed, now: number, approvals: boolean, continued: boolean, receipts: Receipt[], claude: boolean): Response {
  const { store, reason, capabilities } = feed;
  const events = feed.snapshot(now, approvals);
  return Response.json({
    events, receipts, ...(claude ? feed.claudeBootstrap() : {}), cursor: store.head.cursor, continued, truncated: store.truncated, reason,
    mode: reason !== 'live' ? 'terminal-only' : feed.controllerEpoch?.() === undefined ? 'observe' : 'control',
    capabilities, revision: capabilities?.revision, liveBoundary: capabilities?.liveBoundary,
    pending: feed.pending(now).map(({ entry }) => feed.render(entry, now, approvals).data.displayId),
    clientCapabilities: { serverToolApproval: approvals },
  }, { headers });
}

export function mountChatRoutes(app: Hono, options: Options) {
  for (const action of ['bootstrap', 'stream']) {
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
      const claude = request.headers.get('X-Remote-Claude') === '1';
      const cursor = request.headers.get('Last-Event-ID') ?? undefined;
      if (action === 'stream') {
        const feed = options.views.get(view);
        if (!feed) return refuse(409);
        if (authorized() && claude) feed.optInClaude();
        return options.stream({ request, feed, cursor, approvals, claude, authorized });
      }
      const result = options.views.open(session, view, options.now(), cursor);
      if (!result) return refuse(503);
      if (result.fresh && !options.start(session, view, result.feed)) {
        options.views.remove(view);
        return refuse(503);
      }
      if (!authorized() || result.feed.closed) return refuse(403);
      if (claude) result.feed.optInClaude();
      if (!authorized() || result.feed.closed) return refuse(403);
      return bootstrap(result.feed, options.now(), approvals, result.continued, options.receipts?.(view) ?? [], claude);
    });
  }
}
