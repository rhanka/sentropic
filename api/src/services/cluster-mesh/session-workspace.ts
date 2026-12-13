import { and, eq } from 'drizzle-orm';
import {
  createSessionWorkspaceBindingService,
  SessionWorkspaceBindingError,
  IdentityCustodyErrorV1,
  type SessionWorkspaceBinding,
  type SessionWorkspaceBindingStore,
} from '@sentropic/cluster-mesh';
import { db } from '../../db/client';
import { sessionWorkspaceBindings } from '../../db/control-schema';
import { workspaces } from '../../db/schema';
import { createId } from '../../utils/id';
import { bindCmAppDatabase, runCmIdentityRead, runCmIdentityWrite, withSerializationRetry } from '../identity/cm-transaction';
import { findCmUserById } from '../identity/cm-users';
import { findCmMembership, findCmWorkspace } from '../identity/cm-tenancy';
import { hasRole } from '../../middleware/rbac';
import { hasWorkspaceRole, type WorkspaceType } from '../workspace-access';
import { notifyWorkspaceCreated, provisionWorkspace, seedWorkspaceTypeResources } from '../workspace-provisioning';

export type AdoptedSessionWorkspaceStatus = 'attached' | 'detached' | 'ended';

export interface AdoptSessionWorkspaceInput {
  readonly sessionId: string;
  readonly tenantId: string;
  readonly principalId: string;
  readonly workspaceId?: string;
  readonly create?: { readonly name: string; readonly type?: string };
}

export interface AdoptedSessionWorkspace {
  readonly bindingId: string;
  readonly sessionId: string;
  readonly workspaceId: string;
  readonly tenantId: string;
  readonly principalId?: string;
  readonly status: AdoptedSessionWorkspaceStatus;
  readonly version: number;
}

export interface SessionWorkspaceAdoption {
  readonly binding: SessionWorkspaceBinding;
  readonly transitioned: boolean;
}

export type SessionWorkspaceErrorCode =
  | 'invalid_request' | 'workspace_not_found' | 'cross_tenant_refused' | 'workspace_rights_refused'
  | 'session_already_attached' | 'session_not_attached' | 'session_ended' | 'binding_not_found';

export class SessionWorkspaceError extends Error {
  constructor(readonly code: SessionWorkspaceErrorCode, message: string) {
    super(message);
    this.name = 'SessionWorkspaceError';
  }
}
type BindingRow = typeof sessionWorkspaceBindings.$inferSelect;
type BindingDbClient = Pick<typeof db, 'select' | 'insert' | 'update'>;
const requireId = (value: string | undefined, field: string): string => {
  if (!value?.trim()) throw new SessionWorkspaceError('invalid_request', `${field} is required`);
  return value;
};

const toRecord = (b: SessionWorkspaceBinding | BindingRow): AdoptedSessionWorkspace => ({
  bindingId: b.bindingId, sessionId: b.sessionId, workspaceId: b.workspaceId,
  tenantId: b.tenantId, principalId: b.principalId ?? undefined,
  status: b.status as AdoptedSessionWorkspaceStatus,
  version: b.version,
});
const toRow = (b: SessionWorkspaceBinding) => ({
  bindingId: b.bindingId, sessionId: b.sessionId, workspaceId: b.workspaceId,
  tenantId: b.tenantId, principalId: b.principalId, status: b.status,
  version: b.version,
  createdAt: new Date(b.createdAt), updatedAt: new Date(b.updatedAt),
  detachedAt: b.detachedAt ? new Date(b.detachedAt) : null,
  endedAt: b.endedAt ? new Date(b.endedAt) : null,
});

/** Map one stored binding row to the domain shape; the adoption store reuses it on raw reads. */
export const toBinding = (row: BindingRow): SessionWorkspaceBinding => ({
  bindingId: row.bindingId, sessionId: row.sessionId, workspaceId: row.workspaceId,
  tenantId: row.tenantId, principalId: row.principalId,
  status: row.status as SessionWorkspaceBinding['status'],
  version: row.version,
  createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString(),
  detachedAt: row.detachedAt ? row.detachedAt.toISOString() : undefined,
  endedAt: row.endedAt ? row.endedAt.toISOString() : undefined,
});

