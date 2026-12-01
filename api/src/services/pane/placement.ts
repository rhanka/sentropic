import { createHash } from 'node:crypto';

import type { PaneOwner } from './access';

export const PLACEMENT_OPS = ['open', 'close', 'pin', 'unpin'] as const;

export type PlacementOp = (typeof PLACEMENT_OPS)[number];

export const isPlacementOp = (value: unknown): value is PlacementOp =>
  value === 'open' || value === 'close' || value === 'pin' || value === 'unpin';

export interface PlacementReceipt {
  readonly portfolioId: string;
  readonly op: PlacementOp;
  readonly revision: string;
  readonly opId: string;
  readonly fingerprint: string;
  readonly target: string | null;
}

export interface PlacementSubmit {
  readonly portfolioId: string;
  readonly op: PlacementOp;
  readonly expectedRevision: string;
  readonly opId: string;
  readonly target: string | null;
}

export interface PlacementPortfolioState {
  readonly id: string;
  readonly tenantId: string;
  readonly permanent: boolean;
  readonly revision: string;
  readonly open: boolean;
  readonly assignmentRef: string | null;
  readonly agentRef: string | null;
}

export interface PlacementCommit {
  readonly portfolioId: string;
  readonly op: PlacementOp;
  readonly expectedRevision: string;
  readonly opId: string;
  readonly fingerprint: string;
  readonly target: string | null;
}

export type PlacementResult =
  | { readonly status: 'recorded'; readonly receipt: PlacementReceipt }
  | { readonly status: 'duplicate'; readonly receipt: PlacementReceipt }
  | { readonly status: 'not-found' }
  | { readonly status: 'forbidden' }
  | { readonly status: 'conflict'; readonly reason: string; readonly currentRevision: string | null }
  | { readonly status: 'unavailable' };

export interface PlacementWriterPorts {
  readonly bound?: boolean;
  readonly advertisedOps?: readonly PlacementOp[] | null;
  readonly revokedRefs?: ReadonlySet<string> | null;
  findPortfolio(id: string): Promise<PlacementPortfolioState | null>;
  isTenantAuthorized(owner: PaneOwner, tenantId: string): Promise<boolean>;
  isPlacementPermitted(record: PlacementPortfolioState, op: PlacementOp): Promise<boolean>;
  loadReceipt(opId: string): Promise<PlacementReceipt | null>;
  cancelQueuedStarts(portfolioId: string): Promise<void>;
  commitPlacement(input: PlacementCommit): Promise<PlacementReceipt>;
}

/**
 * The commit settled but the acknowledgement was lost (timeout after
 * commit). The receipt is durable under the operation ID, so the route
 * reconciles by re-reading it instead of re-applying the command.
 */
export class UncertainPlacementError extends Error {
  readonly opId: string;

  constructor(opId: string) {
    super(`pane_placement_uncertain:${opId}`);
    this.name = 'UncertainPlacementError';
    this.opId = opId;
  }
}

/** Payload fingerprint binding an operation ID to one exact command. */
export const fingerprintPlacement = (op: PlacementOp, expectedRevision: string, target: string | null): string =>
  createHash('sha256').update(`${op}\n${expectedRevision}\n${target ?? ''}`).digest('hex');

/**
 * Delegate one explicit placement command to its bound writer. Rechecks the
 * tenant, the advertised operation, the permanent-Close and pin-target
 * guards, the current revision and the placement right at the writer, then
 * applies the command under the operation ID. Closing cancels queued
 * starts while live sessions keep running. Identical retries replay the
 * recorded receipt; a reused operation ID with a changed payload or a
 * stale expected revision conflicts.
 */
export const submitPlacement = async (
  owner: PaneOwner,
  submit: PlacementSubmit,
  ports: PlacementWriterPorts,
): Promise<PlacementResult> => {
  if (ports.bound === false) return { status: 'unavailable' };
  if (ports.advertisedOps && !ports.advertisedOps.includes(submit.op)) return { status: 'unavailable' };
  const seen = await ports.loadReceipt(submit.opId);
  if (seen) {
    if (seen.portfolioId !== submit.portfolioId
      || seen.op !== submit.op
      || seen.fingerprint !== fingerprintPlacement(submit.op, submit.expectedRevision, submit.target)) {
      return { status: 'conflict', reason: 'changed-payload', currentRevision: seen.revision };
    }
    return { status: 'duplicate', receipt: seen };
  }
  const record = await ports.findPortfolio(submit.portfolioId);
  if (!record) return { status: 'not-found' };
  if (!(await ports.isTenantAuthorized(owner, record.tenantId))) return { status: 'not-found' };
  if (submit.op === 'close' && record.permanent) {
    return { status: 'conflict', reason: 'permanent-close', currentRevision: record.revision };
  }
  if (submit.op === 'pin' && (submit.target === null || submit.target.length === 0)) {
    return { status: 'conflict', reason: 'invalid-target', currentRevision: record.revision };
  }
  if (record.revision !== submit.expectedRevision) {
    return { status: 'conflict', reason: 'stale-revision', currentRevision: record.revision };
  }
  const revoked = ports.revokedRefs;
  if ((record.assignmentRef && revoked?.has(record.assignmentRef)) === true
    || (record.agentRef && revoked?.has(record.agentRef) === true)) return { status: 'forbidden' };
  if (!(await ports.isPlacementPermitted(record, submit.op))) return { status: 'forbidden' };
  const fingerprint = fingerprintPlacement(submit.op, submit.expectedRevision, submit.target);
  let receipt: PlacementReceipt;
  try {
    receipt = await ports.commitPlacement({
      portfolioId: submit.portfolioId,
      op: submit.op,
      expectedRevision: submit.expectedRevision,
      opId: submit.opId,
      fingerprint,
      target: submit.target,
    });
  } catch (error) {
    if (error instanceof UncertainPlacementError) {
      const reconciled = await ports.loadReceipt(submit.opId);
      if (reconciled) return { status: 'duplicate', receipt: reconciled };
      return { status: 'unavailable' };
    }
    throw error;
  }
  if (submit.op === 'close') await ports.cancelQueuedStarts(submit.portfolioId);
  return { status: 'recorded', receipt };
};
