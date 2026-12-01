// Release A lot A3: idempotency key receipts and quota counters. Receipts
// are keyed by (tier,registry,issuer iss/sub,POST key); the body fingerprint
// pins the normalized payload so a changed body replays as a conflict.

import { createHash } from 'node:crypto';

export const fingerprintInviteBody = (body: {
  readonly email: string;
  readonly role: string;
  readonly workspace?: string;
}): string => {
  const email = body.email.trim().toLowerCase();
  if (email.length === 0 || email.length > 254 || !email.includes('@')) throw new Error('invalid_email');
  const canonical = JSON.stringify({ email, role: body.role, workspace: body.workspace ?? null });
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
};