export interface DrizzleBindingStoreHooks {
  beforeCompareAndSet?: (current: SessionWorkspaceBinding | null, next: SessionWorkspaceBinding) => Promise<void>;
}

interface DrizzleBindingStore extends SessionWorkspaceBindingStore {
  compareAndSetReturning(current: SessionWorkspaceBinding | null,
    next: SessionWorkspaceBinding): Promise<SessionWorkspaceBinding | null>;
}

export const createDrizzleBindingStore = (
  client: BindingDbClient,
  hooks?: DrizzleBindingStoreHooks,
): DrizzleBindingStore => ({
  async findBySession(sessionId: string): Promise<SessionWorkspaceBinding | null> {
    const [row] = await client.select().from(sessionWorkspaceBindings)
      .where(eq(sessionWorkspaceBindings.sessionId, sessionId)).limit(1);
    return row ? toBinding(row) : null;
  },
  async compareAndSet(
    current: SessionWorkspaceBinding | null,
    next: SessionWorkspaceBinding,
  ): Promise<boolean> {
    return (await this.compareAndSetReturning(current, next)) !== null;
  },
  async compareAndSetReturning(
    current: SessionWorkspaceBinding | null,
    next: SessionWorkspaceBinding,
  ): Promise<SessionWorkspaceBinding | null> {
    if (hooks?.beforeCompareAndSet) {
      await hooks.beforeCompareAndSet(current, next);
    }
    if (current === null) {
      const [inserted] = await client.insert(sessionWorkspaceBindings).values(toRow(next))
        .onConflictDoNothing()
        .returning();
      return inserted ? toBinding(inserted) : null;
    }
    if (current.sessionId !== next.sessionId) return null;
    const [updated] = await client.update(sessionWorkspaceBindings).set({
      workspaceId: next.workspaceId, tenantId: next.tenantId, principalId: next.principalId,
      status: next.status, version: next.version, updatedAt: new Date(next.updatedAt),
      detachedAt: next.detachedAt ? new Date(next.detachedAt) : null,
      endedAt: next.endedAt ? new Date(next.endedAt) : null,
    }).where(and(
      eq(sessionWorkspaceBindings.sessionId, next.sessionId),
      eq(sessionWorkspaceBindings.bindingId, current.bindingId),
      eq(sessionWorkspaceBindings.tenantId, current.tenantId),
      eq(sessionWorkspaceBindings.version, current.version),
      eq(sessionWorkspaceBindings.status, current.status),
      eq(sessionWorkspaceBindings.workspaceId, current.workspaceId),
      eq(sessionWorkspaceBindings.principalId, current.principalId),
    )).returning();
    return updated ? toBinding(updated) : null;
  },
});

export class SessionWorkspaceService {
  private readonly storeFactory: (client: BindingDbClient) => DrizzleBindingStore;

  constructor(
    storeFactory: (client: BindingDbClient) => DrizzleBindingStore = createDrizzleBindingStore,
    private readonly hooks?: { readonly beforeMutation?: () => Promise<void> },
  ) {
    this.storeFactory = storeFactory;
  }

  private async checkTenantMember(tenantId: string, principalId: string): Promise<void> {
    await runCmIdentityRead(async tx => {
      const account = await tx.stores.accounts.findAccount(principalId);
      const tenant = await tx.stores.tenants.findTenant(tenantId);
      const membership = await tx.stores.memberships.findApprovedMembership(principalId, tenantId);
      if (!account || account.accountStatus !== 'active' || tenant?.status !== 'active' || !membership) {
        throw new SessionWorkspaceError('workspace_rights_refused', 'current account and tenant membership required');
      }
      if (!await tx.custody.profiles.find(principalId)) throw new IdentityCustodyErrorV1('identity_material_missing');
    });
  }

