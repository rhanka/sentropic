import { describe, expect, it, afterEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import { app } from '../../src/app';
import { authenticatedRequest, createAuthenticatedUser, cleanupAuthData } from '../utils/auth-helper';

const SIBLING_ORIGIN = 'https://app.sent-tech.ca';

describe('A13 invitation routes never reflect credentialed origins', () => {
  afterEach(async () => {
    await cleanupAuthData();
  });

  it('RED: cross-origin OPTIONS returns 204 with no allow headers', async () => {
    const response = await app.request('/api/v1/invitations', {
      method: 'OPTIONS',
      headers: {
        Origin: SIBLING_ORIGIN,
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'content-type,idempotency-key',
      },
    });
    expect(response.status).toBe(204);
    expect(response.headers.get('access-control-allow-origin')).toBeNull();
    expect(response.headers.get('access-control-allow-credentials')).toBeNull();
  });

  it('RED: credentialed POST is not reflected', async () => {
    const issuer = await createAuthenticatedUser('editor', `cors-a13-${Date.now()}@example.com`);
    const response = await authenticatedRequest(app, 'POST', '/api/v1/invitations', issuer.sessionToken!,
      { email: 'a@b.co', workspace: 'ws', role: 'viewer' },
      { 'Idempotency-Key': randomUUID(), Origin: SIBLING_ORIGIN });
    expect(response.headers.get('access-control-allow-origin')).toBeNull();
  });
});
