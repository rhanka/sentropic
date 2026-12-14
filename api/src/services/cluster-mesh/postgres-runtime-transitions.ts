import { and, eq, type SQL } from 'drizzle-orm';
import type { ExecutionSessionStatus, StoredExecutionSessionV1 } from '@sentropic/cluster-mesh';
import { db } from '../../db/client';
import { clusterMeshExecutionSessions as t } from '../../db/control-schema';
import { ExecutionSessionAccessError, type ExecutionSessionReadScope } from './postgres-runtime-store';

/** Normative lifecycle transitions derived from DESIGN §3.1/§4.5/§5.3 and E3b–E3d/E9b. */
export const ALLOWED_EXECUTION_SESSION_TRANSITIONS: Readonly<
  Record<ExecutionSessionStatus, readonly ExecutionSessionStatus[]>
> = {
  pending: ['active', 'closed'], active: ['quiescing', 'closed'],
  quiescing: ['checkpointed', 'active', 'closed'],
  checkpointed: ['transferring', 'suspended', 'active', 'closed'],
  transferring: ['active', 'checkpointed'], suspended: ['active', 'closed'], closed: [],
};

export const isAllowedExecutionSessionTransition = (
  fromStatus: ExecutionSessionStatus, toStatus: ExecutionSessionStatus,
): boolean => ALLOWED_EXECUTION_SESSION_TRANSITIONS[fromStatus].includes(toStatus);

export type ExecutionSessionTransitionRefusalReason =
  | 'illegal_transition' | 'terminal_closed' | 'missing_generation_fence'
  | 'invalid_generation' | 'generation_regression';

export interface ExecutionSessionTransitionInput {
  readonly sessionId: string; readonly scope?: ExecutionSessionReadScope;
  readonly fromStatus: ExecutionSessionStatus; readonly toStatus: ExecutionSessionStatus;
  readonly expectedGenerationId?: string; readonly expectedExecutionGeneration?: number;
  readonly nextGenerationId?: string; readonly nextExecutionGeneration?: number;
  readonly podUid?: string | null; readonly registrationId?: string | null;
  readonly ptyIncarnation?: string | null; readonly providerAccountId?: string | null;
  readonly providerConversationId?: string | null;
}

export type ExecutionSessionTransitionResult =
  | { readonly ok: true; readonly session: StoredExecutionSessionV1 }
  | {
      readonly ok: false; readonly outcome: 'stale'; readonly currentStatus: ExecutionSessionStatus;
      readonly currentGenerationId: string; readonly currentExecutionGeneration: number;
    }
  | { readonly ok: false; readonly outcome: 'already_closed'; readonly session: StoredExecutionSessionV1 }
  | { readonly ok: false; readonly outcome: 'not_found' }
  | { readonly ok: false; readonly outcome: 'refused'; readonly reason: ExecutionSessionTransitionRefusalReason };

type SessionRow = typeof t.$inferSelect;
const MAX_EXEC_GEN = 2_147_483_647;
const isValidGen = (n: number): boolean => Number.isSafeInteger(n) && n >= 1 && n <= MAX_EXEC_GEN;

const toSession = (r: SessionRow): StoredExecutionSessionV1 => ({
  schemaVersion: 1, sessionId: r.sessionId, tenantId: r.tenantId, repositoryId: r.repositoryId,
  workspaceId: r.workspaceId, laneId: r.laneId, principalId: r.principalId,
  agentInstanceId: r.agentInstanceId, generationId: r.generationId, executionGeneration: r.executionGeneration,
  podUid: r.podUid ?? undefined, registrationId: r.registrationId ?? undefined,
  ptyIncarnation: r.ptyIncarnation ?? undefined, providerAccountId: r.providerAccountId ?? undefined,
  providerConversationId: r.providerConversationId ?? undefined,
  status: r.status as ExecutionSessionStatus, createdAt: r.createdAt.toISOString(), updatedAt: r.updatedAt.toISOString(),
});

const assertScope = (r: SessionRow, s: ExecutionSessionReadScope): void => {
  if (r.tenantId !== s.tenantId) throw new ExecutionSessionAccessError('tenant_mismatch');
  if (s.workspaceId !== undefined && (!s.workspaceId.trim() || r.workspaceId !== s.workspaceId)) throw new ExecutionSessionAccessError('workspace_mismatch');
  if (s.principalId !== undefined && (!s.principalId.trim() || r.principalId !== s.principalId)) throw new ExecutionSessionAccessError('principal_mismatch');
};

