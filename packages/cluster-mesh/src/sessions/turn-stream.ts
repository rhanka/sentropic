import { EventEmitter, once } from 'node:events';
import type { Handler, Hono, MiddlewareHandler, Next } from 'hono';
import { streamSSE } from 'hono/streaming';
import { z } from 'zod';
import type { SessionTurnRoutePorts } from '../hono/session-contracts.js';
import { sessionTurnPaths, sessionTurnPayloadDigest, verifySessionTurnAuthority, type SessionTurnAddress, type SessionTurnAuthority, type SessionTurnEvent, type SessionTurnMeter, type SessionTurnTerminal } from './turn.js';

export type SessionTurnOperation = keyof typeof sessionTurnPaths;

/** A host-resolved refusal that must reach the client as JSON, before any event stream opens. */
export interface SessionTurnStreamRefusal {
  readonly status: 403 | 404;
  readonly error: 'session_turn_authority_refused' | 'session_turn_stream_unavailable';
}

/**
 * Ownership and lease presence are host knowledge, not route knowledge: the host answers them
 * for a `stream` request so an unknown turn is `404` and a foreign turn is `403` instead of an
 * abruptly terminated `200 text/event-stream`. Optional, so a port that has nothing to add keeps
 * the frozen `SessionTurnRoutePorts` shape.
 */
export interface SessionTurnPreflightPort {
  preflight(turn: SessionTurnAddress, authority: SessionTurnAuthority): Promise<SessionTurnStreamRefusal | null>;
}

/** The operation a request path performs, independent of the mount prefix; never a partial match. */
const operationForPath = <T extends string>(pathname: string, table: Record<T, string>): T | undefined => {
  // A relative segment never resolves to an operation: the caller must present the served path.
  if (pathname.split('/').some(segment => segment === '.' || segment === '..')) return undefined;
  return (Object.keys(table) as T[])
    .find(operation => pathname === table[operation] || pathname.endsWith(table[operation]));
};

export const sessionTurnOperationForPath = (pathname: string): SessionTurnOperation | undefined =>
  operationForPath(pathname, sessionTurnPaths);

/**
 * The pilot endpoints are additive to the frozen v1.1 turn contract (`sessionTurnPaths`): a lease
 * provisions or renews the turn authority, a session list serves `--continue`/`--resume`. They are
 * declared here, next to the routes that serve them, so the frozen contract keeps its exact shape.
 */
export const sessionTurnPilotPaths = {
  lease: '/session/turn/v1/lease',
  sessions: '/session/turn/v1/sessions',
} as const;

export type SessionTurnPilotOperation = keyof typeof sessionTurnPilotPaths;

export const sessionTurnPilotOperationForPath = (pathname: string): SessionTurnPilotOperation | undefined =>
  operationForPath(pathname, sessionTurnPilotPaths);

/** Host handlers for the pilot paths; absent on a composition root that does not serve them. */
export interface SessionTurnPilotPort {
  readonly lease?: Handler;
  readonly sessions?: Handler;
}

const id = z.string().min(1);
const address = z.strictObject({ sessionId: id, workspaceId: id, generationId: id, turnId: id });
const request = z.discriminatedUnion('operation', [
  z.object({ operation: z.literal('submit'), turn: address.extend({ task: id, payloadDigest: z.string().regex(/^[0-9a-f]{64}$/) }) }),
  z.object({ operation: z.literal('stream'), turn: address.extend({ afterSequence: z.number().int().nonnegative() }) }),
  z.object({ operation: z.literal('cancel'), turn: address }),
]);

