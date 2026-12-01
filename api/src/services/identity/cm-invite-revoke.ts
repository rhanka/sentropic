// Release A re-cut N17: service revoke with fenced mail job. Only the client
// that issued the invitation revokes it; unknown and foreign IDs answer 404
// (malformed IDs are rejected at the route). A granted invitation answers 409
// and is left untouched. An ended invitation answers 204 with no second audit
// event, since no transition happens. Revoking a queued invitation — even one
// that already reads expired — flips it to revoked and cancels its pending
// mail job in the same transaction; jobs already sent, failed or cancelled
// are left alone. Revokes are capped at 100 per client per hour.

import { reserveInviteQuota, type InviteQuotaQuery } from './cm-invite-quotas';
import { INVITE_AUDIT_KIND_REVOKED } from './cm-invite-store';
import { InviteHttpError } from './cm-invite-validation';

export const INVITE_REVOKE_HOUR_CAP = 100;

export interface PlatformRevokeStores {
  readonly query: InviteQuotaQuery;
  readonly appendAudit: (event: { at: string; kind: string; actorId: string; subjectId: string; detail: string }) => Promise<void>;
}

export interface PlatformRevokeInput {
  readonly invitationId: string;
  readonly clientId: string;
  readonly nowMs: number;
}

/** Revokes the invitation; `revoked` tells whether a transition happened. */
export const revokePlatformInvitation = async (stores: PlatformRevokeStores,
  input: PlatformRevokeInput): Promise<{ readonly revoked: boolean }> => {
  const hourStart = Math.floor(input.nowMs / 3_600_000) * 3_600_000;
  await reserveInviteQuota(stores.query, `client-revoke:${input.clientId}:${hourStart}`,
    hourStart, hourStart + 3_600_000, INVITE_REVOKE_HOUR_CAP, input.nowMs);
  const found = await stores.query(
    `SELECT state, issuer_sub FROM public.invite_offers WHERE id = $1 AND client = $2`,
    [input.invitationId, input.clientId]);
  const row = found.rows[0];
  if (!row) throw new InviteHttpError(404, 'not_found');
  if (String(row.state) === 'granted') throw new InviteHttpError(409, 'grant_committed');
  if (String(row.state) === 'revoked' || String(row.state) === 'declined') return { revoked: false };
  const now = new Date(input.nowMs).toISOString();
  await stores.query(`UPDATE public.invite_offers SET state = 'revoked' WHERE id = $1`, [input.invitationId]);
  await stores.query(`UPDATE public.invite_outbox SET state = 'cancelled'
    WHERE offer_id = $1 AND state = 'pending'`, [input.invitationId]);
  await stores.appendAudit({ at: now, kind: INVITE_AUDIT_KIND_REVOKED, actorId: String(row.issuer_sub),
    subjectId: input.invitationId, detail: JSON.stringify({ client: input.clientId }) });
  return { revoked: true };
};
