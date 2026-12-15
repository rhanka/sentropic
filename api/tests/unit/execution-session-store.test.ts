import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  isExecutionSessionGenerationError,
  withExecutionSessionGenerationGuard,
  type CreateStoredExecutionSessionV1, type StoredExecutionSessionV1,
} from '@sentropic/cluster-mesh';
import { db } from '../../src/db/client';
import { clusterMeshExecutionSessions } from '../../src/db/control-schema';
import {
  isExecutionSessionAccessError,
  isExecutionSessionConflictError,
  PostgresClusterMeshRuntimeStore,
  type ExecutionSessionReadScope,
} from '../../src/services/cluster-mesh/postgres-runtime-store';

const store = new PostgresClusterMeshRuntimeStore();
const cleanup = () => db.delete(clusterMeshExecutionSessions);
const session = (overrides: Partial<CreateStoredExecutionSessionV1> = {}): CreateStoredExecutionSessionV1 => ({
  schemaVersion: 1, sessionId: 'sess-1', tenantId: 'ten-1', repositoryId: 'repo-1',
  workspaceId: 'ws-1', laneId: 'lane-1', principalId: 'principal-1', agentInstanceId: 'agent-1',
  generationId: 'gen-1', executionGeneration: 1, podUid: 'pod-1',
  registrationId: 'reg-1', ptyIncarnation: 'pty-1', providerAccountId: 'acct-1',
  providerConversationId: 'conv-1', status: 'active', ...overrides,
});
const scope = { tenantId: 'ten-1', workspaceId: 'ws-1', principalId: 'principal-1' };

beforeEach(cleanup);
afterEach(cleanup);

