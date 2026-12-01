import { describe, expect, it, afterEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import { app } from '../../src/app';
import { authenticatedRequest, createAuthenticatedUser, cleanupAuthData } from '../utils/auth-helper';
import { db } from '../../src/db/client';
import { inviteOffers, workspaces } from '../../src/db/schema';
import { eq } from 'drizzle-orm';
import { createTestId } from '../utils/test-helpers';
import { enrolCmWorkspace, putCmWorkspaceMember } from '../../src/services/identity/cm-tenancy';
import { PLATFORM_TENANT_ID } from '../../src/services/workspace-service';

// The in-process client sends no Host; tests present the ingress triple explicitly.
const SAME_ORIGIN = { Host: 'localhost', Origin: 'http://localhost', 'Sec-Fetch-Site': 'same-origin' };

describe('A11 authorized status and revoke with commit race', () => {
  afterEach(async () => {
    await cleanupAuthData();
  });

  const setupIssuer = async (suffix: string) => {
    const issuer = await createAuthenticatedUser('editor', `issuer-a11-${suffix}@example.com`);
    const workspaceId = `ws-invite-a11-${suffix}`;
    await db.insert(workspaces).values({ id: workspaceId, ownerUserId: issuer.id, name: 'Status', type: 'ai-priorities' });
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

  it('RED: issuer reads status and revokes with terminal replay', async () => {
    const suffix = createTestId();
    const { issuer, workspaceId } = await setupIssuer(suffix);
    const invitationId = await issue(issuer.sessionToken!, workspaceId);

    const status = await authenticatedRequest(app, 'GET', `/api/v1/invitations/${invitationId}`, issuer.sessionToken!, undefined, SAME_ORIGIN);
    expect(status.status).toBe(200);
    const view = await status.json();
    expect(view).toMatchObject({ invitationId, workspace: workspaceId, status: 'queued', delivery: 'queued' });

    const revoke = await authenticatedRequest(app, 'DELETE', `/api/v1/invitations/${invitationId}`, issuer.sessionToken!, undefined, SAME_ORIGIN);
    expect(revoke.status).toBe(204);
    const replay = await authenticatedRequest(app, 'DELETE', `/api/v1/invitations/${invitationId}`, issuer.sessionToken!, undefined, SAME_ORIGIN);
    expect(replay.status).toBe(204);
    const after = await authenticatedRequest(app, 'GET', `/api/v1/invitations/${invitationId}`, issuer.sessionToken!, undefined, SAME_ORIGIN);
    expect((await after.json()).status).toBe('revoked');
  });

  it('RED: strangers see 404 and committing grants refuse revoke', async () => {
    const suffix = createTestId();
    const { issuer, workspaceId } = await setupIssuer(suffix);
    const invitationId = await issue(issuer.sessionToken!, workspaceId);
    const guest = await createAuthenticatedUser('guest', `guest-a11-${suffix}@example.com`);

    expect((await authenticatedRequest(app, 'GET', `/api/v1/invitations/${invitationId}`, guest.sessionToken!, undefined, SAME_ORIGIN)).status).toBe(404);
    expect((await authenticatedRequest(app, 'GET', '/api/v1/invitations/00000000-0000-4000-8000-000000000000', issuer.sessionToken!, undefined, SAME_ORIGIN)).status).toBe(404);

    await db.update(inviteOffers).set({ state: 'committing' }).where(eq(inviteOffers.id, invitationId));
    const refused = await authenticatedRequest(app, 'DELETE', `/api/v1/invitations/${invitationId}`, issuer.sessionToken!, undefined, SAME_ORIGIN);
    expect(refused.status).toBe(409);
    expect((await refused.json()).error.code).toBe('grant_committed');
  });
});
