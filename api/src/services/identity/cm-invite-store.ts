// Release A re-cut N14: idempotent platform issue with supersession. Receipt,
// supersession, invitation and mail job commit in one transaction. One key
// returns one invitation: the same key and body replays the original 202, a
// changed body conflicts, a fresh key revokes the inviter's queued invitation
// for that address and mails anew.

import { randomUUID } from 'node:crypto';

import type { IdentityAccountProfileV1 } from '@sentropic/cluster-mesh';
import { INVITE_WINDOW_MS } from './cm-invite-rotation';
import { fingerprintInviteBody } from './cm-invite-idempotency';
import { reservePlatformQuotas } from './cm-invite-quotas';
import { InviteHttpError } from './cm-invite-validation';

/** Identity audit vocabulary for the invitation route (r5 Low 1). Every
 * transition carries the inviter as actor and the invitation as subject; the
 * detail carries the product client, never a mailbox, body or URL. */
export const INVITE_AUDIT_KIND_ISSUED = 'invitation.issued';
export const INVITE_AUDIT_KIND_SENT = 'invitation.sent';
export const INVITE_AUDIT_KIND_FAILED = 'invitation.failed';
export const INVITE_AUDIT_KIND_GRANTED = 'invitation.granted';
export const INVITE_AUDIT_KIND_REVOKED = 'invitation.revoked';
export const INVITE_AUDIT_KIND_DECLINED = 'invitation.declined';

/** Null receipt reserves; equal hash replays; different hash conflicts. */
export const decideReceiptOutcome = (
  existingBodyHash: string | null,
  bodyHash: string,
): 'reserve' | 'replay' | 'conflict' => {
  if (existingBodyHash === null) return 'reserve';
  return existingBodyHash === bodyHash ? 'replay' : 'conflict';
};

export interface PlatformIssueStores {
  readonly query: (text: string, values: unknown[]) => Promise<{ rows: Array<Record<string, string>> }>;
  readonly appendAudit: (event: { at: string; kind: string; actorId: string; subjectId: string; detail: string }) => Promise<void>;
  readonly lockSubject: (subjectId: string) => Promise<void>;
  readonly findAccountByEmail: (email: string) => Promise<{ readonly userId: string; readonly accountStatus: string;
    readonly globalRole: string } | null>;
  readonly setAccountStatus: (userId: string, status: 'active', at: string) => Promise<unknown>;
  readonly setGlobalRole: (userId: string, role: 'guest', at: string) => Promise<unknown>;
  readonly findProfile: (userId: string) => Promise<IdentityAccountProfileV1 | null>;
  readonly putProfile: (record: IdentityAccountProfileV1) => Promise<void>;
  readonly advanceRevision: (userId: string, at: string) => Promise<void>;
}

export interface PlatformIssueInput {
  readonly issuerIss: string;
  readonly issuerSub: string;
  readonly clientId: string;
  readonly email: string;
  readonly locale: 'fr' | 'en';
  readonly idemKey: string;
  readonly nowMs: number;
}

export interface IssuedInvitation {
  readonly invitationId: string;
  readonly status: 'queued';
  readonly expiresAt: string;
}

const detailFor = (clientId: string, extra: Record<string, string> = {}): string =>
  JSON.stringify({ client: clientId, ...extra });

async function readInvitation(stores: PlatformIssueStores, invitationId: string): Promise<IssuedInvitation | null> {
  const found = await stores.query(
    'SELECT expires_at FROM public.invite_offers WHERE id = $1', [invitationId]);
  if (!found.rows[0]) return null;
  return { invitationId, status: 'queued', expiresAt: new Date(found.rows[0].expires_at).toISOString() };
}