export function mountSessionTurnRoutes(
  router: Hono,
  ports: (Partial<SessionTurnRoutePorts> & Partial<SessionTurnPreflightPort> & SessionTurnPilotPort) | null,
  ensureAuthor: MiddlewareHandler, generationId: string,
): void {
  for (const operation of ['submit', 'stream', 'cancel'] as const) router.post(sessionTurnPaths[operation], ensureAuthor, async c => {
    // The served path, not the handler, names the operation: a rewritten path cannot borrow another one's semantics.
    if (sessionTurnOperationForPath(c.req.path) !== operation) return c.json({ error: 'invalid_session_turn' }, 400);
    // One frozen refusal for every operation this host does not serve, before any authentication.
    if (!ports?.authorize || !ports[operation]) return c.json({ error: 'session_turn_unavailable' }, 503);
    const parsed = request.safeParse({ operation, turn: await c.req.json().catch(() => null) });
    if (!parsed.success) return c.json({ error: 'invalid_session_turn' }, 400);
    const { operation: action, turn } = parsed.data;
    const authority = await ports.authorize(c.req.raw, turn);
    if (!authority || turn.generationId !== generationId || !verifySessionTurnAuthority(turn, authority)) {
      return c.json({ error: 'session_turn_authority_refused' }, 403);
    }
    if (action === 'submit') {
      const submit = ports.submit;
      if (!submit) return c.json({ error: 'session_turn_unavailable' }, 503);
      if (sessionTurnPayloadDigest(turn.task) !== turn.payloadDigest) return c.json({ error: 'session_turn_payload_mismatch' }, 400);
      const receipt = await submit(turn, authority);
      return receipt ? c.json(receipt) : c.json({ error: 'session_turn_conflict' }, 409);
    }
    if (action === 'cancel') {
      const cancel = ports.cancel;
      if (!cancel) return c.json({ error: 'session_turn_unavailable' }, 503);
      return (await cancel(turn, authority)) ? c.body(null, 204) : c.notFound();
    }
    // The ownership answer is host knowledge and lands before the SSE body commits a 200. It is not
    // optional while streaming is served: a host with no ownership decision must not open a stream.
    const refuseStream = ports.stream;
    if (!refuseStream) return c.json({ error: 'session_turn_unavailable' }, 503);
    const preflight = ports.preflight;
    if (!preflight) return c.json({ error: 'session_turn_stream_unavailable' }, 503);
    const refusal = await preflight(turn, authority);
    if (refusal) return c.json({ error: refusal.error }, refusal.status);
    return streamSSE(c, async stream => {
      const reader = new AbortController();
      stream.onAbort(() => reader.abort());
      c.req.raw.signal.addEventListener('abort', () => reader.abort(), { once: true });
      for await (const event of refuseStream(turn, authority, reader.signal)) {
        await stream.writeSSE({ id: String(event.sequence), data: JSON.stringify(event) });
        if (event.type === 'terminal') break;
      }
    });
  });
  // A pilot handler never delegates further, so the route supplies an empty continuation.
  const passthrough: Next = async () => { /* the pilot handler answers the request itself */ };
  // The pilot endpoints share the turn fence: same author cutover, same path discipline. They are
  // mounted whenever the turn routes are, so a composition root without pilot ports answers the
  // frozen `503 session_turn_unavailable` instead of an accidental `404`.
  router.post(sessionTurnPilotPaths.lease, ensureAuthor, async c => {
    if (sessionTurnPilotOperationForPath(c.req.path) !== 'lease') return c.json({ error: 'invalid_session_turn' }, 400);
    const handler = ports?.lease;
    return handler ? handler(c, passthrough) : c.json({ error: 'session_turn_unavailable' }, 503);
  });
  router.get(sessionTurnPilotPaths.sessions, ensureAuthor, async c => {
    if (sessionTurnPilotOperationForPath(c.req.path) !== 'sessions') return c.json({ error: 'invalid_session_turn' }, 400);
    const handler = ports?.sessions;
    return handler ? handler(c, passthrough) : c.json({ error: 'session_turn_unavailable' }, 503);
  });
}

export function createSessionTurnStream(turnId: string, initialMeter: SessionTurnMeter, release: () => void) {
  const cancellation = new AbortController();
  const updates = new EventEmitter();
  const events: SessionTurnEvent[] = [];
  return {
    signal: cancellation.signal,
    output(data: unknown, meter: SessionTurnMeter) {
      if (events.at(-1)?.type === 'terminal') return;
      events.push({ turnId, sequence: events.length + 1, type: 'output', data, meter: { ...meter } });
      updates.emit('event');
    },
    finish(reason: SessionTurnTerminal, meter = events.at(-1)?.meter ?? initialMeter) {
      if (events.at(-1)?.type === 'terminal') return;
      events.push({ turnId, sequence: events.length + 1, type: 'terminal', reason, meter: { ...meter } });
      if (reason === 'cancelled') cancellation.abort();
      updates.emit('event');
      release();
    },
    async *read(afterSequence: number, signal: AbortSignal) {
      while (!signal.aborted) {
        const event = events[afterSequence];
        if (event) {
          yield event;
          afterSequence = event.sequence;
        } else if (events.at(-1)?.type === 'terminal') return;
        else await once(updates, 'event', { signal }).catch(error => { if (!signal.aborted) throw error; });
      }
    },
  };
}
