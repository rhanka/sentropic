// Release A re-cut N12: platform body, key and mailbox validation. Request
// objects admit only the listed fields; the mailbox rule mirrors the database
// CHECK (printable ASCII, exactly one `@`, 3-254 characters).

export type InviteHttpStatus = 400 | 403 | 404 | 409 | 415 | 429 | 503;

export class InviteHttpError extends Error {
  constructor(readonly status: InviteHttpStatus, readonly code: string,
    readonly retryAfterSec: number | null = null) {
    super(`invite_${status}_${code}`);
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAILBOX = /^[!-?A-~]+@[!-?A-~]+$/;

export const parseIdempotencyKey = (value: string | null | undefined): string => {
  if (!value || !UUID.test(value.trim())) throw new InviteHttpError(400, 'invalid_request');
  return value.trim();
};

/** Trimmed and lowercased mailbox, or 400. */
export const normalizeInviteEmail = (raw: unknown): string => {
  if (typeof raw !== 'string') throw new InviteHttpError(400, 'invalid_request');
  const email = raw.trim().toLowerCase();
  if (email.length < 3 || email.length > 254 || !MAILBOX.test(email)) {
    throw new InviteHttpError(400, 'invalid_request');
  }
  return email;
};

export interface ValidInviteBody {
  readonly email: string;
  readonly inviterIss: string;
  readonly inviterSub: string;
  readonly locale: 'fr' | 'en';
}

/** Exactly `{email, inviter: {iss, sub}}` plus optional `locale`. The inviter
 * issuer must equal the tier IdP issuer `I`; nothing else is admitted. */
export const parseInviteBody = (raw: unknown, issuer: string): ValidInviteBody => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new InviteHttpError(400, 'invalid_request');
  const record = raw as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const withLocale = keys.length === 3 && keys[0] === 'email' && keys[1] === 'inviter' && keys[2] === 'locale';
  if (!(keys.length === 2 && keys[0] === 'email' && keys[1] === 'inviter') && !withLocale) {
    throw new InviteHttpError(400, 'invalid_request');
  }
  const locale = record.locale ?? 'fr';
  if (locale !== 'fr' && locale !== 'en') throw new InviteHttpError(400, 'invalid_request');
  const inviter = record.inviter;
  if (!inviter || typeof inviter !== 'object' || Array.isArray(inviter)) {
    throw new InviteHttpError(400, 'invalid_request');
  }
  const inviterKeys = Object.keys(inviter).sort();
  if (inviterKeys.length !== 2 || inviterKeys[0] !== 'iss' || inviterKeys[1] !== 'sub') {
    throw new InviteHttpError(400, 'invalid_request');
  }
  const { iss, sub } = inviter as Record<string, unknown>;
  if (typeof iss !== 'string' || typeof sub !== 'string' || iss !== issuer || sub.length === 0) {
    throw new InviteHttpError(400, 'invalid_request');
  }
  return { email: normalizeInviteEmail(record.email), inviterIss: iss, inviterSub: sub, locale };
};
