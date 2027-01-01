import type { Hono } from 'hono';
import { PHONE_MAX_BYTES, isPhoneRequest } from '#cluster-mesh/trunk';
import type { RemoteBroker } from '../broker/broker.ts';
import type { BrowserSession } from '../broker/protocol.ts';
import { readBody, sameOrigin } from './chat-command-routes.ts';
import { recordLength } from './jcs-wire.ts';

const statuses = { bad: 400, large: 413, 'signed-out': 401, origin: 403, login: 403, code: 403, proof: 403,
  automatic: 403, 'no-key': 403, blocked: 403, 'site-ended': 410, 'pair-ended': 410,
  busy: 409, expired: 409, changed: 409, away: 503, unavailable: 503, 'update-workstation': 504, uncertain: 504 };
const byteFields = { allow: { id: 1023, client: 1024, attestation: 3072 }, share: { id: 1023, client: 1024, auth: 1024, signature: 72 } };
function fieldOverflow(body: unknown) {
  const { op, args } = (body ?? {}) as { op?: unknown; args?: Record<string, unknown> };
  if (op !== 'allow' && op !== 'share') return op === 'undo' && Array.isArray(args?.grants) && args.grants.length > 64;
  return Object.entries(byteFields[op]).some(([key, max]) => {
    const value = args?.[key];
    return typeof value === 'string' && value.length > Math.ceil(max * 4 / 3);
  });
}
export function mountPhone(app: Hono, options: { origin: string; verifyOwnerSession(request: Request): Promise<BrowserSession | null>; phone: RemoteBroker['phone'] }) {
  app.post('/api/v1/phone', async ({ req: { raw: request } }) => {
    const { headers, signal } = request;
    const respond = (body: object, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store', 'Sentropic-Phone': '1' } });
    const refuse = (code: keyof typeof statuses) => respond({ code }, statuses[code]);
    if (!sameOrigin(headers, options.origin)) return refuse('origin');
    const session = await options.verifyOwnerSession(request).catch(() => null);
    if (!session || signal.aborted) return refuse('signed-out');
    if (session.passkeyVerified !== true) return refuse('login');
    const connection = headers.get('X-Remote-Connection') ?? '', node = headers.get('X-Remote-Node') ?? '';
    if (!/^conn_[\w-]{21}[AQgw]$/.test(connection) || !/^(?:[a-f0-9]{32}|[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/.test(node) ||
        !/^application\/json(?:\s*;|$)/i.test(headers.get('content-type') ?? '')) return refuse('bad');
    const body = await readBody(request, PHONE_MAX_BYTES, true);
    if (body === undefined || fieldOverflow(body)) return refuse('large');
    if (!isPhoneRequest(body)) return refuse('bad');
    if (recordLength({ t: 'x-phone', v: 1, ch: 0, q: '00000000-0000-4000-8000-000000000000', s: Number.MAX_SAFE_INTEGER, body }) > PHONE_MAX_BYTES) return refuse('large');
    const answer = await options.phone(session, connection, node, body, signal);
    return 'code' in answer ? refuse(answer.code) : respond(answer);
  });
}
