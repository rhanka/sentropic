import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { eq, inArray, like, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db, pool } from '../../src/db/client';
import queueRouter from '../../src/routes/namespaces/workflows-queue';
import { sessionWorkspaceBindings } from '../../src/db/control-schema';
import {
  agentDefinitions, viewTemplates, workflowDefinitions,
  workflowDefinitionTasks, workspaces, workspaceTypeWorkflows,
} from '../../src/db/schema';
import {
  createCmTenant, enrolCmWorkspace, findCmTenant, findCmWorkspace, listCmWorkspaceMembers, listCmWorkspacesForTenant,
  putCmWorkspaceMember, setCmMembershipState, setCmTenantStatus,
} from '../../src/services/identity/cm-tenancy';
import { updateCmUser } from '../../src/services/identity/cm-users';
import {
  cmDeleteTenantMembershipsForUser, cmDeleteTenants, cmDeleteWorkspaceMembers,
} from '../utils/cm-identity-test-store';
import {
  createDrizzleBindingStore,
  SessionWorkspaceService,
} from '../../src/services/cluster-mesh/session-workspace';
import { listWorkspaceSessions } from '../../src/services/chat/session-turn-wiring';
import { cleanupAuthData, createAuthenticatedUser, type TestUser } from '../utils/auth-helper';

const TENANT_A = 'sess-adopt-tenant-a';
const TENANT_B = 'sess-adopt-tenant-b';
const sessionIds = [
  'sess-adopt-1', 'sess-adopt-2', 'sess-adopt-3', 'sess-adopt-4',
  'sess-adopt-5', 'sess-adopt-6', 'sess-adopt-7', 'sess-adopt-8',
  'sess-adopt-9', 'sess-adopt-10', 'sess-adopt-11', 'sess-adopt-12',
  'sess-adopt-13', 'sess-adopt-14', 'sess-adopt-15', 'sess-adopt-16',
  'sess-adopt-17', 'sess-adopt-18', 'sess-adopt-19', 'sess-adopt-20',
  'sess-adopt-21', 'sess-adopt-22', 'sess-adopt-23', 'sess-adopt-24',
  'sess-adopt-25', 'sess-adopt-26', 'sess-adopt-27', 'sess-adopt-28',
  'sess-adopt-29', 'sess-adopt-30',
];

// One-shot forced-interleave hooks for API race tests:
// 1. `accessHook` triggers inside `hasWorkspaceRole` (testing rights resolution races: detach/get).
// 2. `interleaveHook` triggers before the mutation transaction (after the Phase A rights read,
//    immediately before the Postgres CAS UPDATE, testing CAS-lost and post-CAS re-authorization).
const accessHook = vi.hoisted(() => ({ current: null as null | (() => Promise<void>) }));
const interleaveHook = { current: null as null | (() => Promise<void>) };

vi.mock('../../src/services/workspace-access', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../../src/services/workspace-access')>();
  return {
    ...mod,
    hasWorkspaceRole: async (...args: Parameters<typeof mod.hasWorkspaceRole>) => {
      const hook = accessHook.current;
      if (hook) {
        accessHook.current = null;
        await hook();
      }
      return mod.hasWorkspaceRole(...args);
    },
  };
});

