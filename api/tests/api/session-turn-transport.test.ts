import { createHash, randomUUID } from 'node:crypto';
import { createClusterMeshRuntime, createSessionNamespaceModule } from '@sentropic/cluster-mesh';
import { Hono } from 'hono';
import { afterAll, expect, it, vi } from 'vitest';
import { pool } from '../../src/db/client';
import { ADMIN_WORKSPACE_ID } from '../../src/db/schema';
import { createSessionTurnHost } from '../../src/services/chat/session-turn-host';

const scope = { sessionId: randomUUID(), workspaceId: ADMIN_WORKSPACE_ID, generationId: 'generation-1' };
// The turn deadline is measured on the host's injected clock, so it never depends on how loaded the runner is.
const TURN_DEADLINE_MS = 30_000;
afterAll(async () => {
  await pool.query(`DELETE FROM chat_stream_events WHERE stream_id IN (SELECT id FROM job_queue
    WHERE type = 'session_turn' AND data::jsonb->>'sessionId' = $1)`, [scope.sessionId]);
  await pool.query("DELETE FROM job_queue WHERE type = 'session_turn' AND data::jsonb->>'sessionId' = $1", [scope.sessionId]);
});

it('serves mounted submit, cursor replay and cancel from the real host and releases capacity once', async () => {
  const { sessionId, workspaceId, generationId } = scope;
  const [tenantId, principalId, unused] = ['tenant-1', 'actor-1', vi.fn()];
  const runtime = createClusterMeshRuntime({ generationId, config: { capacity: { poolSize: 1 } }, context: { verify: unused },
    registration: { authorize: unused }, receipts: { append: unused } });
  let released = () => {};
  const done = new Promise<void>(resolve => { released = resolve; });
  const release = vi.fn((id: string) => { const freed = runtime.admission.release(id); released(); return freed; });
  const authorize = async (request: Request) => ({
    tenantId, generation: runtime.generation, context: { generationId, principal: { principalId }, workspace: { workspaceId } },
    binding: { sessionId, tenantId, workspaceId, principalId, status: 'attached' as const },
    lease: { sessionRef: { sessionId }, generationId, expiresAt: request.headers.has('x-expired') ? 0 : Date.now() + 60_000 },
  });
  const generate = vi.fn().mockResolvedValueOnce({ call: { id: 'call-1', command: 'pwd', timeoutMs: 100 } })
    .mockImplementationOnce((_request, signal: AbortSignal) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }));
  const turns = createSessionTurnHost(pool, authorize, () => ({
    limits: { deadlineAt: TURN_DEADLINE_MS, now: () => 0, shellTimeoutMs: 500, maxOutputBytes: 100, budgetMicros: 10 },
    ports: { model: { generate }, memory: { read: async () => 'view' },
      shell: { execute: async () => ({ stdout: '/repo', stderr: '', exitCode: 0, truncated: false }) } },
  }), { capacity: { reserveBeforeSpawn: input => runtime.admission.reserveBeforeSpawn(input), release } });
  const module = createSessionNamespaceModule({
    handlers: { current: unused, refresh: unused, extensionToken: unused, logout: unused, logoutAll: unused, list: unused },
    devices: { issue: unused, poll: unused, approve: unused }, projection: { session: '/session', device: '/device', control: '/session/control' },
    control: { runtime, store: { enqueueCommand: unused, updateCommand: unused, markRegistrationLost: unused },
      targets: { inspect: unused }, instructions: { resolve: unused }, author: { ensureAuthor: async () => ({ ok: true }) } },
    turns,
  });
  const app = new Hono().route('/api/v1/auth', module.createRouter({ context: runtime.context, receipts: runtime.receiptPort }));
  const task = 'Where is the answer?';
  const address = { sessionId, workspaceId, generationId, turnId: randomUUID() };
  const post = (operation: string, body: object, headers = {}) => app.request(`/api/v1/auth/session/turn/v1/${operation}`,
    { method: 'POST', body: JSON.stringify(body), headers });
  const frames = async (response: Response) => (await response.text()).split('\n')
    .filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));

  const submitted = await post('submit', { ...address, task, payloadDigest: createHash('sha256').update(task).digest('hex') });
  expect(await submitted.json()).toMatchObject({ turnId: address.turnId });
  expect(runtime.admission.reserved).toBe(1);
  const reader = (await post('stream', { ...address, afterSequence: 0 })).body!.getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toContain('id: 1');
  await reader.cancel();
  expect(runtime.admission.reserved).toBe(1);
  expect((await post('cancel', address, { 'x-expired': 'yes' })).status).toBe(403);
  expect((await post('cancel', address)).status).toBe(204);
  expect((await post('cancel', address)).status).toBe(204);
  expect(await frames(await post('stream', { ...address, afterSequence: 1 })))
    .toMatchObject([{ sequence: 2, type: 'terminal', reason: 'cancelled' }]);
  await done;
  expect(runtime.admission.reserved).toBe(0);
  expect(release).toHaveBeenCalledTimes(1);
});
