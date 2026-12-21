// Release A re-cut N18: fenced invitation mail delivery. Claims reserve one
// due job at a time; results land only where the claim still holds. A lapsed
// claim counts as one failure at takeover; the fifth failure stops the job
// and declines the invitation. Retries never fall at or past expiry.
// Release A re-cut N19: send-time outcomes. The claim transaction rechecks the
// invitation under locks before sending: a dead invitation cancels its job;
// a demoted inviter or an unbound client declines it. The tick also declines
// every queued platform invitation whose client is no longer bound.

import { randomUUID } from 'node:crypto';

import { INVITE_AUDIT_KIND_DECLINED, INVITE_AUDIT_KIND_FAILED, INVITE_AUDIT_KIND_SENT } from
  './cm-invite-store';
import { inviteDeliveryDisposition } from './cm-invite-rotation';
import { assertPlatformInviterEntitled } from './cm-invite-authority';
import { InviteHttpError } from './cm-invite-validation';
import { resolveOAuthServiceIssuer } from '../../routes/auth/oauth';
import { runCmIdentityRead, runCmIdentityWrite, withSerializationRetry } from './cm-transaction';
import type { InviteQuotaQuery } from './cm-invite-quotas';
import { parseInviteProductBindings } from './cm-invite-bindings';
import { sendInviteMail } from './cm-invite-mail';

export const INVITE_SEND_DEADLINE_MS = 20_000;
export const INVITE_CLAIM_LEASE_MS = 60_000;
export const INVITE_SEND_RETRY_DELAYS_MS = [60_000, 300_000, 1_800_000, 7_200_000];
export const INVITE_DELIVERY_BATCH = 20;

/** The single delivery disposition (Decision 1, r5 N5) decides every failure
 * row: ordinals 1-4 retry at 1, 5, 30 and 120 minutes, the fifth stops for
 * max attempts, and any retry at or after expiry stops as expired. */

export interface InviteJobClaim {
  readonly offerId: string; readonly claimOwner: string; readonly claimVersion: number;
  readonly attempts: number; readonly email: string; readonly locale: 'fr' | 'en';
  readonly expiresAtMs: number; readonly clientId: string; readonly issuerSub: string;
}

/** A claim outcome: a job to send, a job settled at claim time, or no due
 * job left. Settled-at-claim and empty share no signal, so the tick can keep
 * draining after a settled job instead of stopping early. */
export type InviteJobClaimOutcome = InviteJobClaim | { readonly settled: true } | null;

/** Claims one due job: pending, due, lease absent or lapsed. Taking over a
 * lapsed claim costs one attempt; the fifth failure settles at once. */
export const claimDueInviteJob = async (input: { readonly workerId: string; readonly nowMs: number }):
  Promise<InviteJobClaimOutcome> =>
  withSerializationRetry(() => runCmIdentityWrite(async (tx) => {
    const query = ((text: string, values: unknown[]) =>
      tx.hostTransaction.query(text, values)) as InviteQuotaQuery;
    const appendAudit = (event: { at: string; kind: string; actorId: string; subjectId: string; detail: string }) =>
      tx.stores.audit.append(event);
    const now = new Date(input.nowMs).toISOString();
    const leaseUntil = new Date(input.nowMs + INVITE_CLAIM_LEASE_MS).toISOString();
    const claimed = await query(
      `UPDATE public.invite_outbox SET claim_owner = $1, lease_until = $2, claim_version = claim_version + 1,
        attempts = attempts + CASE WHEN claim_owner IS NOT NULL THEN 1 ELSE 0 END
       WHERE offer_id IN (SELECT offer_id FROM public.invite_outbox WHERE state = 'pending'
         AND next_attempt_at <= $3 AND (lease_until IS NULL OR lease_until <= $3)
         ORDER BY next_attempt_at FOR UPDATE SKIP LOCKED LIMIT 1)
       RETURNING offer_id, claim_owner, claim_version, attempts`,
      [input.workerId, leaseUntil, now]);
    const job = claimed.rows[0];
    if (!job) return null;
    const offer = await query(
      `SELECT email, locale, expires_at, client, issuer_iss, issuer_sub, state FROM public.invite_offers
       WHERE id = $1 FOR UPDATE`,
      [String(job.offer_id)]);
    const invitation = offer.rows[0];
    if (!invitation) throw new Error('identity_invitation_missing');
    const settled = await settleUnsentInvitation({ query, appendAudit }, tx, String(job.offer_id), invitation,
      String(job.claim_owner), Number(job.claim_version), input.nowMs);
    if (settled) return { settled: true as const };
    const attempts = Number(job.attempts);
    // A takeover that reaches five failures stops for max attempts, the same
    // fifth-failure row the disposition returns; expiry was already cancelled
    // above with the invitation unchanged.
    if (attempts >= 5) {
      await settleInviteJob({ query, appendAudit }, String(job.offer_id), String(invitation.issuer_sub),
        String(invitation.client), input.workerId, Number(job.claim_version), attempts, input.nowMs);
      return { settled: true as const };
    }
    return { offerId: String(job.offer_id), claimOwner: String(job.claim_owner),
      claimVersion: Number(job.claim_version), attempts, email: String(invitation.email),
      locale: invitation.locale === 'en' ? 'en' : 'fr',
      expiresAtMs: new Date(String(invitation.expires_at)).getTime(),
      clientId: String(invitation.client), issuerSub: String(invitation.issuer_sub) };
  }));

