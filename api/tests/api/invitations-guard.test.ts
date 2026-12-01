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

describe('A10 workspace guard for issue', () => {
  afterEach(async () => {
    await cleanupAuthData();
  });

  const setupWorkspace = async (ownerId: string, suffix: string, type = 'ai-priorities') => {
    const workspaceId = `ws-guard-${suffix}`;
    await db.insert(workspaces).values({ id: workspaceId, ownerUserId: ownerId, name: 'Guard', type });
    await enrolCmWorkspace({ workspaceId, tenantId: PLATFORM_TENANT_ID });
    return workspaceId;
  };

  it('RED: guest cannot issue even on an enrolled workspace', async () => {
    const suffix = createTestId();
    const guest = await createAuthenticatedUser('guest', `guest-a10-${suffix}@example.com`);
    const workspaceId = await setupWorkspace(guest.id, suffix);
    const response = await authenticatedRequest(app, 'POST', '/api/v1/invitations', guest.sessionToken!,
      { email: 'cedric@example.com', workspace: workspaceId, role: 'viewer' }, { 'Idempotency-Key': randomUUID(), ...SAME_ORIGIN });
    expect(response.status).toBe(403);
  });

  it('RED: editor without workspace admin cannot issue', async () => {
    const suffix = createTestId();
    const editor = await createAuthenticatedUser('editor', `editor-a10-${suffix}@example.com`);
    const workspaceId = await setupWorkspace(editor.id, suffix);
    const response = await authenticatedRequest(app, 'POST', '/api/v1/invitations', editor.sessionToken!,
      { email: 'cedric@example.com', workspace: workspaceId, role: 'viewer' }, { 'Idempotency-Key': randomUUID(), ...SAME_ORIGIN });
    expect(response.status).toBe(403);
  });

  it('RED: neutral workspaces never issue', async () => {
    const suffix = createTestId();
    const editor = await createAuthenticatedUser('editor', `editor-a10n-${suffix}@example.com`);
    const workspaceId = await setupWorkspace(editor.id, suffix, 'neutral');
    await putCmWorkspaceMember(workspaceId, editor.id, 'admin');
    const response = await authenticatedRequest(app, 'POST', '/api/v1/invitations', editor.sessionToken!,
      { email: 'cedric@example.com', workspace: workspaceId, role: 'viewer' }, { 'Idempotency-Key': randomUUID(), ...SAME_ORIGIN });
    expect(response.status).toBe(403);
  });

  it('workspace admin on an enrolled workspace can issue', async () => {
    const suffix = createTestId();
    const editor = await createAuthenticatedUser('editor', `editor-a10y-${suffix}@example.com`);
    const workspaceId = await setupWorkspace(editor.id, suffix);
    await putCmWorkspaceMember(workspaceId, editor.id, 'admin');
    const response = await authenticatedRequest(app, 'POST', '/api/v1/invitations', editor.sessionToken!,
      { email: 'cedric@example.com', workspace: workspaceId, role: 'viewer' }, { 'Idempotency-Key': randomUUID(), ...SAME_ORIGIN });
    expect(response.status).toBe(202);
  });
});
