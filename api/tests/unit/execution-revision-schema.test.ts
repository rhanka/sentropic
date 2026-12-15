import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import {
  parseExecutionTransitionRevision,
  type StoredExecutionSessionV1,
} from '@sentropic/cluster-mesh';
import { db, pool } from '../../src/db/client';
import { clusterMeshExecutionSessions } from '../../src/db/control-schema';

const cleanup = () => db.delete(clusterMeshExecutionSessions);
beforeEach(cleanup);
afterEach(cleanup);

const cols = 'session_id, tenant_id, repository_id, workspace_id, lane_id, agent_instance_id, principal_id, generation_id, execution_generation';
const base = `'t', 'r', 'w', 'l', 'a', 'p', 'g1', 1`;
const migrationDir = fileURLToPath(new URL('../../drizzle/control', import.meta.url));
const findMigrationSql = () => {
  const files = readdirSync(migrationDir).filter((f) => /^\d{14}_execution_transition_revision\.sql$/.test(f));
  if (files.length !== 1) throw new Error(`expected 1 execution_transition_revision migration, found ${files.length}`);
  return readFileSync(`${migrationDir}/${files[0]}`, 'utf8');
};

describe('control.cluster_mesh_execution_sessions transition_revision (E2b2a)', () => {
  it('backfills_existing_sessions_at_zero', async () => {
    const migrationSql = findMigrationSql();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('ALTER TABLE control.cluster_mesh_execution_sessions DROP CONSTRAINT cluster_mesh_execution_sessions_transition_revision_check');
      await client.query('ALTER TABLE control.cluster_mesh_execution_sessions DROP COLUMN transition_revision');
      await client.query(`INSERT INTO control.cluster_mesh_execution_sessions (${cols}) VALUES ('s-backfill', ${base})`);
      await client.query(migrationSql);
      const res = await client.query<{ rev: string }>(`SELECT transition_revision::text AS rev FROM control.cluster_mesh_execution_sessions WHERE session_id = 's-backfill'`);
      expect(res.rows[0]?.rev).toBe('0');
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }
  });

  it('defaults_new_sessions_to_zero', async () => {
    await db.insert(clusterMeshExecutionSessions).values({
      sessionId: 's-default', tenantId: 't', repositoryId: 'r', workspaceId: 'w', laneId: 'l',
      principalId: 'p', agentInstanceId: 'a', generationId: 'g1', executionGeneration: 1,
    });
    const [row] = await db.select().from(clusterMeshExecutionSessions).where(eq(clusterMeshExecutionSessions.sessionId, 's-default'));
    expect(row.transitionRevision).toBe(0n);
    const stored: StoredExecutionSessionV1 = {
      schemaVersion: 1, sessionId: row.sessionId, tenantId: row.tenantId, repositoryId: row.repositoryId,
      workspaceId: row.workspaceId, laneId: row.laneId, principalId: row.principalId,
      agentInstanceId: row.agentInstanceId, generationId: row.generationId, executionGeneration: row.executionGeneration,
      status: row.status as StoredExecutionSessionV1['status'], transitionRevision: row.transitionRevision.toString(),
    };
    expect(stored.transitionRevision).toBe('0');
    expect(parseExecutionTransitionRevision('0')).toBe(0n);
    expect(parseExecutionTransitionRevision('9223372036854775807')).toBe(9_223_372_036_854_775_807n);
    expect(parseExecutionTransitionRevision('9223372036854775808')).toBeNull();
    expect(parseExecutionTransitionRevision('-1')).toBeNull();
    expect(parseExecutionTransitionRevision('01')).toBeNull();
    expect(parseExecutionTransitionRevision(0)).toBeNull();
  });

  it('rejects_oversized_revisions_before_bigint_conversion', () => {
    const conversion = vi.spyOn(globalThis, 'BigInt');
    try {
      expect(parseExecutionTransitionRevision('92233720368547758070')).toBeNull();
      expect(parseExecutionTransitionRevision('1'.repeat(1024))).toBeNull();
      expect(conversion).not.toHaveBeenCalled();
    } finally {
      conversion.mockRestore();
    }
  });

  it('rejects_negative_or_null_revision', async () => {
    for (const [expected, rev] of [
      [{ code: '23514', constraint: 'cluster_mesh_execution_sessions_transition_revision_check' }, '-1'],
      [{ code: '23502', column: 'transition_revision' }, 'NULL'],
      [{ code: '22003' }, '9223372036854775808'],
    ] as const) {
      const err = await db.execute(sql.raw(
        `INSERT INTO control.cluster_mesh_execution_sessions (${cols}, transition_revision) VALUES ('s-bad', ${base}, ${rev})`,
      )).catch((e: unknown) => e);
      expect(err).toMatchObject({ cause: expected });
    }
    await db.execute(sql.raw(`INSERT INTO control.cluster_mesh_execution_sessions (${cols}, transition_revision) VALUES ('s-max', ${base}, 9223372036854775807)`));
    const [maxRow] = await db.select().from(clusterMeshExecutionSessions).where(eq(clusterMeshExecutionSessions.sessionId, 's-max'));
    expect(maxRow.transitionRevision).toBe(9_223_372_036_854_775_807n);
  });
});
