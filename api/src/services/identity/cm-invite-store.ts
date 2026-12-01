// Release A lot A8: idempotency key receipts and durable enqueue. Receipts
// are keyed by (tier,registry,issuer iss/sub,POST key); the receipt id doubles
// as the invitation id so a same key/body replay returns the original 202.

import { randomUUID } from 'node:crypto';
import { fingerprintInviteBody } from './cm-invite-idempotency';
import { INVITE_ROTATION_WINDOW_MS } from './cm-invite-rotation';
import { runCmIdentityWrite, withSerializationRetry, type CmIdentityTransaction } from './cm-transaction';

export const INVITE_TIER = 'sentropic';
export const INVITE_REGISTRY = 'cm';
export const INVITE_ISSUER_ISS = 'sentropic';
export const INVITE_CLIENT = 'sentropic-invite';

export type InviteHttpStatus = 400 | 403 | 404 | 409 | 415 | 429 | 503;

export class InviteHttpError extends Error {
  constructor(readonly status: InviteHttpStatus, readonly code: string, readonly retryAfterSec: number | null = null) {
    super(`invite_${status}_${code}`);
  }
}

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
export const INVITE_ACTOR_HOUR_CAP = 10;
export const INVITE_TARGET_HOUR_CAP = 100;
export const INVITE_PAIR_DAY_CAP = 3;

const hourBucketStart = (nowMs: number): number => Math.floor(nowMs / HOUR_MS) * HOUR_MS;
const dayBucketStart = (nowMs: number): number => {
  const date = new Date(nowMs);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
};

/** Atomically reserves one quota unit; throws 429 when the cap is spent. */
export const reserveInviteQuota = async (
  query: (text: string, values: unknown[]) => Promise<{ rows: Array<{ window_start: string; count: number }> }>,
  scopeKey: string,
  bucketStartMs: number,
  bucketEndMs: number,
  cap: number,
  nowMs: number,
): Promise<void> => {
  const found = await query('SELECT window_start, count FROM public.invite_limits WHERE scope_key = $1 FOR UPDATE', [scopeKey]);
  const bucketStart = new Date(bucketStartMs).toISOString();
  if (!found.rows[0]) {
    await query('INSERT INTO public.invite_limits (scope_key, window_start, count) VALUES ($1, $2, 1)', [scopeKey, bucketStart]);
    return;
  }
  if (new Date(found.rows[0].window_start).getTime() < bucketStartMs) {
    await query('UPDATE public.invite_limits SET window_start = $2, count = 1 WHERE scope_key = $1', [scopeKey, bucketStart]);
    return;
  }
  if (found.rows[0].count >= cap) {
    throw new InviteHttpError(429, 'rate_limited', Math.max(1, Math.ceil((bucketEndMs - nowMs) / 1000)));
  }
  await query('UPDATE public.invite_limits SET count = count + 1 WHERE scope_key = $1', [scopeKey]);
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ROLES = new Set(['viewer', 'commenter', 'editor']);

export interface ValidInviteIssue {
  readonly email: string;
  readonly workspace: string;
  readonly role: string;
}

/** Exactly `{email, workspace, role}`; page targets arrive with Release B. */
export const validateInviteIssueBody = (raw: unknown): ValidInviteIssue => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new InviteHttpError(400, 'invalid_request');
  const keys = Object.keys(raw).sort();
  if (keys.length !== 3 || keys[0] !== 'email' || keys[1] !== 'role' || keys[2] !== 'workspace') {
    throw new InviteHttpError(400, 'invalid_request');
  }
  const { email, workspace, role } = raw as Record<string, unknown>;
  if (typeof email !== 'string' || typeof workspace !== 'string' || typeof role !== 'string') {
    throw new InviteHttpError(400, 'invalid_request');
  }
  const normalized = email.trim().toLowerCase();
  if (normalized.length === 0 || normalized.length > 254 || !normalized.includes('@')) {
    throw new InviteHttpError(400, 'invalid_request');
  }
  if (workspace.length < 1 || workspace.length > 128 || !ROLES.has(role)) {
    throw new InviteHttpError(400, 'invalid_request');
  }
  return { email: normalized, workspace, role };
};

