import { createHash } from 'node:crypto';
import type { VerifiedInvocationContext } from '@sentropic/contracts';
import type { ClusterMeshGeneration } from '../runtime/generation.js';
import type { SessionWorkspaceBinding } from './workspace-binding.js';

export const sessionTurnPaths = {
  submit: '/session/turn/v1/submit',
  stream: '/session/turn/v1/stream',
  cancel: '/session/turn/v1/cancel',
} as const;

export interface SessionTurnAddress {
  readonly sessionId: string;
  readonly workspaceId: string;
  readonly generationId: string;
  readonly turnId: string;
}

export type SessionTurnSubmit = SessionTurnAddress & { readonly task: string; readonly payloadDigest: string };
export type SessionTurnResume = SessionTurnAddress & { readonly afterSequence: number };
export type SessionTurnReceipt = { readonly turnId: string; readonly streamRef: string };
export type SessionTurnTerminal = 'final' | 'cancelled' | 'exhausted' | 'failed';
/** v1.1: additive refusal codes on an exhausted terminal; a client that does not know a code treats it as a terminal refusal. */
export const sessionTurnRefusalCodes = ['session_turn_quota_exhausted', 'session_turn_budget_exhausted'] as const;
export type SessionTurnRefusalCode = (typeof sessionTurnRefusalCodes)[number];

export interface SessionTurnMeter {
  readonly elapsedMs: number;
  readonly contextTokens: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly estimatedSpendMicros: number;
  readonly remainingBudgetMicros: number;
}

export type SessionTurnEvent = {
  readonly turnId: string;
  readonly sequence: number;
  readonly meter: SessionTurnMeter;
} & ({ readonly type: 'output'; readonly data: unknown } |
     { readonly type: 'terminal'; readonly reason: SessionTurnTerminal; readonly code?: SessionTurnRefusalCode });

/** The host resolves all authority from trusted sources for each operation. */
export interface SessionTurnAuthority {
  readonly tenantId: string;
  readonly context: Pick<VerifiedInvocationContext, 'generationId'> & {
    readonly principal: Pick<VerifiedInvocationContext['principal'], 'principalId'>;
    readonly workspace: Pick<VerifiedInvocationContext['workspace'], 'workspaceId'>;
  };
  readonly binding: Pick<SessionWorkspaceBinding, 'sessionId' | 'workspaceId' | 'tenantId' | 'principalId' | 'status'>;
  readonly generation: Pick<ClusterMeshGeneration, 'generationId' | 'status'>;
  readonly lease: {
    readonly sessionRef: { readonly sessionId: string };
    readonly generationId: string;
    readonly expiresAt: number;
  };
}

export const sessionTurnPayloadDigest = (task: string): string =>
  createHash('sha256').update(task, 'utf8').digest('hex');

export function verifySessionTurnAuthority(
  turn: SessionTurnAddress, authority: SessionTurnAuthority, now: number = Date.now(),
): boolean {
  const { tenantId, context, binding, generation, lease } = authority;
  return binding.status === 'attached' && binding.sessionId === turn.sessionId
    && binding.workspaceId === turn.workspaceId && context.workspace.workspaceId === turn.workspaceId
    && binding.tenantId === tenantId && binding.principalId === context.principal.principalId
    && generation.status === 'active' && generation.generationId === turn.generationId
    && context.generationId === turn.generationId && lease.generationId === turn.generationId
    && lease.sessionRef.sessionId === turn.sessionId && Number.isFinite(lease.expiresAt) && lease.expiresAt > now;
}
