import { SESSION_FILE_MAX_BYTES, SESSION_IMAGE_MAX_BYTES, type SessionFileType } from '#cluster-mesh/trunk';
import type { Hono } from 'hono';
import type { RemoteBroker } from '../broker/broker.ts';
import { authorizeChatRequest, numberHeader, type ChatRouteAuthority } from './chat-command-routes.ts';

const headers = { 'Cache-Control': 'no-store', 'Sentropic-Chat-Protocol': '1' };
const refuse = (status: number, reason: string) => Response.json({ reason }, { status, headers });
const extensions: Record<SessionFileType, RegExp> = {
  image: /\.(png|jpe?g)$/i,
  pdf: /\.pdf$/i,
  text: /\.(txt|md|csv|json|log)$/i,
  office: /\.(docx|xlsx|pptx)$/i,
};

function fileName(value: string | null): string | undefined {
  if (!value || value.length > 2304) return;
  try {
    const name = decodeURIComponent(value);
    if (Buffer.byteLength(name) <= 255 && !/[\x00-\x1f\x7f-\x9f/\\]/.test(name)) return name;
  } catch { /* An invalid header is refused below. */ }
}

export function mountChatFiles(app: Hono, options: ChatRouteAuthority & {
  upload: RemoteBroker['uploadChatFile'];
}) {
  app.post('/api/v1/chat/sessions/:sessionId/files', async c => {
    const request = c.req.raw;
    const authority = await authorizeChatRequest(options, request, c.req.param('sessionId'));
    if ('status' in authority) return refuse(authority.status, authority.reason ?? 'invalid-request');
    const { session, view } = authority;
    const h = request.headers;
    const epoch = numberHeader(h, 'X-Remote-Epoch');
    const revision = numberHeader(h, 'X-Remote-Revision');
    const key = h.get('Idempotency-Key') ?? '';
    const declared = h.get('Content-Length') ?? '';
    const size = Number(declared);
    const name = fileName(h.get('X-Remote-File-Name'));
    const sha256 = h.get('X-Remote-File-Sha256') ?? '';
    if (!epoch || !revision || !/^[A-Za-z0-9._:-]{1,64}$/.test(key) || !/^(0|[1-9]\d*)$/.test(declared) ||
        !Number.isSafeInteger(size) || !name || !/^[a-fA-F0-9]{64}$/.test(sha256) || (!request.body && size > 0)) {
      return refuse(400, 'invalid-request');
    }
    if (request.signal.aborted) return refuse(503, 'file-cut');
    const feed = options.views.get(view);
    if (!feed) return refuse(503, 'feed-unavailable');
    if (feed.controllerEpoch?.() !== epoch) return refuse(403, 'not-controller');
    if (feed.options?.revision !== revision) return refuse(409, 'stale-view');
    const offer = feed.options.files;
    const type = offer?.types.find(kind => extensions[kind].test(name));
    if (!offer || !type) return refuse(415, 'file-type');
    if (size > Math.min(offer.maxBytes, SESSION_FILE_MAX_BYTES, type === 'image' ? SESSION_IMAGE_MAX_BYTES : Infinity)) {
      return refuse(413, 'file-large');
    }
    const body = request.body ?? new ReadableStream<Uint8Array>({ start: controller => controller.close() });
    try {
      const result = await options.upload(session, view, { name, size, sha256, body, epoch, revision, key, signal: request.signal });
      return 'reason' in result ? refuse(result.status, result.reason) :
        Response.json({ file: result.file, name: result.name }, { status: 201, headers });
    } catch {
      return refuse(503, 'file-cut');
    }
  });
}