const refuse = (reason: ExecutionSessionTransitionRefusalReason): ExecutionSessionTransitionResult => ({ ok: false, outcome: 'refused', reason });
const stale = (r: SessionRow): ExecutionSessionTransitionResult => ({
  ok: false, outcome: 'stale', currentStatus: r.status as ExecutionSessionStatus,
  currentGenerationId: r.generationId, currentExecutionGeneration: r.executionGeneration,
});

const validate = (i: ExecutionSessionTransitionInput): ExecutionSessionTransitionResult | null => {
  if (i.fromStatus === 'closed') return refuse('terminal_closed');
  if (!isAllowedExecutionSessionTransition(i.fromStatus, i.toStatus)) return refuse('illegal_transition');
  if (i.expectedGenerationId === undefined && i.expectedExecutionGeneration === undefined) return refuse('missing_generation_fence');
  if (
    (i.expectedGenerationId !== undefined && !i.expectedGenerationId.trim())
    || (i.nextGenerationId !== undefined && !i.nextGenerationId.trim())
    || (i.expectedExecutionGeneration !== undefined && !isValidGen(i.expectedExecutionGeneration))
    || (i.nextExecutionGeneration !== undefined && !isValidGen(i.nextExecutionGeneration))
  ) return refuse('invalid_generation');
  if (i.expectedExecutionGeneration !== undefined && i.nextExecutionGeneration !== undefined && i.nextExecutionGeneration < i.expectedExecutionGeneration) {
    return refuse('generation_regression');
  }
  return null;
};

const casWhere = (i: ExecutionSessionTransitionInput, s: ExecutionSessionReadScope): SQL[] => {
  const w: SQL[] = [eq(t.sessionId, i.sessionId), eq(t.tenantId, s.tenantId), eq(t.status, i.fromStatus)];
  if (s.workspaceId !== undefined) w.push(eq(t.workspaceId, s.workspaceId));
  if (s.principalId !== undefined) w.push(eq(t.principalId, s.principalId));
  if (i.expectedGenerationId !== undefined) w.push(eq(t.generationId, i.expectedGenerationId));
  if (i.expectedExecutionGeneration !== undefined) w.push(eq(t.executionGeneration, i.expectedExecutionGeneration));
  return w;
};

/** Executes fenced compare-and-set status transitions and terminal closure for execution sessions (E2b2). */
export class PostgresExecutionSessionTransitions {
  constructor(private readonly defaultScope?: ExecutionSessionReadScope) {}
  forScope(scope: ExecutionSessionReadScope): PostgresExecutionSessionTransitions { return new PostgresExecutionSessionTransitions(scope); }
  async transition(input: ExecutionSessionTransitionInput): Promise<ExecutionSessionTransitionResult> {
    const scope = input.scope ?? this.defaultScope;
    if (!scope?.tenantId?.trim()) throw new ExecutionSessionAccessError('scope_required');
    const refusal = validate(input);
    if (refusal) return refusal;
    return db.transaction(async (tx) => {
      const [row] = await tx.select().from(t).where(eq(t.sessionId, input.sessionId)).for('update');
      if (!row) return { ok: false, outcome: 'not_found' };
      assertScope(row, scope);
      if (row.status === 'closed' && input.toStatus === 'closed') return { ok: false, outcome: 'already_closed', session: toSession(row) };
      if (
        row.status !== input.fromStatus
        || (input.expectedGenerationId !== undefined && row.generationId !== input.expectedGenerationId)
        || (input.expectedExecutionGeneration !== undefined && row.executionGeneration !== input.expectedExecutionGeneration)
      ) return stale(row);
      if (input.nextExecutionGeneration !== undefined && input.nextExecutionGeneration < row.executionGeneration) return refuse('generation_regression');
      const patch: Partial<typeof t.$inferInsert> = {
        status: input.toStatus, updatedAt: new Date(),
        ...(input.nextGenerationId !== undefined && { generationId: input.nextGenerationId }),
        ...(input.nextExecutionGeneration !== undefined && { executionGeneration: input.nextExecutionGeneration }),
        ...(input.podUid !== undefined && { podUid: input.podUid }), ...(input.registrationId !== undefined && { registrationId: input.registrationId }),
        ...(input.ptyIncarnation !== undefined && { ptyIncarnation: input.ptyIncarnation }), ...(input.providerAccountId !== undefined && { providerAccountId: input.providerAccountId }),
        ...(input.providerConversationId !== undefined && { providerConversationId: input.providerConversationId }),
      };
      const [updated] = await tx.update(t).set(patch).where(and(...casWhere(input, scope))).returning();
      return updated ? { ok: true, session: toSession(updated) } : stale(row);
    });
  }
  close(input: Omit<ExecutionSessionTransitionInput, 'toStatus'>): Promise<ExecutionSessionTransitionResult> {
    return this.transition({ ...input, toStatus: 'closed' });
  }
}
