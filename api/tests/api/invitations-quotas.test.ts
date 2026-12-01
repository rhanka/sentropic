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

describe('A9 invite quotas under parallel issuers', () => {
  afterEach(async () => {
    await cleanupAuthData();
  });

  it('RED: eleventh issue in the actor hour is rate limited', async () => {
    const suffix = createTestId();
    const issuer = await createAuthenticatedUser('editor', `issuer-a9-${suffix}@example.com`);
    const workspaceId = `ws-invite-a9-${suffix}`;
    await db.insert(workspaces).values({ id: workspaceId, ownerUserId: issuer.id, name: 'Quotas', type: 'ai-priorities' });
    await enrolCmWorkspace({ workspaceId, tenantId: PLATFORM_TENANT_ID });
    await putCmWorkspaceMember(workspaceId, issuer.id, 'admin');
    const results = await Promise.all(Array.from({ length: 11 }, (_, index) =>
      authenticatedRequest(app, 'POST', '/api/v1/invitations', issuer.sessionToken!,
        { email: `recipient-${index}-${suffix}@example.com`, workspace: workspaceId, role: 'viewer' },
        { 'Idempotency-Key': randomUUID(), ...SAME_ORIGIN })));
    const accepted = results.filter(response => response.status === 202);
    const limited = results.filter(response => response.status === 429);
    expect(accepted).toHaveLength(10);
    expect(limited).toHaveLength(1);
  });

  it('RED: fourth invite to the same recipient in a day is rate limited', async () => {
    const suffix = createTestId();
    const issuer = await createAuthenticatedUser('editor', `issuer-a9b-${suffix}@example.com`);
    const workspaceId = `ws-invite-a9b-${suffix}`;
    await db.insert(workspaces).values({ id: workspaceId, ownerUserId: issuer.id, name: 'Quotas', type: 'ai-priorities' });
    await enrolCmWorkspace({ workspaceId, tenantId: PLATFORM_TENANT_ID });
    await putCmWorkspaceMember(workspaceId, issuer.id, 'admin');
    const statuses: number[] = [];
    for (let index = 0; index < 4; index += 1) {
      const response = await authenticatedRequest(app, 'POST', '/api/v1/invitations', issuer.sessionToken!,
        { email: `same-${suffix}@example.com`, workspace: workspaceId, role: 'viewer' },
        { 'Idempotency-Key': randomUUID(), ...SAME_ORIGIN });
      statuses.push(response.status);
    }
    expect(statuses).toEqual([202, 202, 202, 429]);
  });
});
