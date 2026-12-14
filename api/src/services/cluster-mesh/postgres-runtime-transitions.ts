import { and, eq, lte, type SQL } from 'drizzle-orm';
import type { ExecutionSessionStatus, StoredExecutionSessionV1 } from '@sentropic/cluster-mesh';
import { db } from '../../db/client';
import { clusterMeshExecutionSessions as t } from '../../db/control-schema';
import { ExecutionSessionAccessError, type ExecutionSessionReadScope } from './postgres-runtime-store';

/** Normative lifecycle transitions derived from DESIGN §3.1/§4.5/§5.3 and E3b–E3d/E9b. */
export const ALLOWED_EXECUTION_SESSION_TRANSITIONS: Readonly<Record<ExecutionSessionStatus, readonly ExecutionSessionStatus[]>> = {
  pending: ['active', 'closed'], active: ['quiescing', 'closed'],
  quiescing: ['checkpointed', 'active', 'closed'],
  checkpointed: ['transferring', 'suspended', 'active', 'closed'],
  transferring: ['active', 'checkpointed'], suspended: ['active', 'closed'], closed: [],
};

export const isAllowedExecutionSessionTransition = (fromStatus: ExecutionSessionStatus, toStatus: ExecutionSessionStatus): boolean =>
  ALLOWED_EXECUTION_SESSION_TRANSITIONS[fromStatus].includes(toStatus);

export type ExecutionSessionTransitionRefusalReason =
  | 'illegal_transition' | 'terminal_closed' | 'missing_generation_fence'
  | 'invalid_generation' | 'generation_regression';

export interface ExecutionSessionTransitionInput {
  readonly sessionId: string; readonly scope: ExecutionSessionReadScope;
  readonly fromStatus: ExecutionSessionStatus; readonly toStatus: ExecutionSessionStatus;
  readonly expectedGenerationId?: string; readonly expectedExecutionGeneration?: number;
  readonly nextGenerationId?: string; readonly nextExecutionGeneration?: number;
  readonly podUid?: string | null; readonly registrationId?: string | null;
  readonly ptyIncarnation?: string | null; readonly providerAccountId?: string | null;
  readonly providerConversationId?: string | null;
}

export interface ScopedExecutionSessionTransitions {
  transition(input: Omit<ExecutionSessionTransitionInput, 'scope'>): Promise<ExecutionSessionTransitionResult>;
  close(input: Omit<ExecutionSessionTransitionInput, 'scope' | 'toStatus'>): Promise<ExecutionSessionTransitionResult>;
}

export type ExecutionSessionTransitionResult =
  | { readonly ok: true; readonly session: StoredExecutionSessionV1 }
  | { readonly ok: false; readonly outcome: 'stale'; readonly currentStatus: ExecutionSessionStatus; readonly currentGenerationId: string; readonly currentExecutionGeneration: number }
  | { readonly ok: false; readonly outcome: 'already_closed'; readonly session: StoredExecutionSessionV1 }
  | { readonly ok: false; readonly outcome: 'not_found' }
  | { readonly ok: false; readonly outcome: 'refused'; readonly reason: ExecutionSessionTransitionRefusalReason };

type SessionRow = typeof t.$inferSelect;
const MAX_EXEC_GEN = 2_147_483_647;
const isValidGen = (n: number): boolean => Number.isSafeInteger(n) && n >= 1 && n <= MAX_EXEC_GEN;
const hasText = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
const requireScope = (scope?: ExecutionSessionReadScope): ExecutionSessionReadScope => {
  if (!scope || !hasText(scope.tenantId) || !hasText(scope.workspaceId) || !hasText(scope.principalId)) {
    throw new ExecutionSessionAccessError('scope_required');
  }
  return scope;
};

