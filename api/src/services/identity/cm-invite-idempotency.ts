// Release A re-cut N8: the fingerprint pins the normalized address with the
// registry, the client and the locale, so one key never replays across
// products or locales.

import { createHash } from 'node:crypto';

export interface InviteFingerprintBody {
  readonly email: string;
  readonly registry: string;
  readonly client: string;
  readonly locale: string;
}

export const fingerprintInviteBody = (body: InviteFingerprintBody): string => {
  const email = body.email.trim().toLowerCase();
  if (email.length === 0 || email.length > 254 || !email.includes('@')) throw new Error('invalid_email');
  if (body.registry.length === 0 || body.client.length === 0 || body.locale.length === 0) {
    throw new Error('invalid_fingerprint_scope');
  }
  const canonical = JSON.stringify({ client: body.client, email, locale: body.locale, registry: body.registry });
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
};
