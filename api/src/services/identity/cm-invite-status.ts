// Release A re-cut N16: service status with computed expiry. Only the client
// that issued the invitation reads it; anything else is a 404. `expired` is
// computed on read: a queued invitation past its deadline reports expired
// without a state write. Reads are capped at 300 per client per minute.

import { reserveInviteQuota, type InviteQuotaQuery } from './cm-invite-quotas';
import { InviteHttpError } from './cm-invite-validation';

export const INVITE_READ_MINUTE_CAP = 300;

export type PlatformInvitationStatus = 'queued' | 'granted' | 'revoked' | 'expired' | 'declined';
export type PlatformDeliveryState = 'queued' | 'sent' | 'failed' | 'cancelled';

/** A stored queued invitation reads as `expired` once its deadline passes. */
export const managementStatusOf = (state: string, expiresAtMs: number,
  nowMs: number): PlatformInvitationStatus => {
  if (state === 'queued') return nowMs > expiresAtMs ? 'expired' : 'queued';
  if (state === 'granted' || state === 'revoked' || state === 'declined') return state;
  throw new InviteHttpError(503, 'unavailable');
};

/** The mail job state reads as delivery: a pending job means queued mail. */
export const deliveryOfOutboxState = (state: string | null): PlatformDeliveryState => {
  if (state === 'sent' || state === 'failed' || state === 'cancelled') return state;
  return 'queued';
};

export interface PlatformStatusStores {
  readonly query: InviteQuotaQuery;
}

export interface PlatformStatusInput {
  readonly invitationId: string;
  readonly clientId: string;
  readonly nowMs: number;
}

export interface PlatformInvitationRead {
  readonly invitationId: string;
  readonly status: PlatformInvitationStatus;
  readonly delivery: PlatformDeliveryState;
  readonly expiresAt: string;
}

/** Reserves the per-minute read quota, then reads the invitation for exactly
 * the issuing client. Unknown, malformed (rejected earlier) and foreign IDs
 * all answer `404 not_found`. */
export const readPlatformInvitation = async (stores: PlatformStatusStores,
  input: PlatformStatusInput): Promise<PlatformInvitationRead> => {
  const minuteStart = Math.floor(input.nowMs / 60_000) * 60_000;
  await reserveInviteQuota(stores.query, `client-read:${input.clientId}:${minuteStart}`,
    minuteStart, minuteStart + 60_000, INVITE_READ_MINUTE_CAP, input.nowMs);
  const found = await stores.query(
    `SELECT o.state, o.expires_at, b.state AS outbox_state
     FROM public.invite_offers o LEFT JOIN public.invite_outbox b ON b.offer_id = o.id
     WHERE o.id = $1 AND o.client = $2`, [input.invitationId, input.clientId]);
  const row = found.rows[0];
  if (!row) throw new InviteHttpError(404, 'not_found');
  return { invitationId: input.invitationId,
    status: managementStatusOf(String(row.state), new Date(String(row.expires_at)).getTime(), input.nowMs),
    delivery: deliveryOfOutboxState(row.outbox_state == null ? null : String(row.outbox_state)),
    expiresAt: new Date(String(row.expires_at)).toISOString() };
};
