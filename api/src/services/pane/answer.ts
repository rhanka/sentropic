import { createHash } from 'node:crypto';

import type { PaneOwner } from './access';
import type { DecisionRecord } from './activity';

export interface AnswerReceipt {
  readonly authority: string;
  readonly decisionRef: string;
  readonly option: string;
  readonly revision: string;
  readonly opId: string;
  readonly fingerprint: string;
}

export interface AnswerSubmit {
  readonly nodeId: string;
  readonly authority: string;
  readonly decisionRef: string;
  readonly option: string;
  readonly expectedRevision: string;
  readonly opId: string;
}

export type AnswerResult =
  | { readonly status: 'recorded'; readonly receipt: AnswerReceipt }
  | { readonly status: 'duplicate'; readonly receipt: AnswerReceipt }
  | { readonly status: 'not-found' }
  | { readonly status: 'forbidden' }
  | { readonly status: 'conflict'; readonly reason: string; readonly currentRevision: string | null }
  | { readonly status: 'unavailable' };

export interface AnswerWriterPorts {
  readonly bound?: boolean;
  readonly revokedRefs?: ReadonlySet<string> | null;
  findDecision(input: { nodeId: string; authority: string; ref: string }): Promise<DecisionRecord | null>;
  isTenantAuthorized(owner: PaneOwner, tenantId: string): Promise<boolean>;
  isMemberAuthorized(owner: PaneOwner, tenantId: string, workspaceId: string): Promise<boolean>;
  isAnswerPermitted(owner: PaneOwner, record: DecisionRecord): Promise<boolean>;
  loadReceipt(input: {
    owner: PaneOwner;
    nodeId: string;
    authority: string;
    decisionRef: string;
    opId: string;
  }): Promise<AnswerReceipt | null>;
  loadSettlement(input: { nodeId: string; authority: string; decisionRef: string }): Promise<AnswerReceipt | null>;
  /**
   * Atomically settle one decision. The binder MUST compare-and-set on the
   * `(authority, decisionRef)` identity: when a settlement already exists for
   * a different operation ID, the commit fails with
   * `AnswerAlreadySettledError` instead of overwriting, so two concurrent
   * distinct operation IDs settle exactly one writer receipt.
   */
  commitAnswer(input: { owner: PaneOwner; nodeId: string; receipt: AnswerReceipt }): Promise<AnswerReceipt>;
}

/**
 * The commit settled but the acknowledgement was lost (timeout after
 * commit). The receipt is durable under the operation ID, so the route
 * reconciles by re-reading it instead of re-applying the choice.
 */
export class UncertainAnswerError extends Error {
  readonly opId: string;

  constructor(opId: string) {
    super(`pane_answer_uncertain:${opId}`);
    this.name = 'UncertainAnswerError';
    this.opId = opId;
  }
}

/** A settlement raced a concurrent commit for the same decision identity. */
export class AnswerAlreadySettledError extends Error {
  readonly currentRevision: string;

  constructor(currentRevision: string) {
    super(`pane_answer_already_settled:${currentRevision}`);
    this.name = 'AnswerAlreadySettledError';
    this.currentRevision = currentRevision;
  }
}

/** Payload fingerprint binding an operation ID to one exact choice. */
export const fingerprintAnswer = (option: string, expectedRevision: string): string =>
  createHash('sha256').update(`${option}\n${expectedRevision}`).digest('hex');

/**
 * Answer one exact decision at its original writer. The addressed node and
 * the record authority join the writer identity: no bare-ref lookup crosses
 * nodes or authorities. Auth runs first at the #1100 member bar; a null
 * workspace on a portfolio-level row falls back to the tenant grant. Unknown
 * revocation fails closed. Retries replay after rechecking rights.
 */
