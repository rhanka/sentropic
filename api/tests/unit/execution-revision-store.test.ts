import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import type { CreateStoredExecutionSessionV1 } from '@sentropic/cluster-mesh';
import { db } from '../../src/db/client';
import { clusterMeshExecutionSessions } from '../../src/db/control-schema';
import {
  PostgresClusterMeshRuntimeStore,
  toStoredExecutionSession,
} from '../../src/services/cluster-mesh/postgres-runtime-store';

const store = new PostgresClusterMeshRuntimeStore();
const cleanup = () => db.delete(clusterMeshExecutionSessions).where(eq(clusterMeshExecutionSessions.sessionId, 'sess-rev-1'));
const session = (overrides: Partial<CreateStoredExecutionSessionV1> = {}): CreateStoredExecutionSessionV1 => ({
  schemaVersion: 1, sessionId: 'sess-rev-1', tenantId: 'ten-1', repositoryId: 'repo-1',
  workspaceId: 'ws-1', laneId: 'lane-1', principalId: 'principal-1', agentInstanceId: 'agent-1',
  generationId: 'gen-1', executionGeneration: 1, podUid: 'pod-1',
  registrationId: 'reg-1', ptyIncarnation: 'pty-1', providerAccountId: 'acct-1',
  providerConversationId: 'conv-1', status: 'active', ...overrides,
});
const scope = { tenantId: 'ten-1', workspaceId: 'ws-1', principalId: 'principal-1' };
const ABOVE_SAFE_INTEGER = '9007199254740993';
const bumpRevision = () => db.execute(sql.raw(
  `UPDATE control.cluster_mesh_execution_sessions SET transition_revision = ${ABOVE_SAFE_INTEGER} WHERE session_id = 'sess-rev-1'`,
));

beforeEach(cleanup);
afterEach(cleanup);

describe('execution session transition revision round-trip (E2b2b)', () => {
  it('create_ignores_injected_revision', async () => {
    const injected = { ...session(), transitionRevision: ABOVE_SAFE_INTEGER } as CreateStoredExecutionSessionV1;
    const created = await store.createSession(injected);
    expect(created.transitionRevision).toBe('0');
    await expect(store.findSession('sess-rev-1', scope)).resolves.toMatchObject({ transitionRevision: '0' });
  });

  it('duplicate_create_preserves_revision', async () => {
    const first = await store.createSession(session());
    await bumpRevision();
    const second = await store.createSession(session());
    expect(second.transitionRevision).toBe(ABOVE_SAFE_INTEGER);
    expect(second.createdAt).toBe(first.createdAt);
    await expect(store.findSession('sess-rev-1', scope)).resolves.toEqual(second);
  });

  it('read_preserves_revision_above_safe_integer', async () => {
    await store.createSession(session());
    await bumpRevision();
    const found = await store.findSession('sess-rev-1', scope);
    expect(found?.transitionRevision).toBe(ABOVE_SAFE_INTEGER);
    const [row] = await db.select().from(clusterMeshExecutionSessions)
      .where(eq(clusterMeshExecutionSessions.sessionId, 'sess-rev-1'));
    expect(row.transitionRevision).toBe(9007199254740993n);
    expect(toStoredExecutionSession(row).transitionRevision).toBe(ABOVE_SAFE_INTEGER);
  });
});
