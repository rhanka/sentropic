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
  readonly nodeId: string;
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
  /** Valid pin targets: the portfolio's known assignment refs. */
  readonly assignmentRefs: readonly string[];
  /** Member workspaces granting visibility; empty means tenant grant only. */
  readonly memberWorkspaces: readonly { readonly tenantId: string; readonly workspaceId: string }[];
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
  findPortfolio(input: { nodeId: string; id: string }): Promise<PlacementPortfolioState | null>;
  isTenantAuthorized(owner: PaneOwner, tenantId: string): Promise<boolean>;
  isMemberAuthorized(owner: PaneOwner, tenantId: string, workspaceId: string): Promise<boolean>;
  isPlacementPermitted(owner: PaneOwner, record: PlacementPortfolioState, op: PlacementOp): Promise<boolean>;
  loadReceipt(input: {
    owner: PaneOwner;
    nodeId: string;
    portfolioId: string;
    opId: string;
  }): Promise<PlacementReceipt | null>;
  cancelQueuedStarts(portfolioId: string): Promise<void>;
  /**
   * Durably apply one placement command and return the resulting receipt.
   * The binder MUST enforce expectedRevision atomically: a commit against a
   * stale revision fails without applying, so concurrent writers settle one
   * placement effect per portfolio.
   * Queued-start cancellation for Close is owned by the caller
   * (submitPlacement), which runs it on the recorded and the reconciled
   * duplicate paths; a cancel failure surfaces as unavailable so a retry
   * with the same operation ID re-runs the cancellation.
   */
  commitPlacement(input: PlacementCommit & { owner: PaneOwner; nodeId: string }): Promise<PlacementReceipt>;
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
 * Delegate one explicit placement command to its bound writer. Auth runs
 * first at the #1100 member bar over the portfolio's member workspaces (or
 * the tenant grant when it has none); unknown revocation fails closed.
 * Pin targets must name a portfolio assignment; unpin, open and close carry
 * no target. Close cancels queued starts while live sessions survive; the
 * cancellation re-runs on the reconcile path and a cancel failure reports
 * unavailable so the same operation retries the cancellation.
 */
export const submitPlacement = async (
  owner: PaneOwner,
  submit: PlacementSubmit,
  ports: PlacementWriterPorts,
): Promise<PlacementResult> => {
  if (ports.bound === false) return { status: 'unavailable' };
  if (ports.advertisedOps && !ports.advertisedOps.includes(submit.op)) return { status: 'unavailable' };
  if (ports.revokedRefs == null) return { status: 'forbidden' };
  const record = await ports.findPortfolio({ nodeId: submit.nodeId, id: submit.portfolioId });
  if (!record) return { status: 'not-found' };
  if (!(await ports.isTenantAuthorized(owner, record.tenantId))) return { status: 'not-found' };
  if (record.memberWorkspaces.length > 0) {
    let member = false;
    for (const workspace of record.memberWorkspaces) {
      if (workspace.tenantId !== record.tenantId) continue;
      if (await ports.isMemberAuthorized(owner, workspace.tenantId, workspace.workspaceId)) {
        member = true;
        break;
      }
    }
    if (!member) return { status: 'not-found' };
  }
  const revokedLive = ports.revokedRefs;
  if ((record.assignmentRef && revokedLive.has(record.assignmentRef))
    || (record.agentRef && revokedLive.has(record.agentRef))) return { status: 'forbidden' };
  if (!(await ports.isPlacementPermitted(owner, record, submit.op))) return { status: 'forbidden' };
  const seen = await ports.loadReceipt({
    owner,
    nodeId: submit.nodeId,
    portfolioId: submit.portfolioId,
    opId: submit.opId,
  });
  if (seen) {
    if (seen.portfolioId !== submit.portfolioId
      || seen.op !== submit.op
      || seen.fingerprint !== fingerprintPlacement(submit.op, submit.expectedRevision, submit.target)) {
      return { status: 'conflict', reason: 'changed-payload', currentRevision: seen.revision };
    }
    if (ports.revokedRefs == null) return { status: 'forbidden' };
    const live = ports.revokedRefs;
    if ((record.assignmentRef && live.has(record.assignmentRef))
      || (record.agentRef && live.has(record.agentRef))) return { status: 'forbidden' };
    if (!(await ports.isPlacementPermitted(owner, record, submit.op))) return { status: 'forbidden' };
    if (submit.op === 'close') {
      try {
        await ports.cancelQueuedStarts(submit.portfolioId);
      } catch {
        return { status: 'unavailable' };
      }
    }
    return { status: 'duplicate', receipt: seen };
  }
  if (submit.op === 'close' && record.permanent) {
    return { status: 'conflict', reason: 'permanent-close', currentRevision: record.revision };
  }
  if (submit.op === 'pin') {
    if (submit.target === null || submit.target.length === 0 || !record.assignmentRefs.includes(submit.target)) {
      return { status: 'conflict', reason: 'invalid-target', currentRevision: record.revision };
    }
  } else if (submit.target !== null) {
    return { status: 'conflict', reason: 'invalid-target', currentRevision: record.revision };
  }
  if (record.revision !== submit.expectedRevision) {
    return { status: 'conflict', reason: 'stale-revision', currentRevision: record.revision };
  }
  const fingerprint = fingerprintPlacement(submit.op, submit.expectedRevision, submit.target);
  let receipt: PlacementReceipt;
  try {
    receipt = await ports.commitPlacement({
      owner,
      nodeId: submit.nodeId,
      portfolioId: submit.portfolioId,
      op: submit.op,
      expectedRevision: submit.expectedRevision,
      opId: submit.opId,
      fingerprint,
      target: submit.target,
    });
  } catch (error) {
    if (error instanceof UncertainPlacementError) {
      const reconciled = await ports.loadReceipt({
        owner,
        nodeId: submit.nodeId,
        portfolioId: submit.portfolioId,
        opId: submit.opId,
      });
      if (!reconciled) return { status: 'unavailable' };
      if (ports.revokedRefs == null) return { status: 'forbidden' };
      const live = ports.revokedRefs;
      if ((record.assignmentRef && live.has(record.assignmentRef))
        || (record.agentRef && live.has(record.agentRef))) return { status: 'forbidden' };
      if (!(await ports.isPlacementPermitted(owner, record, submit.op))) return { status: 'forbidden' };
      if (submit.op === 'close') {
        try {
          await ports.cancelQueuedStarts(submit.portfolioId);
        } catch {
          return { status: 'unavailable' };
        }
      }
      return { status: 'duplicate', receipt: reconciled };
    }
    throw error;
  }
  if (submit.op === 'close') {
    try {
      await ports.cancelQueuedStarts(submit.portfolioId);
    } catch {
      return { status: 'unavailable' };
    }
  }
  return { status: 'recorded', receipt };
};
