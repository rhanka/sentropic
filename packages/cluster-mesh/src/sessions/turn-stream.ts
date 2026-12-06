import { EventEmitter, once } from 'node:events';
import type { Hono, MiddlewareHandler } from 'hono';
import { streamSSE } from 'hono/streaming';
import { z } from 'zod';
import type { SessionTurnRoutePorts } from '../hono/session-contracts.js';
import { sessionTurnPaths, sessionTurnPayloadDigest, verifySessionTurnAuthority, type SessionTurnEvent, type SessionTurnMeter, type SessionTurnTerminal } from './turn.js';

const id = z.string().min(1);
const address = z.strictObject({ sessionId: id, workspaceId: id, generationId: id, turnId: id });
const request = z.discriminatedUnion('operation', [
  z.object({ operation: z.literal('submit'), turn: address.extend({ task: id, payloadDigest: z.string().regex(/^[0-9a-f]{64}$/) }) }),
  z.object({ operation: z.literal('stream'), turn: address.extend({ afterSequence: z.number().int().nonnegative() }) }),
  z.object({ operation: z.literal('cancel'), turn: address }),
]);

export function mountSessionTurnRoutes(
  router: Hono, ports: SessionTurnRoutePorts | null, ensureAuthor: MiddlewareHandler, generationId: string,
): void {
  for (const operation of ['submit', 'stream', 'cancel'] as const) router.post(sessionTurnPaths[operation], ensureAuthor, async c => {
    if (!ports) return c.json({ error: 'session_turn_unavailable' }, 503);
    const parsed = request.safeParse({ operation, turn: await c.req.json().catch(() => null) });
    if (!parsed.success) return c.json({ error: 'invalid_session_turn' }, 400);
    const { operation: action, turn } = parsed.data;
    const authority = await ports.authorize(c.req.raw, turn);
    if (!authority || turn.generationId !== generationId || !verifySessionTurnAuthority(turn, authority)) {
      return c.json({ error: 'session_turn_authority_refused' }, 403);
    }
    if (action === 'submit') {
      if (sessionTurnPayloadDigest(turn.task) !== turn.payloadDigest) return c.json({ error: 'session_turn_payload_mismatch' }, 400);
      const receipt = await ports.submit(turn, authority);
      return receipt ? c.json(receipt) : c.json({ error: 'session_turn_conflict' }, 409);
    }
    if (action === 'cancel') return (await ports.cancel(turn, authority)) ? c.body(null, 204) : c.notFound();
    return streamSSE(c, async stream => {
      const reader = new AbortController();
      stream.onAbort(() => reader.abort());
      c.req.raw.signal.addEventListener('abort', () => reader.abort(), { once: true });
      for await (const event of ports.stream(turn, authority, reader.signal)) {
        await stream.writeSSE({ id: String(event.sequence), data: JSON.stringify(event) });
        if (event.type === 'terminal') break;
      }
    });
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
