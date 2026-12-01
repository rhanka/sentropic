import { describe, expect, it } from 'vitest';
import { decideReceiptOutcome, InviteHttpError, parseIdempotencyKey, validateInviteIssueBody } from '../../src/services/identity/cm-invite-store';

describe('A8 invite issue validation and receipt decision', () => {
  it('accepts exactly email, workspace and role', () => {
    expect(validateInviteIssueBody({ email: 'Cedric@Example.com ', workspace: 'ws-1', role: 'viewer' }))
      .toEqual({ email: 'cedric@example.com', workspace: 'ws-1', role: 'viewer' });
  });

  it('rejects extra fields, both/neither targets, bad roles and bad keys', () => {
    for (const raw of [
      { email: 'a@b.co', workspace: 'w', role: 'viewer', extra: 1 },
      { email: 'a@b.co', workspace: 'w', role: 'viewer', resource: { type: 'page', id: 'p' } },
      { email: 'a@b.co', role: 'viewer' },
      { email: 'a@b.co', workspace: 'w', role: 'admin' },
      { email: 'nope', workspace: 'w', role: 'viewer' },
      { email: 'a@b.co', workspace: '', role: 'viewer' },
    ]) {
      expect(() => validateInviteIssueBody(raw)).toThrowError(InviteHttpError);
    }
    expect(() => parseIdempotencyKey(null)).toThrowError(InviteHttpError);
    expect(() => parseIdempotencyKey('not-a-uuid')).toThrowError(InviteHttpError);
  });

  it('decides reserve, replay and conflict', () => {
    expect(decideReceiptOutcome(null, 'h')).toBe('reserve');
    expect(decideReceiptOutcome('h', 'h')).toBe('replay');
    expect(decideReceiptOutcome('h', 'other')).toBe('conflict');
  });
});
