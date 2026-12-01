import { describe, expect, it } from 'vitest';
import { normalizeInviteEmail, parseIdempotencyKey, parseInviteBody } from '../../src/services/identity/cm-invite-validation';

const ISSUER = 'https://auth.sent-tech.ca';
const KEY = '0196a2f0-0000-7000-8000-0000000000a1';
const body = { email: 'Cedric@Example.com ', inviter: { iss: ISSUER, sub: 'owner-1' } };

describe('N12 platform body, key and mailbox validation', () => {
  it('RED: accepts exactly {email, inviter:{iss,sub}} with optional locale', () => {
    expect(parseInviteBody(body, ISSUER)).toEqual({
      email: 'cedric@example.com', inviterIss: ISSUER, inviterSub: 'owner-1', locale: 'fr',
    });
    expect(parseInviteBody({ ...body, locale: 'en' }, ISSUER).locale).toBe('en');
  });

  it('RED: refuses extra fields, foreign issuer and unknown locale', () => {
    expect(() => parseInviteBody({ ...body, extra: 1 }, ISSUER)).toThrowError('invite_400_invalid_request');
    expect(() => parseInviteBody({ email: body.email, inviter: { iss: 'https://evil.test', sub: 'x' } }, ISSUER))
      .toThrowError('invite_400_invalid_request');
    expect(() => parseInviteBody({ ...body, locale: 'de' }, ISSUER)).toThrowError('invite_400_invalid_request');
    expect(() => parseInviteBody({ email: body.email }, ISSUER)).toThrowError('invite_400_invalid_request');
    expect(() => parseInviteBody({ ...body, inviter: { iss: ISSUER } }, ISSUER))
      .toThrowError('invite_400_invalid_request');
  });

  it('RED: refuses spaced, non-ascii and malformed addresses', () => {
    for (const email of ['ced ric@example.com', 'cédric@example.com', 'x', 'a@b@c.com', 'no-at-sign']) {
      expect(() => normalizeInviteEmail(email)).toThrowError('invite_400_invalid_request');
    }
    expect(normalizeInviteEmail('  Cedric@Example.com ')).toBe('cedric@example.com');
  });

  it('RED: refuses missing or non-UUID idempotency keys', () => {
    expect(parseIdempotencyKey(KEY)).toBe(KEY);
    for (const bad of [undefined, null, '', 'not-a-uuid', KEY.slice(0, 35)]) {
      expect(() => parseIdempotencyKey(bad as string)).toThrowError('invite_400_invalid_request');
    }
  });
});