const toSession = (r: SessionRow): StoredExecutionSessionV1 => ({
  schemaVersion: 1, sessionId: r.sessionId, tenantId: r.tenantId, repositoryId: r.repositoryId,
  workspaceId: r.workspaceId, laneId: r.laneId, principalId: r.principalId,
  agentInstanceId: r.agentInstanceId, generationId: r.generationId, executionGeneration: r.executionGeneration,
  podUid: r.podUid ?? undefined, registrationId: r.registrationId ?? undefined,
  ptyIncarnation: r.ptyIncarnation ?? undefined, providerAccountId: r.providerAccountId ?? undefined,
  providerConversationId: r.providerConversationId ?? undefined,
  status: r.status as ExecutionSessionStatus, createdAt: r.createdAt.toISOString(), updatedAt: r.updatedAt.toISOString(),
});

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
    (i.expectedGenerationId !== undefined && !hasText(i.expectedGenerationId))
    || (i.nextGenerationId !== undefined && !hasText(i.nextGenerationId))
    || (i.expectedExecutionGeneration !== undefined && !isValidGen(i.expectedExecutionGeneration))
    || (i.nextExecutionGeneration !== undefined && !isValidGen(i.nextExecutionGeneration))
  ) return refuse('invalid_generation');
  if (i.expectedExecutionGeneration !== undefined && i.nextExecutionGeneration !== undefined && i.nextExecutionGeneration < i.expectedExecutionGeneration) return refuse('generation_regression');
  return null;
};

const scopeWhere = (id: string, s: ExecutionSessionReadScope): SQL[] => [
  eq(t.sessionId, id), eq(t.tenantId, s.tenantId), eq(t.workspaceId, s.workspaceId), eq(t.principalId, s.principalId),
];
const casMatches = (r: SessionRow, i: ExecutionSessionTransitionInput): boolean =>
  r.status === i.fromStatus
  && (i.expectedGenerationId === undefined || r.generationId === i.expectedGenerationId)
  && (i.expectedExecutionGeneration === undefined || r.executionGeneration === i.expectedExecutionGeneration);

const casWhere = (i: ExecutionSessionTransitionInput, s: ExecutionSessionReadScope): SQL[] => {
  const w: SQL[] = [...scopeWhere(i.sessionId, s), eq(t.status, i.fromStatus)];
  if (i.expectedGenerationId !== undefined) w.push(eq(t.generationId, i.expectedGenerationId));
  if (i.expectedExecutionGeneration !== undefined) w.push(eq(t.executionGeneration, i.expectedExecutionGeneration));
  if (i.nextExecutionGeneration !== undefined) w.push(lte(t.executionGeneration, i.nextExecutionGeneration));
  return w;
};

/** Executes fenced compare-and-set status transitions and terminal closure for execution sessions (E2b2). */
export class PostgresExecutionSessionTransitions {
  forScope(scope: ExecutionSessionReadScope): ScopedExecutionSessionTransitions {
    return { transition: (i) => this.transition({ ...i, scope }), close: (i) => this.close({ ...i, scope }) };
  }
  async transition(input: ExecutionSessionTransitionInput): Promise<ExecutionSessionTransitionResult> {
    const scope = requireScope(input.scope);
    const refusal = validate(input);
    if (refusal) return refusal;
    const patch: Partial<typeof t.$inferInsert> = {
      status: input.toStatus, updatedAt: new Date(),
      ...(input.nextGenerationId !== undefined && { generationId: input.nextGenerationId }),
      ...(input.nextExecutionGeneration !== undefined && { executionGeneration: input.nextExecutionGeneration }),
      ...(input.podUid !== undefined && { podUid: input.podUid }), ...(input.registrationId !== undefined && { registrationId: input.registrationId }),
      ...(input.ptyIncarnation !== undefined && { ptyIncarnation: input.ptyIncarnation }), ...(input.providerAccountId !== undefined && { providerAccountId: input.providerAccountId }),
      ...(input.providerConversationId !== undefined && { providerConversationId: input.providerConversationId }),
    };
    const [updated] = await db.update(t).set(patch).where(and(...casWhere(input, scope))).returning();
    if (updated) return { ok: true, session: toSession(updated) };
    const [row] = await db.select().from(t).where(and(...scopeWhere(input.sessionId, scope))).limit(1);
    if (!row) return { ok: false, outcome: 'not_found' };
    if (row.status === 'closed' && input.toStatus === 'closed') return { ok: false, outcome: 'already_closed', session: toSession(row) };
    if (casMatches(row, input) && input.nextExecutionGeneration !== undefined && input.nextExecutionGeneration < row.executionGeneration) return refuse('generation_regression');
    return stale(row);
  }
  close(input: Omit<ExecutionSessionTransitionInput, 'toStatus'>): Promise<ExecutionSessionTransitionResult> {
    return this.transition({ ...input, toStatus: 'closed' });
  }
}
