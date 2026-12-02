import { randomUUID } from 'node:crypto';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createTestUser, cleanupTestUser } from '../utils/auth-helper';
import { resolveOAuthServiceIssuer } from '../../src/routes/auth/oauth';
import { cmQuery, cmTable } from '../utils/cm-identity-test-store';
import { claimDueInviteJob, declineUnboundClientInvitations, recordInviteSendResult, runInviteDeliveryTick,
  runInviteRetentionSweep, type InviteJobClaim,
  type InviteJobClaimOutcome } from '../../src/services/identity/cm-invite-delivery';

// Narrows a claim outcome to a live job: every witness below sends mail, so a
// settled-at-claim outcome would fail the test that observed it.
const liveClaim = (outcome: InviteJobClaimOutcome): InviteJobClaim | null =>
  !outcome || 'settled' in outcome ? null : outcome;

const CLIENT = 'test-invite-delivery';
const GHOST = 'test-invite-ghost';
// The worker resolves I without a request, so fixtures issued straight into
// the database use the same no-request resolution the recheck compares with.
const ISS = resolveOAuthServiceIssuer();
const RUN = randomUUID().slice(0, 8);
// Every invitation-test client except the ghost: the sweep declines queued
// invitations of unbound clients, so the shared-database suite must bind
// them all. Keep in sync when adding invitation test clients (cap 16).
const KNOWN_CLIENTS = ['test-invite-pages', 'test-invite-other', 'test-invite-issue', 'test-invite-quotas',
  'test-invite-status', 'test-invite-status-other', 'test-invite-revoke', 'test-invite-revoke-other',
  'test-invite-admission', 'test-invite-settle', 'test-invite-approve', 'test-invite-journey', CLIENT];
// The claim takes the oldest due job on the shared test database, so every
// job here is due since 2020: no leftover or concurrent row can sort before
// it, and each tick is capped at one job to leave strangers alone.
const ANCIENT = '2020-01-01T00:00:00.000Z';

