import { sessionTurnJobId, sessionTurnPayloadDigest } from '@sentropic/cluster-mesh';
import { expect, it, vi } from 'vitest';
import { pool } from '../../src/db/client';
import { ADMIN_WORKSPACE_ID } from '../../src/db/schema';
import { ChatService } from '../../src/services/chat-service';
import { createSessionTurnHost, createWebSessionTurn } from '../../src/services/chat/session-turn-host';

it('reattaches retried web jobs to the CLI turn and relays one final event', async () => {
  const scope = { sessionId: crypto.randomUUID(), workspaceId: ADMIN_WORKSPACE_ID, generationId: 'generation' };
  const authority = { tenantId: 'tenant', context: { ...scope, principal: { principalId: 'actor' }, workspace: scope },
    binding: { ...scope, tenantId: 'tenant', principalId: 'actor', status: 'attached' }, generation: { ...scope, status: 'active' },
    lease: { sessionRef: scope, generationId: scope.generationId, expiresAt: Date.now() + 60_000 } } as const;
  const task = 'Read the fixture';
  const turn = { ...scope, turnId: 'assistant', task, payloadDigest: sessionTurnPayloadDigest(task) };
  const generate = vi.fn().mockResolvedValue({ answer: 'src/answer.ts:4' });
  const mesh = createSessionTurnHost(pool, async () => authority, () => ({
    limits: { deadlineAt: Date.now() + 1000, shellTimeoutMs: 500, maxOutputBytes: 100, budgetMicros: 10 },
    ports: { model: { generate }, memory: { read: async () => 'view' }, shell: { execute: vi.fn() } },
  }));
  const events: Array<{ eventType: string; data: unknown }> = [];
  const pilot = createWebSessionTurn(mesh, async () => ({ authority, task }), { read: async () => events,
    appendWithSequenceRetry: async (_id, eventType, data) => events.push({ eventType, data }) });
  const service = new ChatService();
  const legacy = vi.spyOn(service, 'runAssistantGeneration').mockResolvedValue(undefined);
  const job = { userId: 'actor', sessionId: scope.sessionId, assistantMessageId: turn.turnId };
  try {
    await mesh.submit(turn, authority);
    await service.runQueuedAssistantGeneration(job, pilot);
    await service.runQueuedAssistantGeneration(job, pilot);
    expect(events.filter(event => event.eventType === 'done')).toMatchObject([{ data: { reason: 'final' } }]);
    expect(generate).toHaveBeenCalledTimes(1);
    await service.runQueuedAssistantGeneration(job);
    expect(legacy).toHaveBeenCalledTimes(1);
  } finally {
    await pool.query('DELETE FROM job_queue WHERE id = $1 AND type = $2', [sessionTurnJobId(authority.tenantId, turn), 'session_turn']);
  }
});