/** Fails a job whose next retry would fall at or after expiry: delivery
 * failed, invitation unchanged (it reads `expired` at the deadline), only
 * the failure audited. Only applies where the claim still holds. */
const failInviteJobPastExpiry = async (stores: { readonly query: InviteQuotaQuery; readonly appendAudit:
  (event: { at: string; kind: string; actorId: string; subjectId: string; detail: string }) => Promise<void> },
  offerId: string, issuerSub: string, clientId: string, workerId: string, claimVersion: number,
  attempts: number, nowMs: number): Promise<void> => {
  const updated = await stores.query(
    `UPDATE public.invite_outbox SET state = 'failed', attempts = $4, claim_owner = NULL, lease_until = NULL
     WHERE offer_id = $1 AND claim_owner = $2 AND claim_version = $3 AND state = 'pending'
     RETURNING offer_id`,
    [offerId, workerId, claimVersion, attempts]);
  if (updated.rows.length === 0) return;
  await stores.appendAudit({ at: new Date(nowMs).toISOString(), kind: INVITE_AUDIT_KIND_FAILED,
    actorId: issuerSub, subjectId: offerId, detail: JSON.stringify({ client: clientId }) });
};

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

type DeliveryStores = { readonly query: InviteQuotaQuery; readonly appendAudit:
  (event: { at: string; kind: string; actorId: string; subjectId: string; detail: string }) => Promise<void> };

/** Rechecks the invitation under the subject lock before any mail leaves. A
 * dead invitation cancels its job; a demoted inviter or an unbound client
 * declines it. Returns true when the job was settled and must not be sent. */
