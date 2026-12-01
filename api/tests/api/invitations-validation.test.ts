import { describe, expect, it, afterEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import { app } from '../../src/app';
import { authenticatedRequest, createAuthenticatedUser, cleanupAuthData } from '../utils/auth-helper';
import { db } from '../../src/db/client';
import { workspaces } from '../../src/db/schema';
import { createTestId } from '../utils/test-helpers';
import { enrolCmWorkspace, putCmWorkspaceMember } from '../../src/services/identity/cm-tenancy';
import { PLATFORM_TENANT_ID } from '../../src/services/workspace-service';

describe('A12 strict invite request shape', () => {
  afterEach(async () => {
    await cleanupAuthData();
  });

  const setupIssuer = async () => {
    const suffix = createTestId();
    const issuer = await createAuthenticatedUser('editor', `issuer-a12-${suffix}@example.com`);
    const workspaceId = `ws-invite-a12-${suffix}`;
    await db.insert(workspaces).values({ id: workspaceId, ownerUserId: issuer.id, name: 'Shape', type: 'ai-priorities' });
    await enrolCmWorkspace({ workspaceId, tenantId: PLATFORM_TENANT_ID });
    await putCmWorkspaceMember(workspaceId, issuer.id, 'admin');
    return { issuer, workspaceId };
  };

  // The in-process client sends no Host; tests present the ingress triple explicitly.
  const SAME_ORIGIN = { Host: 'localhost', Origin: 'http://localhost', 'Sec-Fetch-Site': 'same-origin' };

  const post = (sessionToken: string, body: unknown, headers?: Record<string, string>) =>
    authenticatedRequest(app, 'POST', '/api/v1/invitations', sessionToken, body as never, {
      'Idempotency-Key': randomUUID(), ...SAME_ORIGIN, ...headers });

  it('RED: rejects sibling shapes with the closed envelope', async () => {
    const { issuer, workspaceId } = await setupIssuer();
    const token = issuer.sessionToken!;
    for (const body of [
      { email: 'a@b.co', workspace: workspaceId, role: 'viewer', extra: 1 },
      { email: 'a@b.co', workspace: workspaceId, role: 'viewer', resource: { type: 'page', id: 'p1' } },
      { email: 'a@b.co', role: 'editor', resource: { type: 'page', id: 'p1' } },
      { email: 'a@b.co', role: 'editor' },
      { email: 'a@b.co', workspace: workspaceId, role: 'admin' },
      { email: 'a@b.co', workspace: workspaceId, role: 'owner' },
      { email: 'a@b.co', workspace: workspaceId, role: 'public' },
      { email: 'not-an-email', workspace: workspaceId, role: 'viewer' },
      { email: 'a@b.co', workspace: 'x'.repeat(129), role: 'viewer' },
      { email: 'a@b.co', workspace: workspaceId, role: 'viewer', callback: 'https://evil.example/cb' },
    ]) {
      const response = await post(token, body);
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: { code: 'invalid_request' } });
      expect(response.headers.get('cache-control')).toBe('no-store');
    }
  });

  it('RED: rejects bad keys, wrong content type and unknown ids', async () => {
    const { issuer, workspaceId } = await setupIssuer();
    const token = issuer.sessionToken!;
    const body = { email: 'a@b.co', workspace: workspaceId, role: 'viewer' };

    const noKey = await authenticatedRequest(app, 'POST', '/api/v1/invitations', token, body as never, SAME_ORIGIN);
    expect(noKey.status).toBe(400);
    const badKey = await post(token, body, { 'Idempotency-Key': 'not-a-uuid' });
    expect(badKey.status).toBe(400);

    const plain = await authenticatedRequest(app, 'POST', '/api/v1/invitations', token, body as never,
      { 'Idempotency-Key': randomUUID(), ...SAME_ORIGIN, 'Content-Type': 'text/plain' });
    expect(plain.status).toBe(415);
    expect(await plain.json()).toEqual({ error: { code: 'unsupported_media_type' } });

    const unknown = await authenticatedRequest(app, 'GET',
      `/api/v1/invitations/${randomUUID()}`, token, undefined, SAME_ORIGIN);
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toEqual({ error: { code: 'not_found' } });
    expect(unknown.headers.get('cache-control')).toBe('no-store');
  });
});
