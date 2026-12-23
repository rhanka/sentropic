import { createHash, randomUUID } from 'node:crypto';
import { afterAll, expect, it, vi } from 'vitest';
import { pool } from '../../src/db/client';
import { ADMIN_WORKSPACE_ID } from '../../src/db/schema';
import { createSessionTurnHost } from '../../src/services/chat/session-turn-host';

const scope = { sessionId: randomUUID(), workspaceId: ADMIN_WORKSPACE_ID, generationId: 'generation-1' };
const authority = {
  tenantId: 'tenant-1',
  context: { generationId: scope.generationId, principal: { principalId: 'actor-1' }, workspace: scope },
  binding: { ...scope, tenantId: 'tenant-1', principalId: 'actor-1', status: 'attached' },
  generation: { ...scope, status: 'active' },
  lease: { sessionRef: scope, generationId: scope.generationId, expiresAt: Date.now() + 60_000 },
} as const;
type Query = (sql: string, parameters: unknown[]) => Promise<{ rows: unknown[]; rowCount: number | null }>;
type Model = (request: unknown, signal: AbortSignal) => Promise<unknown>;
const query: Query = (sql, parameters) => pool.query(sql, parameters);
const host = (db: Query, generate: Model) => createSessionTurnHost({ query: db } as never, async () => authority, () => ({
  limits: { deadlineAt: 30_000, now: () => 0, shellTimeoutMs: 500, maxOutputBytes: 100, budgetMicros: 10 },
  ports: { model: { generate: generate as never }, memory: { read: async () => 'view' },
    shell: { execute: async () => ({ stdout: '/repo', stderr: '', exitCode: 0, truncated: false }) } },
}));
const deferred = () => { let resolve = () => {}; return { promise: new Promise<void>(done => { resolve = done; }), resolve: () => resolve() }; };

afterAll(async () => {
  await pool.query(`DELETE FROM chat_stream_events WHERE stream_id IN (SELECT id FROM job_queue
    WHERE type = 'session_turn' AND data::jsonb->>'sessionId' = $1)`, [scope.sessionId]);
  await pool.query("DELETE FROM job_queue WHERE type = 'session_turn' AND data::jsonb->>'sessionId' = $1", [scope.sessionId]);
});

it.each([
  { name: 'the answer and the terminal event', cursor: 0, answer: true, received: ['1:output', '2:output', '3:terminal'] },
  { name: 'the answer and the terminal event after a reconnection', cursor: 1, answer: true, received: ['2:output', '3:terminal'] },
  { name: 'a failure without any answer', cursor: 1, answer: false, received: ['2:terminal'] },
])('delivers $name when the turn ends between the last read and the end check', async ({ cursor, answer, received }) => {
  const [inFlight, finish, ended] = [deferred(), deferred(), deferred()];
  const generate = vi.fn<Model>().mockResolvedValueOnce({ call: { id: 'call-1', command: 'pwd', timeoutMs: 100 } })
    .mockImplementationOnce(async () => {
      inFlight.resolve();
      await finish.promise;
      if (!answer) throw new Error('provider down');
      return { answer: 'src/answer.ts:4' };
    });
  const owner = host(async (sql, parameters) => {
    const result = await query(sql, parameters);
    if (parameters[2] === 'session_turn_terminal') ended.resolve();
    return result;
  }, generate);
  // The unfavourable order: a read finds nothing, the whole end of the turn commits, then the reader sees that empty read.
  let raced = 0;
  const reader = host(async (sql, parameters) => {
    const result = await query(sql, parameters);
    if (raced === 0 && sql.startsWith('SELECT sequence, data') && result.rows.length === 0) {
      raced += 1;
      finish.resolve();
      await ended.promise;
    }
    return result;
  }, vi.fn());
  const turn = { ...scope, turnId: randomUUID(), task: 'task', payloadDigest: createHash('sha256').update('task').digest('hex') };
  const read = async (from: typeof owner, afterSequence: number) => {
    const events: string[] = [];
    for await (const event of from.stream({ ...turn, afterSequence }, authority, new AbortController().signal)) {
      events.push(`${event.sequence}:${event.type}`);
    }
    return events;
  };

  await owner.submit(turn, authority);
  await inFlight.promise;
  expect(await read(reader, cursor)).toEqual(received);
  expect(raced).toBe(1);
  // A late reader replays everything, a reconnected one resumes after its cursor, and a complete one gets nothing twice.
  const all = cursor === 0 ? received : ['1:output', ...received];
  expect(await read(owner, 0)).toEqual(all);
  expect(await read(owner, all.length - 1)).toEqual(all.slice(-1));
  expect(await read(owner, all.length)).toEqual([]);
});