const settleUnsentInvitation = async (stores: DeliveryStores, tx: { readonly lockSubject: (id: string) => Promise<void>;
  readonly stores: { readonly accounts: { findAccount: (id: string) => Promise<{ readonly accountStatus: string;
  readonly globalRole: string } | null> } };
  readonly custody: { readonly profiles: { find: (id: string) => Promise<{ readonly emailVerified: boolean } | null> } } },
  offerId: string, invitation: Record<string, string | number | null>, claimOwner: string, claimVersion: number,
  nowMs: number): Promise<boolean> => {
  const issuerIss = String(invitation.issuer_iss);
  const issuerSub = String(invitation.issuer_sub);
  const clientId = String(invitation.client);
  const cancelJob = async (): Promise<void> => {
    await stores.query(
      `UPDATE public.invite_outbox SET state = 'cancelled', claim_owner = NULL, lease_until = NULL
       WHERE offer_id = $1 AND claim_owner = $2 AND claim_version = $3 AND state = 'pending'
       RETURNING offer_id`,
      [offerId, claimOwner, claimVersion]);
  };
  const declineInvitation = async (): Promise<void> => {
    await stores.query(
      `UPDATE public.invite_outbox SET state = 'cancelled', claim_owner = NULL, lease_until = NULL
       WHERE offer_id = $1 AND claim_owner = $2 AND claim_version = $3 AND state = 'pending'
       RETURNING offer_id`,
      [offerId, claimOwner, claimVersion]);
    await stores.query(`UPDATE public.invite_offers SET state = 'declined' WHERE id = $1 AND state = 'queued'`,
      [offerId]);
    await stores.appendAudit({ at: new Date(nowMs).toISOString(), kind: INVITE_AUDIT_KIND_DECLINED,
      actorId: issuerSub, subjectId: offerId, detail: JSON.stringify({ client: clientId }) });
  };
  if (String(invitation.state) !== 'queued'
    || nowMs > new Date(String(invitation.expires_at)).getTime()) {
    await cancelJob();
    return true;
  }
  const bindings = parseInviteProductBindings(process.env.INVITE_PRODUCT_BINDINGS_JSON);
  if (!bindings.has(clientId)) {
    await declineInvitation();
    return true;
  }
  try {
    await assertPlatformInviterEntitled({
      lockSubject: (id) => tx.lockSubject(id),
      findAccount: (id) => tx.stores.accounts.findAccount(id),
      findProfile: (id) => tx.custody.profiles.find(id),
    }, { iss: issuerIss, sub: issuerSub }, resolveOAuthServiceIssuer());
  } catch (error) {
    if (!(error instanceof InviteHttpError)) throw error;
    await declineInvitation();
    return true;
  }
  return false;
};

/** Declines every queued platform invitation whose client is no longer bound,
 * with its pending mail job. Delivered invitations are declined too: their
 * approval must stop with the binding. Returns the declined count. */
export const declineUnboundClientInvitations = async (input: { readonly nowMs: number }): Promise<number> =>
  withSerializationRetry(() => runCmIdentityWrite(async (tx) => {
    const query = ((text: string, values: unknown[]) =>
      tx.hostTransaction.query(text, values)) as InviteQuotaQuery;
    const appendAudit = (event: { at: string; kind: string; actorId: string; subjectId: string; detail: string }) =>
      tx.stores.audit.append(event);
    const bound = [...parseInviteProductBindings(process.env.INVITE_PRODUCT_BINDINGS_JSON).keys()];
    const rows = (await query(
      `SELECT id, issuer_sub, client FROM public.invite_offers WHERE registry = 'platform' AND state = 'queued'
       AND (${bound.length === 0 ? 'TRUE' : `client NOT IN (${bound.map((_, i) => `$${i + 1}`).join(', ')})`})
       FOR UPDATE`,
      bound)).rows;
    for (const row of rows) {
      const offerId = String(row.id);
      await query(
        `UPDATE public.invite_outbox SET state = 'cancelled', claim_owner = NULL, lease_until = NULL
         WHERE offer_id = $1 AND state = 'pending'`, [offerId]);
      await query(`UPDATE public.invite_offers SET state = 'declined' WHERE id = $1 AND state = 'queued'`,
        [offerId]);
      await appendAudit({ at: new Date(input.nowMs).toISOString(), kind: INVITE_AUDIT_KIND_DECLINED,
        actorId: String(row.issuer_sub), subjectId: offerId, detail: JSON.stringify({ client: String(row.client) }) });
    }
    return rows.length;
  }));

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
    const decision = inviteDeliveryDisposition({ failureOrdinal: failures,
      nowMs: input.nowMs, expiresAtMs: claim.expiresAtMs });
    if (decision.action === 'stop' && decision.reason === 'fifth-failure') {
      await settleInviteJob({ query, appendAudit }, claim.offerId, claim.issuerSub, claim.clientId,
        input.workerId, claim.claimVersion, failures, input.nowMs);
      return;
    }
    if (decision.action === 'stop') {
      await failInviteJobPastExpiry({ query, appendAudit }, claim.offerId, claim.issuerSub, claim.clientId,
        input.workerId, claim.claimVersion, failures, input.nowMs);
      return;
    }
    await query(
      `UPDATE public.invite_outbox SET attempts = $4, next_attempt_at = $5, claim_owner = NULL, lease_until = NULL
       WHERE offer_id = $1 AND claim_owner = $2 AND claim_version = $3 AND state = 'pending'
       RETURNING offer_id`,
      [claim.offerId, input.workerId, claim.claimVersion, failures, new Date(decision.nextAttemptAtMs).toISOString()]);
  }));

