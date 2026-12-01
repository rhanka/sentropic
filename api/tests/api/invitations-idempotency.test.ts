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

describe('A8 invite idempotency and supersession', () => {
  afterEach(async () => {
    await cleanupAuthData();
  });

  it('RED: same key and body replays the original 202', async () => {
    const suffix = createTestId();
    const issuer = await createAuthenticatedUser('editor', `issuer-a8-${suffix}@example.com`);
    const workspaceId = `ws-invite-a8-${suffix}`;
    await db.insert(workspaces).values({ id: workspaceId, ownerUserId: issuer.id, name: 'Invite tile', type: 'ai-priorities' });
    await enrolCmWorkspace({ workspaceId, tenantId: PLATFORM_TENANT_ID });
    await putCmWorkspaceMember(workspaceId, issuer.id, 'admin');
    const body = { email: 'cedric@example.com', workspace: workspaceId, role: 'viewer' };
    const key = randomUUID();

    const first = await authenticatedRequest(app, 'POST', '/api/v1/invitations', issuer.sessionToken!, body, { 'Idempotency-Key': key, ...SAME_ORIGIN });
    expect(first.status).toBe(202);
    const firstJson = await first.json();
    expect(firstJson.status).toBe('queued');

    const replay = await authenticatedRequest(app, 'POST', '/api/v1/invitations', issuer.sessionToken!, body, { 'Idempotency-Key': key, ...SAME_ORIGIN });
    expect(replay.status).toBe(202);
    expect(await replay.json()).toEqual(firstJson);

    const conflict = await authenticatedRequest(app, 'POST', '/api/v1/invitations', issuer.sessionToken!,
      { ...body, role: 'editor' }, { 'Idempotency-Key': key, ...SAME_ORIGIN });
    expect(conflict.status).toBe(409);

    const second = await authenticatedRequest(app, 'POST', '/api/v1/invitations', issuer.sessionToken!,
      body, { 'Idempotency-Key': randomUUID(), ...SAME_ORIGIN });
    expect(second.status).toBe(202);
    expect((await second.json()).invitationId).not.toBe(firstJson.invitationId);
  });
});
