import type { Hono } from 'hono';
import type { ChatView } from '../broker/broker.ts';
import type { BrowserSession } from '../broker/protocol.ts';
import type { ChatFeed } from '../chat/feed.ts';
import type { ChatViews } from '../chat/views.ts';
import { refuse, type Reply } from '../chat/reservations.ts';

export interface CommandRequest {
  session: BrowserSession;
  view: ChatView;
  feed: ChatFeed;
  epoch: number;
  revision: number;
  key: string;
  /** Set on the answers route: the opaque handle of the card, as the body names it. */
  approval?: { approvalId: string };
  body: Record<string, unknown>;
  signal: AbortSignal;
}

export interface ChatRouteAuthority {
  origin: string;
  views: ChatViews;
  verifyOwnerSession(request: Request): Promise<BrowserSession | null>;
  resolveChatView(session: BrowserSession, ref: string, sid?: string): ChatView | undefined;
}

interface Options extends ChatRouteAuthority {
  submit(command: CommandRequest): Promise<Reply>;
}
const maxBody = 16_384;
export async function readBody(request: Request, limit = maxBody, compact = false): Promise<unknown> {
  if (Number(request.headers.get('content-length')) > limit) return;
  const reader = request.body?.getReader();
  if (!reader) return null;
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: compact });
  let text = '';
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) { text += decoder.decode(); const body: unknown = JSON.parse(text); return compact && JSON.stringify(body) !== text ? null : body; }
      if ((bytes += value.byteLength) > limit) return;
      text += decoder.decode(value, { stream: true });
    }
  } catch {
    return null;
  } finally {
    void reader.cancel().catch(() => {});
  }
}

export function numberHeader(headers: Headers, name: string) {
  const text = headers.get(name) ?? '';
  return /^[1-9]\d*$/.test(text) && Number.isSafeInteger(Number(text)) ? Number(text) : 0;
}

/** `messages` and `answers` name their session; the older approvals address names none. */
type Route = { readonly sid: string; readonly answers?: true } | { readonly sid?: undefined; readonly older: true };

export function sameOrigin(headers: Headers, origin: string) {
  const site = headers.get('sec-fetch-site');
  return headers.get('origin') === origin && (site === null || site === 'same-origin');
}

export async function authorizeChatRequest(options: ChatRouteAuthority, request: Request, sid?: string) {
  const { headers } = request;
  if (!sameOrigin(headers, options.origin)) return refuse(403, 'origin');
  const session = await options.verifyOwnerSession(request);
  if (!session) return refuse(401, 'signed-out');
  const ref = headers.get('X-Remote-View');
  if (!ref || sid === '') return refuse(403, 'view');
  const view = options.resolveChatView(session, ref, sid);
  if (!view) return refuse(403, 'view');
  return { session, view, ref };
}

async function handle(options: Options, request: Request, route: Route): Promise<Reply> {
  const { headers, signal } = request;
  const { sid } = route;
  const authority = await authorizeChatRequest(options, request, sid);
  if ('status' in authority) return authority;
  const { session, view, ref } = authority;
  // A page from before the answers route still posts here with a fixed menu. Nothing leaves:
  // the page says to answer in the terminal (spec 7.6, the answer contract).
  if ('older' in route) return refuse(400, 'invalid-request');
  const epoch = numberHeader(headers, 'X-Remote-Epoch');
  const revision = numberHeader(headers, 'X-Remote-Revision');
  const key = headers.get('Idempotency-Key') ?? '';
  if (!epoch || !revision || !/^[A-Za-z0-9._:-]{1,64}$/.test(key) ||
      !/^application\/json(?:\s*;|$)/i.test(headers.get('content-type') ?? '')) return refuse(400, 'invalid-request');
  const body = await readBody(request);
  if (body === undefined) return refuse(413, 'too-large');
  if (!body || typeof body !== 'object' || Array.isArray(body)) return refuse(400, 'invalid-body');
  if (signal.aborted || options.resolveChatView(session, ref, sid) !== view) return refuse(409, 'stale-view');
  const feed = options.views.get(view);
  if (!feed) return refuse(503, 'feed-unavailable');
  const { approvalId } = body as CommandRequest['body'];
  const approval = 'answers' in route ? { approvalId: typeof approvalId === 'string' ? approvalId : '' } : undefined;
  return options.submit({ session, view, feed, epoch, revision, key, approval, body: body as CommandRequest['body'], signal });
}

export function mountChatCommands(app: Hono, options: Options) {
  const headers = { 'Cache-Control': 'no-store', 'Sentropic-Chat-Protocol': '1' };
  const respond = async (result: Promise<Reply>) => {
    const { status, receipt, reason } = await result.catch(() => refuse(503, 'unavailable'));
    return Response.json(receipt ?? { reason }, { status, headers });
  };
  app.post('/api/v1/chat/sessions/:sessionId/messages', c =>
    respond(handle(options, c.req.raw, { sid: c.req.param('sessionId') })));
  // One answer of the phone to one card: allow once or deny, or one answer to each of its questions.
  app.post('/api/v1/chat/sessions/:sessionId/answers', c =>
    respond(handle(options, c.req.raw, { sid: c.req.param('sessionId'), answers: true })));
  app.post('/api/v1/chat/messages/:messageId/approvals/:approvalId', c =>
    respond(handle(options, c.req.raw, { older: true })));
}
