import { createHash } from 'node:crypto';

import { env } from '../../config/env';
import { logger } from '../../logger';
import type { RateLimitHit } from '../../middleware/auth-rate-limiters';
import type { CmIdentityTransaction } from './cm-transaction';

export const CM_MAIL_RECENT_WINDOW_MS = 600_000;
export const CM_MAIL_RECENT_LIMIT = 3;
export const CM_MAIL_UNANSWERED_WINDOW_MS = 86_400_000;
export const CM_MAIL_UNANSWERED_LIMIT = 10;

export type CmMailQuotaQuery = (text: string, values: readonly string[]) =>
  Promise<{ readonly rows: readonly Record<string, unknown>[] }>;

const waitSeconds = (createdAt: unknown, windowMs: number, nowMs: number): number => {
  const createdMs = createdAt instanceof Date ? createdAt.getTime() : new Date(String(createdAt)).getTime();
  return Math.max(1, Math.ceil((createdMs + windowMs - nowMs) / 1000));
};

/**
 * Mail quota D counted on the proof rows themselves: every mail sent (codes and
 * links together) in the last 10 minutes, and every still-pending (unanswered)
 * mail in the last 24 hours. The wait is exact: it ends when the oldest row of
 * the full set leaves its window.
 */
export const checkCmMailQuota = async (
  query: CmMailQuotaQuery, email: string, nowMs: number,
): Promise<RateLimitHit> => {
  const normalized = email.trim().toLowerCase();
  const recent = await query(
    `SELECT created_at FROM cm_identity.identity_single_use_proofs
     WHERE kind IN ('email_code', 'magic_link') AND email = $1 AND created_at >= $2
     ORDER BY created_at DESC, proof_id DESC LIMIT ${CM_MAIL_RECENT_LIMIT}`,
    [normalized, new Date(nowMs - CM_MAIL_RECENT_WINDOW_MS).toISOString()],
  );
  const waits: number[] = [];
  if (recent.rows.length >= CM_MAIL_RECENT_LIMIT) {
    waits.push(waitSeconds(recent.rows[CM_MAIL_RECENT_LIMIT - 1]?.['created_at'], CM_MAIL_RECENT_WINDOW_MS, nowMs));
  }
  const unanswered = await query(
    `SELECT created_at FROM cm_identity.identity_single_use_proofs
     WHERE kind IN ('email_code', 'magic_link') AND email = $1 AND state = 'pending' AND created_at >= $2
     ORDER BY created_at DESC, proof_id DESC LIMIT ${CM_MAIL_UNANSWERED_LIMIT}`,
    [normalized, new Date(nowMs - CM_MAIL_UNANSWERED_WINDOW_MS).toISOString()],
  );
  if (unanswered.rows.length >= CM_MAIL_UNANSWERED_LIMIT) {
    waits.push(waitSeconds(unanswered.rows[CM_MAIL_UNANSWERED_LIMIT - 1]?.['created_at'], CM_MAIL_UNANSWERED_WINDOW_MS, nowMs));
  }
  return waits.length
    ? { allowed: false, retryAfterSeconds: Math.max(...waits) }
    : { allowed: true, retryAfterSeconds: 0 };
};

const warnedWindows = new Set<string>();

/**
 * Take the mailbox lock, then count the rows under it. This is the one count
 * taken inside the transaction: a serialization retry recounts the committed
 * rows, and a refusal rolls back before anything is sent. No-op when rate
 * limits are disabled for tests.
 */
export const enforceCmMailQuota = async (
  tx: CmIdentityTransaction, email: string, nowMs: number,
  refuse: (retryAfterSeconds: number) => never,
): Promise<void> => {
  if (env.DISABLE_RATE_LIMIT) return;
  const normalized = email.trim().toLowerCase();
  await tx.lockEmail(normalized);
  const hit = await checkCmMailQuota(
    (text, values) => tx.hostTransaction.query(text, [...values]), normalized, nowMs,
  );
  if (hit.allowed) return;
  const windowEnd = String(Math.floor((nowMs + hit.retryAfterSeconds * 1000) / 1000));
  const key = `${createHash('sha256').update(normalized).digest('hex')}:${windowEnd}`;
  if (!warnedWindows.has(key)) {
    warnedWindows.add(key);
    for (const seen of warnedWindows) {
      if (Number(seen.split(':').pop()) < Math.floor(nowMs / 1000)) warnedWindows.delete(seen);
    }
    logger.warn({ limiter: 'cm_mail_quota', retryAfterSeconds: hit.retryAfterSeconds },
      'CM mail quota refusal');
  }
  refuse(hit.retryAfterSeconds);
};
