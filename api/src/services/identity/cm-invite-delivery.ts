// Release A re-cut N18: fenced invitation mail delivery. Claims reserve one
// due job at a time; results land only where the claim still holds. A lapsed
// claim counts as one failure at takeover; the fifth failure stops the job
// and declines the invitation. Retries never fall at or past expiry.

import { INVITE_AUDIT_KIND_DECLINED, INVITE_AUDIT_KIND_FAILED, INVITE_AUDIT_KIND_SENT } from
  './cm-invite-store';
import { runCmIdentityWrite, withSerializationRetry } from './cm-transaction';
import type { InviteQuotaQuery } from './cm-invite-quotas';

export const INVITE_SEND_DEADLINE_MS = 20_000;
export const INVITE_CLAIM_LEASE_MS = 60_000;
export const INVITE_SEND_RETRY_DELAYS_MS = [60_000, 300_000, 1_800_000, 7_200_000];

/** Failure schedule: retries 1-4 wait 1, 5, 30 and 120 minutes; the fifth
 * failure stops, as does any retry at or past expiry. */
export type InviteRetryDecision = { readonly retryAtMs: number } | { readonly stop: 'failed' };
export const computeInviteRetry = (nowMs: number, expiresAtMs: number,
  failures: number): InviteRetryDecision => {
  if (failures >= 5) return { stop: 'failed' };
  const next = nowMs + INVITE_SEND_RETRY_DELAYS_MS[failures - 1];
  if (next >= expiresAtMs) return { stop: 'failed' };
  return { retryAtMs: next };
};

export interface InviteJobClaim {
  readonly offerId: string; readonly claimOwner: string; readonly claimVersion: number;
  readonly attempts: number; readonly email: string; readonly locale: 'fr' | 'en';
  readonly expiresAtMs: number; readonly clientId: string; readonly issuerSub: string;
}

/** Claims one due job: pending, due, lease absent or lapsed. Taking over a
 * lapsed claim costs one attempt; the fifth failure settles at once. */
export const claimDueInviteJob = async (input: { readonly workerId: string; readonly nowMs: number }):
  Promise<InviteJobClaim | null> =>
  withSerializationRetry(() => runCmIdentityWrite(async (tx) => {
    const query = ((text: string, values: unknown[]) =>
      tx.hostTransaction.query(text, values)) as InviteQuotaQuery;
    const appendAudit = (event: { at: string; kind: string; actorId: string; subjectId: string; detail: string }) =>
      tx.stores.audit.append(event);
    const now = new Date(input.nowMs).toISOString();
    const leaseUntil = new Date(input.nowMs + INVITE_CLAIM_LEASE_MS).toISOString();
    const claimed = await query(
      `UPDATE public.invite_outbox SET claim_owner = $2, lease_until = $3, claim_version = claim_version + 1,
        attempts = attempts + CASE WHEN claim_owner IS NOT NULL THEN 1 ELSE 0 END
       WHERE offer_id IN (SELECT offer_id FROM public.invite_outbox WHERE state = 'pending'
         AND next_attempt_at <= $4 AND (lease_until IS NULL OR lease_until <= $4)
         ORDER BY next_attempt_at FOR UPDATE SKIP LOCKED LIMIT 1)
       RETURNING offer_id, claim_owner, claim_version, attempts`,
      [now, input.workerId, leaseUntil, now]);
    const job = claimed.rows[0];
    if (!job) return null;
    const offer = await query(
      `SELECT email, locale, expires_at, client, issuer_sub FROM public.invite_offers WHERE id = $1`,
      [String(job.offer_id)]);
    const invitation = offer.rows[0];
    if (!invitation) throw new Error('identity_invitation_missing');
    const attempts = Number(job.attempts);
    if (attempts >= 5) {
      await settleInviteJob({ query, appendAudit }, String(job.offer_id), String(invitation.issuer_sub),
        String(invitation.client), input.workerId, Number(job.claim_version), attempts, input.nowMs);
      return null;
    }
    return { offerId: String(job.offer_id), claimOwner: String(job.claim_owner),
      claimVersion: Number(job.claim_version), attempts, email: String(invitation.email),
      locale: invitation.locale === 'en' ? 'en' : 'fr',
      expiresAtMs: new Date(String(invitation.expires_at)).getTime(),
      clientId: String(invitation.client), issuerSub: String(invitation.issuer_sub) };
  }));