const tickWorkerId = randomUUID();

/** Whether the background invitation delivery sweep should autostart.
 * Suppressed in the test compose stack (`NODE_ENV=development`), where the
 * server lacks test-local `INVITE_PRODUCT_BINDINGS_JSON` and would otherwise
 * race invitation tests by declining their queued rows. */
export const isInviteDeliveryAutostartEnabled = (
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean => env.INVITE_DELIVERY_AUTOSTART !== 'false';

/** Deletes invitations 30 days after expiry — receipts and mail jobs cascade —
 * and quota rows two days after their window opened. Returns the deleted counts. */
export const runInviteRetentionSweep = async (input: { readonly nowMs: number }):
  Promise<{ readonly invitations: number; readonly quotas: number }> =>
  withSerializationRetry(() => runCmIdentityWrite(async (tx) => {
    const query = ((text: string, values: unknown[]) =>
      tx.hostTransaction.query(text, values)) as InviteQuotaQuery;
    const offers = await query(
      `DELETE FROM public.invite_offers WHERE expires_at <= $1 RETURNING id`,
      [new Date(input.nowMs - 30 * 86_400_000).toISOString()]);
    const quotas = await query(
      `DELETE FROM public.invite_limits WHERE window_start <= $1 RETURNING scope_key`,
      [new Date(input.nowMs - 2 * 86_400_000).toISOString()]);
    return { invitations: offers.rows.length, quotas: quotas.rows.length };
  }));

/** One sweep tick: retains, declines unbound-client invitations, then claims
 * up to 20 due jobs and sends each after its claim commits, under the send
 * deadline. A missing binding or inviter fails the send through the normal
 * failure path. */
export const runInviteDeliveryTick = async (options?: { readonly deadlineMs?: number; readonly limit?: number }):
  Promise<{ readonly claimed: number; readonly sent: number; readonly declined: number;
    readonly retained: { readonly invitations: number; readonly quotas: number } }> => {
  const deadlineMs = options?.deadlineMs ?? INVITE_SEND_DEADLINE_MS;
  const limit = options?.limit ?? INVITE_DELIVERY_BATCH;
  const retained = await runInviteRetentionSweep({ nowMs: Date.now() });
  const declined = await declineUnboundClientInvitations({ nowMs: Date.now() });
  let claimed = 0;
  let sent = 0;
  for (let i = 0; i < limit; i += 1) {
    const claim = await claimDueInviteJob({ workerId: tickWorkerId, nowMs: Date.now() });
    if (!claim) break;
    // A settled job consumed this iteration without sending: keep draining
    // the tick instead of mistaking it for an empty queue.
    if ('settled' in claim) continue;
    claimed += 1;
    try {
      await sendClaimedInvitation(claim, deadlineMs);
      await recordInviteSendResult({ workerId: tickWorkerId, claim, ok: true, nowMs: Date.now() });
      sent += 1;
    } catch {
      await recordInviteSendResult({ workerId: tickWorkerId, claim, ok: false, nowMs: Date.now() });
    }
  }
  return { claimed, sent, declined, retained };
};

const sendClaimedInvitation = async (claim: InviteJobClaim, deadlineMs: number): Promise<void> => {
  const bindings = parseInviteProductBindings(process.env.INVITE_PRODUCT_BINDINGS_JSON);
  const entry = bindings.get(claim.clientId)?.entryUrl.replace('{id}', claim.offerId);
  if (!entry) throw new Error('identity_invite_binding_missing');
  const account = await runCmIdentityRead((tx) => tx.stores.accounts.findAccount(claim.issuerSub));
  if (!account?.email) throw new Error('identity_inviter_missing');
  await sendInviteMail({ to: claim.email, inviterAddress: account.email, entryUrl: entry,
    expiresAtMs: claim.expiresAtMs, locale: claim.locale, signal: AbortSignal.timeout(deadlineMs) });
};
