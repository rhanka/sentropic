import type { SessionWorkspaceBinding } from '@sentropic/cluster-mesh';

import { logger } from '../../logger';

export const SESSION_TURN_ADOPTION_JOB = 'session_turn_adoption';

export type SessionTurnRelease = (current: SessionWorkspaceBinding, detached: SessionWorkspaceBinding) => Promise<boolean>;

export const hasCommittedIdentity = (binding: SessionWorkspaceBinding | null | undefined): binding is SessionWorkspaceBinding =>
  typeof binding?.bindingId === 'string' && binding.bindingId.trim().length > 0
  && Number.isSafeInteger(binding.version) && binding.version > 0;

export const hasSameBindingIdentity = (binding: SessionWorkspaceBinding, expected: SessionWorkspaceBinding): boolean =>
  binding.bindingId === expected.bindingId && binding.version === expected.version;

export const isOwnAttached = (
  binding: SessionWorkspaceBinding | null,
  authority: Pick<SessionWorkspaceBinding, 'sessionId' | 'workspaceId' | 'tenantId' | 'principalId'>,
): binding is SessionWorkspaceBinding => binding?.status === 'attached' && binding.sessionId === authority.sessionId
  && binding.workspaceId === authority.workspaceId && binding.tenantId === authority.tenantId
  && binding.principalId === authority.principalId;

const trustedErrorCodes = new Set(['40001', '40P01', '57014', '57P01', '08006', 'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT']);
const trustedErrorNames = new Set(['Error', 'AbortError', 'TimeoutError']);

export const compensationErrorCode = (error: unknown): string => {
  const code = (error as { code?: unknown } | null)?.code;
  if (code !== undefined) return typeof code === 'string' && trustedErrorCodes.has(code) ? code : 'unknown';
  return error instanceof Error && trustedErrorNames.has(error.name) ? error.name : 'unknown';
};

export const compensateSessionTurnAdoption = async (
  binding: SessionWorkspaceBinding,
  release: SessionTurnRelease,
  now: () => number = Date.now,
): Promise<void> => {
  if (!hasCommittedIdentity(binding) || binding.status !== 'attached') return;
  const timestamp = new Date(now()).toISOString();
  const event = 'session_turn_attach_compensation_failed';
  const warn = (errorCode: string) => logger.warn({ errorCode, event,
    sessionId: binding.sessionId, workspaceId: binding.workspaceId }, event);
  try {
    if (!await release(binding, { ...binding, detachedAt: timestamp,
      status: 'detached', updatedAt: timestamp, version: binding.version + 1 })) warn('cas_conflict');
  } catch (error) {
    warn(compensationErrorCode(error));
  }
};
