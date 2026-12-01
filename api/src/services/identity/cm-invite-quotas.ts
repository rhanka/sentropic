// Release A re-cut N15: the four platform quotas of Decision 2. Keys name an
// inviter or a client literally and an address only as its SHA-256, so no
// quota row ever holds a mailbox. Buckets are clock hours and UTC days; the
// reservation is one locked read-modify-write per scope, in inviter, pair,
// recipient then client order, all inside the issue transaction.

import { createHash } from 'node:crypto';

import { InviteHttpError } from './cm-invite-validation';

export const INVITE_INVITER_HOUR_CAP = 10;
export const INVITE_PAIR_DAY_CAP = 3;
export const INVITE_RECIPIENT_DAY_CAP = 5;
export const INVITE_CLIENT_HOUR_CAP = 100;

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

export const inviteHourBucketStart = (nowMs: number): number =>
  Math.floor(nowMs / HOUR_MS) * HOUR_MS;

export const inviteDayBucketStart = (nowMs: number): number => {
  const date = new Date(nowMs);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
};

/** SHA-256 of the normalized address; the only address form a key may hold. */
export const hashInviteAddress = (email: string): string =>
  createHash('sha256').update(email).digest('hex');

export const inviterHourKey = (issuerSub: string, nowMs: number): string =>
  `inviter-hour:${issuerSub}:${inviteHourBucketStart(nowMs)}`;

export const pairDayKey = (issuerSub: string, addressHash: string, nowMs: number): string =>
  `pair-day:${issuerSub}:${addressHash}:${inviteDayBucketStart(nowMs)}`;

export const recipientDayKey = (addressHash: string, nowMs: number): string =>
  `recipient-day:${addressHash}:${inviteDayBucketStart(nowMs)}`;

export const clientHourKey = (clientId: string, nowMs: number): string =>
  `client-hour:${clientId}:${inviteHourBucketStart(nowMs)}`;

export type InviteQuotaQuery = (text: string, values: unknown[]) => Promise<{
  readonly rows: Array<Record<string, string | number | null>>;
}>;

/** One locked reservation; throws 429 with `Retry-After` when the cap is spent.
 * Parallel first touches race on the insert: the losers re-read the winner's
 * row instead of surfacing the unique violation. */
export const reserveInviteQuota = async (query: InviteQuotaQuery, scopeKey: string,
  bucketStartMs: number, bucketEndMs: number, cap: number, nowMs: number): Promise<void> => {
  const bucketStart = new Date(bucketStartMs).toISOString();
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const found = await query(
      'SELECT window_start, count FROM public.invite_limits WHERE scope_key = $1 FOR UPDATE', [scopeKey]);
    const row = found.rows[0];
    if (!row) {
      try {
        await query('INSERT INTO public.invite_limits (scope_key, window_start, count) VALUES ($1, $2, 1)',
          [scopeKey, bucketStart]);
        return;
      } catch (error) {
        if (error instanceof Error && 'code' in error
          && (error as { code: string }).code === '23505') continue;
        throw error;
      }
    }
    if (new Date(String(row.window_start)).getTime() < bucketStartMs) {
      await query('UPDATE public.invite_limits SET window_start = $2, count = 1 WHERE scope_key = $1',
        [scopeKey, bucketStart]);
      return;
    }
    if (Number(row.count) >= cap) {
      throw new InviteHttpError(429, 'rate_limited', Math.max(1, Math.ceil((bucketEndMs - nowMs) / 1000)));
    }
    await query('UPDATE public.invite_limits SET count = count + 1 WHERE scope_key = $1', [scopeKey]);
    return;
  }
  throw new InviteHttpError(429, 'rate_limited', Math.max(1, Math.ceil((bucketEndMs - nowMs) / 1000)));
};

export interface PlatformQuotaInput {
  readonly issuerSub: string;
  readonly clientId: string;
  readonly email: string;
  readonly nowMs: number;
}

/** Reserves the four Decision 2 quotas; a refusal rolls back the whole issue. */
export const reservePlatformQuotas = async (query: InviteQuotaQuery,
  input: PlatformQuotaInput): Promise<void> => {
  const addressHash = hashInviteAddress(input.email);
  const hourStart = inviteHourBucketStart(input.nowMs);
  const dayStart = inviteDayBucketStart(input.nowMs);
  await reserveInviteQuota(query, inviterHourKey(input.issuerSub, input.nowMs),
    hourStart, hourStart + HOUR_MS, INVITE_INVITER_HOUR_CAP, input.nowMs);
  await reserveInviteQuota(query, pairDayKey(input.issuerSub, addressHash, input.nowMs),
    dayStart, dayStart + DAY_MS, INVITE_PAIR_DAY_CAP, input.nowMs);
  await reserveInviteQuota(query, recipientDayKey(addressHash, input.nowMs),
    dayStart, dayStart + DAY_MS, INVITE_RECIPIENT_DAY_CAP, input.nowMs);
  await reserveInviteQuota(query, clientHourKey(input.clientId, input.nowMs),
    hourStart, hourStart + HOUR_MS, INVITE_CLIENT_HOUR_CAP, input.nowMs);
};
