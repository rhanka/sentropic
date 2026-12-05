import { runSessionTurn, type SessionTurnMeter, type SessionTurnPorts, type SessionTurnRunLimits } from '@sentropic/chat-core';
import { createSessionTurnStream, sessionTurnJobId, sessionTurnPayloadDigest, verifySessionTurnAuthority,
  type SessionTurnAuthority, type SessionTurnRoutePorts, type SessionTurnSubmit } from '@sentropic/cluster-mesh';
import type { SessionTurnEvent } from '@sentropic/cluster-mesh/sessions/turn';
import type { Pool } from 'pg';
import { postgresChatMessageStore } from './postgres-chat-message-store';
import { postgresStreamBuffer } from './postgres-stream-buffer';
import { createSessionTurnClaimer } from './session-turn-claim';

type WebJob = { userId: string; sessionId: string; assistantMessageId: string; signal?: AbortSignal };
export type SessionTurnWeb = (job: WebJob) => Promise<boolean>;
type ResolveWeb = (job: WebJob) => Promise<{ authority: SessionTurnAuthority; task: string } | null>;
type WebBuffer = Pick<typeof postgresStreamBuffer, 'appendWithSequenceRetry'> & { read(id: string): Promise<readonly { data: unknown }[]> };
export function createSessionTurnHost(
  db: Pick<Pool, 'query'>, authorize: SessionTurnRoutePorts['authorize'],
  configure: (turn: SessionTurnSubmit, authority: SessionTurnAuthority) =>
    { ports: Omit<SessionTurnPorts, 'events'>; limits: SessionTurnRunLimits },
): SessionTurnRoutePorts {
  const turns = new Map<string, { stream: ReturnType<typeof createSessionTurnStream>; abort: AbortController }>();
  const readClaim = async (id: string) => (await db.query<{ result: string | null; generation_id: string | null }>(
    `SELECT result, data::jsonb->>'generationId' AS generation_id
     FROM job_queue WHERE id = $1 AND type = 'session_turn'`, [id],
  )).rows[0];
  const claim = createSessionTurnClaimer(db, {
    reconcile: async ({ streamRef }) => turns.has(streamRef) ? 'accepted' : 'unknown',
    async launch(turn, { streamRef }, attempt, authority) {
      const { ports, limits } = configure(turn, authority);
      let meter: SessionTurnMeter = { elapsedMs: 0, contextTokens: 0, inputTokens: 0, outputTokens: 0,
        estimatedSpendMicros: 0, remainingBudgetMicros: limits.budgetMicros };
      const stream = createSessionTurnStream(turn.turnId, meter, () => {});
      const abort = new AbortController();
      turns.set(streamRef, { stream, abort });
      let sequence = 0;
      void runSessionTurn(turn.task, { ...ports, events: { async emit(event) {
        meter = event.meter;
        if (event.type === 'shell' || event.answer !== undefined) {
          const data = event.type === 'shell'
            ? { result: event.result, name: 'bash', tool_call_id: event.result.call.id } : { delta: event.answer };
          stream.output(data, meter);
          sequence++;
        }
        if (event.type === 'terminal') {
          const terminal = { turnId: turn.turnId, sequence: sequence + 1, type: 'terminal', reason: event.reason, meter };
          await db.query('UPDATE job_queue SET result = $2 WHERE id = $1 AND attempts = $3', [streamRef, JSON.stringify(terminal), attempt]);
          stream.finish(event.reason, meter);
        }
      } } }, abort.signal, limits).catch(() => stream.finish('failed', meter)).finally(() => {
        setTimeout(() => turns.delete(streamRef), Math.max(0, authority.lease.expiresAt - Date.now())).unref();
      });
    },
  });
  return { authorize, async submit(turn, authority) {
    const result = await claim(turn, authority);
    return result.status === 'conflict' ? null : result.receipt;
  }, async *stream(turn, authority, signal) {
    if (!verifySessionTurnAuthority(turn, authority)) throw new Error('session_turn_authority_refused');
    const id = sessionTurnJobId(authority.tenantId, turn);
    const row = await readClaim(id);
    if (row && row.generation_id !== turn.generationId) throw new Error('session_turn_authority_refused');
    const active = turns.get(id);
    if (active) return yield* active.stream.read(turn.afterSequence, signal);
    if (!row?.result) throw new Error('session_turn_stream_unavailable');
    const terminal = JSON.parse(row.result) as SessionTurnEvent;
    if (!signal.aborted && terminal.sequence > turn.afterSequence) yield terminal;
  }, async cancel(turn, authority) {
    if (!verifySessionTurnAuthority(turn, authority)) return false;
    const id = sessionTurnJobId(authority.tenantId, turn);
    if ((await readClaim(id))?.generation_id !== turn.generationId) return false;
    const active = turns.get(id);
    active?.abort.abort();
    return Boolean(active);
  } };
}
export function createWebSessionTurn(
  mesh: SessionTurnRoutePorts, resolve: ResolveWeb, buffer: WebBuffer = postgresStreamBuffer,
): SessionTurnWeb {
  return async job => {
    const bound = await resolve(job);
    if (!bound) return false;
    const { authority, task } = bound;
    const id = job.assistantMessageId;
    const turn = { sessionId: job.sessionId, turnId: id, workspaceId: authority.binding.workspaceId,
      generationId: authority.generation.generationId, task, payloadDigest: sessionTurnPayloadDigest(task) };
    if (!await mesh.submit(turn, authority)) throw new Error('session_turn_conflict');
    const last = (await buffer.read(id)).at(-1)?.data as { meshSequence?: number } | undefined;
    const reader = new AbortController();
    const cancel = () => { void mesh.cancel(turn, authority).catch(error => reader.abort(error)); };
    job.signal?.addEventListener('abort', cancel, { once: true });
    if (job.signal?.aborted) cancel();
    try {
      for await (const event of mesh.stream({ ...turn, afterSequence: last?.meshSequence ?? 0 }, authority, reader.signal)) {
        const data = event.type === 'terminal' ? { reason: event.reason } : event.data as { delta?: string };
        const delta = 'delta' in data ? data.delta : undefined;
        if (delta !== undefined) await postgresChatMessageStore.updateAssistantContent(id, { content: delta, reasoning: null });
        const type = event.type === 'terminal' ? 'done' : delta !== undefined ? 'content_delta' : 'tool_call_result';
        await buffer.appendWithSequenceRetry(id, type, { ...data, meshSequence: event.sequence, meter: event.meter }, { messageId: id });
        if (event.type === 'terminal') break;
      }
    } finally {
      job.signal?.removeEventListener('abort', cancel);
    }
    return true;
  };
}
