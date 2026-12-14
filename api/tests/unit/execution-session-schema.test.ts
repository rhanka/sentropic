import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { db } from '../../src/db/client';
import { clusterMeshExecutionSessions } from '../../src/db/control-schema';

const cleanup = () => db.delete(clusterMeshExecutionSessions);
beforeEach(cleanup);
afterEach(cleanup);
const cols = 'session_id, tenant_id, repository_id, workspace_id, lane_id, agent_instance_id';
const base = `'t', 'r', 'w', 'l', 'a'`;

describe('control.cluster_mesh_execution_sessions schema', () => {
  it.each([
    [{ code: '23502', column: 'generation_id' }, `INSERT INTO control.cluster_mesh_execution_sessions (${cols}, principal_id, execution_generation) VALUES ('s1', ${base}, 'p', 1)`],
    [{ code: '23502', column: 'execution_generation' }, `INSERT INTO control.cluster_mesh_execution_sessions (${cols}, principal_id, generation_id) VALUES ('s2', ${base}, 'p', 'g1')`],
    [{ code: '23502', column: 'principal_id' }, `INSERT INTO control.cluster_mesh_execution_sessions (${cols}, generation_id, execution_generation) VALUES ('s3', ${base}, 'g1', 1)`],
    [{ code: '23514', constraint: 'cluster_mesh_execution_sessions_principal_id_check' }, `INSERT INTO control.cluster_mesh_execution_sessions (${cols}, principal_id, generation_id, execution_generation) VALUES ('s4', ${base}, ' ', 'g1', 1)`],
    [{ code: '23514', constraint: 'cluster_mesh_execution_sessions_generation_id_check' }, `INSERT INTO control.cluster_mesh_execution_sessions (${cols}, principal_id, generation_id, execution_generation) VALUES ('s5', ${base}, 'p', ' ', 1)`],
    [{ code: '23514', constraint: 'cluster_mesh_execution_sessions_execution_generation_check' }, `INSERT INTO control.cluster_mesh_execution_sessions (${cols}, principal_id, generation_id, execution_generation) VALUES ('s6', ${base}, 'p', 'g1', 0)`],
    [{ code: '22003' }, `INSERT INTO control.cluster_mesh_execution_sessions (${cols}, principal_id, generation_id, execution_generation) VALUES ('s6b', ${base}, 'p', 'g1', 2147483648)`],
    [{ code: '23514', constraint: 'cluster_mesh_execution_sessions_schema_version_check' }, `INSERT INTO control.cluster_mesh_execution_sessions (${cols}, principal_id, schema_version, generation_id, execution_generation) VALUES ('s7', ${base}, 'p', 2, 'g1', 1)`],
    [{ code: '23514', constraint: 'cluster_mesh_execution_sessions_status_check' }, `INSERT INTO control.cluster_mesh_execution_sessions (${cols}, principal_id, generation_id, execution_generation, status) VALUES ('s8', ${base}, 'p', 'g1', 1, 'bad')`],
  ])('rejects invalid binding (%o)', async (expected, stmt) => {
    const err = await db.execute(sql.raw(stmt)).catch((e: unknown) => e);
    expect(err).toMatchObject({ cause: expected });
    expect(await db.select().from(clusterMeshExecutionSessions)).toHaveLength(0);
  });

  it('persists and reads a valid versioned execution session', async () => {
    await db.insert(clusterMeshExecutionSessions).values({
      sessionId: 's-ok', tenantId: 't', repositoryId: 'r', workspaceId: 'w', laneId: 'l',
      principalId: 'p1', agentInstanceId: 'a', generationId: 'g1', executionGeneration: 1, podUid: 'p1',
      registrationId: 'r1', ptyIncarnation: 'pty1', providerAccountId: 'pa1',
      providerConversationId: 'pc1', status: 'active',
    });
    const [row] = await db.select().from(clusterMeshExecutionSessions).where(eq(clusterMeshExecutionSessions.sessionId, 's-ok'));
    expect(row).toMatchObject({ sessionId: 's-ok', schemaVersion: 1, principalId: 'p1', generationId: 'g1', executionGeneration: 1, status: 'active' });
  });
});
