import { runSessionTurn, type SessionTurnMeter, type SessionTurnPorts, type SessionTurnRunLimits } from '@sentropic/chat-core';
import { sessionTurnJobId, sessionTurnPayloadDigest, verifySessionTurnAuthority,
  type SessionTurnAuthority, type SessionTurnRoutePorts, type SessionTurnSubmit } from '@sentropic/cluster-mesh';
import type { SessionTurnEvent } from '@sentropic/cluster-mesh/sessions/turn';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Pool } from 'pg';
import { pool } from '../../db/client';
import { postgresChatMessageStore } from './postgres-chat-message-store';
import { createSessionTurnClaimer } from './session-turn-claim';
import { SessionTurnRefusal } from './session-turn-model';

type WebJob = { userId: string; sessionId: string; assistantMessageId: string; signal?: AbortSignal };
// A disabled pilot keeps the legacy generation; a pilot without a binding refuses the job before any dispatch.
export type SessionTurnWeb = (job: WebJob) => Promise<'handled' | 'session_turn_pilot_disabled'>;
type ResolveWeb = (job: WebJob) => Promise<{ authority: SessionTurnAuthority; task: string } | 'session_turn_pilot_disabled' | null>;
type TurnEvent = SessionTurnEvent extends infer E ? E extends unknown ? Omit<E, 'sequence'> : never : never;
const TERMINAL = 'session_turn_terminal';
// The owning host holds one capacity reservation per running turn and releases it once when the run ends.
type SessionTurnCapacity = {
  reserveBeforeSpawn(input: { reservationId: string; subjectRef: string }): { ok: boolean }; release(id: string): boolean;
};
type PreflightTurn = Parameters<SessionTurnRoutePorts['cancel']>[0];
/** A stream refusal the route answers as JSON; `403` is a foreign or stale turn, `404` an unknown one. */
export type SessionTurnStreamRefusal = {
  readonly status: 403 | 404;
  readonly error: 'session_turn_authority_refused' | 'session_turn_stream_unavailable';
};
export function createSessionTurnHost(
  db: Pick<Pool, 'query'>, authorize: SessionTurnRoutePorts['authorize'],
  configure: (turn: SessionTurnSubmit, authority: SessionTurnAuthority) =>
    { ports: Omit<SessionTurnPorts, 'events'>; limits: SessionTurnRunLimits },
  { capacity, pollMs = 50 }: { capacity?: SessionTurnCapacity; pollMs?: number } = {},
): SessionTurnRoutePorts & {
  preflight(turn: PreflightTurn, authority: SessionTurnAuthority): Promise<SessionTurnStreamRefusal | null>;
} {
  const turns = new Map<string, AbortController>();
  const closed = async (id: string) => (await db.query(
    'SELECT 1 FROM chat_stream_events WHERE stream_id = $1 AND event_type = $2', [id, TERMINAL])).rowCount === 1;
  // Any host appends at MAX + 1 with the job state in one statement: a race retries, nothing follows a terminal.
  const append = async (id: string, event: TurnEvent): Promise<boolean> => {
    for (;;) {
      const { rows: [row] } = await db.query<{ appended: number }>(`WITH appended AS (
        INSERT INTO chat_stream_events (id, stream_id, event_type, data, sequence) SELECT $1, $2, $3, $4::jsonb, COALESCE(MAX(sequence), 0) + 1
        FROM chat_stream_events WHERE stream_id = $2 HAVING NOT COALESCE(bool_or(event_type = $5), false)
        ON CONFLICT (stream_id, sequence) DO NOTHING RETURNING 1), state AS (UPDATE job_queue SET status = $6
        WHERE $6::text IS NOT NULL AND id = $2 AND type = 'session_turn' AND EXISTS (SELECT 1 FROM appended))
        SELECT count(*)::int AS appended FROM appended`, [randomUUID(), id, `session_turn_${event.type}`, JSON.stringify(event),
        TERMINAL, event.type === 'terminal' ? `turn_${event.reason}` : null]);
      if (row?.appended === 1) return true;
      if (await closed(id)) return false;
    }
  };
  const claim = createSessionTurnClaimer(db, {
    reconcile: async ({ streamRef }) => turns.has(streamRef) ? 'accepted' : 'unknown',
    async launch(turn, { streamRef }, attempt, authority) {
      const { ports, limits } = configure(turn, authority);
      if (capacity && !capacity.reserveBeforeSpawn({ reservationId: streamRef, subjectRef: turn.sessionId }).ok) {
        throw new Error('session_turn_capacity_exhausted');
      }
      let meter: SessionTurnMeter = { elapsedMs: 0, contextTokens: 0, inputTokens: 0, outputTokens: 0,
        estimatedSpendMicros: 0, remainingBudgetMicros: limits.budgetMicros };
      const abort = new AbortController();
      turns.set(streamRef, abort);
      const emit = async (event: TurnEvent) => { if (!await append(streamRef, event)) abort.abort(); };
      // A cancellation persisted by any host closes the stream; the owner polls it to stop its run.
      void (async () => { while (turns.get(streamRef) === abort && !abort.signal.aborted) {
        await sleep(pollMs);
        if (await closed(streamRef)) abort.abort();
      } })().catch(() => {});
      void runSessionTurn(turn.task, { ...ports, events: { async emit(event) {
        meter = event.meter;
        if (event.type === 'shell' || event.answer !== undefined) await emit({ turnId: turn.turnId, type: 'output', meter,
          data: event.type === 'shell' ? { result: event.result, name: 'bash', tool_call_id: event.result.call.id } : { delta: event.answer } });
        if (event.type === 'terminal') await emit({ turnId: turn.turnId, type: 'terminal', reason: event.reason, meter,
          ...(event.reason === 'exhausted' && { code: 'session_turn_budget_exhausted' }) });
      } } }, abort.signal, limits).catch(error => emit({ turnId: turn.turnId, type: 'terminal', meter,
        ...(error instanceof SessionTurnRefusal ? { reason: 'exhausted' as const, code: error.code } : { reason: 'failed' as const }) }))
        .catch(() => {}).finally(() => { turns.delete(streamRef); capacity?.release(streamRef); });
    },
  });
  const owned = async (turn: Parameters<SessionTurnRoutePorts['cancel']>[0], authority: SessionTurnAuthority) => {
    if (!verifySessionTurnAuthority(turn, authority)) return undefined;
    const id = sessionTurnJobId(authority.tenantId, turn);
    const { rows: [row] } = await db.query<{ generation_id: string | null }>(`SELECT data::jsonb->>'generationId' AS generation_id
      FROM job_queue WHERE id = $1 AND type = 'session_turn'`, [id]);
    return { id, row, owner: row?.generation_id === turn.generationId };
  };
  return { authorize, // The route asks first, so an unknown or foreign turn never opens an event stream.
  async preflight(turn, authority) {
    const claimed = await owned(turn, authority);
    if (!claimed || (claimed.row && !claimed.owner)) return { status: 403, error: 'session_turn_authority_refused' } as const;
    return claimed.row ? null : { status: 404, error: 'session_turn_stream_unavailable' } as const;
  }, async submit(turn, authority) {
    const result = await claim(turn, authority);
    return result.status === 'conflict' ? null : result.receipt;
  }, async *stream(turn, authority, signal) {
    const claimed = await owned(turn, authority);
    if (!claimed || (claimed.row && !claimed.owner)) throw new Error('session_turn_authority_refused');
    if (!claimed.row) throw new Error('session_turn_stream_unavailable');
    for (let after = turn.afterSequence, ended = false; !signal.aborted;) {
      const { rows } = await db.query<{ sequence: number; data: TurnEvent }>('SELECT sequence, data FROM chat_stream_events'
        + ' WHERE stream_id = $1 AND sequence > $2 ORDER BY sequence', [claimed.id, after]);
      for (const { sequence, data } of rows) {
        yield { ...data, sequence } as SessionTurnEvent;
        if (data.type === 'terminal') return;
        after = sequence;
      }
      if (rows.length > 0) continue;
      if (ended) return;
      // The turn may end after the empty read above: only an empty read that follows the end is the last one.
      ended = await closed(claimed.id);
      if (!ended) await sleep(pollMs, undefined, { signal }).catch(() => {});
    }
  }, async cancel(turn, authority) {
    const claimed = await owned(turn, authority);
    if (!claimed?.owner) return false;
    const { rows: [last] } = await db.query<{ meter: SessionTurnMeter }>(`SELECT data->'meter' AS meter
      FROM chat_stream_events WHERE stream_id = $1 ORDER BY sequence DESC LIMIT 1`, [claimed.id]);
    await append(claimed.id, { turnId: turn.turnId, type: 'terminal', reason: 'cancelled', meter: last?.meter ?? {
      elapsedMs: 0, contextTokens: 0, inputTokens: 0, outputTokens: 0, estimatedSpendMicros: 0, remainingBudgetMicros: 0 } });
    turns.get(claimed.id)?.abort();
    return true;
  } };
}
// The web stream reuses the mesh sequence, so a replayed append is a no-op that returns the stored event.
async function appendOnce(db: Pick<Pool, 'query'>, streamId: string, sequence: number, eventType: string, data: object) {
  const inserted = await db.query(
    `INSERT INTO chat_stream_events (id, message_id, stream_id, event_type, data, sequence)
     SELECT $1, (SELECT id FROM chat_messages WHERE id = $2), $2, $3, $4::jsonb, $5
     ON CONFLICT (stream_id, sequence) DO NOTHING`, [randomUUID(), streamId, eventType, JSON.stringify(data), sequence]);
  if (inserted.rowCount === 1) await db.query('SELECT pg_notify($1, $2)',
    ['stream_events', JSON.stringify({ stream_id: streamId, sequence, event_type: eventType })]);
  return (await db.query<{ data: { delta?: string } }>(
    'SELECT data FROM chat_stream_events WHERE stream_id = $1 AND sequence = $2', [streamId, sequence])).rows[0]!;
}
export function createWebSessionTurn(
  mesh: SessionTurnRoutePorts, resolve: ResolveWeb, db: Pick<Pool, 'query'> = pool,
): SessionTurnWeb {
  return async job => {
    const bound = await resolve(job);
    if (bound === 'session_turn_pilot_disabled') return bound;
    if (!bound) throw new Error('session_turn_binding_refused');
    const { authority, task } = bound;
    const id = job.assistantMessageId;
    const turn = { sessionId: job.sessionId, turnId: id, workspaceId: authority.binding.workspaceId,
      generationId: authority.generation.generationId, task, payloadDigest: sessionTurnPayloadDigest(task) };
    if (!await mesh.submit(turn, authority)) throw new Error('session_turn_conflict');
    const { rows: [cursor] } = await db.query<{ last: number }>(
      'SELECT COALESCE(MAX(sequence), 0)::int AS last FROM chat_stream_events WHERE stream_id = $1', [id]);
    const reader = new AbortController();
    const cancel = () => { void mesh.cancel(turn, authority).catch(error => reader.abort(error)); };
    job.signal?.addEventListener('abort', cancel, { once: true });
    if (job.signal?.aborted) cancel();
    try {
      for await (const event of mesh.stream({ ...turn, afterSequence: cursor?.last ?? 0 }, authority, reader.signal)) {
        const data = event.type === 'terminal' ? { reason: event.reason } : event.data as { delta?: string };
        const delta = 'delta' in data ? data.delta : undefined;
        const type = event.type === 'terminal' ? 'done' : delta !== undefined ? 'content_delta' : 'tool_call_result';
        const stored = await appendOnce(db, id, event.sequence, type, { ...data, meshSequence: event.sequence, meter: event.meter });
        if (stored.data.delta !== undefined) {
          await postgresChatMessageStore.updateAssistantContent(id, { content: stored.data.delta, reasoning: null });
        }
        if (event.type === 'terminal') break;
      }
    } finally {
      job.signal?.removeEventListener('abort', cancel);
    }
    return 'handled';
  };
}