export const parseIdempotencyKey = (value: string | null | undefined): string => {
  if (!value || !UUID.test(value.trim())) throw new InviteHttpError(400, 'invalid_request');
  return value.trim();
};

/** Null receipt reserves; equal hash replays; different hash conflicts. */
export const decideReceiptOutcome = (
  existingBodyHash: string | null,
  bodyHash: string,
): 'reserve' | 'replay' | 'conflict' => {
  if (existingBodyHash === null) return 'reserve';
  return existingBodyHash === bodyHash ? 'replay' : 'conflict';
};

export interface IssueInviteResult {
  readonly invitationId: string;
  readonly workspace: string;
  readonly status: 'queued';
  readonly expiresAt: string;
}

export type InviteManagementStatus =
  | 'queued' | 'held' | 'committing' | 'granted' | 'revoked' | 'expired' | 'declined';
export type InviteDeliveryState = 'queued' | 'sent' | 'failed' | 'cancelled';

/** Stored queued/held offers read as `expired` once their deadline passes. */
export const managementStatusOf = (state: string, expiresAtMs: number, nowMs: number): InviteManagementStatus => {
  if (state === 'queued' || state === 'held') return nowMs > expiresAtMs ? 'expired' : state;
  if (state === 'committing' || state === 'granted' || state === 'revoked' || state === 'declined') return state;
  throw new InviteHttpError(503, 'unavailable');
};

export const deliveryOfOutboxState = (state: string | null): InviteDeliveryState => {
  if (state === 'sent' || state === 'failed' || state === 'cancelled') return state;
  return 'queued';
};