  private async checkIsAdmin(
    tenantId: string, principalId: string, workspaceId: string, client: BindingDbClient = db,
  ): Promise<boolean> {
    const tMember = await findCmMembership(principalId, tenantId);
    if (tMember?.status === 'approved' && tMember.role === 'admin') return true;
    if (workspaceId) return await hasWorkspaceRole(principalId, workspaceId, 'admin', client);
    return false;
  }

  /**
   * Global creation guard, mirroring the canonical route's `requireEditor`
   * middleware (same role levels: admin_app/admin_org/editor pass, guest fails).
   * Returns the caller's global role for seeding.
   */
  private async requireGlobalEditor(principalId: string): Promise<string> {
    const row = await findCmUserById(principalId);
    const role = row?.role ?? 'guest';
    if (row?.accountStatus !== 'active' || !hasRole(role, 'editor')) {
      throw new SessionWorkspaceError('workspace_rights_refused', 'global editor role required to create a workspace');
    }
    return role;
  }

  /**
   * Post-commit seeds for an adopted workspace: workflows/agents and view
   * templates for the type. Failures are non-fatal, exactly like the route.
   */
  private async seedCreatedWorkspace(
    principalId: string, globalRole: string, workspaceId: string, type: WorkspaceType,
  ): Promise<void> {
    await seedWorkspaceTypeResources(
      { userId: principalId, role: globalRole, workspaceId, type },
    );
    try {
      await notifyWorkspaceCreated(workspaceId, principalId);
    } catch (notifyErr) {
      console.error('Failed to notify workspace creation', workspaceId, notifyErr);
    }
  }

  async adopt(input: AdoptSessionWorkspaceInput): Promise<AdoptedSessionWorkspace> {
    return toRecord((await this.adoptWithResult(input)).binding);
  }

  async adoptWithResult(
    input: AdoptSessionWorkspaceInput,
    onTransition?: (tx: typeof db, binding: SessionWorkspaceBinding) => Promise<void>,
  ): Promise<SessionWorkspaceAdoption> {
    const sessionId = requireId(input.sessionId, 'sessionId');
    const tenantId = requireId(input.tenantId, 'tenantId');
    const principalId = requireId(input.principalId, 'principalId');
    // One transaction covers workspace creation and the conditional binding
    // write: concurrent adopts conflict instead of overwriting each other, an
    // ended session cannot be resurrected, and a failed attach leaves no
    // orphan workspace behind.
    const prospectiveWorkspaceId = input.workspaceId ?? createId();
    const { adoption, seed: pendingSeed } = await withSerializationRetry(() => runCmIdentityWrite(async (identityTx) => {
      await identityTx.lockSubject(principalId);
      if (input.workspaceId) await identityTx.lockWorkspace(input.workspaceId);
      await this.checkTenantMember(tenantId, principalId);
      const tx = bindCmAppDatabase(identityTx);
      const store = this.storeFactory(tx);
      const committed: { binding?: SessionWorkspaceBinding } = {};
      const mesh = createSessionWorkspaceBindingService({
        findBySession: session => store.findBySession(session),
        compareAndSet: async (current, next) => {
          committed.binding = await store.compareAndSetReturning(current, next) ?? undefined;
          return committed.binding !== undefined;
        },
      });
      let seed: {
        readonly workspaceId: string; readonly type: WorkspaceType; readonly globalRole: string;
      } | null = null;
      let workspaceId: string;
      if (input.workspaceId) {
        const [ws] = await tx.select().from(workspaces).where(eq(workspaces.id, input.workspaceId)).limit(1);
        // Lot A4: the workspace -> tenant binding lives in the CM workspace directory.
        const cmWorkspace = await findCmWorkspace(input.workspaceId);
        if (!ws || cmWorkspace?.tenantId !== tenantId) {
          throw new SessionWorkspaceError('workspace_not_found', 'workspace does not exist');
        }
        if (!(await hasWorkspaceRole(principalId, ws.id, 'editor', tx))) {
          throw new SessionWorkspaceError('workspace_rights_refused', 'insufficient workspace rights');
        }
        workspaceId = ws.id;
      } else {
        if (!input.create?.name?.trim()) {
          throw new SessionWorkspaceError('invalid_request', 'either workspaceId or create is required');
        }
        const name = input.create.name.trim();
        if (name.length > 128) throw new SessionWorkspaceError('invalid_request', 'workspace name too long');
        const rawType = input.create.type ?? 'ai-priorities';
        const allowedTypes: WorkspaceType[] = ['code', 'ai-priorities', 'opportunity'];
        if (!allowedTypes.includes(rawType as WorkspaceType)) {
          throw new SessionWorkspaceError('invalid_request', `invalid workspace type: ${rawType}`);
        }
        const type = rawType as WorkspaceType;
        const globalRole = await this.requireGlobalEditor(principalId);
        workspaceId = await provisionWorkspace(identityTx, {
          workspaceId: prospectiveWorkspaceId, ownerUserId: principalId, name, type, tenantId,
        });
        seed = { workspaceId, type, globalRole };
      }
      let binding;
      try {
        binding = await mesh.attach({
          sessionId, workspaceId, sessionTenantId: tenantId,
          workspaceTenantId: tenantId, principalId,
        });
      } catch (err) {
        if (err instanceof SessionWorkspaceBindingError) throw new SessionWorkspaceError(err.code, err.message);
        throw err;
      }
      const written = committed.binding;
      if (written) await onTransition?.(tx, written);
      return { adoption: { binding: written ?? binding, transitioned: written !== undefined }, seed };
    }));
    if (pendingSeed) {
      await this.seedCreatedWorkspace(
        principalId, pendingSeed.globalRole, pendingSeed.workspaceId, pendingSeed.type,
      );
    }
    return adoption;
  }