export async function issuePlatformInvitation(stores: PlatformIssueStores,
  input: PlatformIssueInput): Promise<IssuedInvitation> {
  const bodyHash = fingerprintInviteBody({ email: input.email, registry: 'platform',
    client: input.clientId, locale: input.locale });
  const receipt = await stores.query(
    `SELECT offer_id, body_hash FROM public.invite_receipts
     WHERE issuer_iss = $1 AND issuer_sub = $2 AND idem_key = $3`,
    [input.issuerIss, input.issuerSub, input.idemKey]);
  const outcome = decideReceiptOutcome(receipt.rows[0]?.body_hash ?? null, bodyHash);
  if (outcome === 'conflict') throw new InviteHttpError(409, 'idempotency_conflict');
  if (outcome === 'replay') {
    const replayed = await readInvitation(stores, receipt.rows[0].offer_id);
    if (!replayed) throw new InviteHttpError(409, 'idempotency_conflict');
    return replayed;
  }
  const invitationId = randomUUID();
  const now = new Date(input.nowMs).toISOString();
  const expiresAt = new Date(input.nowMs + INVITE_WINDOW_MS).toISOString();
  // Quotas are reserved before anything is written: a refusal changes nothing,
  // and a replay above already returned at no quota cost.
  await reservePlatformQuotas(stores.query, { issuerSub: input.issuerSub,
    clientId: input.clientId, email: input.email, nowMs: input.nowMs });
  // Supersession revokes the previous queued row first: the open-offer unique
  // index admits exactly one queued invitation per inviter and address.
  const superseded = await stores.query(
    `UPDATE public.invite_offers SET state = 'revoked'
     WHERE registry = 'platform' AND issuer_sub = $1 AND email = $2 AND state = 'queued'
     RETURNING id`,
    [input.issuerSub, input.email]);
  for (const row of superseded.rows) {
    await stores.query(`UPDATE public.invite_outbox SET state = 'cancelled' WHERE offer_id = $1 AND state = 'pending'`,
      [row.id]);
    await stores.appendAudit({ at: now, kind: INVITE_AUDIT_KIND_REVOKED, actorId: input.issuerSub,
      subjectId: row.id, detail: detailFor(input.clientId, { supersededBy: invitationId }) });
  }
  // The invitation row lands before its receipt: the receipt's cascading
  // foreign key requires it in the same transaction.
  await stores.query(
    `INSERT INTO public.invite_offers (id, registry, email, issuer_iss, issuer_sub, client, locale,
      tenant_id, workspace_id, role, state, consumed_by, enqueued_at, expires_at)
     VALUES ($1, 'platform', $2, $3, $4, $5, $6, NULL, NULL, NULL, 'queued', NULL, $7, $8)`,
    [invitationId, input.email, input.issuerIss, input.issuerSub, input.clientId, input.locale, now, expiresAt]);
  let inserted = false;
  try {
    await stores.query(
      `INSERT INTO public.invite_receipts (offer_id, issuer_iss, issuer_sub, idem_key, body_hash)
       VALUES ($1, $2, $3, $4, $5)`,
      [invitationId, input.issuerIss, input.issuerSub, input.idemKey, bodyHash]);
    inserted = true;
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && (error as { code: string }).code === '23505')) throw error;
    // A concurrent call won the key: our invitation is still unreferenced, so
    // drop it before replaying the winner or answering the conflict.
    await stores.query(`DELETE FROM public.invite_offers WHERE id = $1`, [invitationId]);
  }
  if (!inserted) {
    const raced = await stores.query(
      `SELECT offer_id, body_hash FROM public.invite_receipts
       WHERE issuer_iss = $1 AND issuer_sub = $2 AND idem_key = $3`,
      [input.issuerIss, input.issuerSub, input.idemKey]);
    if (decideReceiptOutcome(raced.rows[0]?.body_hash ?? null, bodyHash) !== 'replay') {
      throw new InviteHttpError(409, 'idempotency_conflict');
    }
    const replayed = await readInvitation(stores, raced.rows[0].offer_id);
    if (!replayed) throw new InviteHttpError(409, 'idempotency_conflict');
    return replayed;
  }
  await stores.query(
    `INSERT INTO public.invite_outbox (offer_id, state, attempts, next_attempt_at)
     VALUES ($1, 'pending', 0, $2)`,
    [invitationId, now]);
  await stores.appendAudit({ at: now, kind: INVITE_AUDIT_KIND_ISSUED, actorId: input.issuerSub,
    subjectId: invitationId, detail: detailFor(input.clientId) });
  await approveInviteeAtIssue(stores, { invitationId, issuerSub: input.issuerSub,
    clientId: input.clientId, email: input.email, nowMs: input.nowMs });
  return { invitationId, status: 'queued', expiresAt };
}

/** Release A re-cut N24: approval at issue with guest demotion. In every row
 * with an account, the invitation records it in `consumed_by` and keeps
 * reading `queued`. A pending verified address is approved as guest on the
 * spot: status, role, approver and subject revision advance together, with
 * one account.approved audit naming inviter, invitation and client. Anything
 * else — no account, unverified, disabled, already active — keeps its status
 * and role, and the 202 answer is identical either way. The invitee is locked
 * under its subject lock next to the inviter's. */
export const approveInviteeAtIssue = async (stores: PlatformIssueStores, input: {
  readonly invitationId: string; readonly issuerSub: string; readonly clientId: string;
  readonly email: string; readonly nowMs: number }): Promise<void> => {
  const account = await stores.findAccountByEmail(input.email);
  if (!account) return;
  await stores.lockSubject(account.userId);
  await stores.query(`UPDATE public.invite_offers SET consumed_by = $2 WHERE id = $1 AND state = 'queued'`,
    [input.invitationId, account.userId]);
  if (account.accountStatus !== 'pending_admin_approval') return;
  const profile = await stores.findProfile(account.userId);
  if (!profile || profile.emailVerified !== true) return;
  const now = new Date(input.nowMs).toISOString();
  await stores.setAccountStatus(account.userId, 'active', now);
  await stores.setGlobalRole(account.userId, 'guest', now);
  await stores.putProfile({ ...profile, approvalDueAt: null, approvedAt: now, approvedByUserId: input.issuerSub });
  await stores.advanceRevision(account.userId, now);
  await stores.appendAudit({ at: now, kind: 'account.approved', actorId: input.issuerSub,
    subjectId: account.userId, detail: JSON.stringify({ invitation: input.invitationId, client: input.clientId }) });
};