/** Stops an exhausted job: delivery failed, invitation declined, both audited.
 * Only applies where the claim still holds and the job is still pending. */
const settleInviteJob = async (stores: { readonly query: InviteQuotaQuery; readonly appendAudit:
  (event: { at: string; kind: string; actorId: string; subjectId: string; detail: string }) => Promise<void> },
  offerId: string, issuerSub: string, clientId: string, workerId: string, claimVersion: number,
  attempts: number, nowMs: number): Promise<void> => {
  const now = new Date(nowMs).toISOString();
  const updated = await stores.query(
    `UPDATE public.invite_outbox SET state = 'failed', attempts = $4, claim_owner = NULL, lease_until = NULL
     WHERE offer_id = $1 AND claim_owner = $2 AND claim_version = $3 AND state = 'pending'
     RETURNING offer_id`,
    [offerId, workerId, claimVersion, attempts]);
  if (updated.rows.length === 0) return;
  await stores.query(`UPDATE public.invite_offers SET state = 'declined' WHERE id = $1 AND state = 'queued'`,
    [offerId]);
  const detail = JSON.stringify({ client: clientId });
  await stores.appendAudit({ at: now, kind: INVITE_AUDIT_KIND_FAILED, actorId: issuerSub,
    subjectId: offerId, detail });
  await stores.appendAudit({ at: now, kind: INVITE_AUDIT_KIND_DECLINED, actorId: issuerSub,
    subjectId: offerId, detail });
};

/** Records a send result where the claim still holds and the job is pending.
 * A taken-over or settled job keeps whatever its owner wrote. */
export const recordInviteSendResult = async (input: { readonly workerId: string; readonly claim: Pick<
  InviteJobClaim, 'offerId' | 'claimVersion' | 'attempts' | 'expiresAtMs' | 'issuerSub' | 'clientId'>;
  readonly ok: boolean; readonly nowMs: number }): Promise<void> =>
  withSerializationRetry(() => runCmIdentityWrite(async (tx) => {
    const query = ((text: string, values: unknown[]) =>
      tx.hostTransaction.query(text, values)) as InviteQuotaQuery;
    const appendAudit = (event: { at: string; kind: string; actorId: string; subjectId: string; detail: string }) =>
      tx.stores.audit.append(event);
    const { claim } = input;
    if (input.ok) {
      const updated = await query(
        `UPDATE public.invite_outbox SET state = 'sent', claim_owner = NULL, lease_until = NULL
         WHERE offer_id = $1 AND claim_owner = $2 AND claim_version = $3 AND state = 'pending'
         RETURNING offer_id`,
        [claim.offerId, input.workerId, claim.claimVersion]);
      if (updated.rows.length === 0) return;
      await appendAudit({ at: new Date(input.nowMs).toISOString(), kind: INVITE_AUDIT_KIND_SENT,
        actorId: claim.issuerSub, subjectId: claim.offerId, detail: JSON.stringify({ client: claim.clientId }) });
      return;
    }
    const failures = claim.attempts + 1;
    const decision = computeInviteRetry(input.nowMs, claim.expiresAtMs, failures);
    if ('stop' in decision) {
      await settleInviteJob({ query, appendAudit }, claim.offerId, claim.issuerSub, claim.clientId,
        input.workerId, claim.claimVersion, failures, input.nowMs);
      return;
    }
    await query(
      `UPDATE public.invite_outbox SET attempts = $4, next_attempt_at = $5, claim_owner = NULL, lease_until = NULL
       WHERE offer_id = $1 AND claim_owner = $2 AND claim_version = $3 AND state = 'pending'
       RETURNING offer_id`,
      [claim.offerId, input.workerId, claim.claimVersion, failures, new Date(decision.retryAtMs).toISOString()]);
  }));