export const issueWorkspaceInvitation = (input: {
  readonly actorSub: string;
  readonly body: ValidInviteIssue;
  readonly idemKey: string;
  readonly tenantId: string;
  readonly nowMs: number;
}): Promise<IssueInviteResult> =>
  withSerializationRetry(() => runCmIdentityWrite(async tx => {
    const { actorSub, body, idemKey, tenantId, nowMs } = input;
    if (!UUID.test(actorSub)) throw new InviteHttpError(403, 'forbidden');
    for (const id of [actorSub]) await tx.lockSubject(id);
    await tx.lockWorkspace(body.workspace);
    const target = await tx.hostTransaction.query<{ id: string; type: string; hidden_at: string | null }>(
      'SELECT id, type, hidden_at FROM public.workspaces WHERE id = $1', [body.workspace]);
    if (!target.rows[0]) throw new InviteHttpError(403, 'forbidden');
    if (target.rows[0].type === 'neutral' || target.rows[0].hidden_at !== null) {
      throw new InviteHttpError(403, 'forbidden');
    }
    const account = await tx.stores.accounts.findAccount(actorSub);
    if (!account || account.accountStatus !== 'active') throw new InviteHttpError(403, 'forbidden');
    if (account.globalRole !== 'admin_app' && account.globalRole !== 'admin_org' && account.globalRole !== 'editor') {
      throw new InviteHttpError(403, 'forbidden');
    }
    if (!(await tx.custody.profiles.find(actorSub))) throw new InviteHttpError(403, 'forbidden');
    const tenant = await tx.stores.tenants.findTenant(tenantId);
    if (!tenant || tenant.status !== 'active') throw new InviteHttpError(403, 'forbidden');
    const membership = await tx.stores.memberships.findMembership(actorSub, tenantId);
    if (!membership || membership.status !== 'approved') throw new InviteHttpError(403, 'forbidden');
    const member = await tx.stores.workspaceMembers.findWorkspaceMember(body.workspace, actorSub);
    if (!member || member.role !== 'admin') throw new InviteHttpError(403, 'forbidden');
    const bodyHash = fingerprintInviteBody({ email: body.email, workspace: body.workspace, role: body.role });
    const receipt = await tx.hostTransaction.query<{ id: string; body_hash: string }>(
      `SELECT id, body_hash FROM public.invite_receipts
       WHERE tier = $1 AND registry = $2 AND issuer_iss = $3 AND issuer_sub = $4 AND idem_key = $5`,
      [INVITE_TIER, INVITE_REGISTRY, INVITE_ISSUER_ISS, actorSub, idemKey]);
    const outcome = decideReceiptOutcome(receipt.rows[0]?.body_hash ?? null, bodyHash);
    if (outcome === 'conflict') throw new InviteHttpError(409, 'idempotency_conflict');
    if (outcome === 'replay') {
      const offer = await tx.hostTransaction.query<{ workspace_id: string; expires_at: string }>(
        'SELECT workspace_id, expires_at FROM public.invite_offers WHERE id = $1', [receipt.rows[0].id]);
      if (!offer.rows[0]) throw new InviteHttpError(409, 'idempotency_conflict');
      return { invitationId: receipt.rows[0].id, workspace: offer.rows[0].workspace_id,
        status: 'queued' as const, expiresAt: new Date(offer.rows[0].expires_at).toISOString() };
    }
    const invitationId = randomUUID();
    const now = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + INVITE_ROTATION_WINDOW_MS).toISOString();
    const query = (text: string, values: unknown[]) =>
      tx.hostTransaction.query(text, values) as Promise<{ rows: Array<{ window_start: string; count: number }> }>;
    const hourStart = hourBucketStart(nowMs);
    const dayStart = dayBucketStart(nowMs);
    await reserveInviteQuota(query, `actor:${actorSub}:hour:${new Date(hourStart).toISOString()}`,
      hourStart, hourStart + HOUR_MS, INVITE_ACTOR_HOUR_CAP, nowMs);
    await reserveInviteQuota(query, `target:${body.workspace}:hour:${new Date(hourStart).toISOString()}`,
      hourStart, hourStart + HOUR_MS, INVITE_TARGET_HOUR_CAP, nowMs);
    await reserveInviteQuota(query, `pair:${actorSub}:${body.email}:day:${new Date(dayStart).toISOString().slice(0, 10)}`,
      dayStart, dayStart + DAY_MS, INVITE_PAIR_DAY_CAP, nowMs);
    await tx.hostTransaction.query(
      `UPDATE public.invite_offers SET state = 'revoked'
       WHERE tier = $1 AND registry = $2 AND workspace_id = $3 AND email = $4
         AND state IN ('queued', 'held')`,
      [INVITE_TIER, INVITE_REGISTRY, body.workspace, body.email]);
    await tx.hostTransaction.query(
      `INSERT INTO public.invite_receipts (id, tier, registry, issuer_iss, issuer_sub, idem_key, body_hash, status, decided_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'queued', $8)`,
      [invitationId, INVITE_TIER, INVITE_REGISTRY, INVITE_ISSUER_ISS, actorSub, idemKey, bodyHash, now]);
    await tx.hostTransaction.query(
      `INSERT INTO public.invite_offers (id, tier, registry, email, issuer_iss, issuer_sub, workspace_id, role, client,
        proof_generation, state, enqueued_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 1, 'queued', $10, $11)`,
      [invitationId, INVITE_TIER, INVITE_REGISTRY, body.email, INVITE_ISSUER_ISS, actorSub,
        body.workspace, body.role, INVITE_CLIENT, now, expiresAt]);
    await tx.hostTransaction.query(
      `INSERT INTO public.invite_outbox (id, kind, offer_id, stage, addressee, state, next_attempt_at)
       VALUES ($1, 'mail', $2, 'invite', $3, 'pending', $4)`,
      [randomUUID(), invitationId, body.email, now]);
    return { invitationId, workspace: body.workspace, status: 'queued' as const, expiresAt };
  }));

export interface InviteManagementView {
  readonly invitationId: string;
  readonly workspace: string;
  readonly expiresAt: string;
  readonly status: InviteManagementStatus;
  readonly delivery: InviteDeliveryState;
}

interface ManagedOfferRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly issuer_sub: string;
  readonly expires_at: string;
  readonly state: string;
}

