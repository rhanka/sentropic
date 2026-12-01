import { randomUUID } from 'node:crypto';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createTestUser, cleanupTestUser } from '../utils/auth-helper';
import { cmQuery, cmTable } from '../utils/cm-identity-test-store';
import { claimDueInviteJob, recordInviteSendResult, runInviteDeliveryTick } from
  '../../src/services/identity/cm-invite-delivery';

const CLIENT = 'test-invite-delivery';
const ISS = 'https://auth.sent-tech.ca';
const RUN = randomUUID().slice(0, 8);

describe('N18 fenced invitation mail delivery', () => {
  let ownerId: string;

  const enqueue = async (tag: string, nextAttemptAtMs: number): Promise<string> => {
    const id = randomUUID();
    const now = new Date().toISOString();
    await cmQuery(`INSERT INTO public.invite_offers (id, registry, email, issuer_iss, issuer_sub, client,
      locale, state, enqueued_at, expires_at) VALUES ($1, 'platform', $2, $3, $4, $5, 'fr', 'queued', $6, $7)`,
      [id, `deliver-${tag}-${RUN}@example.com`, ISS, ownerId, CLIENT, now,
        new Date(Date.now() + 72 * 3_600_000).toISOString()]);
    await cmQuery(`INSERT INTO public.invite_outbox (offer_id, state, attempts, next_attempt_at)
      VALUES ($1, 'pending', 0, $2)`, [id, new Date(nextAttemptAtMs).toISOString()]);
    return id;
  };
  const outboxOf = async (id: string) =>
    (await cmQuery<{ state: string; attempts: number; claim_owner: string | null; claim_version: number }>(
      `SELECT state, attempts, claim_owner, claim_version FROM public.invite_outbox WHERE offer_id = $1`, [id]))[0];

  beforeEach(async () => {
    vi.restoreAllMocks();
    ownerId = (await createTestUser({ email: `owner-deliver-${RUN}@example.com`, role: 'editor',
      withWorkspace: false })).id;
    process.env.INVITE_PRODUCT_BINDINGS_JSON = JSON.stringify([
      { clientId: CLIENT, entryUrl: 'https://pages.sent-tech.ca/invitations/{id}' }]);
  });

  afterEach(async () => {
    delete process.env.INVITE_PRODUCT_BINDINGS_JSON;
    vi.restoreAllMocks();
    await cleanupTestUser(ownerId).catch(() => {});
  });

  it('RED: two replicas claim one due job exactly once', async () => {
    const id = await enqueue('race', Date.now() - 1000);
    const [first, second] = await Promise.all([
      claimDueInviteJob({ workerId: 'replica-a', nowMs: Date.now() }),
      claimDueInviteJob({ workerId: 'replica-b', nowMs: Date.now() })]);
    expect((first === null) !== (second === null)).toBe(true);
    const winner = (first ?? second)!;
    expect(winner.offerId).toBe(id);
    expect(await outboxOf(id)).toMatchObject({ state: 'pending', attempts: 0 });
  });

  it('RED: a job that is not due is never sent', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 200 }));
    const id = await enqueue('future', Date.now() + 3_600_000);
    await runInviteDeliveryTick({});
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(await outboxOf(id)).toMatchObject({ state: 'pending', attempts: 0 });
  });

  it('RED: a taken-over lease blocks the stale result', async () => {
    const id = await enqueue('takeover', Date.now() - 1000);
    const first = (await claimDueInviteJob({ workerId: 'stale-worker', nowMs: Date.now() }))!;
    expect(first).not.toBeNull();
    await cmQuery(`UPDATE public.invite_outbox SET lease_until = $2 WHERE offer_id = $1`,
      [id, new Date(Date.now() - 1000).toISOString()]);
    const second = (await claimDueInviteJob({ workerId: 'new-worker', nowMs: Date.now() }))!;
    expect(second.claimVersion).toBe(first.claimVersion + 1);
    await recordInviteSendResult({ workerId: 'stale-worker', claim: first, ok: true, nowMs: Date.now() });
    expect((await outboxOf(id)).state).not.toBe('sent');
    await recordInviteSendResult({ workerId: 'new-worker', claim: second, ok: true, nowMs: Date.now() });
    expect(await outboxOf(id)).toMatchObject({ state: 'sent' });
  });

  it('RED: a hanging TEM call fails fast instead of holding the job', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(() => new Promise(() => {}));
    const id = await enqueue('hang', Date.now() - 1000);
    await runInviteDeliveryTick({ deadlineMs: 150 });
    const job = await outboxOf(id);
    expect(job.state).toBe('pending');
    expect(job.attempts).toBe(1);
  });

  it('RED: a delivered job records sent with its audit event', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify(
      { emails: [{ message_id: 'mid-1' }] }), { status: 200 }));
    const id = await enqueue('sent', Date.now() - 1000);
    await runInviteDeliveryTick({});
    expect(await outboxOf(id)).toMatchObject({ state: 'sent', attempts: 0 });
    const kinds = (await cmQuery<{ kind: string }>(
      `SELECT kind FROM ${cmTable('cm_identity_audit_events')} WHERE subject_id = $1 ORDER BY at`, [id]))
      .map((e) => e.kind);
    expect(kinds).toContain('invitation.sent');
  });
});