  async detach(sessionId: string, tenantId: string, principalId: string): Promise<AdoptedSessionWorkspace> {
    requireId(sessionId, 'sessionId');
    requireId(tenantId, 'tenantId');
    requireId(principalId, 'principalId');
    // Phase A (no transaction): pre-read the binding and resolve rights. Work
    // committed here by a concurrent writer is observed by Phase B; the stale
    // rights input is intentional (the version CAS still guards the write).
    // Phase A holds no locks, so concurrent writers never deadlock on it.
    const readStore = this.storeFactory(db);
    await this.checkTenantMember(tenantId, principalId);
    const pre = await readStore.findBySession(sessionId);
    if (!pre || pre.tenantId !== tenantId) {
      throw new SessionWorkspaceError('binding_not_found', 'no binding for session');
    }
    const preIsAdmin = await this.checkIsAdmin(tenantId, principalId, pre.workspaceId);
    // Interleaved writers commit independently before Phase B acquires locks.
    await this.hooks?.beforeMutation?.();
    return withSerializationRetry(() => runCmIdentityWrite(async identityTx => {
      await identityTx.lockSubject(principalId);
      await this.checkTenantMember(tenantId, principalId);
      const tx = bindCmAppDatabase(identityTx);
      const store = this.storeFactory(tx);
      const mesh = createSessionWorkspaceBindingService(store);
      const existing = await store.findBySession(sessionId);
      if (!existing || existing.tenantId !== tenantId) {
        throw new SessionWorkspaceError('binding_not_found', 'no binding for session');
      }
      await identityTx.lockWorkspace(existing.workspaceId);
      try {
        const binding = await mesh.detach({
          sessionId, tenantId, principalId, isAdmin: preIsAdmin, expectedVersion: pre.version,
        });
        if (binding.version !== pre.version + 1 || binding.workspaceId !== pre.workspaceId) {
          throw new SessionWorkspaceError('session_not_attached', 'concurrent modification; retry the detach');
        }
        return toRecord(binding);
      } catch (err) {
        if (err instanceof SessionWorkspaceBindingError) throw new SessionWorkspaceError(err.code, err.message);
        throw err;
      }
    }));
  }

