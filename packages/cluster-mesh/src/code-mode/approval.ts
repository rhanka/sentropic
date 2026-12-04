import { createHash } from 'node:crypto';

export type ApprovalAuthority = Readonly<{
  actorId: string; tenantId: string; workspaceId: string; clientId: string;
}>;
export type ApprovalBinding = ApprovalAuthority & Readonly<{ codeSha256: string; writePlanHash: string }>;
export type ApprovedWriteTarget = Readonly<{ command: string; target: string }>;
export type ApprovedWriteSet = ApprovalBinding & Readonly<{
  writes: readonly ApprovedWriteTarget[]; requiresWideAudienceAck: boolean;
}>;

export type CodeModeRefusalCode =
  | 'approval_invalid' | 'approval_expired' | 'approval_declined' | 'approval_replayed' | 'audit_unavailable'
  | 'direct_call_required' | 'direct_content_confirmation_required' | 'dynamic_tool_dispatch_forbidden'
  | 'target_unresolved' | 'unqualified_write_tool' | 'write_policy_read_only';
export type CodeModeRefusal = Readonly<{ allowed: false; code: CodeModeRefusalCode }>;
export type CodeModeDecision = Readonly<{ allowed: true }> | CodeModeRefusal;

export interface WriteApprovalPort {
  request(plan: ApprovedWriteSet): Promise<{ status: 'write_approval_required'; approvalRef: string } | CodeModeRefusal>;
  /** Atomically match the binding and consume a human-approved, unexpired decision. */
  consume(approvalRef: string, binding: ApprovalBinding): Promise<CodeModeDecision>;
}

export type OperationConfirmationBinding = ApprovalAuthority & ApprovedWriteTarget & Readonly<{ contentDigest: string }>;
export interface OperationConfirmationPort {
  request(binding: OperationConfirmationBinding): Promise<{ status: 'confirmation_required'; confirmationRef: string } | CodeModeRefusal>;
  /** Atomically consume the confirmation for the same operation, content and authority. */
  consume(confirmationRef: string, binding: OperationConfirmationBinding): Promise<CodeModeDecision>;
}

const sha256 = (value: Uint8Array | string) => createHash('sha256').update(value).digest('hex');
const compare = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);
const bindingFields = ['actorId', 'tenantId', 'workspaceId', 'clientId', 'codeSha256', 'writePlanHash'] as const;

export function createApprovedWriteSet({ actorId, tenantId, workspaceId, clientId }: ApprovalAuthority,
  source: Uint8Array, writes: readonly ApprovedWriteTarget[], requiresWideAudienceAck = false): ApprovedWriteSet {
  const approvedWriteSet = Object.freeze(writes.map(({ command, target }) => Object.freeze({ command, target }))
    .sort((left, right) => compare(left.command, right.command) || compare(left.target, right.target)));
  const codeSha256 = sha256(source);
  // These closed objects construct their keys in canonical JSON order.
  const writePlanHash = sha256(JSON.stringify({ approvedWriteSet, codeSha256, requiresWideAudienceAck, workspaceId }));
  return Object.freeze({ actorId, tenantId, workspaceId, clientId, codeSha256, writePlanHash,
    writes: approvedWriteSet, requiresWideAudienceAck });
}

export const approvalMatches = (expected: ApprovalBinding, actual: ApprovalBinding): boolean =>
  bindingFields.every(field => expected[field] === actual[field]);

export const refuseCodeMode = (code: CodeModeRefusalCode): CodeModeRefusal => ({ allowed: false, code });

/** A trusted analyzer leaves any indeterminate command, target or effect absent. */
export type AnalyzedCodeModeOperation = Readonly<{
  command?: string; target?: string;
  effect?: 'read' | 'content-write' | 'external-send' | 'rights-or-sharing' | 'destructive';
  exposesOutsideWorkspace?: boolean;
}>;

export function evaluateReadOnlyPilot(operations: readonly AnalyzedCodeModeOperation[]): CodeModeDecision {
  for (const { command, target, effect, exposesOutsideWorkspace } of operations) {
    if (!command?.trim()) return refuseCodeMode('dynamic_tool_dispatch_forbidden');
    if (!target?.trim()) return refuseCodeMode('target_unresolved');
    if (effect === 'external-send' || effect === 'rights-or-sharing' || effect === 'destructive') {
      return refuseCodeMode('direct_call_required');
    }
    if (exposesOutsideWorkspace) return refuseCodeMode('direct_content_confirmation_required');
    if (effect === 'content-write') return refuseCodeMode('write_policy_read_only');
    if (effect !== 'read') return refuseCodeMode('unqualified_write_tool');
  }
  return { allowed: true };
}
