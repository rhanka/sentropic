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
  approval?: { messageId: string; approvalId: string };
  body: Record<string, unknown>;
  signal: AbortSignal;
}

interface Options {
  origin: string;
  views: ChatViews;
  verifyOwnerSession(request: Request): Promise<BrowserSession | null>;
  resolveChatView(session: BrowserSession, ref: string, sid?: string): ChatView | undefined;
  submit(command: CommandRequest): Promise<Reply>;
}

const maxBody = 16_384;
async function readBody(request: Request): Promise<unknown> {
  if (Number(request.headers.get('content-length')) > maxBody) return;
  const reader = request.body?.getReader();
  if (!reader) return null;
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let text = '';
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return JSON.parse(text + decoder.decode());
      if ((bytes += value.byteLength) > maxBody) return;
      text += decoder.decode(value, { stream: true });
    }
  } catch {
    return null;
  } finally {
    void reader.cancel().catch(() => {});
  }
}

function numberHeader(headers: Headers, name: string) {
  const text = headers.get(name) ?? '';
  return /^[1-9]\d*$/.test(text) && Number.isSafeInteger(Number(text)) ? Number(text) : 0;
}

async function handle(options: Options, request: Request, sid?: string, approval?: CommandRequest['approval']): Promise<Reply> {
  const { headers, signal } = request;
  const site = headers.get('sec-fetch-site');
  if (headers.get('origin') !== options.origin || (site !== null && site !== 'same-origin')) return refuse(403, 'origin');
  const session = await options.verifyOwnerSession(request);
  if (!session) return refuse(401, 'signed-out');
  const ref = headers.get('X-Remote-View');
  if (!ref || (!approval && !sid)) return refuse(403, 'view');
  const view = options.resolveChatView(session, ref, sid);
  if (!view) return refuse(403, 'view');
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
  return options.submit({ session, view, feed, epoch, revision, key, approval, body: body as CommandRequest['body'], signal });
}

export function mountChatCommands(app: Hono, options: Options) {
  const headers = { 'Cache-Control': 'no-store', 'Sentropic-Chat-Protocol': '1' };
  const respond = async (result: Promise<Reply>) => {
    const { status, receipt, reason } = await result.catch(() => refuse(503, 'unavailable'));
    return Response.json(receipt ?? { reason }, { status, headers });
  };
  app.post('/api/v1/chat/sessions/:sessionId/messages', c =>
    respond(handle(options, c.req.raw, c.req.param('sessionId'))));
  app.post('/api/v1/chat/messages/:messageId/approvals/:approvalId', c =>
    respond(handle(options, c.req.raw, undefined, c.req.param())));
}
