import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  isExecutionSessionGenerationError,
  withExecutionSessionGenerationGuard,
  type StoredExecutionSessionV1,
} from '@sentropic/cluster-mesh';
import { db } from '../../src/db/client';
import { clusterMeshExecutionSessions } from '../../src/db/control-schema';
import {
  isExecutionSessionAccessError,
  isExecutionSessionConflictError,
  PostgresClusterMeshRuntimeStore,
} from '../../src/services/cluster-mesh/postgres-runtime-store';

const store = new PostgresClusterMeshRuntimeStore();
const cleanup = () => db.delete(clusterMeshExecutionSessions);
const session = (overrides: Partial<StoredExecutionSessionV1> = {}): StoredExecutionSessionV1 => ({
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
    for (const conflict of [{ workspaceId: 'ws-other' }, { principalId: 'principal-other' }]) {
      const err = await store.createSession(session(conflict)).catch((e: unknown) => e);
      expect(isExecutionSessionConflictError(err)).toBe(true);
      expect(err).toMatchObject({ code: 'execution_session_conflict', sessionId: 'sess-1' });
    }
    await expect(store.findSession('sess-1', scope)).resolves.toEqual(first);
  });

  it('allows an authorized read and returns null when absent', async () => {
    const created = await store.createSession(session());
    await expect(store.findSession('sess-1', scope)).resolves.toEqual(created);
    const guarded = withExecutionSessionGenerationGuard(store.forExecutionSessionScope(scope));
    await expect(guarded.findSession('sess-1')).resolves.toEqual(created);
    await expect(store.findSession('missing', scope)).resolves.toBeNull();
  });

  it('refuses cross-tenant, wrong-workspace, wrong-principal, and unscoped reads', async () => {
    await store.createSession(session());
    for (const [badScope, reason] of [
      [{ tenantId: 'ten-2', workspaceId: 'ws-1', principalId: 'principal-1' }, 'tenant_mismatch'],
      [{ tenantId: 'ten-1', workspaceId: 'ws-2', principalId: 'principal-1' }, 'workspace_mismatch'],
      [{ tenantId: 'ten-1', workspaceId: 'ws-1', principalId: 'principal-2' }, 'principal_mismatch'],
      [{ tenantId: 'ten-1', workspaceId: 'ws-1', principalId: 'agent-1' }, 'principal_mismatch'],
      [undefined, 'scope_required'],
    ] as const) {
      const err = await store.findSession('sess-1', badScope).catch((e: unknown) => e);
      expect(isExecutionSessionAccessError(err)).toBe(true);
      expect(err).toMatchObject({ code: 'execution_session_access_refused', reason });
    }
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
