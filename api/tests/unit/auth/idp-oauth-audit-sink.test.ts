import { afterEach, describe, expect, it, vi } from 'vitest';
import { writeIdpOAuthAuditLine, type IdpOAuthAuditEvent } from '../../../../apps/auth-idp/idp-app';

describe('IdP OAuth audit sink', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('writes the allowlisted event as one pino-style JSON line on stdout', () => {
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const event: IdpOAuthAuditEvent = {
      time: '2026-01-01T00:00:00.000Z',
      endpoint: 'token',
      method: 'POST',
      status: 200,
      grant_type: 'authorization_code',
      client_id: 'example-rp',
      scopes: ['email', 'openid', 'profile'],
      refresh_issued: true,
      duration_ms: 3,
    };

    writeIdpOAuthAuditLine(event);

    expect(write).toHaveBeenCalledTimes(1);
    const raw = String(write.mock.calls[0]?.[0]);
    expect(raw.endsWith('\n')).toBe(true);
    // The assertion drives the real sink and parses its actual stdout bytes:
    // the serialized shape is not re-implemented, it is observed.
    expect(JSON.parse(raw)).toEqual({ level: 30, msg: 'oauth_audit', ...event });
    // Exact key set: the line carries allowlisted protocol fields only, never
    // tokens, secrets, headers, or descriptions that could echo caller input.
    expect(Object.keys(JSON.parse(raw)).sort()).toEqual([
      'client_id',
      'duration_ms',
      'endpoint',
      'grant_type',
      'level',
      'method',
      'msg',
      'refresh_issued',
      'scopes',
      'status',
      'time',
    ]);
  });

  it('never lets a sink failure break the caller', () => {
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => {
      throw new Error('stdout closed');
    });

    expect(() =>
      writeIdpOAuthAuditLine({
        time: '2026-01-01T00:00:00.000Z',
        endpoint: 'revoke',
        method: 'POST',
        status: 200,
        scopes: [],
        refresh_issued: false,
        duration_ms: 1,
      }),
    ).not.toThrow();
    expect(write).toHaveBeenCalledTimes(1);
  });
});
