import { parseExecutionTransitionRevision, type ExecutionSessionStatus, type StoredExecutionSessionV1 } from '@sentropic/cluster-mesh';

/** Normative lifecycle transitions derived from DESIGN §3.1/§4.5/§5.3 and E3b–E3d/E9b (retained matrix). */
export const ALLOWED_EXECUTION_SESSION_TRANSITIONS: Readonly<Record<ExecutionSessionStatus, readonly ExecutionSessionStatus[]>> = {
  pending: ['active', 'closed'], active: ['quiescing', 'closed'],
  quiescing: ['checkpointed', 'active', 'closed'], checkpointed: ['transferring', 'suspended', 'active', 'closed'],
  transferring: ['active', 'checkpointed'], suspended: ['active', 'closed'], closed: [],
};
const EXECUTION_SESSION_STATUSES: readonly ExecutionSessionStatus[] = ['pending', 'active', 'quiescing', 'checkpointed', 'transferring', 'suspended', 'closed'];

/** Explicit membership guard: inherited property names (e.g. `toString`) are never statuses. */
export const isExecutionSessionStatus = (value: unknown): value is ExecutionSessionStatus =>
  (EXECUTION_SESSION_STATUSES as readonly unknown[]).includes(value);

/** True only for a declared edge between two known statuses; `closed` has no outgoing edge. */
export const isAllowedExecutionSessionTransition = (fromStatus: unknown, toStatus: unknown): boolean =>
  isExecutionSessionStatus(fromStatus) && isExecutionSessionStatus(toStatus)
  && ALLOWED_EXECUTION_SESSION_TRANSITIONS[fromStatus].includes(toStatus);

export type ExecutionSessionTransitionRefusalReason =
  | 'illegal_transition' | 'terminal_closed' | 'missing_generation_fence' | 'invalid_generation'
  | 'generation_regression' | 'missing_revision_fence' | 'invalid_revision' | 'revision_exhausted';

/** Transition request fences: both generation fields and the transition revision are statically required. */
export interface ExecutionSessionTransitionInput {
  readonly fromStatus: ExecutionSessionStatus; readonly toStatus: ExecutionSessionStatus;
  readonly expectedGenerationId: string; readonly expectedExecutionGeneration: number;
  readonly expectedTransitionRevision: string;
  readonly nextGenerationId?: string; readonly nextExecutionGeneration?: number;
}

/** Closed result union for execution session transitions and closure. */
export type ExecutionSessionTransitionResult =
  | { readonly ok: true; readonly session: StoredExecutionSessionV1 }
  | { readonly ok: false; readonly outcome: 'stale'; readonly currentStatus: ExecutionSessionStatus; readonly currentGenerationId: string; readonly currentExecutionGeneration: number; readonly currentTransitionRevision: string }
  | { readonly ok: false; readonly outcome: 'already_closed'; readonly session: StoredExecutionSessionV1 }
  | { readonly ok: false; readonly outcome: 'not_found' }
  | { readonly ok: false; readonly outcome: 'refused'; readonly reason: ExecutionSessionTransitionRefusalReason };

const MAX_EXECUTION_GENERATION = 2_147_483_647;
const isBlank = (v: unknown): boolean => typeof v !== 'string' || v.trim().length === 0;
const isValidGeneration = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 1 && v <= MAX_EXECUTION_GENERATION;
const refuse = (reason: ExecutionSessionTransitionRefusalReason): Extract<ExecutionSessionTransitionResult, { outcome: 'refused' }> => ({ ok: false, outcome: 'refused', reason }) as const;

/** Runtime-validates a transition request before any database access; null means the request is admissible. */
export function validateExecutionSessionTransition(
  input: ExecutionSessionTransitionInput,
): ExecutionSessionTransitionResult | null {
  if (!input || typeof input !== 'object') return refuse('illegal_transition');
  if (!isExecutionSessionStatus(input.fromStatus)) return refuse('illegal_transition');
  if (input.fromStatus === 'closed') return refuse('terminal_closed');
  if (!isExecutionSessionStatus(input.toStatus) || !ALLOWED_EXECUTION_SESSION_TRANSITIONS[input.fromStatus].includes(input.toStatus)) return refuse('illegal_transition');
  if (input.expectedGenerationId === undefined || input.expectedExecutionGeneration === undefined) return refuse('missing_generation_fence');
  if (isBlank(input.expectedGenerationId) || (input.nextGenerationId !== undefined && isBlank(input.nextGenerationId))
    || !isValidGeneration(input.expectedExecutionGeneration)
    || (input.nextExecutionGeneration !== undefined && !isValidGeneration(input.nextExecutionGeneration))) return refuse('invalid_generation');
  if (input.nextExecutionGeneration !== undefined && input.nextExecutionGeneration < input.expectedExecutionGeneration) return refuse('generation_regression');
  if (input.expectedTransitionRevision === undefined) return refuse('missing_revision_fence');
  if (parseExecutionTransitionRevision(input.expectedTransitionRevision) === null) return refuse('invalid_revision');
  return null;
}