/** Original issuer with current authority, or a current target admin. Otherwise 404. */
const assertManagementAccess = async (
  tx: CmIdentityTransaction,
  actorSub: string,
  offer: ManagedOfferRow,
): Promise<void> => {
  const account = await tx.stores.accounts.findAccount(actorSub);
  if (!account || account.accountStatus !== 'active') throw new InviteHttpError(404, 'not_found');
  const member = await tx.stores.workspaceMembers.findWorkspaceMember(offer.workspace_id, actorSub);
  if (!member || member.role !== 'admin') throw new InviteHttpError(404, 'not_found');
};

const quotaQuery = (tx: CmIdentityTransaction) =>
  (text: string, values: unknown[]) =>
    tx.hostTransaction.query(text, values) as Promise<{ rows: Array<{ window_start: string; count: number }> }>;

export const getInviteManagement = (input: {
  readonly actorSub: string;
  readonly invitationId: string;
  readonly nowMs: number;
}): Promise<InviteManagementView> =>
  withSerializationRetry(() => runCmIdentityWrite(async tx => {
    const { actorSub, invitationId, nowMs } = input;
    if (!UUID.test(actorSub) || !UUID.test(invitationId)) throw new InviteHttpError(404, 'not_found');
    const minuteStart = Math.floor(nowMs / 60_000) * 60_000;
    await reserveInviteQuota(quotaQuery(tx), `mstatus:${actorSub}:min:${new Date(minuteStart).toISOString()}`,
      minuteStart, minuteStart + 60_000, 60, nowMs);
    const offer = await tx.hostTransaction.query<ManagedOfferRow>(
      'SELECT id, workspace_id, issuer_sub, expires_at, state FROM public.invite_offers WHERE id = $1', [invitationId]);
    if (!offer.rows[0]) throw new InviteHttpError(404, 'not_found');
    await assertManagementAccess(tx, actorSub, offer.rows[0]);
    const outbox = await tx.hostTransaction.query<{ state: string }>(
      `SELECT state FROM public.invite_outbox WHERE offer_id = $1 AND kind = 'mail' AND stage = 'invite'
       ORDER BY next_attempt_at DESC LIMIT 1`, [invitationId]);
    const expiresAtMs = new Date(offer.rows[0].expires_at).getTime();
    return { invitationId: offer.rows[0].id, workspace: offer.rows[0].workspace_id,
      expiresAt: new Date(offer.rows[0].expires_at).toISOString(),
      status: managementStatusOf(offer.rows[0].state, expiresAtMs, nowMs),
      delivery: deliveryOfOutboxState(outbox.rows[0]?.state ?? null) };
  }));

export const revokeInviteOffer = (input: {
  readonly actorSub: string;
  readonly invitationId: string;
  readonly nowMs: number;
}): Promise<void> =>
  withSerializationRetry(() => runCmIdentityWrite(async tx => {
    const { actorSub, invitationId, nowMs } = input;
    if (!UUID.test(actorSub) || !UUID.test(invitationId)) throw new InviteHttpError(404, 'not_found');
    const hourStart = hourBucketStart(nowMs);
    await reserveInviteQuota(quotaQuery(tx), `mrevoke:${actorSub}:hour:${new Date(hourStart).toISOString()}`,
      hourStart, hourStart + HOUR_MS, 20, nowMs);
    const offer = await tx.hostTransaction.query<ManagedOfferRow>(
      `SELECT id, workspace_id, issuer_sub, expires_at, state FROM public.invite_offers
       WHERE id = $1 FOR UPDATE`, [invitationId]);
    if (!offer.rows[0]) throw new InviteHttpError(404, 'not_found');
    await assertManagementAccess(tx, actorSub, offer.rows[0]);
    const state = offer.rows[0].state;
    if (state === 'committing' || state === 'granted') throw new InviteHttpError(409, 'grant_committed');
    if (state === 'revoked' || state === 'declined') return;
    await tx.hostTransaction.query(`UPDATE public.invite_offers SET state = 'revoked' WHERE id = $1`, [invitationId]);
    await tx.hostTransaction.query(
      `UPDATE public.invite_outbox SET state = 'cancelled' WHERE offer_id = $1 AND state = 'pending'`, [invitationId]);
  }));