describe('PostgresClusterMeshRuntimeStore execution sessions', () => {
  it('returns the existing record on an idempotent duplicate create', async () => {
    const first = await store.createSession(session());
    const second = await store.createSession(session());
    expect(second).toEqual(first);
    expect(first).toMatchObject({
      sessionId: 'sess-1', schemaVersion: 1, principalId: 'principal-1',
      generationId: 'gen-1', executionGeneration: 1,
    });
    const [row] = await db.select({ principalId: clusterMeshExecutionSessions.principalId })
      .from(clusterMeshExecutionSessions);
    expect(row).toEqual({ principalId: 'principal-1' });
  });

  it('refuses a conflicting duplicate create without overwriting', async () => {
    const first = await store.createSession(session());
    for (const conflict of [
      { tenantId: 'ten-other' }, { workspaceId: 'ws-other' }, { principalId: 'principal-other' },
      { createdAt: 'not-a-date' }, { updatedAt: 'not-a-date' },
    ]) {
      const err = await store.createSession(session(conflict)).catch((e: unknown) => e);
      expect(isExecutionSessionConflictError(err)).toBe(true);
      expect(err).toMatchObject({ code: 'execution_session_conflict', sessionId: 'sess-1' });
      expect(err).not.toHaveProperty('tenantId');
      expect(err).not.toHaveProperty('workspaceId');
      expect(err).not.toHaveProperty('principalId');
    }
    await expect(store.createSession(session({ createdAt: '', updatedAt: '' }))).resolves.toEqual(first);
    await expect(store.findSession('sess-1', scope)).resolves.toEqual(first);
  });

  it('handles concurrent identical creates idempotently', async () => {
    const created = await Promise.all(Array.from({ length: 5 }, () => store.createSession(session())));
    for (const record of created) expect(record).toEqual(created[0]);
    const rows = await db.select({ sessionId: clusterMeshExecutionSessions.sessionId }).from(clusterMeshExecutionSessions);
    expect(rows).toHaveLength(1);
  });

  it('resolves concurrent conflicting creates with one winner and one typed conflict', async () => {
    const results = await Promise.allSettled([
      store.createSession(session({ workspaceId: 'ws-a' })),
      store.createSession(session({ workspaceId: 'ws-b' })),
    ]);
    const fulfilled = results.filter((r): r is PromiseFulfilledResult<StoredExecutionSessionV1> => r.status === 'fulfilled');
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(isExecutionSessionConflictError(rejected[0].reason)).toBe(true);
    const winner = fulfilled[0].value;
    await expect(store.findSession('sess-1', { ...scope, workspaceId: winner.workspaceId })).resolves.toEqual(winner);
  });

  it('allows an authorized read and returns null when absent', async () => {
    const created = await store.createSession(session());
    await expect(store.findSession('sess-1', scope)).resolves.toEqual(created);
    const guarded = withExecutionSessionGenerationGuard(store.forExecutionSessionScope(scope));
    await expect(guarded.findSession('sess-1')).resolves.toEqual(created);
    await expect(store.findSession('missing', scope)).resolves.toBeNull();
  });

  it('returns null for out-of-scope reads without leaking existence', async () => {
    await store.createSession(session());
    for (const outOfScope of [
      { tenantId: 'ten-2', workspaceId: 'ws-1', principalId: 'principal-1' },
      { tenantId: 'ten-1', workspaceId: 'ws-2', principalId: 'principal-1' },
      { tenantId: 'ten-1', workspaceId: 'ws-1', principalId: 'principal-2' },
      { tenantId: 'ten-1', workspaceId: 'ws-1', principalId: 'agent-1' },
    ]) {
      await expect(store.findSession('sess-1', outOfScope)).resolves.toBeNull();
      await expect(store.forExecutionSessionScope(outOfScope).findSession('sess-1')).resolves.toBeNull();
    }
  });

  it('refuses missing or blank scope fields before querying', async () => {
    await store.createSession(session());
    for (const badScope of [
      undefined,
      { tenantId: '  ', workspaceId: 'ws-1', principalId: 'principal-1' },
      { tenantId: 'ten-1', workspaceId: '', principalId: 'principal-1' },
      { tenantId: 'ten-1', workspaceId: 'ws-1', principalId: '  ' },
      { tenantId: 'ten-1' } as unknown as ExecutionSessionReadScope,
      { tenantId: 'ten-1', workspaceId: 'ws-1' } as unknown as ExecutionSessionReadScope,
      { workspaceId: 'ws-1', principalId: 'principal-1' } as unknown as ExecutionSessionReadScope,
    ]) {
      const err = await store.findSession('sess-1', badScope).catch((e: unknown) => e);
      expect(isExecutionSessionAccessError(err)).toBe(true);
      expect(err).toMatchObject({ code: 'execution_session_access_refused', reason: 'scope_required' });
      if (badScope) {
        const boundErr = await store.forExecutionSessionScope(badScope).findSession('sess-1').catch((e: unknown) => e);
        expect(isExecutionSessionAccessError(boundErr)).toBe(true);
        expect(boundErr).toMatchObject({ code: 'execution_session_access_refused', reason: 'scope_required' });
      }
    }
  });

  it('refuses scope-bound createSession outside the caller scope', async () => {
    for (const [boundScope, overrides, reason] of [
      [scope, { tenantId: 'ten-2' }, 'tenant_mismatch'],
      [scope, { workspaceId: 'ws-2' }, 'workspace_mismatch'],
      [scope, { principalId: 'principal-2' }, 'principal_mismatch'],
      [{ tenantId: 'ten-1', workspaceId: ' ', principalId: 'principal-1' }, {}, 'scope_required'],
    ] as const) {
      const err = await store.forExecutionSessionScope(boundScope).createSession(session(overrides)).catch((e: unknown) => e);
      expect(isExecutionSessionAccessError(err)).toBe(true);
      expect(err).toMatchObject({ code: 'execution_session_access_refused', reason });
    }
    const rows = await db.select({ sessionId: clusterMeshExecutionSessions.sessionId }).from(clusterMeshExecutionSessions);
    expect(rows).toEqual([]);
  });

  it('refuses cross-scope duplicate createSession without leaking existing scope or overwriting', async () => {
    const first = await store.createSession(session());
    const otherScope = { tenantId: 'ten-2', workspaceId: 'ws-2', principalId: 'principal-2' };
    const err = await store.forExecutionSessionScope(otherScope).createSession(session(otherScope)).catch((e: unknown) => e);
    expect(isExecutionSessionConflictError(err)).toBe(true);
    expect(err).toMatchObject({ code: 'execution_session_conflict', sessionId: 'sess-1' });
    expect(err).not.toHaveProperty('tenantId');
    expect(err).not.toHaveProperty('workspaceId');
    expect(err).not.toHaveProperty('principalId');
    await expect(store.findSession('sess-1', scope)).resolves.toEqual(first);
  });

  it('rejects non-duplicate createSession with an invalid timestamp', async () => {
    await expect(store.createSession(session({ createdAt: 'not-a-date' }))).rejects.toThrow(RangeError);
    await expect(store.createSession(session({ updatedAt: 'not-a-date' }))).rejects.toThrow(RangeError);
    const rows = await db.select({ sessionId: clusterMeshExecutionSessions.sessionId }).from(clusterMeshExecutionSessions);
    expect(rows).toEqual([]);
  });

  it('enforces the E2a generation and principal guard before persistence', async () => {
    for (const bad of [
      session({ generationId: '  ' }),
      session({ principalId: '  ' }),
      session({ executionGeneration: 0 }),
      session({ executionGeneration: 2_147_483_648 }),
      session({ schemaVersion: 2 as unknown as 1 }),
    ]) {
      const err = await store.createSession(bad).catch((e: unknown) => e);
      expect(isExecutionSessionGenerationError(err)).toBe(true);
      expect(err).toMatchObject({ code: 'execution_session_generation_required' });
    }
    await expect(store.findSession('sess-1', scope)).resolves.toBeNull();
  });
});