describe('N18 fenced invitation mail delivery', () => {
  let ownerId: string;

  const enqueue = async (tag: string, nextAttemptAt: string, client = CLIENT): Promise<string> => {
    const id = randomUUID();
    const now = new Date().toISOString();
    // The expiry check fixes expires_at to enqueued_at plus exactly 72 hours:
    // both derive from one timestamp SQL-side so no millisecond straddles.
    await cmQuery(`INSERT INTO public.invite_offers (id, registry, email, issuer_iss, issuer_sub, client,
      locale, state, enqueued_at, expires_at) VALUES ($1, 'platform', $2, $3, $4, $5, 'fr', 'queued',
      $6::timestamptz, $6::timestamptz + INTERVAL '72 hours')`,
      [id, `deliver-${tag}-${RUN}@example.com`, ISS, ownerId, client, now]);
    await cmQuery(`INSERT INTO public.invite_outbox (offer_id, state, attempts, next_attempt_at)
      VALUES ($1, 'pending', 0, $2)`, [id, nextAttemptAt]);
    return id;
  };
  const outboxOf = async (id: string) =>
    (await cmQuery<{ state: string; attempts: number; claim_owner: string | null; claim_version: number }>(
      `SELECT state, attempts, claim_owner, claim_version FROM public.invite_outbox WHERE offer_id = $1`, [id]))[0];
  const kindsFor = async (id: string): Promise<string[]> => (await cmQuery<{ kind: string }>(
    `SELECT kind FROM ${cmTable('cm_identity_audit_events')} WHERE subject_id = $1 ORDER BY at`, [id]))
    .map((e) => e.kind);

  beforeEach(async () => {
    vi.restoreAllMocks();
    ownerId = (await createTestUser({ email: `owner-deliver-${RUN}@example.com`, role: 'editor',
      withWorkspace: false })).id;
    process.env.INVITE_PRODUCT_BINDINGS_JSON = JSON.stringify(KNOWN_CLIENTS.map((clientId) => (
      { clientId, entryUrl: 'https://pages.sent-tech.ca/invitations/{id}' })));
    // This client's rows are this file's alone: wipe them so each test starts
    // with exactly the job it enqueues (receipts cascade from the offer).
    await cmQuery(`DELETE FROM public.invite_offers WHERE client = $1`, [CLIENT]);
    await cmQuery(`DELETE FROM public.invite_limits WHERE scope_key IN ('retention-old', 'retention-fresh')`);
  });

  afterEach(async () => {
    delete process.env.INVITE_PRODUCT_BINDINGS_JSON;
    vi.restoreAllMocks();
    await cleanupTestUser(ownerId).catch(() => {});
  });

  it('RED: two replicas never claim the same job', async () => {
    const id = await enqueue('race', ANCIENT);
    const [first, second] = (await Promise.all([
      claimDueInviteJob({ workerId: 'replica-a', nowMs: Date.now() }),
      claimDueInviteJob({ workerId: 'replica-b', nowMs: Date.now() })])).map(liveClaim);
    expect((first?.offerId === id) !== (second?.offerId === id)).toBe(true);
    const claimed = [first, second].filter((c) => c !== null);
    expect(new Set(claimed.map((c) => c!.offerId)).size).toBe(claimed.length);
  });

  it('RED: a job that is not due is never sent', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('tem down'));
    const id = await enqueue('future', new Date(Date.now() + 3_600_000).toISOString());
    await runInviteDeliveryTick({ limit: 1 });
    expect(await outboxOf(id)).toMatchObject({ state: 'pending', attempts: 0 });
  });

  it('RED: a taken-over lease blocks the stale result', async () => {
    const id = await enqueue('takeover', ANCIENT);
    const first = liveClaim(await claimDueInviteJob({ workerId: 'stale-worker', nowMs: Date.now() }))!;
    expect(first).not.toBeNull();
    await cmQuery(`UPDATE public.invite_outbox SET lease_until = $2 WHERE offer_id = $1`,
      [id, new Date(Date.now() - 1000).toISOString()]);
    const second = liveClaim(await claimDueInviteJob({ workerId: 'new-worker', nowMs: Date.now() }))!;
    expect(second.claimVersion).toBe(first.claimVersion + 1);
    expect(second.attempts).toBe(first.attempts + 1);
    await recordInviteSendResult({ workerId: 'stale-worker', claim: first, ok: true, nowMs: Date.now() });
    expect((await outboxOf(id)).state).not.toBe('sent');
    await recordInviteSendResult({ workerId: 'new-worker', claim: second, ok: true, nowMs: Date.now() });
    expect(await outboxOf(id)).toMatchObject({ state: 'sent' });
  });

  it('RED: a hanging TEM call fails fast instead of holding the job', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    }));
    const id = await enqueue('hang', ANCIENT);
    await runInviteDeliveryTick({ deadlineMs: 150, limit: 1 });
    expect(await outboxOf(id)).toMatchObject({ state: 'pending', attempts: 1 });
  });

  it('RED: a delivered job records sent with its audit event', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify(
      { emails: [{ message_id: 'mid-1' }] }), { status: 200 }));
    const id = await enqueue('sent', ANCIENT);
    await runInviteDeliveryTick({ limit: 1 });
    expect(await outboxOf(id)).toMatchObject({ state: 'sent', attempts: 0 });
    const kinds = (await cmQuery<{ kind: string }>(
      `SELECT kind FROM ${cmTable('cm_identity_audit_events')} WHERE subject_id = $1 ORDER BY at`, [id]))
      .map((e) => e.kind);
    expect(kinds).toContain('invitation.sent');
  });

  it('RED: a revoked invitation is not mailed', async () => {
    const id = await enqueue('revoked', ANCIENT);
    await cmQuery(`UPDATE public.invite_offers SET state = 'revoked' WHERE id = $1`, [id]);
    expect(await claimDueInviteJob({ workerId: 'recheck', nowMs: Date.now() })).toEqual({ settled: true });
    expect(await outboxOf(id)).toMatchObject({ state: 'cancelled' });
    expect(await kindsFor(id)).toEqual([]);
  });

  it('RED: an expired invitation is not mailed', async () => {
    const id = await enqueue('expired', ANCIENT);
    await cmQuery(`UPDATE public.invite_offers SET enqueued_at = now() - make_interval(hours => 73),
      expires_at = now() - make_interval(hours => 1) WHERE id = $1`, [id]);
    expect(await claimDueInviteJob({ workerId: 'recheck', nowMs: Date.now() })).toEqual({ settled: true });
    expect(await outboxOf(id)).toMatchObject({ state: 'cancelled' });
    expect((await cmQuery<{ state: string }>(
      `SELECT state FROM public.invite_offers WHERE id = $1`, [id]))[0]?.state).toBe('queued');
  });

  it('RED: a granted invitation is not mailed', async () => {
    const id = await enqueue('granted', ANCIENT);
    await cmQuery(`UPDATE public.invite_offers SET state = 'granted', consumed_by = $2 WHERE id = $1`,
      [id, ownerId]);
    expect(await claimDueInviteJob({ workerId: 'recheck', nowMs: Date.now() })).toEqual({ settled: true });
    expect(await outboxOf(id)).toMatchObject({ state: 'cancelled' });
  });

  it('RED: a demoted inviter declines without mail', async () => {
    const id = await enqueue('demoted', ANCIENT);
    await cmQuery(`UPDATE "cm_identity"."identity_user_accounts" SET global_role = 'guest' WHERE user_id = $1`,
      [ownerId]);
    expect(await claimDueInviteJob({ workerId: 'recheck', nowMs: Date.now() })).toEqual({ settled: true });
    expect(await outboxOf(id)).toMatchObject({ state: 'cancelled' });
    expect((await cmQuery<{ state: string }>(
      `SELECT state FROM public.invite_offers WHERE id = $1`, [id]))[0]?.state).toBe('declined');
    expect(await kindsFor(id)).toEqual(['invitation.declined']);
  });

  it('RED: an unbound client declines without mail', async () => {
    const id = await enqueue('unbound', ANCIENT, GHOST);
    expect(await claimDueInviteJob({ workerId: 'recheck', nowMs: Date.now() })).toEqual({ settled: true });
    expect(await outboxOf(id)).toMatchObject({ state: 'cancelled' });
    expect((await cmQuery<{ state: string }>(
      `SELECT state FROM public.invite_offers WHERE id = $1`, [id]))[0]?.state).toBe('declined');
    expect(await kindsFor(id)).toEqual(['invitation.declined']);
  });

  it('RED: the sweep declines unbound invitations delivered or not', async () => {
    const jobless = await enqueue('unbound-jobless', ANCIENT, GHOST);
    await cmQuery(`DELETE FROM public.invite_outbox WHERE offer_id = $1`, [jobless]);
    const delivered = await enqueue('unbound-sent', ANCIENT, GHOST);
    await cmQuery(`UPDATE public.invite_outbox SET state = 'sent' WHERE offer_id = $1`, [delivered]);
    expect(await declineUnboundClientInvitations({ nowMs: Date.now() })).toBe(2);
    for (const invitationId of [jobless, delivered]) {
      expect((await cmQuery<{ state: string }>(
        `SELECT state FROM public.invite_offers WHERE id = $1`, [invitationId]))[0]?.state).toBe('declined');
    }
  });

  it('RED: an unrecorded claim costs no attempt', async () => {
    const id = await enqueue('unrecorded', ANCIENT);
    const claim = liveClaim(await claimDueInviteJob({ workerId: 'crashed', nowMs: Date.now() }))!;
    expect(claim).not.toBeNull();
    await cmQuery(`UPDATE public.invite_offers SET state = 'revoked' WHERE id = $1`, [id]);
    await cmQuery(`UPDATE public.invite_outbox SET state = 'cancelled' WHERE offer_id = $1`, [id]);
    await recordInviteSendResult({ workerId: 'crashed', claim, ok: true, nowMs: Date.now() });
    expect(await outboxOf(id)).toMatchObject({ state: 'cancelled', attempts: 0 });
    expect(await kindsFor(id)).toEqual([]);
  });

  it('RED: an invitation, its receipt and its job are deleted 30 days after expiry', async () => {
    const id = await enqueue('retired', ANCIENT);
    await cmQuery(`UPDATE public.invite_offers SET enqueued_at = now() - make_interval(days => 33, hours => 1),
      expires_at = now() - make_interval(days => 30, hours => 1) WHERE id = $1`, [id]);
    await cmQuery(`INSERT INTO public.invite_receipts (offer_id, issuer_iss, issuer_sub, idem_key, body_hash)
      VALUES ($1, $2, $3, $4, $5)`, [id, ISS, ownerId, randomUUID(), 'b'.repeat(64)]);
    expect(await runInviteRetentionSweep({ nowMs: Date.now() })).toEqual({ invitations: 1, quotas: 0 });
    expect(await cmQuery(`SELECT id FROM public.invite_offers WHERE id = $1`, [id])).toEqual([]);
    expect(await cmQuery(`SELECT offer_id FROM public.invite_receipts WHERE offer_id = $1`, [id])).toEqual([]);
    expect(await cmQuery(`SELECT offer_id FROM public.invite_outbox WHERE offer_id = $1`, [id])).toEqual([]);
  });

  it('RED: a live invitation and a fresh quota row survive retention', async () => {
    const id = await enqueue('retained', ANCIENT);
    await cmQuery(`INSERT INTO public.invite_limits (scope_key, window_start, count)
      VALUES ('retention-fresh', $1, 3)`, [new Date().toISOString()]);
    expect(await runInviteRetentionSweep({ nowMs: Date.now() })).toEqual({ invitations: 0, quotas: 0 });
    expect((await outboxOf(id)).state).toBe('pending');
    expect(await cmQuery<{ count: number }>(
      `SELECT count FROM public.invite_limits WHERE scope_key = 'retention-fresh'`)).not.toEqual([]);
  });

  it('RED: a quota row is deleted two days after its window opened', async () => {
    await cmQuery(`INSERT INTO public.invite_limits (scope_key, window_start, count)
      VALUES ('retention-old', $1, 7)`, [new Date(Date.now() - 3 * 86_400_000).toISOString()]);
    expect(await runInviteRetentionSweep({ nowMs: Date.now() })).toEqual({ invitations: 0, quotas: 1 });
    expect(await cmQuery(`SELECT scope_key FROM public.invite_limits WHERE scope_key = 'retention-old'`)).toEqual([]);
  });

  it('RED: a settled-at-claim job does not end the tick early', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify(
      { emails: [{ message_id: 'mid-1' }] }), { status: 200 }));
    const expired = await enqueue('settled-first', ANCIENT);
    await cmQuery(`UPDATE public.invite_offers SET enqueued_at = now() - make_interval(hours => 73),
      expires_at = now() - make_interval(hours => 1) WHERE id = $1`, [expired]);
    const live = await enqueue('settled-second', '2020-01-01T00:00:01.000Z');
    const tick = await runInviteDeliveryTick({ limit: 2 });
    expect(tick.sent).toBe(1);
    expect(await outboxOf(expired)).toMatchObject({ state: 'cancelled' });
    expect(await outboxOf(live)).toMatchObject({ state: 'sent' });
  });

  it('RED: the fifth failure stops the job and declines the invitation', async () => {
    const id = await enqueue('fifth', ANCIENT);
    await cmQuery(`UPDATE public.invite_outbox SET attempts = 4 WHERE offer_id = $1`, [id]);
    const claim = liveClaim(await claimDueInviteJob({ workerId: 'retrying', nowMs: Date.now() }))!;
    expect(claim).not.toBeNull();
    await recordInviteSendResult({ workerId: 'retrying', claim, ok: false, nowMs: Date.now() });
    expect(await outboxOf(id)).toMatchObject({ state: 'failed', attempts: 5 });
    expect((await cmQuery<{ state: string }>(
      `SELECT state FROM public.invite_offers WHERE id = $1`, [id]))[0]?.state).toBe('declined');
    const kinds = await kindsFor(id);
    expect(kinds).toHaveLength(2);
    expect(kinds).toEqual(expect.arrayContaining(['invitation.failed', 'invitation.declined']));
  });

  it('RED: a retry that would cross expiry fails the job without declining', async () => {
    const id = await enqueue('crossing', ANCIENT);
    // The expiry check fixes expires_at to enqueued_at plus 72 hours, so the
    // near-expiry invitation moves both timestamps together.
    await cmQuery(`UPDATE public.invite_offers SET enqueued_at = $2::timestamptz,
      expires_at = $2::timestamptz + make_interval(hours => 72) WHERE id = $1`,
      [id, new Date(Date.now() - 72 * 3_600_000 + 45_000).toISOString()]);
    const claim = liveClaim(await claimDueInviteJob({ workerId: 'retrying', nowMs: Date.now() }))!;
    expect(claim).not.toBeNull();
    await recordInviteSendResult({ workerId: 'retrying', claim, ok: false, nowMs: Date.now() });
    expect(await outboxOf(id)).toMatchObject({ state: 'failed' });
    expect((await cmQuery<{ state: string }>(
      `SELECT state FROM public.invite_offers WHERE id = $1`, [id]))[0]?.state).toBe('queued');
    expect(await kindsFor(id)).toEqual(['invitation.failed']);
  });
});
