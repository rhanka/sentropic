import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import type { CreateStoredExecutionSessionV1 } from '@sentropic/cluster-mesh';
import { db } from '../../src/db/client';
import { clusterMeshExecutionSessions } from '../../src/db/control-schema';
import { PostgresClusterMeshRuntimeStore } from '../../src/services/cluster-mesh/postgres-runtime-store';
import { applyExecutionSessionTransitionCas, type ExecutionSessionTransitionCasInput } from '../../src/services/cluster-mesh/execution-transition-cas';
const store = new PostgresClusterMeshRuntimeStore();
const cleanup = () => db.delete(clusterMeshExecutionSessions).where(eq(clusterMeshExecutionSessions.sessionId, 'sess-cas-1'));
const scope = { tenantId: 'ten-1', workspaceId: 'ws-1', principalId: 'principal-1' };
const MAX_REVISION = '9223372036854775807';
const session = (o: Partial<CreateStoredExecutionSessionV1> = {}): CreateStoredExecutionSessionV1 => ({
  schemaVersion: 1, sessionId: 'sess-cas-1', tenantId: 'ten-1', repositoryId: 'repo-1', workspaceId: 'ws-1', laneId: 'lane-1',
  principalId: 'principal-1', agentInstanceId: 'agent-1', generationId: 'gen-1', executionGeneration: 1, podUid: 'pod-1',
  registrationId: 'reg-1', ptyIncarnation: 'pty-1', providerAccountId: 'acct-1', providerConversationId: 'conv-1', status: 'transferring', ...o });
const cas = (o: Partial<ExecutionSessionTransitionCasInput> = {}): ExecutionSessionTransitionCasInput => ({
  sessionId: 'sess-cas-1', scope, fromStatus: 'transferring', toStatus: 'active', expectedGenerationId: 'gen-1',
  expectedExecutionGeneration: 1, expectedTransitionRevision: '0', ...o });
const stale = (o: Record<string, string | number> = {}) => ({ ok: false, outcome: 'stale', currentStatus: 'transferring',
  currentGenerationId: 'gen-1', currentExecutionGeneration: 1, currentTransitionRevision: '0', ...o });
const setRevision = (r: string) => db.execute(sql.raw(`UPDATE control.cluster_mesh_execution_sessions SET transition_revision = ${r} WHERE session_id = 'sess-cas-1'`));
const rawRow = async () => (await db.select().from(clusterMeshExecutionSessions).where(eq(clusterMeshExecutionSessions.sessionId, 'sess-cas-1')))[0];
beforeEach(cleanup);
afterEach(cleanup);
describe('execution session transition CAS (E2b2d)', () => {
  it('successful_handover_increments_once', async () => {
    await store.createSession(session());
    const request = cas({ nextGenerationId: 'gen-2', nextExecutionGeneration: 2 });
    expect(await applyExecutionSessionTransitionCas(request)).toMatchObject({ ok: true, session: { status: 'active', generationId: 'gen-2', executionGeneration: 2, transitionRevision: '1' } });
    await expect(store.findSession('sess-cas-1', scope)).resolves.toMatchObject({ status: 'active', generationId: 'gen-2', executionGeneration: 2, transitionRevision: '1' });
    expect(await applyExecutionSessionTransitionCas(request)).toEqual(stale({ currentStatus: 'active', currentGenerationId: 'gen-2', currentExecutionGeneration: 2, currentTransitionRevision: '1' }));
  });
  it('each_status_or_fence_mismatch_is_stale', async () => {
    await store.createSession(session());
    for (const o of [{ fromStatus: 'active' }, { expectedGenerationId: 'gen-other' }, { expectedExecutionGeneration: 2 },
      { expectedTransitionRevision: '1' }, { expectedTransitionRevision: '9007199254740993' }] as Partial<ExecutionSessionTransitionCasInput>[]) {
      expect(await applyExecutionSessionTransitionCas(cas(o))).toEqual(stale());
    }
    expect(await applyExecutionSessionTransitionCas(cas({ expectedTransitionRevision: '01' }))).toEqual({ ok: false, outcome: 'refused', reason: 'invalid_revision' });
    await db.execute(sql.raw(`UPDATE control.cluster_mesh_execution_sessions SET status = 'closed' WHERE session_id = 'sess-cas-1'`));
    expect(await applyExecutionSessionTransitionCas(cas({ toStatus: 'closed', expectedTransitionRevision: '9' })))
      .toMatchObject({ ok: false, outcome: 'already_closed', session: { status: 'closed', transitionRevision: '0' } });
  });
  it('missing_and_each_scope_mismatch_are_not_found', async () => {
    const created = await store.createSession(session());
    for (const o of [{ sessionId: 'sess-missing' }, { scope: { ...scope, tenantId: 'ten-2' } },
      { scope: { ...scope, workspaceId: 'ws-2' } }, { scope: { ...scope, principalId: 'principal-2' } }] as Partial<ExecutionSessionTransitionCasInput>[]) {
      expect(await applyExecutionSessionTransitionCas(cas(o))).toEqual({ ok: false, outcome: 'not_found' });
    }
    await expect(store.findSession('sess-cas-1', scope)).resolves.toEqual(created);
  });
  it('failed_cas_preserves_entire_row', async () => {
    await store.createSession(session());
    const before = await rawRow();
    expect(await applyExecutionSessionTransitionCas(cas({ expectedTransitionRevision: '7', nextGenerationId: 'gen-2', nextExecutionGeneration: 2 }))).toEqual(stale());
    expect(await rawRow()).toEqual(before);
  });
  it('exhausted_revision_refuses_without_write', async () => {
    await store.createSession(session());
    await setRevision(MAX_REVISION);
    const before = await rawRow();
    expect(before.transitionRevision).toBe(9223372036854775807n);
    expect(await applyExecutionSessionTransitionCas(cas({ expectedTransitionRevision: MAX_REVISION, nextGenerationId: 'gen-2', nextExecutionGeneration: 2 })))
      .toEqual({ ok: false, outcome: 'refused', reason: 'revision_exhausted' });
    expect(await rawRow()).toEqual(before);
  });
  it('rollback_does_not_revalidate_old_request', async () => {
    await store.createSession(session({ status: 'active' }));
    const base = { expectedGenerationId: 'gen-1', expectedExecutionGeneration: 1 };
    expect(await applyExecutionSessionTransitionCas(cas({ ...base, fromStatus: 'active', toStatus: 'quiescing' })))
      .toMatchObject({ ok: true, session: { status: 'quiescing', transitionRevision: '1' } });
    expect(await applyExecutionSessionTransitionCas(cas({ ...base, fromStatus: 'quiescing', toStatus: 'active', expectedTransitionRevision: '1' })))
      .toMatchObject({ ok: true, session: { status: 'active', generationId: 'gen-1', executionGeneration: 1, transitionRevision: '2' } });
    expect(await applyExecutionSessionTransitionCas(cas({ ...base, fromStatus: 'active', toStatus: 'quiescing', expectedTransitionRevision: '0' })))
      .toEqual(stale({ currentStatus: 'active', currentTransitionRevision: '2' }));
  });
});
