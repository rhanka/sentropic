import { createHash } from 'node:crypto';

import type { PaneOwner } from './access';
import type { DecisionRecord } from './activity';

export interface AnswerReceipt {
  readonly decisionRef: string;
  readonly option: string;
  readonly revision: string;
  readonly opId: string;
  readonly fingerprint: string;
}

export interface AnswerSubmit {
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
  findDecision(ref: string): Promise<DecisionRecord | null>;
  isTenantAuthorized(owner: PaneOwner, tenantId: string): Promise<boolean>;
  isAnswerPermitted(record: DecisionRecord): Promise<boolean>;
  loadReceipt(opId: string): Promise<AnswerReceipt | null>;
  loadSettlement(decisionRef: string): Promise<AnswerReceipt | null>;
  commitAnswer(receipt: AnswerReceipt): Promise<void>;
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

/** Payload fingerprint binding an operation ID to one exact choice. */
export const fingerprintAnswer = (option: string, expectedRevision: string): string =>
  createHash('sha256').update(`${option}\n${expectedRevision}`).digest('hex');

/**
 * Answer one exact decision at its original writer. Rechecks the tenant,
 * the current choices and the answer right at the writer, then atomically
 * applies the choice under the operation ID. Identical retries replay the
 * recorded receipt; a reused operation ID with a changed payload, a stale
 * expected revision, or a second settlement all conflict.
 */
export const submitAnswer = async (
  owner: PaneOwner,
  submit: AnswerSubmit,
  ports: AnswerWriterPorts,
): Promise<AnswerResult> => {
  if (ports.bound === false) return { status: 'unavailable' };
  const seen = await ports.loadReceipt(submit.opId);
  if (seen) {
    if (seen.decisionRef !== submit.decisionRef
      || seen.fingerprint !== fingerprintAnswer(submit.option, submit.expectedRevision)) {
      return { status: 'conflict', reason: 'changed-payload', currentRevision: seen.revision };
    }
    return { status: 'duplicate', receipt: seen };
  }
  const settled = await ports.loadSettlement(submit.decisionRef);
  if (settled) return { status: 'conflict', reason: 'already-answered', currentRevision: settled.revision };
  const record = await ports.findDecision(submit.decisionRef);
  if (!record) return { status: 'not-found' };
  if (!(await ports.isTenantAuthorized(owner, record.tenantId))) return { status: 'not-found' };
  if (record.answerForm !== 'choice' || !record.options.includes(submit.option)) {
    return { status: 'conflict', reason: 'unknown-option', currentRevision: record.revision };
  }
  if (record.revision !== submit.expectedRevision) {
    return { status: 'conflict', reason: 'stale-revision', currentRevision: record.revision };
  }
  const revoked = ports.revokedRefs;
  if ((record.assignmentRef && revoked?.has(record.assignmentRef)) === true
    || (record.agentRef && revoked?.has(record.agentRef) === true)) return { status: 'forbidden' };
  if (!(await ports.isAnswerPermitted(record))) return { status: 'forbidden' };
  const receipt: AnswerReceipt = {
    decisionRef: submit.decisionRef,
    option: submit.option,
    revision: record.revision,
    opId: submit.opId,
    fingerprint: fingerprintAnswer(submit.option, submit.expectedRevision),
  };
  try {
    await ports.commitAnswer(receipt);
  } catch (error) {
    if (error instanceof UncertainAnswerError) {
      const reconciled = await ports.loadReceipt(submit.opId);
      if (reconciled) return { status: 'duplicate', receipt: reconciled };
      return { status: 'unavailable' };
    }
    throw error;
  }
  return { status: 'recorded', receipt };
};