  async end(sessionId: string, tenantId: string, principalId: string): Promise<AdoptedSessionWorkspace> {
    requireId(sessionId, 'sessionId');
    requireId(tenantId, 'tenantId');
    requireId(principalId, 'principalId');
    // Phase A (no transaction): pre-read the binding and resolve rights (see
    // detach). The stale rights input is intentional; the version CAS still
    // guards the write.
    const readStore = this.storeFactory(db);
    await this.checkTenantMember(tenantId, principalId);
    const pre = await readStore.findBySession(sessionId);
    if (!pre || pre.tenantId !== tenantId) {
      throw new SessionWorkspaceError('binding_not_found', 'no binding for session');
    }
    const preIsAdmin = await this.checkIsAdmin(tenantId, principalId, pre.workspaceId);
    await this.hooks?.beforeMutation?.();
    return withSerializationRetry(() => runCmIdentityWrite(async identityTx => {
      await identityTx.lockSubject(principalId);
      await this.checkTenantMember(tenantId, principalId);
      const tx = bindCmAppDatabase(identityTx);
      const store = this.storeFactory(tx);
      const mesh = createSessionWorkspaceBindingService(store);
      const existing = await store.findBySession(sessionId);
      if (!existing || existing.tenantId !== tenantId) {
        throw new SessionWorkspaceError('binding_not_found', 'no binding for session');
      }
      await identityTx.lockWorkspace(existing.workspaceId);
      try {
        const binding = await mesh.end({
          sessionId, tenantId, principalId, isAdmin: preIsAdmin, expectedVersion: pre.version,
        });
        // Idempotent replay: the domain returns the already-ended row
        // unchanged (same version), which never satisfies the write
        // post-control below — return it before that check.
        if (existing.status === 'ended') return toRecord(binding);
        if (binding.version !== pre.version + 1 || binding.workspaceId !== pre.workspaceId) {
          throw new SessionWorkspaceError('session_not_attached', 'concurrent modification; retry the end');
        }
        return toRecord(binding);
      } catch (err) {
        if (err instanceof SessionWorkspaceBindingError) throw new SessionWorkspaceError(err.code, err.message);
        throw err;
      }
    }));
  }

  async get(sessionId: string, tenantId: string, principalId: string): Promise<AdoptedSessionWorkspace | null> {
    requireId(sessionId, 'sessionId');
    requireId(tenantId, 'tenantId');
    requireId(principalId, 'principalId');
    // Phase A (no transaction): pre-read the binding and resolve rights. A
    // concurrent writer committing here is observed by Phase B through the
    // moved-row guard below (which compares against this pre-read).
    const readStore = this.storeFactory(db);
    await this.checkTenantMember(tenantId, principalId);
    const pre = await readStore.findBySession(sessionId);
    if (!pre || pre.tenantId !== tenantId) return null;
    const preIsAdmin = await this.checkIsAdmin(tenantId, principalId, pre.workspaceId);
    return runCmIdentityRead(async identityTx => {
    await this.checkTenantMember(tenantId, principalId);
    const store = this.storeFactory(bindCmAppDatabase(identityTx));
    const binding = await createSessionWorkspaceBindingService(store).get({ sessionId, tenantId, principalId, isAdmin: preIsAdmin });
    if (!binding) return null;
    // The row may have moved between the two reads (detach + re-attach).
    // Rights decided on the first read must never disclose the second row:
    // when the row moved, re-resolve rights on the row actually returned.
    if (binding.version !== pre.version || binding.status !== pre.status
      || binding.workspaceId !== pre.workspaceId || binding.principalId !== pre.principalId) {
      if (binding.tenantId !== tenantId) return null;
      if (binding.principalId !== principalId
        && !(await this.checkIsAdmin(tenantId, principalId, binding.workspaceId))) return null;
    }
    return toRecord(binding);
    });
  }
}

export const sessionWorkspaceService = new SessionWorkspaceService();

