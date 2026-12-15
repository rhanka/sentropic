import { and, eq, lt, sql } from 'drizzle-orm';
import { MAX_EXECUTION_TRANSITION_REVISION, parseExecutionTransitionRevision } from '@sentropic/cluster-mesh';
import { db } from '../../db/client';
import { clusterMeshExecutionSessions } from '../../db/control-schema';
import { toStoredExecutionSession, type ExecutionSessionReadScope } from './postgres-runtime-store';
import type { ExecutionSessionTransitionInput, ExecutionSessionTransitionResult } from './execution-transition-policy';

/** Policy-validated transition request plus session identity and tenant scope, for the internal CAS. */
export interface ExecutionSessionTransitionCasInput extends ExecutionSessionTransitionInput {
  readonly sessionId: string;
  readonly scope: ExecutionSessionReadScope;
}

/**
 * Atomically transitions one scoped execution session iff status, both generation
 * fences and the transition revision all match, incrementing the revision exactly
 * once. Optional next-generation patches apply only on success. On zero updated
 * rows a fully scoped lookup classifies the outcome: not_found, already_closed
 * (close targeting a closed row), refused/revision_exhausted (matching fences at
 * the maximum revision), otherwise stale with the current fences. Never retries.
 */
export async function applyExecutionSessionTransitionCas(
  input: ExecutionSessionTransitionCasInput,
): Promise<ExecutionSessionTransitionResult> {
  const expectedRevision = parseExecutionTransitionRevision(input.expectedTransitionRevision);
  if (expectedRevision === null) return { ok: false, outcome: 'refused', reason: 'invalid_revision' };
  const sessions = clusterMeshExecutionSessions;
  const scopeWhere = [
    eq(sessions.sessionId, input.sessionId),
    eq(sessions.tenantId, input.scope.tenantId),
    eq(sessions.workspaceId, input.scope.workspaceId),
    eq(sessions.principalId, input.scope.principalId),
  ];
  const [updated] = await db.update(sessions).set({
    status: input.toStatus,
    transitionRevision: sql`${sessions.transitionRevision} + 1`,
    updatedAt: sql`CURRENT_TIMESTAMP`,
    ...(input.nextGenerationId !== undefined ? { generationId: input.nextGenerationId } : {}),
    ...(input.nextExecutionGeneration !== undefined ? { executionGeneration: input.nextExecutionGeneration } : {}),
  }).where(and(
    ...scopeWhere,
    eq(sessions.status, input.fromStatus),
    eq(sessions.generationId, input.expectedGenerationId),
    eq(sessions.executionGeneration, input.expectedExecutionGeneration),
    eq(sessions.transitionRevision, expectedRevision),
    lt(sessions.transitionRevision, MAX_EXECUTION_TRANSITION_REVISION),
  )).returning();
  if (updated) return { ok: true, session: toStoredExecutionSession(updated) };
  const [row] = await db.select().from(sessions).where(and(...scopeWhere)).limit(1);
  if (!row) return { ok: false, outcome: 'not_found' };
  const current = toStoredExecutionSession(row);
  if (input.toStatus === 'closed' && current.status === 'closed') {
    return { ok: false, outcome: 'already_closed', session: current };
  }
  const fencesMatch = current.status === input.fromStatus
    && current.generationId === input.expectedGenerationId
    && current.executionGeneration === input.expectedExecutionGeneration
    && current.transitionRevision === input.expectedTransitionRevision;
  if (fencesMatch && expectedRevision === MAX_EXECUTION_TRANSITION_REVISION) {
    return { ok: false, outcome: 'refused', reason: 'revision_exhausted' };
  }
  return {
    ok: false, outcome: 'stale', currentStatus: current.status,
    currentGenerationId: current.generationId, currentExecutionGeneration: current.executionGeneration,
    currentTransitionRevision: current.transitionRevision,
  };
}
