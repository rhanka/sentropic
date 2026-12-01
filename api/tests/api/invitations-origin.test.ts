import { describe, expect, it, afterEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import { app } from '../../src/app';
import { authenticatedRequest, createAuthenticatedUser, cleanupAuthData } from '../utils/auth-helper';
import { db } from '../../src/db/client';
import { workspaces } from '../../src/db/schema';
import { createTestId } from '../utils/test-helpers';
import { enrolCmWorkspace, putCmWorkspaceMember } from '../../src/services/identity/cm-tenancy';
import { PLATFORM_TENANT_ID } from '../../src/services/workspace-service';

// The in-process client sends no Host; tests present the ingress triple explicitly.
const SAME_ORIGIN = { Host: 'localhost', Origin: 'http://localhost', 'Sec-Fetch-Site': 'same-origin' };

describe('A14 exact-origin checks on invitation routes', () => {
  afterEach(async () => {
    await cleanupAuthData();
  });

  const setupAdmin = async () => {
    const suffix = createTestId();
    const issuer = await createAuthenticatedUser('editor', `issuer-a14-${suffix}@example.com`);
    const workspaceId = `ws-invite-a14-${suffix}`;
    await db.insert(workspaces).values({ id: workspaceId, ownerUserId: issuer.id, name: 'Origin', type: 'ai-priorities' });
    await enrolCmWorkspace({ workspaceId, tenantId: PLATFORM_TENANT_ID });
    await putCmWorkspaceMember(workspaceId, issuer.id, 'admin');
    return { issuer, workspaceId };
  };

  const issue = async (sessionToken: string, workspaceId: string) => {
    const response = await authenticatedRequest(app, 'POST', '/api/v1/invitations', sessionToken,
      { email: `cedric-${createTestId()}@example.com`, workspace: workspaceId, role: 'viewer' },
      { 'Idempotency-Key': randomUUID(), ...SAME_ORIGIN });
    expect(response.status).toBe(202);
    return (await response.json()).invitationId as string;
  };

  it('RED: missing, null, foreign or conflicting signals are refused', async () => {
    const { issuer, workspaceId } = await setupAdmin();
    const token = issuer.sessionToken!;
    const body = { email: 'cedric@example.com', workspace: workspaceId, role: 'viewer' };
    const attempt = (headers: Record<string, string>) =>
      authenticatedRequest(app, 'POST', '/api/v1/invitations', token, body, {
        'Idempotency-Key': randomUUID(), ...headers });
    for (const headers of [
      {},
      { Origin: 'null', 'Sec-Fetch-Site': 'same-origin' },
      { Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site' },
      { Origin: 'http://localhost', 'Sec-Fetch-Site': 'cross-site' },
      { Origin: 'http://localhost', 'Sec-Fetch-Site': 'same-site' },
      { Origin: 'https://app.sent-tech.ca', 'Sec-Fetch-Site': 'same-origin' },
    ]) {
      const response = await attempt(headers);
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: { code: 'forbidden' } });
    }
  });

  it('RED: exact receiving origin with same-origin fetch site passes', async () => {
    const { issuer, workspaceId } = await setupAdmin();
    const invitationId = await issue(issuer.sessionToken!, workspaceId);
    const view = await authenticatedRequest(app, 'GET', `/api/v1/invitations/${invitationId}`,
      issuer.sessionToken!, undefined, SAME_ORIGIN);
    expect(view.status).toBe(200);
    const bare = await authenticatedRequest(app, 'GET', `/api/v1/invitations/${invitationId}`, issuer.sessionToken!);
    expect(bare.status).toBe(403);
  });
});