export const submitAnswer = async (
  owner: PaneOwner,
  submit: AnswerSubmit,
  ports: AnswerWriterPorts,
): Promise<AnswerResult> => {
  if (ports.bound === false) return { status: 'unavailable' };
  if (ports.revokedRefs == null) return { status: 'forbidden' };
  const record = await ports.findDecision({
    nodeId: submit.nodeId,
    authority: submit.authority,
    ref: submit.decisionRef,
  });
  if (!record || record.authority !== submit.authority) return { status: 'not-found' };
  if (!(await ports.isTenantAuthorized(owner, record.tenantId))) return { status: 'not-found' };
  if (record.workspaceId != null) {
    if (!(await ports.isMemberAuthorized(owner, record.tenantId, record.workspaceId))) {
      return { status: 'not-found' };
    }
  }
  const revokedLive = ports.revokedRefs;
  if ((record.assignmentRef && revokedLive.has(record.assignmentRef))
    || (record.agentRef && revokedLive.has(record.agentRef))) return { status: 'forbidden' };
  if (!(await ports.isAnswerPermitted(owner, record))) return { status: 'forbidden' };
  const seen = await ports.loadReceipt({
    owner,
    nodeId: submit.nodeId,
    authority: submit.authority,
    decisionRef: submit.decisionRef,
    opId: submit.opId,
  });
  if (seen) {
    if (seen.decisionRef !== submit.decisionRef
      || seen.authority !== submit.authority
      || seen.fingerprint !== fingerprintAnswer(submit.option, submit.expectedRevision)) {
      return { status: 'conflict', reason: 'changed-payload', currentRevision: seen.revision };
    }
    if (ports.revokedRefs == null) return { status: 'forbidden' };
    const live = ports.revokedRefs;
    if ((record.assignmentRef && live.has(record.assignmentRef))
      || (record.agentRef && live.has(record.agentRef))) return { status: 'forbidden' };
    if (!(await ports.isAnswerPermitted(owner, record))) return { status: 'forbidden' };
    return { status: 'duplicate', receipt: seen };
  }
  const settled = await ports.loadSettlement({
    nodeId: submit.nodeId,
    authority: submit.authority,
    decisionRef: submit.decisionRef,
  });
  if (settled) return { status: 'conflict', reason: 'already-answered', currentRevision: settled.revision };
  if (record.answerForm !== 'choice') {
    return { status: 'conflict', reason: 'unsupported-form', currentRevision: record.revision };
  }
  if (!record.options.includes(submit.option)) {
    return { status: 'conflict', reason: 'unknown-option', currentRevision: record.revision };
  }
  if (record.revision !== submit.expectedRevision) {
    return { status: 'conflict', reason: 'stale-revision', currentRevision: record.revision };
  }
  const provisional: AnswerReceipt = {
    authority: submit.authority,
    decisionRef: submit.decisionRef,
    option: submit.option,
    revision: record.revision,
    opId: submit.opId,
    fingerprint: fingerprintAnswer(submit.option, submit.expectedRevision),
  };
  try {
    const receipt = await ports.commitAnswer({ owner, nodeId: submit.nodeId, receipt: provisional });
    return { status: 'recorded', receipt };
  } catch (error) {
    if (error instanceof AnswerAlreadySettledError) {
      return { status: 'conflict', reason: 'already-answered', currentRevision: error.currentRevision };
    }
    if (error instanceof UncertainAnswerError) {
      const reconciled = await ports.loadReceipt({
        owner,
        nodeId: submit.nodeId,
        authority: submit.authority,
        decisionRef: submit.decisionRef,
        opId: submit.opId,
      });
      if (!reconciled) return { status: 'unavailable' };
      if (ports.revokedRefs == null) return { status: 'forbidden' };
      const live = ports.revokedRefs;
      if ((record.assignmentRef && live.has(record.assignmentRef))
        || (record.agentRef && live.has(record.agentRef))) return { status: 'forbidden' };
      if (!(await ports.isAnswerPermitted(owner, record))) return { status: 'forbidden' };
      return { status: 'duplicate', receipt: reconciled };
    }
    throw error;
  }
};
