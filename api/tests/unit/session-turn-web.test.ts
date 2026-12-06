import { sessionTurnJobId, sessionTurnPayloadDigest } from '@sentropic/cluster-mesh';
import { expect, it, vi } from 'vitest';
import { pool } from '../../src/db/client';
import { ADMIN_WORKSPACE_ID } from '../../src/db/schema';
import { ChatService } from '../../src/services/chat-service';
import { createSessionTurnHost, createWebSessionTurn } from '../../src/services/chat/session-turn-host';
import { cleanupTestUser, createTestUser } from '../utils/auth-helper';

// The turn deadline is measured on the host's injected clock, so it never depends on how loaded the runner is.
const TURN_DEADLINE_MS = 30_000;

it('reattaches concurrent web retries to the CLI turn and stores one final event', async () => {
  const scope = { sessionId: crypto.randomUUID(), workspaceId: ADMIN_WORKSPACE_ID, generationId: 'generation' };
  const authority = { tenantId: 'tenant', context: { ...scope, principal: { principalId: 'actor' }, workspace: scope },
    binding: { ...scope, tenantId: 'tenant', principalId: 'actor', status: 'attached' }, generation: { ...scope, status: 'active' },
    lease: { sessionRef: scope, generationId: scope.generationId, expiresAt: Date.now() + 60_000 } } as const;
  const task = 'Read the fixture';
  const turn = { ...scope, turnId: crypto.randomUUID(), task, payloadDigest: sessionTurnPayloadDigest(task) };
  const generate = vi.fn().mockResolvedValue({ answer: 'src/answer.ts:4' });
  const mesh = createSessionTurnHost(pool, async () => authority, () => ({
    limits: { deadlineAt: TURN_DEADLINE_MS, now: () => 0, shellTimeoutMs: 500, maxOutputBytes: 100, budgetMicros: 10 },
    ports: { model: { generate }, memory: { read: async () => 'view' }, shell: { execute: vi.fn() } },
  }));
  const user = await createTestUser({ withWorkspace: false });
  await pool.query('INSERT INTO chat_sessions (id, user_id, workspace_id) VALUES ($1, $2, $3)', [scope.sessionId, user.id, scope.workspaceId]);
  await pool.query("INSERT INTO chat_messages (id, session_id, role, sequence) VALUES ($1, $2, 'assistant', 1)", [turn.turnId, scope.sessionId]);
  const pilot = createWebSessionTurn(mesh, async () => ({ authority, task }));
  const service = new ChatService();
  const legacy = vi.spyOn(service, 'runAssistantGeneration').mockResolvedValue(undefined);
  const job = { userId: 'actor', sessionId: scope.sessionId, assistantMessageId: turn.turnId };
  try {
    await mesh.submit(turn, authority);
    // Both workers read the same cursor before either appends.
    await Promise.all([service.runQueuedAssistantGeneration(job, pilot), service.runQueuedAssistantGeneration(job, pilot)]);
    await service.runQueuedAssistantGeneration(job, pilot);
    const { rows } = await pool.query<{ event_type: string; sequence: number; data: { reason?: string } }>(
      'SELECT event_type, sequence, data FROM chat_stream_events WHERE stream_id = $1 ORDER BY sequence', [turn.turnId]);
    expect(rows.map(row => [row.sequence, row.event_type])).toEqual([[1, 'content_delta'], [2, 'done']]);
    expect(rows[1]?.data).toMatchObject({ reason: 'final', meshSequence: 2 });
    expect(generate).toHaveBeenCalledTimes(1);
    await service.runQueuedAssistantGeneration(job);
    expect(legacy).toHaveBeenCalledTimes(1);
  } finally {
    await pool.query('DELETE FROM job_queue WHERE id = $1 AND type = $2', [sessionTurnJobId(authority.tenantId, turn), 'session_turn']);
    await pool.query('DELETE FROM chat_sessions WHERE id = $1', [scope.sessionId]);
    await cleanupTestUser(user.id);
  }
});

it('refuses an unbound pilot job before dispatch and keeps a disabled pilot on the legacy path', async () => {
  const [generate, execute] = [vi.fn(), vi.fn()];
  const mesh = createSessionTurnHost(pool, async () => null, () => ({
    limits: { deadlineAt: TURN_DEADLINE_MS, now: () => 0, shellTimeoutMs: 500, maxOutputBytes: 100, budgetMicros: 10 },
    ports: { model: { generate }, memory: { read: async () => 'view' }, shell: { execute } },
  }));
  const service = new ChatService();
  const legacy = vi.spyOn(service, 'runAssistantGeneration').mockResolvedValue(undefined);
  const job = { userId: 'actor', sessionId: crypto.randomUUID(), assistantMessageId: crypto.randomUUID() };
  await expect(service.runQueuedAssistantGeneration(job, createWebSessionTurn(mesh, async () => null)))
    .rejects.toThrow('session_turn_binding_refused');
  expect(legacy).not.toHaveBeenCalled();
  await service.runQueuedAssistantGeneration(job, createWebSessionTurn(mesh, async () => 'session_turn_pilot_disabled'));
  expect(legacy).toHaveBeenCalledTimes(1);
  expect(generate).not.toHaveBeenCalled();
  expect(execute).not.toHaveBeenCalled();
});