describe('session adoption workspace binding', () => {
  let user: TestUser;
  let workspaceId: string;

  beforeEach(async () => {
    await db.delete(sessionWorkspaceBindings)
      .where(inArray(sessionWorkspaceBindings.sessionId, sessionIds));
    await db.execute(sql`DELETE FROM control.session_turn_adoptions
      WHERE session_id LIKE 'sess-adopt-%'`);
    user = await createAuthenticatedUser('editor');
    if (!(await findCmTenant(TENANT_A))) await createCmTenant({ tenantId: TENANT_A, slug: TENANT_A });
    if (!(await findCmTenant(TENANT_B))) await createCmTenant({ tenantId: TENANT_B, slug: TENANT_B });
    await setCmMembershipState(user.id, TENANT_A, { status: 'approved', role: 'member', decidedBy: user.id });
    workspaceId = crypto.randomUUID();
    await db.insert(workspaces).values({
      id: workspaceId, name: 'Adopted code project', type: 'code',
    });
    await enrolCmWorkspace({ workspaceId, tenantId: TENANT_A });
    await putCmWorkspaceMember(workspaceId, user.id, 'admin');
  });

  afterEach(async () => {
    accessHook.current = null;
    interleaveHook.current = null;
    await db.delete(sessionWorkspaceBindings)
      .where(like(sessionWorkspaceBindings.sessionId, 'sess-adopt-%'));
    await db.execute(sql`DELETE FROM control.session_turn_adoptions
      WHERE session_id LIKE 'sess-adopt-%'`);
    const cmTenantWorkspaces = [
      ...(await listCmWorkspacesForTenant(TENANT_A)),
      ...(await listCmWorkspacesForTenant(TENANT_B)),
    ];
    const wsIds = cmTenantWorkspaces.map((w) => w.workspaceId);
    if (user.workspaceId) wsIds.push(user.workspaceId);
    if (wsIds.length > 0) {
      const wfRows = await db.select({ id: workflowDefinitions.id }).from(workflowDefinitions)
        .where(inArray(workflowDefinitions.workspaceId, wsIds));
      const wfIds = wfRows.map((w) => w.id);
      if (wfIds.length > 0) {
        await db.delete(workflowDefinitionTasks)
          .where(inArray(workflowDefinitionTasks.workflowDefinitionId, wfIds));
        await db.delete(workspaceTypeWorkflows)
          .where(inArray(workspaceTypeWorkflows.workflowDefinitionId, wfIds));
      }
      await db.delete(workflowDefinitions).where(inArray(workflowDefinitions.workspaceId, wsIds));
      await db.delete(agentDefinitions).where(inArray(agentDefinitions.workspaceId, wsIds));
      await db.delete(viewTemplates).where(inArray(viewTemplates.workspaceId, wsIds));
      await Promise.all(wsIds.map((id) => cmDeleteWorkspaceMembers(id)));
      await db.delete(workspaces).where(inArray(workspaces.id, wsIds));
    }
    await cmDeleteTenantMembershipsForUser(user.id);
    await cmDeleteTenants([TENANT_A, TENANT_B]);
    await cleanupAuthData();
  });

  it('should attach an existing workspace durably', async () => {
    const service = new SessionWorkspaceService();
    const binding = await service.adopt({
      sessionId: 'sess-adopt-1', tenantId: TENANT_A,
      principalId: user.id, workspaceId,
    });
    expect(binding).toMatchObject({ sessionId: 'sess-adopt-1', workspaceId, status: 'attached' });
    await expect(service.get('sess-adopt-1', TENANT_A, user.id)).resolves.toMatchObject({ workspaceId });
  });

  it.each(['account', 'tenant'] as const)('rejects current %s suspension across every binding operation', async target => {
    const service = new SessionWorkspaceService();
    const input = { sessionId: 'sess-adopt-1', tenantId: TENANT_A, principalId: user.id, workspaceId };
    const original = await service.adopt(input);
    if (target === 'tenant') await setCmTenantStatus(TENANT_A, 'suspended');
    else await updateCmUser(user.id, { accountStatus: 'disabled_by_admin', disabledAt: new Date(), disabledReason: 'test' });
    for (const operation of [
      () => service.adopt(input),
      () => service.detach(input.sessionId, TENANT_A, user.id),
      () => service.end(input.sessionId, TENANT_A, user.id),
      () => service.get(input.sessionId, TENANT_A, user.id),
    ]) await expect(operation()).rejects.toMatchObject({ code: 'workspace_rights_refused' });
    const [persisted] = await db.select().from(sessionWorkspaceBindings)
      .where(eq(sessionWorkspaceBindings.sessionId, input.sessionId));
    expect(persisted).toMatchObject({ status: 'attached', version: original.version, workspaceId });
  });

  it('should create and attach a new code workspace', async () => {
    const service = new SessionWorkspaceService();
    const binding = await service.adopt({
      sessionId: 'sess-adopt-2', tenantId: TENANT_A,
      principalId: user.id, create: { name: 'Fresh code project', type: 'code' },
    });
    expect(binding.status).toBe('attached');
    const [ws] = await db.select().from(workspaces).where(eq(workspaces.id, binding.workspaceId));
    expect(ws?.id).toBe(binding.workspaceId);
    expect((await findCmWorkspace(binding.workspaceId))?.tenantId).toBe(TENANT_A);
  });

  it('should stay idempotent when adopting twice', async () => {
    const service = new SessionWorkspaceService();
    const first = await service.adopt({
      sessionId: 'sess-adopt-3', tenantId: TENANT_A, principalId: user.id, workspaceId,
    });
    const second = await service.adopt({
      sessionId: 'sess-adopt-3', tenantId: TENANT_A, principalId: user.id, workspaceId,
    });
    expect(second.bindingId).toBe(first.bindingId);
  });

  it('keeps the control journal structurally ordered and carrying 0009', () => {
    // Recalage rule (see BRANCH.md): contiguous idx, strictly increasing
    // `when`, no future timestamps. 0009 must be present but is NOT pinned
    // as last: later migrations may follow it without breaking this test.
    const journal = JSON.parse(readFileSync(join(process.cwd(), 'drizzle/control/meta/_journal.json'), 'utf8')) as {
      entries: Array<{ idx: number; when: number; tag: string }>;
    };
    const { entries } = journal;
    expect(entries.length).toBeGreaterThan(0);
    entries.forEach((entry, index) => {
      expect(entry.idx).toBe(index);
      if (index > 0) expect(entry.when).toBeGreaterThan(entries[index - 1]!.when);
      expect(entry.when).toBeLessThanOrEqual(Date.now());
    });
    expect(entries.map((entry) => entry.tag)).toContain('0009_session_workspace_bindings');
  });

  it('should keep the project and history after detach and end', async () => {
    const service = new SessionWorkspaceService();
    await service.adopt({
      sessionId: 'sess-adopt-4', tenantId: TENANT_A, principalId: user.id, workspaceId,
    });
    await service.detach('sess-adopt-4', TENANT_A, user.id);
    await service.adopt({
      sessionId: 'sess-adopt-5', tenantId: TENANT_A, principalId: user.id, workspaceId,
    });
    await service.end('sess-adopt-5', TENANT_A, user.id);
    const [ws] = await db.select().from(workspaces).where(eq(workspaces.id, workspaceId));
    expect(ws?.id).toBe(workspaceId);
  });

  it('should enforce workspace role on attach and refuse unauthorized member', async () => {
    const service = new SessionWorkspaceService();
    const viewer = await createAuthenticatedUser('guest');
    await setCmMembershipState(viewer.id, TENANT_A, { status: 'approved', role: 'member', decidedBy: viewer.id });
    await expect(service.adopt({
      sessionId: 'sess-adopt-7', tenantId: TENANT_A, principalId: viewer.id, workspaceId,
    })).rejects.toMatchObject({ code: 'workspace_rights_refused' });
  });

  it('should enforce rights on detach and end: refuse non-owner non-admin', async () => {
    const service = new SessionWorkspaceService();
    await service.adopt({ sessionId: 'sess-adopt-4', tenantId: TENANT_A, principalId: user.id, workspaceId });
    const outsider = await createAuthenticatedUser('editor');
    await setCmMembershipState(outsider.id, TENANT_A, { status: 'approved', role: 'member', decidedBy: outsider.id });
    await expect(service.detach('sess-adopt-4', TENANT_A, outsider.id)).rejects.toMatchObject({ code: 'workspace_rights_refused' });
    await expect(service.end('sess-adopt-4', TENANT_A, outsider.id)).rejects.toMatchObject({ code: 'workspace_rights_refused' });
  });

  it('should uniformize cross-tenant attach to workspace_not_found to prevent oracles', async () => {
    const service = new SessionWorkspaceService();
    await setCmMembershipState(user.id, TENANT_B, { status: 'approved', role: 'member', decidedBy: user.id });
    await expect(service.adopt({
      sessionId: 'sess-adopt-6', tenantId: TENANT_B, principalId: user.id, workspaceId,
    })).rejects.toMatchObject({ code: 'workspace_not_found' });
  });

  it('should grant admin membership and validate type/name on workspace creation', async () => {
    const service = new SessionWorkspaceService();
    const binding = await service.adopt({
      sessionId: 'sess-adopt-2', tenantId: TENANT_A, principalId: user.id,
      create: { name: 'Fresh code project', type: 'code' },
    });
    const membership = (await listCmWorkspaceMembers(binding.workspaceId)).find((m) => m.userId === user.id);
    expect(membership?.userId).toBe(user.id);
    expect(membership?.role).toBe('admin');
    await expect(service.adopt({
      sessionId: 'sess-adopt-7', tenantId: TENANT_A, principalId: user.id,
      create: { name: 'Neutral WS', type: 'neutral' },
    })).rejects.toMatchObject({ code: 'invalid_request' });
  });

  it('should refuse detach and end when principal is omitted', async () => {
    const service = new SessionWorkspaceService();
    await service.adopt({
      sessionId: 'sess-adopt-8', tenantId: TENANT_A, principalId: user.id, workspaceId,
    });
    const omitted = undefined as unknown as string;
    await expect(service.detach('sess-adopt-8', TENANT_A, omitted)).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(service.end('sess-adopt-8', TENANT_A, omitted)).rejects.toMatchObject({ code: 'invalid_request' });
  });

  it('should refuse get when principal is omitted', async () => {
    const service = new SessionWorkspaceService();
    await service.adopt({
      sessionId: 'sess-adopt-9', tenantId: TENANT_A, principalId: user.id, workspaceId,
    });
    await expect(service.get('sess-adopt-9', TENANT_A, undefined as unknown as string))
      .rejects.toMatchObject({ code: 'invalid_request' });
  });

  it('should check tenant membership before revealing binding existence', async () => {
    const service = new SessionWorkspaceService();
    await service.adopt({
      sessionId: 'sess-adopt-10', tenantId: TENANT_A, principalId: user.id, workspaceId,
    });
    const outsider = await createAuthenticatedUser('editor');
    await expect(service.detach('sess-adopt-unknown', TENANT_A, outsider.id))
      .rejects.toMatchObject({ code: 'workspace_rights_refused' });
    await expect(service.get('sess-adopt-10', TENANT_A, outsider.id))
      .rejects.toMatchObject({ code: 'workspace_rights_refused' });
  });

  it('should refuse cross-tenant adopt on a bound session without leaking the tenant', async () => {
    const service = new SessionWorkspaceService();
    await service.adopt({
      sessionId: 'sess-adopt-11', tenantId: TENANT_A, principalId: user.id, workspaceId,
    });
    await setCmMembershipState(user.id, TENANT_B, { status: 'approved', role: 'member', decidedBy: user.id });
    await expect(service.adopt({
      sessionId: 'sess-adopt-11', tenantId: TENANT_B, principalId: user.id,
      create: { name: 'Probe code project', type: 'code' },
    })).rejects.toMatchObject({ code: 'session_already_attached' });
  });

  it('should refuse workspace creation via adoption for global guest role', async () => {
    const service = new SessionWorkspaceService();
    const guest = await createAuthenticatedUser('guest');
    await setCmMembershipState(guest.id, TENANT_A, { status: 'approved', role: 'member', decidedBy: guest.id });
    await expect(service.adopt({
      sessionId: 'sess-adopt-12', tenantId: TENANT_A, principalId: guest.id,
      create: { name: 'Guest code project', type: 'code' },
    })).rejects.toMatchObject({ code: 'workspace_rights_refused' });
  });

  it('should seed workflows and views like canonical creation on adopt-create', async () => {
    const service = new SessionWorkspaceService();
    const binding = await service.adopt({
      sessionId: 'sess-adopt-13', tenantId: TENANT_A, principalId: user.id,
      create: { name: 'Seeded code project', type: 'code' },
    });
    const flows = await db.select({ id: workflowDefinitions.id }).from(workflowDefinitions)
      .where(eq(workflowDefinitions.workspaceId, binding.workspaceId));
    expect(flows.length).toBeGreaterThan(0);
    const views = await db.select({ id: viewTemplates.id }).from(viewTemplates)
      .where(eq(viewTemplates.workspaceId, binding.workspaceId));
    expect(views.length).toBeGreaterThan(0);
  });

  it('should emit workspace creation notifications on adopt-create', async () => {
    // m5/m3: observes NOTIFY emission directly (LISTEN on both channels),
    // asserts both payloads carry the created workspace id, and unlistens.
    const client = await pool.connect();
    const seen: Array<{ channel: string; payload: string }> = [];
    let resolveListener: (() => void) | null = null;
    const notificationHandler = (msg: { channel: string; payload?: string }) => {
      seen.push({ channel: msg.channel, payload: msg.payload ?? '' });
      if (resolveListener) resolveListener();
    };
    try {
      client.on('notification', notificationHandler);
      await client.query('LISTEN workspace_events');
      await client.query('LISTEN workspace_membership_events');

      const service = new SessionWorkspaceService();
      const binding = await service.adopt({
        sessionId: 'sess-adopt-25', tenantId: TENANT_A, principalId: user.id,
        create: { name: 'Notified code project', type: 'code' },
      });

      const hasBoth = () =>
        seen.some((s) => s.channel === 'workspace_events' && s.payload.includes(binding.workspaceId))
        && seen.some((s) => s.channel === 'workspace_membership_events' && s.payload.includes(binding.workspaceId));

      if (!hasBoth()) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 3000);
          resolveListener = () => {
            if (hasBoth()) {
              clearTimeout(timer);
              resolve();
            }
          };
        });
      }

      // Assert both channels delivered notifications specific to the created workspace.
      const wsEvents = seen
        .filter((s) => s.channel === 'workspace_events' && s.payload.includes(binding.workspaceId))
        .map((s) => JSON.parse(s.payload));
      expect(wsEvents.length).toBeGreaterThanOrEqual(1);
      expect(wsEvents[0].workspace_id).toBe(binding.workspaceId);
      expect(wsEvents[0].data?.action).toBe('created');

      const memberEvents = seen
        .filter((s) => s.channel === 'workspace_membership_events' && s.payload.includes(binding.workspaceId))
        .map((s) => JSON.parse(s.payload));
      expect(memberEvents.length).toBeGreaterThanOrEqual(1);
      expect(memberEvents[0].workspace_id).toBe(binding.workspaceId);
      expect(memberEvents[0].user_id).toBe(user.id);
      expect(memberEvents[0].data?.action).toBe('added');
      expect(memberEvents[0].data?.role).toBe('admin');
    } finally {
      client.removeListener('notification', notificationHandler);
      await client.query('UNLISTEN *').catch(() => {});
      client.release();
    }
  });

  it('should enforce editor threshold on attach for workspace members', async () => {
    const service = new SessionWorkspaceService();
    const member = await createAuthenticatedUser('editor');
    await setCmMembershipState(member.id, TENANT_A, { status: 'approved', role: 'member', decidedBy: member.id });
    await putCmWorkspaceMember(workspaceId, member.id, 'viewer');
    const attempt = {
      sessionId: 'sess-adopt-14', tenantId: TENANT_A, principalId: member.id, workspaceId,
    };
    await expect(service.adopt(attempt)).rejects.toMatchObject({ code: 'workspace_rights_refused' });
    await putCmWorkspaceMember(workspaceId, member.id, 'commenter');
    await expect(service.adopt(attempt)).rejects.toMatchObject({ code: 'workspace_rights_refused' });
    await putCmWorkspaceMember(workspaceId, member.id, 'editor');
    await expect(service.adopt(attempt)).resolves.toMatchObject({ status: 'attached' });
  });

  it('should allow a tenant admin to detach a session they do not own', async () => {
    const service = new SessionWorkspaceService();
    await service.adopt({
      sessionId: 'sess-adopt-15', tenantId: TENANT_A, principalId: user.id, workspaceId,
    });
    const admin = await createAuthenticatedUser('editor');
    await setCmMembershipState(admin.id, TENANT_A, { status: 'approved', role: 'admin', decidedBy: admin.id });
    await expect(service.detach('sess-adopt-15', TENANT_A, admin.id))
      .resolves.toMatchObject({ status: 'detached' });
  });

  it('should keep ended sessions immutable via the API', async () => {
    const service = new SessionWorkspaceService();
    await service.adopt({
      sessionId: 'sess-adopt-16', tenantId: TENANT_A, principalId: user.id, workspaceId,
    });
    await service.end('sess-adopt-16', TENANT_A, user.id);
    await expect(service.adopt({
      sessionId: 'sess-adopt-16', tenantId: TENANT_A, principalId: user.id, workspaceId,
    })).rejects.toMatchObject({ code: 'session_ended' });
    await expect(service.detach('sess-adopt-16', TENANT_A, user.id))
      .rejects.toMatchObject({ code: 'session_ended' });
    const [ws] = await db.select().from(workspaces).where(eq(workspaces.id, workspaceId));
    expect(ws?.id).toBe(workspaceId);
  });

  it('should return the already-ended binding on a second end (idempotent)', async () => {
    const service = new SessionWorkspaceService();
    await service.adopt({
      sessionId: 'sess-adopt-23', tenantId: TENANT_A, principalId: user.id, workspaceId,
    });
    const first = await service.end('sess-adopt-23', TENANT_A, user.id);
    expect(first.status).toBe('ended');
    // Replaying `end` after a timeout must return the ended binding, not an error.
    const second = await service.end('sess-adopt-23', TENANT_A, user.id);
    expect(second).toMatchObject({
      bindingId: first.bindingId, status: 'ended', version: first.version,
    });
  });

  it('should reject concurrent end when CAS loses the race and allow idempotent retry (forced interleave)', async () => {
    // Deterministic m1: forced interleave where concurrent end commits between
    // the domain read and the Postgres CAS update. Outer end passes version and
    // status pre-checks (expectedVersion 1), but loses the Postgres CAS UPDATE.
    // It re-authorizes against the winning state (ended v2) post-CAS and fails
    // closed with session_not_attached.
    const service = new SessionWorkspaceService(undefined, {
      beforeMutation: async () => {
        const hook = interleaveHook.current;
        if (hook) {
          interleaveHook.current = null;
          await hook();
        }
      },
    });
    await service.adopt({
      sessionId: 'sess-adopt-29', tenantId: TENANT_A, principalId: user.id, workspaceId,
    });
    interleaveHook.current = async () => {
      const inner = new SessionWorkspaceService();
      await inner.end('sess-adopt-29', TENANT_A, user.id);
    };
    await expect(service.end('sess-adopt-29', TENANT_A, user.id)).rejects.toMatchObject({
      code: 'session_not_attached',
      message: expect.stringContaining('retry the end'),
    });
    // Idempotent replay with updated version returns the ended binding:
    const replay = await service.end('sess-adopt-29', TENANT_A, user.id);
    expect(replay.status).toBe('ended');
    expect(replay.version).toBe(2);
  });

  it('should refuse a stale end when concurrent race changes binding owner (forced interleave)', async () => {
    // Deterministic m1: forced interleave where concurrent race swaps workspace
    // and owner between the domain read and the Postgres CAS update.
    // Outer end is invoked by original user (wsA, regularUser); before CAS,
    // inner sequence detaches wsA and adopts workspaceB with userB (v3).
    // Outer loses Postgres CAS, re-authorizes against workspaceB/userB post-CAS,
    // and rejects with workspace_rights_refused.
    const regularUser = await createAuthenticatedUser('editor');
    await setCmMembershipState(regularUser.id, TENANT_A, { status: 'approved', role: 'member', decidedBy: regularUser.id });
    await putCmWorkspaceMember(workspaceId, regularUser.id, 'editor');
    const service = new SessionWorkspaceService(undefined, {
      beforeMutation: async () => {
        const hook = interleaveHook.current;
        if (hook) {
          interleaveHook.current = null;
          await hook();
        }
      },
    });
    await service.adopt({
      sessionId: 'sess-adopt-30', tenantId: TENANT_A, principalId: regularUser.id, workspaceId,
    });
    const userB = await createAuthenticatedUser('editor');
    await setCmMembershipState(userB.id, TENANT_A, { status: 'approved', role: 'member', decidedBy: userB.id });
    const workspaceB = crypto.randomUUID();
    await db.insert(workspaces).values({
      id: workspaceB, name: 'Workspace B', type: 'code',
    });
    await enrolCmWorkspace({ workspaceId: workspaceB, tenantId: TENANT_A });
    await putCmWorkspaceMember(workspaceB, userB.id, 'admin');

    interleaveHook.current = async () => {
      const inner = new SessionWorkspaceService();
      await inner.detach('sess-adopt-30', TENANT_A, regularUser.id);
      await inner.adopt({
        sessionId: 'sess-adopt-30', tenantId: TENANT_A, principalId: userB.id, workspaceId: workspaceB,
      });
    };
    await expect(service.end('sess-adopt-30', TENANT_A, regularUser.id))
      .rejects.toMatchObject({ code: 'workspace_rights_refused' });

    // The re-attached binding remains intact: workspaceB, userB, attached, v3.
    await expect(service.get('sess-adopt-30', TENANT_A, userB.id)).resolves.toMatchObject({
      workspaceId: workspaceB, principalId: userB.id, status: 'attached', version: 3,
    });
  });

  it('should conflict concurrent adopts of different workspaces', async () => {
    const service = new SessionWorkspaceService();
    const secondWorkspaceId = crypto.randomUUID();
    await db.insert(workspaces).values({
      id: secondWorkspaceId, name: 'Second code project', type: 'code',
    });
    await enrolCmWorkspace({ workspaceId: secondWorkspaceId, tenantId: TENANT_A });
    await putCmWorkspaceMember(secondWorkspaceId, user.id, 'admin');
    const outcomes = await Promise.allSettled([
      service.adopt({ sessionId: 'sess-adopt-12', tenantId: TENANT_A, principalId: user.id, workspaceId }),
      service.adopt({
        sessionId: 'sess-adopt-12', tenantId: TENANT_A, principalId: user.id, workspaceId: secondWorkspaceId,
      }),
    ]);
    const fulfilled = outcomes.filter((o) => o.status === 'fulfilled');
    expect(fulfilled).toHaveLength(1);
    expect(fulfilled[0]).toMatchObject({ status: 'fulfilled', value: { status: 'attached' } });
    const rejected = outcomes.filter((o) => o.status === 'rejected');
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({ code: 'session_already_attached' });
  });

  it('should leave no orphan workspace when concurrent creates race', async () => {
    const service = new SessionWorkspaceService();
    const countTenantWorkspaces = async (): Promise<number> =>
      (await listCmWorkspacesForTenant(TENANT_A)).length;
    const before = await countTenantWorkspaces();
    const outcomes = await Promise.allSettled([
      service.adopt({
        sessionId: 'sess-adopt-13', tenantId: TENANT_A, principalId: user.id,
        create: { name: 'Race A project', type: 'code' },
      }),
      service.adopt({
        sessionId: 'sess-adopt-13', tenantId: TENANT_A, principalId: user.id,
        create: { name: 'Race B project', type: 'code' },
      }),
    ]);
    expect(outcomes.filter((o) => o.status === 'fulfilled')).toHaveLength(1);
    const rejected = outcomes.filter((o) => o.status === 'rejected');
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({ code: 'session_already_attached' });
    expect(await countTenantWorkspaces() - before).toBe(1);
  });

  it('should scope get to the tenant for approved members', async () => {
    const service = new SessionWorkspaceService();
    await service.adopt({
      sessionId: 'sess-adopt-9', tenantId: TENANT_A, principalId: user.id, workspaceId,
    });
    await setCmMembershipState(user.id, TENANT_B, { status: 'approved', role: 'member', decidedBy: user.id });
    await expect(service.get('sess-adopt-9', TENANT_A, user.id)).resolves.toMatchObject({ workspaceId });
    await expect(service.get('sess-adopt-9', TENANT_B, user.id)).resolves.toBeNull();
  });

  it('should recover the binding after restart', async () => {
    const before = new SessionWorkspaceService();
    await before.adopt({
      sessionId: 'sess-adopt-1', tenantId: TENANT_A, principalId: user.id, workspaceId,
    });
    const after = new SessionWorkspaceService();
    await expect(after.get('sess-adopt-1', TENANT_A, user.id)).resolves.toMatchObject({
      sessionId: 'sess-adopt-1', status: 'attached',
    });
  });

  it('should track monotonic version on bindings through state transitions', async () => {
    const service = new SessionWorkspaceService();
    const binding = await service.adopt({
      sessionId: 'sess-adopt-17', tenantId: TENANT_A, principalId: user.id, workspaceId,
    });
    expect((binding as { version?: number }).version).toBe(1);

    const detached = await service.detach('sess-adopt-17', TENANT_A, user.id);
    expect((detached as { version?: number }).version).toBe(2);

    const reattached = await service.adopt({
      sessionId: 'sess-adopt-17', tenantId: TENANT_A, principalId: user.id, workspaceId,
    });
    expect((reattached as { version?: number }).version).toBe(3);

    const ended = await service.end('sess-adopt-17', TENANT_A, user.id);
    expect((ended as { version?: number }).version).toBe(4);
  });

  it('should prevent ABA detach race from overwriting a re-attached workspace', async () => {
    const service = new SessionWorkspaceService();
    await service.adopt({
      sessionId: 'sess-adopt-18', tenantId: TENANT_A, principalId: user.id, workspaceId,
    });

    const userB = await createAuthenticatedUser('editor');
    await setCmMembershipState(userB.id, TENANT_A, { status: 'approved', role: 'member', decidedBy: userB.id });
    const workspaceB = crypto.randomUUID();
    await db.insert(workspaces).values({
      id: workspaceB, name: 'Workspace B', type: 'code',
    });
    await enrolCmWorkspace({ workspaceId: workspaceB, tenantId: TENANT_A });
    await putCmWorkspaceMember(workspaceB, userB.id, 'admin');

    // Interleave detach by user and re-attach by userB
    await service.detach('sess-adopt-18', TENANT_A, user.id);
    await service.adopt({
      sessionId: 'sess-adopt-18', tenantId: TENANT_A, principalId: userB.id, workspaceId: workspaceB,
    });

    // Stale detach from original user (who has no rights on workspace B) must be refused
    await expect(service.detach('sess-adopt-18', TENANT_A, user.id))
      .rejects.toMatchObject({ code: 'workspace_rights_refused' });

    // The current binding must still point to workspaceB and userB
    const current = await service.get('sess-adopt-18', TENANT_A, userB.id);
    expect(current?.workspaceId).toBe(workspaceB);
    expect(current?.principalId).toBe(userB.id);
    expect(current?.status).toBe('attached');
  });

  it('should refuse a stale workspace-admin detach after a re-attach (forced interleave)', async () => {
    // Deterministic m1: the interleave is forced inside `hasWorkspaceRole`
    // (no `Promise.allSettled` race). Mutation record: removing both
    // `expectedVersion: existing.version` and the `version === read + 1`
    // post-control from `detach` lets this detach workspaceB (no rejection).
    const service = new SessionWorkspaceService();
    await service.adopt({
      sessionId: 'sess-adopt-24', tenantId: TENANT_A, principalId: user.id, workspaceId,
    });
    // Workspace admin of wsA only (approved tenant member, not tenant admin).
    const workspaceAdmin = await createAuthenticatedUser('editor');
    await setCmMembershipState(workspaceAdmin.id, TENANT_A, { status: 'approved', role: 'member', decidedBy: workspaceAdmin.id });
    await putCmWorkspaceMember(workspaceId, workspaceAdmin.id, 'admin');
    const userB = await createAuthenticatedUser('editor');
    await setCmMembershipState(userB.id, TENANT_A, { status: 'approved', role: 'member', decidedBy: userB.id });
    const workspaceB = crypto.randomUUID();
    await db.insert(workspaces).values({
      id: workspaceB, name: 'Workspace B', type: 'code',
    });
    await enrolCmWorkspace({ workspaceId: workspaceB, tenantId: TENANT_A });
    await putCmWorkspaceMember(workspaceB, userB.id, 'admin');

    // Forced interleave: while the outer detach resolves rights on wsA, the
    // owner detaches wsA and userB re-attaches workspaceB (v3) first.
    accessHook.current = async () => {
      const inner = new SessionWorkspaceService();
      await inner.detach('sess-adopt-24', TENANT_A, user.id);
      await inner.adopt({
        sessionId: 'sess-adopt-24', tenantId: TENANT_A, principalId: userB.id, workspaceId: workspaceB,
      });
    };
    await expect(service.detach('sess-adopt-24', TENANT_A, workspaceAdmin.id))
      .rejects.toMatchObject({ code: 'session_not_attached' });

    // The re-attached binding is intact: workspaceB, userB, attached, v3.
    await expect(service.get('sess-adopt-24', TENANT_A, userB.id)).resolves.toMatchObject({
      workspaceId: workspaceB, principalId: userB.id, status: 'attached', version: 3,
    });
  });

  it('should never disclose a re-attached binding to an admin of the previous workspace', async () => {
    // Deterministic m2: same forced interleave through `get`. The caller
    // administers wsA only; the row moves to workspaceB mid-read, so `get`
    // must observe nothing (not the workspaceB binding with its principalId).
    const service = new SessionWorkspaceService();
    await service.adopt({
      sessionId: 'sess-adopt-26', tenantId: TENANT_A, principalId: user.id, workspaceId,
    });
    const workspaceAdmin = await createAuthenticatedUser('editor');
    await setCmMembershipState(workspaceAdmin.id, TENANT_A, { status: 'approved', role: 'member', decidedBy: workspaceAdmin.id });
    await putCmWorkspaceMember(workspaceId, workspaceAdmin.id, 'admin');
    const userB = await createAuthenticatedUser('editor');
    await setCmMembershipState(userB.id, TENANT_A, { status: 'approved', role: 'member', decidedBy: userB.id });
    const workspaceB = crypto.randomUUID();
    await db.insert(workspaces).values({
      id: workspaceB, name: 'Workspace B', type: 'code',
    });
    await enrolCmWorkspace({ workspaceId: workspaceB, tenantId: TENANT_A }).catch(() => {});
    await putCmWorkspaceMember(workspaceB, userB.id, 'admin');

    accessHook.current = async () => {
      const inner = new SessionWorkspaceService();
      await inner.detach('sess-adopt-26', TENANT_A, user.id);
      await inner.adopt({
        sessionId: 'sess-adopt-26', tenantId: TENANT_A, principalId: userB.id, workspaceId: workspaceB,
      });
    };
    await expect(service.get('sess-adopt-26', TENANT_A, workspaceAdmin.id)).resolves.toBeNull();
  });

  it('should reject a stale compareAndSet that differs only by version (pure ABA)', async () => {
    // Mutation record: removing `eq(sessionWorkspaceBindings.version, …)`
    // from the store WHERE lets this write through (returns true).
    const store = createDrizzleBindingStore(db);
    const service = new SessionWorkspaceService();
    await service.adopt({
      sessionId: 'sess-adopt-19', tenantId: TENANT_A, principalId: user.id, workspaceId,
    });
    const stale = await store.findBySession('sess-adopt-19');
    expect(stale?.version).toBe(1);
    // Concurrent commit advances ONLY the version (same status, workspace, principal).
    await db.update(sessionWorkspaceBindings).set({ version: 2 })
      .where(eq(sessionWorkspaceBindings.sessionId, 'sess-adopt-19'));
    const timestamp = new Date().toISOString();
    await expect(store.compareAndSet(stale!, {
      ...stale!, status: 'detached', version: 2, updatedAt: timestamp, detachedAt: timestamp,
    })).resolves.toBe(false);
  });

  it('returns the committed row from the conditional insert and fences replacement ids', async () => {
    const store = createDrizzleBindingStore(db);
    const sessionId = 'sess-adopt-29';
    const timestamp = new Date().toISOString();
    const row = { bindingId: crypto.randomUUID(), sessionId, version: 1, status: 'attached' as const,
      createdAt: timestamp, updatedAt: timestamp, tenantId: TENANT_A, workspaceId, principalId: user.id };
    await expect(store.compareAndSetReturning(null, row)).resolves.toMatchObject(row);
    await expect(store.compareAndSetReturning(null, row)).resolves.toBeNull();
    const replacementId = crypto.randomUUID();
    await db.update(sessionWorkspaceBindings).set({ bindingId: replacementId })
      .where(eq(sessionWorkspaceBindings.sessionId, sessionId));
    await expect(store.compareAndSetReturning(row, { ...row, version: 2 })).resolves.toBeNull();
    const replacement = { ...row, bindingId: replacementId };
    await expect(store.compareAndSetReturning(replacement, { ...replacement, version: 2 }))
      .resolves.toMatchObject({ bindingId: replacementId, version: 2 });
  });

  it('returns one committed transition and one retained result for concurrent adoption', async () => {
    const service = new SessionWorkspaceService();
    const input = { sessionId: 'sess-adopt-29', tenantId: TENANT_A, principalId: user.id, workspaceId };
    const results = await Promise.all([service.adoptWithResult(input), service.adoptWithResult(input)]);
    expect(results.map(result => result.transitioned).sort()).toEqual([false, true]);
    expect(results[0].binding).toEqual(results[1].binding);
    expect(results[0].binding).toMatchObject({ bindingId: expect.any(String), version: 1 });
  });

  it('reconciles a committed marker after a failed compensation using a fresh store', async () => {
    const { createSessionTurnAdoptionStore } = await import('../../src/services/chat/session-turn-adoption-store');
    const recovery = createSessionTurnAdoptionStore(db, {
      beforeCompareAndSet: async () => { throw new Error('connection terminated'); },
    });
    const service = new SessionWorkspaceService();
    const sessionId = 'sess-adopt-30';
    try {
      const { binding } = await service.adoptWithResult({ sessionId, tenantId: TENANT_A, principalId: user.id,
        workspaceId }, recovery.record);
      const timestamp = new Date().toISOString();
      const detached = { ...binding, status: 'detached' as const, updatedAt: timestamp,
        detachedAt: timestamp, version: binding.version + 1 };
      await expect(recovery.release(binding, detached)).rejects.toThrow('connection terminated');
      const fresh = createSessionTurnAdoptionStore(db);
      const bindings = createDrizzleBindingStore(db);
      await expect(fresh.adoptionState(binding)).resolves.toBe('pending');
      await expect(bindings.findBySession(sessionId)).resolves.toMatchObject({ status: 'attached', version: 1 });
      await fresh.reconcile(sessionId, new Date(0));
      await expect(fresh.adoptionState(binding)).resolves.toBe('pending');
      await fresh.reconcile(sessionId, new Date(Date.now() + 120_000));
      await expect(fresh.adoptionState(binding)).resolves.toBe('superseded');
      await expect(bindings.findBySession(sessionId)).resolves.toMatchObject({ status: 'detached', version: 2 });
    } finally {
      await db.execute(sql`DELETE FROM control.session_turn_adoptions WHERE workspace_id = ${workspaceId}`);
    }
  });

  it('keeps a committed pending adoption out of discovery until its owner settles it', async () => {
    const { createSessionTurnAdoptionStore } = await import('../../src/services/chat/session-turn-adoption-store');
    const recovery = createSessionTurnAdoptionStore(db);
    const service = new SessionWorkspaceService();
    const input = { sessionId: 'sess-adopt-30', tenantId: TENANT_A, principalId: user.id, workspaceId };
    const listed = () => listWorkspaceSessions(pool, { ...input, limit: 20 },
      () => ({ generationId: 'generation-test', status: 'active' }));
    try {
      await expect(service.adoptWithResult(input, async () => { throw new Error('marker write failed'); }))
        .rejects.toThrow('marker write failed');
      await expect(createDrizzleBindingStore(db).findBySession(input.sessionId)).resolves.toBeNull();
      const adopted = await service.adoptWithResult(input, recovery.record);
      // Another workspace is not this adoption: the exact identity decides, not the session alone.
      await expect(recovery.adoptionState({ ...adopted.binding, workspaceId: 'other-workspace' }))
        .resolves.toBe('superseded');
      const queue = new Hono().use(async (c, next) => {
        c.set('user', { workspaceId, userId: user.id, role: 'editor' });
        await next();
      }).route('/queue', queueRouter);
      expect.soft(await (await queue.request('/queue/jobs')).json()).toEqual([]);
      expect((await queue.request('/queue/purge-mine', { method: 'POST' })).status).toBe(200);
      // The marker lives outside the queue, so queue retention cannot reach it.
      await expect(recovery.adoptionState(adopted.binding)).resolves.toBe('pending');
      const retained = await service.adoptWithResult(input, recovery.record);
      expect(retained).toEqual({ binding: adopted.binding, transitioned: false });
      // A request that wrote nothing cannot settle another request's marker.
      await expect(recovery.settle({ binding: retained.binding, transitioned: false, fence: () => true }))
        .resolves.toBe('superseded');
      await expect(listed()).resolves.toEqual([]);
      await expect(recovery.settle({ binding: adopted.binding, transitioned: true, fence: () => true }))
        .resolves.toBe('settled');
      await expect(recovery.adoptionState(adopted.binding)).resolves.toBe('settled');
      await expect(listed()).resolves.toEqual([expect.objectContaining({ sessionId: input.sessionId })]);
    } finally {
      await db.execute(sql`DELETE FROM control.session_turn_adoptions WHERE workspace_id = ${workspaceId}`);
    }
  });

  // N9: the retained-binding decision is one snapshot — the attached row, its exact identity and
  // the absence of a marker for that identity — so a reconciliation landing mid-read can never be
  // read as settlement.
  it('decides settlement from one statement per read, and only for the exact identity', async () => {
    const { createSessionTurnAdoptionStore } = await import('../../src/services/chat/session-turn-adoption-store');
    const service = new SessionWorkspaceService();
    const input = { sessionId: 'sess-adopt-31', tenantId: TENANT_A, principalId: user.id, workspaceId };
    const counters = { statements: 0 };
    const counted = new Proxy(db, {
      get(target, property, receiver) {
        const value = Reflect.get(target, property, receiver);
        if (typeof value !== 'function') return value;
        return (...args: unknown[]) => {
          counters.statements += 1;
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    }) as typeof db;
    const adoptions = createSessionTurnAdoptionStore(counted);
    try {
      const { binding } = await service.adoptWithResult(input, adoptions.record);
      counters.statements = 0;
      await expect(adoptions.settledBinding(input.sessionId)).resolves.toBeNull();
      expect(counters.statements).toBe(1);
      counters.statements = 0;
      await expect(adoptions.adoptionState(binding)).resolves.toBe('pending');
      expect(counters.statements).toBe(1);
      // A marker for another version leaves this exact adoption settled, never the reverse.
      await db.execute(sql`UPDATE control.session_turn_adoptions SET binding_version = binding_version + 7,
        marker_id = marker_id || ':stale' WHERE workspace_id = ${workspaceId}`);
      await expect(adoptions.settledBinding(input.sessionId)).resolves.toMatchObject({ version: binding.version });
      await expect(adoptions.adoptionState(binding)).resolves.toBe('settled');
      // A detached successor is no binding to act on, even with no marker left for it.
      await db.update(sessionWorkspaceBindings).set({ status: 'detached', version: binding.version + 1 })
        .where(eq(sessionWorkspaceBindings.sessionId, input.sessionId));
      await expect(adoptions.settledBinding(input.sessionId)).resolves.toBeNull();
    } finally {
      await db.execute(sql`DELETE FROM control.session_turn_adoptions WHERE workspace_id = ${workspaceId}`);
    }
  });

  it('blocks the guarded renewal while the exact marker is pending and releases it after settlement', async () => {
    const { createSessionTurnAdoptionStore } = await import('../../src/services/chat/session-turn-adoption-store');
    const service = new SessionWorkspaceService();
    const input = { sessionId: 'sess-adopt-32', tenantId: TENANT_A, principalId: user.id, workspaceId };
    const adoptions = createSessionTurnAdoptionStore(db);
    try {
      const { binding } = await service.adoptWithResult(input, adoptions.record);
      const next = { ...binding, updatedAt: new Date().toISOString(), version: binding.version + 1 };
      await expect(adoptions.compareAndSetSettled(binding, next)).resolves.toBeNull();
      await expect(createDrizzleBindingStore(db).findBySession(input.sessionId))
        .resolves.toMatchObject({ version: binding.version });
      await expect(adoptions.settle({ binding, transitioned: true, fence: () => true })).resolves.toBe('settled');
      await expect(adoptions.compareAndSetSettled(binding, next)).resolves.toMatchObject({ version: next.version });
    } finally {
      await db.execute(sql`DELETE FROM control.session_turn_adoptions WHERE workspace_id = ${workspaceId}`);
    }
  });

  it('never answers a torn settlement while a reconciliation runs concurrently', async () => {
    const { createSessionTurnAdoptionStore } = await import('../../src/services/chat/session-turn-adoption-store');
    const service = new SessionWorkspaceService();
    const adoptions = createSessionTurnAdoptionStore(db);
    const input = { sessionId: 'sess-adopt-33', tenantId: TENANT_A, principalId: user.id, workspaceId };
    try {
      const { binding } = await service.adoptWithResult(input, adoptions.record);
      const at = new Date(Date.now() + 120_000);
      const reads = Array.from({ length: 8 }, () => adoptions.settledBinding(input.sessionId));
      const answers = await Promise.all([adoptions.reconcile(input.sessionId, at), ...reads]);
      const settledAnswers = answers.slice(1) as Array<{ version: number; status: string } | null>;
      // Every answer is a consistent snapshot: the attached adoption as it was written, or the row
      // the reconciliation left behind — never a row that mixes the two states.
      for (const answer of settledAnswers) {
        if (!answer) continue;
        expect([
          { status: 'attached', version: binding.version },
          { status: 'detached', version: binding.version + 1 },
        ].some(snapshot => snapshot.status === answer.status && snapshot.version === answer.version)).toBe(true);
      }
      await expect(createDrizzleBindingStore(db).findBySession(input.sessionId))
        .resolves.toMatchObject({ status: 'detached', version: binding.version + 1 });
    } finally {
      await db.execute(sql`DELETE FROM control.session_turn_adoptions WHERE workspace_id = ${workspaceId}`);
    }
  });

  // N10: the settlement is fenced — a cutover during settlement refuses the lease and keeps the
  // marker, so the attachment stays recoverable by the sweep.
  it('refuses settlement on a generation cutover and keeps the adoption recoverable', async () => {
    const { createSessionTurnAdoptionStore } = await import('../../src/services/chat/session-turn-adoption-store');
    const service = new SessionWorkspaceService();
    const adoptions = createSessionTurnAdoptionStore(db);
    const input = { sessionId: 'sess-adopt-34', tenantId: TENANT_A, principalId: user.id, workspaceId };
    try {
      const { binding } = await service.adoptWithResult(input, adoptions.record);
      let fenceCalls = 0;
      // The fence passes on entry and flips before the write the settlement would commit.
      const cutover = () => { fenceCalls += 1; return fenceCalls === 1; };
      await expect(adoptions.settle({ binding, transitioned: true, fence: cutover }))
        .resolves.toBe('stale_generation');
      expect(fenceCalls).toBeGreaterThan(1);
      await expect(adoptions.adoptionState(binding)).resolves.toBe('pending');
      await expect(createDrizzleBindingStore(db).findBySession(input.sessionId))
        .resolves.toMatchObject({ status: 'attached', version: binding.version });
      // The refused adoption is still the sweep's business.
      await adoptions.reconcile(input.sessionId, new Date(Date.now() + 120_000));
      await expect(createDrizzleBindingStore(db).findBySession(input.sessionId))
        .resolves.toMatchObject({ status: 'detached', version: binding.version + 1 });
      await expect(adoptions.adoptionState(binding)).resolves.toBe('superseded');
    } finally {
      await db.execute(sql`DELETE FROM control.session_turn_adoptions WHERE workspace_id = ${workspaceId}`);
    }
  });

  // N13: the fence is sampled again after the state read and after the marker delete, and a failed
  // sample ROLLS THE TRANSACTION BACK instead of returning from it, so a cutover that lands inside
  // either await can never commit the marker deletion it was supposed to prevent.
  it('rolls the marker deletion back when the cutover lands after the second fence sample', async () => {
    const { createSessionTurnAdoptionStore } = await import('../../src/services/chat/session-turn-adoption-store');
    const service = new SessionWorkspaceService();
    const adoptions = createSessionTurnAdoptionStore(db);
    const input = { sessionId: 'sess-adopt-41', tenantId: TENANT_A, principalId: user.id, workspaceId };
    try {
      const { binding } = await service.adoptWithResult(input, adoptions.record);
      let fenceCalls = 0;
      // The fence passes on entry, after the marker lock and after the state read, then flips: the
      // fourth sample only happens once the marker delete has been written.
      const cutover = () => { fenceCalls += 1; return fenceCalls <= 3; };
      await expect(adoptions.settle({ binding, transitioned: true, fence: cutover }))
        .resolves.toBe('stale_generation');
      expect(fenceCalls).toBe(4);
      // The deleted row is back: the marker the settlement wrote is still there and the exact
      // binding is untouched, so the adoption stays recoverable.
      const markers = await db.execute(sql`SELECT count(*)::int AS count
        FROM control.session_turn_adoptions WHERE session_id = ${input.sessionId}`);
      expect((markers.rows[0] as unknown as { count: number }).count).toBe(1);
      await expect(adoptions.adoptionState(binding)).resolves.toBe('pending');
      await expect(createDrizzleBindingStore(db).findBySession(input.sessionId))
        .resolves.toMatchObject({ status: 'attached', version: binding.version });
      // Recovery still owns the attachment: the sweep is what undoes it.
      await adoptions.reconcile(input.sessionId, new Date(Date.now() + 120_000));
      await expect(createDrizzleBindingStore(db).findBySession(input.sessionId))
        .resolves.toMatchObject({ status: 'detached', version: binding.version + 1 });
    } finally {
      await db.execute(sql`DELETE FROM control.session_turn_adoptions WHERE workspace_id = ${workspaceId}`);
    }
  });

  // N15: settlement takes the binding row lock after the marker lock and rechecks the exact
  // attached identity under it, so a concurrent detach or end commits either before that recheck
  // (and the settlement refuses) or after settlement committed — never between the identity read
  // and the marker delete.
  it.each(['detached', 'ended'] as const)(
    'waits for the binding row and refuses settlement when a concurrent %s commits underneath',
    async next => {
      const { createSessionTurnAdoptionStore } = await import('../../src/services/chat/session-turn-adoption-store');
      const service = new SessionWorkspaceService();
      const adoptions = createSessionTurnAdoptionStore(db);
      const sessionId = next === 'detached' ? 'sess-adopt-42' : 'sess-adopt-43';
      const input = { sessionId, tenantId: TENANT_A, principalId: user.id, workspaceId };
      const lockHoldMs = 500;
      const probeMs = 150;
      try {
        const { binding } = await service.adoptWithResult(input, adoptions.record);
        const timestamp = new Date().toISOString();
        const successor = { ...binding, status: next, updatedAt: timestamp,
          version: binding.version + 1,
          ...(next === 'detached' ? { detachedAt: timestamp } : { endedAt: timestamp }) };
        let holding = (): void => {};
        const locked = new Promise<void>(resolve => { holding = resolve; });
        // The canonical detach and end writers commit through this same version CAS: this one takes
        // the binding row first and commits its successor underneath the settlement.
        const writer = db.transaction(async tx => {
          await tx.execute(sql`SELECT binding_id FROM control.session_workspace_bindings
            WHERE session_id = ${sessionId} FOR UPDATE`);
          holding();
          await new Promise<void>(resolve => { setTimeout(resolve, lockHoldMs); });
          await createDrizzleBindingStore(tx).compareAndSet(binding, successor);
        });
        await locked;
        const settlement = adoptions.settle({ binding, transitioned: true, fence: () => true });
        const raced = await Promise.race([settlement,
          new Promise<null>(resolve => { setTimeout(() => resolve(null), probeMs); })]);
        // A settlement that answers while another writer holds the binding row never took that row.
        expect(raced).toBeNull();
        await writer;
        // The recheck runs under the lock and sees the successor that just committed.
        await expect(settlement).resolves.toBe('superseded');
        // Nothing was cleared on the strength of the stale read: the marker is still the sweep's.
        await expect(adoptions.adoptionState(binding)).resolves.toBe('superseded');
        const markers = await db.execute(sql`SELECT count(*)::int AS count
          FROM control.session_turn_adoptions WHERE session_id = ${sessionId}`);
        expect((markers.rows[0] as unknown as { count: number }).count).toBe(1);
        await adoptions.reconcile(sessionId, new Date(Date.now() + 120_000));
        const cleared = await db.execute(sql`SELECT count(*)::int AS count
          FROM control.session_turn_adoptions WHERE session_id = ${sessionId}`);
        expect((cleared.rows[0] as unknown as { count: number }).count).toBe(0);
        // The superseded row is not the adoption's to detach: it keeps the successor it was given.
        await expect(createDrizzleBindingStore(db).findBySession(sessionId))
          .resolves.toMatchObject({ status: next, version: binding.version + 1 });
      } finally {
        await db.execute(sql`DELETE FROM control.session_turn_adoptions WHERE workspace_id = ${workspaceId}`);
      }
    },
  );

  // N11: an ambiguous settlement — the transaction commits and its acknowledgement is lost — is
  // resolved against persisted state, and settles idempotently.
  it('resolves a committed settlement whose acknowledgement was lost, and stays idempotent', async () => {
    const { createSessionTurnAdoptionStore } = await import('../../src/services/chat/session-turn-adoption-store');
    const service = new SessionWorkspaceService();
    const adoptions = createSessionTurnAdoptionStore(db);
    const input = { sessionId: 'sess-adopt-35', tenantId: TENANT_A, principalId: user.id, workspaceId };
    try {
      const { binding } = await service.adoptWithResult(input, adoptions.record);
      const ambiguous = new Proxy(db, {
        get(target, property, receiver) {
          const value = Reflect.get(target, property, receiver);
          if (property === 'transaction') {
            return async (run: (tx: unknown) => unknown) => {
              await (value as (fn: (tx: unknown) => unknown) => Promise<unknown>).call(target, run);
              throw new Error('connection terminated');
            };
          }
          return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
        },
      }) as typeof db;
      const losing = createSessionTurnAdoptionStore(ambiguous);
      await expect(losing.settle({ binding, transitioned: true, fence: () => true }))
        .rejects.toThrow('connection terminated');
      // The marker is gone in storage and the binding is attached: that is a settled adoption.
      await expect(adoptions.adoptionState(binding)).resolves.toBe('settled');
      await expect(adoptions.settle({ binding, transitioned: true, fence: () => true })).resolves.toBe('settled');
      await expect(createDrizzleBindingStore(db).findBySession(input.sessionId))
        .resolves.toMatchObject({ status: 'attached', version: binding.version });
    } finally {
      await db.execute(sql`DELETE FROM control.session_turn_adoptions WHERE workspace_id = ${workspaceId}`);
    }
  });

  it('refuses a settlement whose binding moved on, then clears its marker without touching the row', async () => {
    const { createSessionTurnAdoptionStore } = await import('../../src/services/chat/session-turn-adoption-store');
    const service = new SessionWorkspaceService();
    const adoptions = createSessionTurnAdoptionStore(db);
    const input = { sessionId: 'sess-adopt-36', tenantId: TENANT_A, principalId: user.id, workspaceId };
    try {
      const { binding } = await service.adoptWithResult(input, adoptions.record);
      // A concurrent writer moves the exact identity the adoption protects.
      await db.update(sessionWorkspaceBindings).set({ version: 5 })
        .where(eq(sessionWorkspaceBindings.sessionId, input.sessionId));
      await expect(adoptions.settle({ binding, transitioned: true, fence: () => true })).resolves.toBe('superseded');
      await expect(adoptions.adoptionState(binding)).resolves.toBe('superseded');
      const beforeSweep = await db.execute(sql`SELECT count(*)::int AS count
        FROM control.session_turn_adoptions WHERE workspace_id = ${workspaceId}`);
      expect((beforeSweep.rows[0] as unknown as { count: number }).count).toBe(1);
      await adoptions.reconcile(input.sessionId, new Date(Date.now() + 120_000));
      const afterSweep = await db.execute(sql`SELECT count(*)::int AS count
        FROM control.session_turn_adoptions WHERE workspace_id = ${workspaceId}`);
      expect((afterSweep.rows[0] as unknown as { count: number }).count).toBe(0);
      // The superseded row is not the adoption's to detach.
      await expect(createDrizzleBindingStore(db).findBySession(input.sessionId))
        .resolves.toMatchObject({ status: 'attached', version: 5 });
    } finally {
      await db.execute(sql`DELETE FROM control.session_turn_adoptions WHERE workspace_id = ${workspaceId}`);
    }
  });

  // N12: reconciliation is fair — a bounded batch, per-record failure isolation and a scheduled
  // retry, so persistently failing records never block the ones behind them.
  it('makes progress over more records than one batch when most of them keep failing', async () => {
    const { createSessionTurnAdoptionStore, SESSION_TURN_ADOPTION_BATCH, SESSION_TURN_ADOPTION_MAX_BACKOFF_MS }
      = await import('../../src/services/chat/session-turn-adoption-store');
    const service = new SessionWorkspaceService();
    const healthy = Array.from({ length: 8 }, (_, index) => `sess-adopt-fair-healthy-${index}`);
    const failures = Array.from({ length: SESSION_TURN_ADOPTION_BATCH }, (_, index) => `sess-adopt-fair-${index}`);
    const recovery = createSessionTurnAdoptionStore(db, {
      beforeCompareAndSet: async current => {
        if (current && !current.sessionId.includes('-healthy-')) throw new Error('connection terminated');
      },
    });
    const at = new Date(Date.now() + 120_000);
    const later = new Date(at.getTime() + SESSION_TURN_ADOPTION_MAX_BACKOFF_MS + 1_000);
    try {
      for (const sessionId of [...failures, ...healthy]) {
        await service.adoptWithResult({ sessionId, tenantId: TENANT_A, principalId: user.id, workspaceId },
          recovery.record);
      }
      // Every record is due, the batch window is smaller than the backlog, and the failing majority
      // waits longest: a window that stops at the first failures never reaches a healthy record.
      await db.execute(sql`UPDATE control.session_turn_adoptions
        SET next_attempt_at = now() - interval '1 hour'
        WHERE workspace_id = ${workspaceId} AND session_id NOT LIKE '%-healthy-%'`);
      await db.execute(sql`UPDATE control.session_turn_adoptions
        SET next_attempt_at = now() - interval '30 minutes'
        WHERE workspace_id = ${workspaceId} AND session_id LIKE '%-healthy-%'`);
      await recovery.reconcile(undefined, at);
      // The failed attempts paid their retry: they are scheduled after the window they occupied.
      const firstSweep = await db.execute(sql`SELECT session_id, attempts, next_attempt_at
        FROM control.session_turn_adoptions WHERE workspace_id = ${workspaceId}`);
      const survivors = firstSweep.rows as unknown as Array<{ session_id: string; attempts: number;
        next_attempt_at: Date }>;
      expect(survivors.filter(row => row.attempts === 0).map(row => row.session_id).sort())
        .toEqual([...healthy].sort());
      expect(survivors.filter(row => row.attempts === 1)).toHaveLength(SESSION_TURN_ADOPTION_BATCH);
      for (const survivor of survivors.filter(row => row.attempts === 1)) {
        const scheduled = new Date(survivor.next_attempt_at).getTime();
        expect(scheduled).toBeGreaterThan(at.getTime());
        expect(scheduled).toBeLessThanOrEqual(at.getTime() + SESSION_TURN_ADOPTION_MAX_BACKOFF_MS + 1_000);
      }
      // One more sweep is enough to reach every record the window skipped, healthy ones included:
      // the failing majority never starves the rest of the backlog.
      await recovery.reconcile(undefined, later);
      for (const sessionId of healthy) {
        await expect(createDrizzleBindingStore(db).findBySession(sessionId)).resolves.toMatchObject({
          status: 'detached',
        });
      }
      const secondSweep = await db.execute(sql`SELECT session_id, attempts FROM control.session_turn_adoptions
        WHERE workspace_id = ${workspaceId}`);
      const retried = secondSweep.rows as unknown as Array<{ session_id: string; attempts: number }>;
      expect(retried).toHaveLength(failures.length);
      expect(retried.every(row => failures.includes(row.session_id))).toBe(true);
      expect(retried.filter(row => row.attempts === 2)).toHaveLength(failures.length - healthy.length);
      expect(retried.filter(row => row.attempts === 1)).toHaveLength(healthy.length);
    } finally {
      await db.execute(sql`DELETE FROM control.session_turn_adoptions WHERE workspace_id = ${workspaceId}`);
    }
  });

  // N14: the claim bounds the backoff exponent and the attempt counter, so it is computable for ANY
  // record — including one whose counter is enormous — and the records that fail longest can no
  // longer hold the head of the sweep as unclaimable poison.
  it('claims a whole window of enormous retry counters before the healthy records behind them', async () => {
    const {
      createSessionTurnAdoptionStore, SESSION_TURN_ADOPTION_BATCH, SESSION_TURN_ADOPTION_MAX_BACKOFF_MS,
    } = await import('../../src/services/chat/session-turn-adoption-store');
    const service = new SessionWorkspaceService();
    const adoptions = createSessionTurnAdoptionStore(db);
    const poisoned = Array.from({ length: SESSION_TURN_ADOPTION_BATCH + 8 },
      (_, index) => `sess-adopt-poison-${index}`);
    const healthy = Array.from({ length: 4 }, (_, index) => `sess-adopt-poison-healthy-${index}`);
    const at = new Date(Date.now() + 120_000);
    const later = new Date(at.getTime() + SESSION_TURN_ADOPTION_MAX_BACKOFF_MS + 1_000);
    const markers = async (): Promise<number> => {
      const counted = await db.execute(sql`SELECT count(*)::int AS count
        FROM control.session_turn_adoptions WHERE workspace_id = ${workspaceId}`);
      return (counted.rows[0] as unknown as { count: number }).count;
    };
    try {
      for (const sessionId of [...poisoned, ...healthy]) {
        await service.adoptWithResult({ sessionId, tenantId: TENANT_A, principalId: user.id, workspaceId },
          adoptions.record);
      }
      // More than one batch of poison waits longest, each with a retry counter no power of two can
      // hold: every one of them precedes every healthy record in the sweep order.
      await db.execute(sql`UPDATE control.session_turn_adoptions SET attempts = 1000000,
        next_attempt_at = now() - interval '1 hour'
        WHERE workspace_id = ${workspaceId} AND session_id NOT LIKE '%-healthy-%'`);
      await db.execute(sql`UPDATE control.session_turn_adoptions
        SET next_attempt_at = now() - interval '30 minutes'
        WHERE workspace_id = ${workspaceId} AND session_id LIKE '%-healthy-%'`);
      await adoptions.reconcile(undefined, at);
      // The first window is entirely poison, and every claim in it was computed: each record was
      // claimed, rescheduled and reconciled instead of throwing and staying due at the head.
      expect(await markers()).toBe(poisoned.length - SESSION_TURN_ADOPTION_BATCH + healthy.length);
      // One more sweep reaches the rest of the poison and every healthy record behind it.
      await adoptions.reconcile(undefined, later);
      for (const sessionId of healthy) {
        await expect(createDrizzleBindingStore(db).findBySession(sessionId)).resolves.toMatchObject({
          status: 'detached',
        });
      }
      expect(await markers()).toBe(0);
    } finally {
      await db.execute(sql`DELETE FROM control.session_turn_adoptions WHERE workspace_id = ${workspaceId}`);
    }
  });

  // N16: at a saturated retry counter `LEAST(attempts, 20) + 1` leaves `attempts` exactly where it
  // was, so the counter predicate can no longer tell two sweeps apart. The schedule must: a record
  // another sweep has already rescheduled is not claimable, so its compensation runs once, not twice.
  it('refuses the second claim of a saturated record another sweep already rescheduled', async () => {
    const { createSessionTurnAdoptionStore, SESSION_TURN_ADOPTION_MAX_BACKOFF_EXPONENT,
      SESSION_TURN_ADOPTION_MAX_BACKOFF_MS }
      = await import('../../src/services/chat/session-turn-adoption-store');
    const service = new SessionWorkspaceService();
    const adoptions = createSessionTurnAdoptionStore(db);
    const input = { sessionId: 'sess-adopt-saturated', tenantId: TENANT_A, principalId: user.id,
      workspaceId };
    const at = new Date(Date.now() + 120_000);
    // The second sweep is held after its list read: the snapshot it holds is the one two concurrent
    // sweeps both start from, taken before either of them claimed the record.
    let held = true;
    let listedResolve: () => void = () => undefined;
    let resumeResolve: () => void = () => undefined;
    const listed = new Promise<void>(resolve => { listedResolve = resolve; });
    const resume = new Promise<void>(resolve => { resumeResolve = resolve; });
    const statements: Array<{ rows: unknown[] }> = [];
    const gated = new Proxy(db, {
      get(target, property, receiver) {
        const value = Reflect.get(target, property, receiver);
        if (typeof value !== 'function') return value;
        return async (...args: unknown[]) => {
          const raw = (value as (...a: unknown[]) => unknown).apply(target, args);
          const result = (await raw) as { rows: unknown[] };
          statements.push(result);
          if (held) {
            held = false;
            listedResolve();
            await resume;
          }
          return result;
        };
      },
    }) as typeof db;
    let compensations = 0;
    const claimingSweep = createSessionTurnAdoptionStore(db, {
      beforeCompareAndSet: async () => { compensations += 1; throw new Error('connection terminated'); },
    });
    const secondSweep = createSessionTurnAdoptionStore(gated);
    try {
      await service.adoptWithResult(input, adoptions.record);
      // Saturated: the counter sits at its cap, so a claim writes it back unchanged.
      await db.execute(sql`UPDATE control.session_turn_adoptions
        SET attempts = ${SESSION_TURN_ADOPTION_MAX_BACKOFF_EXPONENT + 1},
          next_attempt_at = now() - interval '1 hour'
        WHERE session_id = ${input.sessionId}`);
      const second = secondSweep.reconcile(input.sessionId, at);
      await listed;
      // The first sweep claims and reschedules the same record, and its compensation faults so the
      // marker and its attached binding both survive the second sweep's stale counter.
      await claimingSweep.reconcile(input.sessionId, at);
      resumeResolve();
      await second;
      const [listedRecord, claimed] = statements;
      expect(listedRecord?.rows).toHaveLength(1);
      expect(claimed?.rows).toHaveLength(0);
      expect(compensations).toBe(1);
      const survivors = await db.execute(sql`SELECT attempts, next_attempt_at
        FROM control.session_turn_adoptions WHERE session_id = ${input.sessionId}`);
      const [survivor] = survivors.rows as unknown as Array<{ attempts: number; next_attempt_at: Date }>;
      expect(survivor.attempts).toBe(SESSION_TURN_ADOPTION_MAX_BACKOFF_EXPONENT + 1);
      const scheduled = new Date(survivor.next_attempt_at).getTime();
      expect(scheduled).toBeGreaterThan(at.getTime());
      expect(scheduled).toBeLessThanOrEqual(at.getTime() + SESSION_TURN_ADOPTION_MAX_BACKOFF_MS + 1_000);
      await expect(createDrizzleBindingStore(db).findBySession(input.sessionId))
        .resolves.toMatchObject({ status: 'attached' });
    } finally {
      resumeResolve();
      await db.execute(sql`DELETE FROM control.session_turn_adoptions WHERE workspace_id = ${workspaceId}`);
    }
  });

  it('isolates a malformed or faulting record without aborting the batch', async () => {
    const { createSessionTurnAdoptionStore, SESSION_TURN_ADOPTION_MAX_BACKOFF_EXPONENT }
      = await import('../../src/services/chat/session-turn-adoption-store');
    const service = new SessionWorkspaceService();
    // The corrupt record faults in its compensation, after the claim that reschedules it committed:
    // the sweep can never be held by a record it failed to serve.
    const adoptions = createSessionTurnAdoptionStore(db, {
      beforeCompareAndSet: async current => {
        if (current?.sessionId === 'sess-adopt-38') throw new Error('connection terminated');
      },
    });
    const input = { sessionId: 'sess-adopt-37', tenantId: TENANT_A, principalId: user.id, workspaceId };
    const corrupt = { ...input, sessionId: 'sess-adopt-38' };
    try {
      await service.adoptWithResult(input, adoptions.record);
      await service.adoptWithResult(corrupt, adoptions.record);
      // A marker whose binding never existed cannot be released, and must not stop the rest.
      await db.execute(sql`INSERT INTO control.session_turn_adoptions
        (marker_id, session_id, workspace_id, tenant_id, principal_id, binding_id, binding_version,
          next_attempt_at)
        VALUES ('session_turn_adoption:ghost:1', 'sess-adopt-ghost', ${workspaceId}, ${TENANT_A},
          ${user.id}, 'ghost', 1, now() - interval '1 hour')`);
      // A record whose own retry counter is corrupt is served before the healthy record, so a batch
      // that stopped at it could hide behind the order.
      await db.execute(sql`UPDATE control.session_turn_adoptions SET attempts = 1000000,
        next_attempt_at = now() - interval '30 minutes' WHERE session_id = ${corrupt.sessionId}`);
      const at = new Date(Date.now() + 120_000);
      await adoptions.reconcile(undefined, at);
      await expect(createDrizzleBindingStore(db).findBySession(input.sessionId))
        .resolves.toMatchObject({ status: 'detached' });
      const ghosts = await db.execute(sql`SELECT count(*)::int AS count
        FROM control.session_turn_adoptions WHERE session_id = 'sess-adopt-ghost'`);
      expect((ghosts.rows[0] as unknown as { count: number }).count).toBe(0);
      // The faulting record keeps its marker for the next sweep, but its attempt was claimed first
      // and its counter bounded: the schedule moved, so it can never hold the head of the queue.
      const survivors = await db.execute(sql`SELECT attempts, next_attempt_at
        FROM control.session_turn_adoptions WHERE session_id = ${corrupt.sessionId}`);
      const [survivor] = survivors.rows as unknown as Array<{ attempts: number; next_attempt_at: Date }>;
      expect(survivor).toBeDefined();
      expect(survivor.attempts).toBeGreaterThan(0);
      expect(survivor.attempts).toBeLessThanOrEqual(SESSION_TURN_ADOPTION_MAX_BACKOFF_EXPONENT + 1);
      expect(new Date(survivor.next_attempt_at).getTime()).toBeGreaterThan(at.getTime());
    } finally {
      await db.execute(sql`DELETE FROM control.session_turn_adoptions WHERE workspace_id = ${workspaceId}`);
      await db.execute(sql`DELETE FROM control.session_turn_adoptions WHERE session_id LIKE 'sess-adopt-%'`);
    }
  });

  it('should reject a stale compareAndSet that differs only by status', async () => {
    // Mutation record: removing `eq(sessionWorkspaceBindings.status, …)`
    // from the store WHERE lets this write through (returns true).
    const store = createDrizzleBindingStore(db);
    const service = new SessionWorkspaceService();
    await service.adopt({
      sessionId: 'sess-adopt-20', tenantId: TENANT_A, principalId: user.id, workspaceId,
    });
    const stale = await store.findBySession('sess-adopt-20');
    expect(stale?.status).toBe('attached');
    // Concurrent commit flips ONLY the status (same version, workspace, principal).
    await db.update(sessionWorkspaceBindings).set({ status: 'detached' })
      .where(eq(sessionWorkspaceBindings.sessionId, 'sess-adopt-20'));
    const timestamp = new Date().toISOString();
    await expect(store.compareAndSet(stale!, {
      ...stale!, status: 'detached', version: 2, updatedAt: timestamp, detachedAt: timestamp,
    })).resolves.toBe(false);
  });

  it('should reject a stale compareAndSet that differs only by workspace', async () => {
    // Mutation record: removing `eq(sessionWorkspaceBindings.workspaceId, …)`
    // from the store WHERE lets this write through (returns true).
    const store = createDrizzleBindingStore(db);
    const service = new SessionWorkspaceService();
    await service.adopt({
      sessionId: 'sess-adopt-21', tenantId: TENANT_A, principalId: user.id, workspaceId,
    });
    const stale = await store.findBySession('sess-adopt-21');
    expect(stale?.workspaceId).toBe(workspaceId);
    // Concurrent commit moves ONLY the workspace (same version, status, principal).
    await db.update(sessionWorkspaceBindings).set({ workspaceId: crypto.randomUUID() })
      .where(eq(sessionWorkspaceBindings.sessionId, 'sess-adopt-21'));
    const timestamp = new Date().toISOString();
    await expect(store.compareAndSet(stale!, {
      ...stale!, status: 'detached', version: 2, updatedAt: timestamp, detachedAt: timestamp,
    })).resolves.toBe(false);
  });

  it('should reject a stale compareAndSet that differs only by principal', async () => {
    // Mutation record: removing `eq(sessionWorkspaceBindings.principalId, …)`
    // from the store WHERE lets this write through (returns true).
    const store = createDrizzleBindingStore(db);
    const service = new SessionWorkspaceService();
    await service.adopt({
      sessionId: 'sess-adopt-22', tenantId: TENANT_A, principalId: user.id, workspaceId,
    });
    const stale = await store.findBySession('sess-adopt-22');
    expect(stale?.principalId).toBe(user.id);
    // Concurrent commit swaps ONLY the principal (same version, status, workspace).
    await db.update(sessionWorkspaceBindings).set({ principalId: crypto.randomUUID() })
      .where(eq(sessionWorkspaceBindings.sessionId, 'sess-adopt-22'));
    const timestamp = new Date().toISOString();
    await expect(store.compareAndSet(stale!, {
      ...stale!, status: 'detached', version: 2, updatedAt: timestamp, detachedAt: timestamp,
    })).resolves.toBe(false);
  });

  it('should reject a stale compareAndSet for a session when another session shares the same state tuple (sessionId predicate)', async () => {
    // Mutation record: removing `eq(sessionWorkspaceBindings.sessionId, …)`
    // from the store WHERE lets this write through (returns true) by updating
    // sess-adopt-28 instead of failing on sess-adopt-27.
    const store = createDrizzleBindingStore(db);
    const service = new SessionWorkspaceService();
    await service.adopt({
      sessionId: 'sess-adopt-27', tenantId: TENANT_A, principalId: user.id, workspaceId,
    });
    await service.adopt({
      sessionId: 'sess-adopt-28', tenantId: TENANT_A, principalId: user.id, workspaceId,
    });
    const staleA = await store.findBySession('sess-adopt-27');
    const rowBBefore = await store.findBySession('sess-adopt-28');
    expect(staleA?.version).toBe(1);
    expect(rowBBefore?.version).toBe(1);
    // Both sessions now share the exact same state tuple:
    // status='attached', workspaceId, principalId, version=1.
    // Advance sess-adopt-27 to version 2 so staleA (version 1) is stale.
    await db.update(sessionWorkspaceBindings).set({ version: 2 })
      .where(eq(sessionWorkspaceBindings.sessionId, 'sess-adopt-27'));

    const timestamp = new Date().toISOString();
    await expect(store.compareAndSet(staleA!, {
      ...staleA!, status: 'detached', version: 2, updatedAt: timestamp, detachedAt: timestamp,
    })).resolves.toBe(false);

    // Verify sess-adopt-28 was NOT touched by the stale CAS attempt on sess-adopt-27.
    const rowBAfter = await store.findBySession('sess-adopt-28');
    expect(rowBAfter?.sessionId).toBe('sess-adopt-28');
    expect(rowBAfter?.version).toBe(1);
    expect(rowBAfter?.status).toBe('attached');
    expect(rowBAfter?.workspaceId).toBe(workspaceId);
    expect(rowBAfter?.principalId).toBe(user.id);
  });

  it('should hide the binding on get from a tenant member who is neither owner nor admin', async () => {
    const service = new SessionWorkspaceService();
    await service.adopt({
      sessionId: 'sess-adopt-3', tenantId: TENANT_A, principalId: user.id, workspaceId,
    });
    const member = await createAuthenticatedUser('editor');
    await setCmMembershipState(member.id, TENANT_A, { status: 'approved', role: 'member', decidedBy: member.id });
    await expect(service.get('sess-adopt-3', TENANT_A, member.id)).resolves.toBeNull();
  });
});
