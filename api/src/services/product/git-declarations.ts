import { createLiveDeclaration, reviseLiveDeclaration, revokeLiveDeclaration, DeclarationConflict, CodeWorkspaceDenied,
  type LiveWorkspaceDeclaration, type PostgresLiveDeclarationStore,
  type LiveProductBindingAuthorizationPort } from '../cluster-mesh/live-declarations';
import { productErrorResponse, productResponse, unsupported501 } from './envelope';
import { freshnessUnsupported } from './freshness';
import type { GitInput } from './git-input';

export interface GitCaller {
  tenant: string;
  principal: string;
  store: PostgresLiveDeclarationStore;
  authorizer: LiveProductBindingAuthorizationPort;
  issuer: () => string;
  enabled: boolean;
}

export const pending = () => freshnessUnsupported('gl6_storage_pending');

export const disabled = () => unsupported501({
  capability: 'git.live.declarations', reason: 'live_git_storage_disabled',
  detail: 'Hosted Git Live declarations are disabled.', plannedLot: 'CLI5-2',
  remediation: 'Ask the operator to enable Git Live storage.', freshness: freshnessUnsupported('capability_disabled'),
});

export const refuse = (status: number, code: string, remediation = 'Check the declaration and try again.') =>
  productErrorResponse({ status, code, message: 'Git Live request refused.', remediation });

export const projectDeclaration = (d: LiveWorkspaceDeclaration, updatedAt: Date, state: string) => ({
  declarationId: d.declarationId, cloneId: d.cloneId, worktreeId: d.worktreeId,
  declarationRevision: d.declarationRevision, authorizedRoots: d.authorizedRoots,
  serverWorkspaceId: d.serverWorkspaceId ?? null, serverIssuer: d.serverIssuer ?? null,
  bindingRevision: d.bindingRevision ?? null, state, updatedAt: updatedAt.toISOString(),
});

async function conflict(store: PostgresLiveDeclarationStore, d: LiveWorkspaceDeclaration) {
  const state = await store.status(d.tenant, d.declarationId, d.cloneId, d.worktreeId);
  if (state === 'unknown') return refuse(404, 'DECLARATION_NOT_FOUND');
  return refuse(409, state === 'withdrawn' ? 'DECLARATION_ALREADY_WITHDRAWN' : 'DECLARATION_REVISION_CONFLICT');
}

async function persist(caller: GitCaller, d: LiveWorkspaceDeclaration) {
  if (!caller.enabled) return disabled();
  try {
    const updatedAt = await caller.store.saveWithTimestamp(d);
    return productResponse(d.declarationRevision === 1 ? 201 : 200, {
      status: 'ok', declaration: projectDeclaration(d, updatedAt, 'declared'), freshness: pending(),
    });
  } catch (error) {
    if (!(error instanceof DeclarationConflict)) throw error;
    if (error.code === 'DECLARATION_ALREADY_EXISTS') return refuse(409, error.code);
    return conflict(caller.store, d);
  }
}

export async function declare(caller: GitCaller, input: GitInput<'declare'>) {
  const { declarationRevision: _initial, ...intent } = input;
  const d = createLiveDeclaration({ ...intent, tenant: caller.tenant, principal: caller.principal,
    ...(intent.serverWorkspaceId ? { serverIssuer: caller.issuer() } : {}) });
  await caller.authorizer.authorizeProductBinding(d);
  return persist(caller, d);
}

type Change = GitInput<'revise' | 'withdraw'>;

export async function change(caller: GitCaller, input: Change, workspaceRef?: string) {
  const { tenant, principal, store, authorizer } = caller;
  const { declarationId, cloneId, worktreeId } = input;
  const previous = await store.find(tenant, declarationId, cloneId, worktreeId);
  if (!previous || previous.tenant !== tenant) {
    return caller.enabled ? refuse(404, 'DECLARATION_NOT_FOUND') : disabled();
  }
  if (workspaceRef && previous.serverWorkspaceId !== workspaceRef) {
    return refuse(403, 'WORKSPACE_FORBIDDEN');
  }
  if (previous.principal !== principal) {
    if (!previous.serverWorkspaceId) return refuse(403, 'DECLARATION_FORBIDDEN');
    try {
      await authorizer.authorizeProductBinding({ ...previous, principal });
    } catch (error) {
      if (error instanceof CodeWorkspaceDenied) {
        return refuse(403, 'DECLARATION_FORBIDDEN');
      }
      throw error;
    }
  }
  const patch = 'patch' in input ? input.patch : undefined;
  if (patch?.serverWorkspaceId) {
    if (!patch.bindingRevision) return refuse(409, 'BINDING_REVISION_CONFLICT');
    await authorizer.authorizeProductBinding({ tenant, principal, serverWorkspaceId: patch.serverWorkspaceId,
      bindingRevision: patch.bindingRevision, serverIssuer: caller.issuer() });
  }
  if (!caller.enabled) return disabled();
  const expected = 'patch' in input ? input.expectedDeclarationRevision : input.declarationRevision;
  if (expected !== previous.declarationRevision) return conflict(store, previous);
  if ('patch' in input) {
    const { serverWorkspaceId, bindingRevision } = input.patch;
    if (serverWorkspaceId !== undefined || bindingRevision !== undefined) {
      if (!serverWorkspaceId || !bindingRevision || (previous.bindingRevision === undefined
        ? bindingRevision !== 1 : bindingRevision <= previous.bindingRevision)) {
        return refuse(409, 'BINDING_REVISION_CONFLICT');
      }
    }
    const next = reviseLiveDeclaration(previous, { ...input.patch,
      ...(serverWorkspaceId ? { serverIssuer: caller.issuer() } : {}) });
    return persist(caller, next);
  }

  const withdrawal = revokeLiveDeclaration(previous, input.reason);
  const withdrawnAt = new Date().toISOString();
  if (!await store.recordWithdrawal(withdrawal, withdrawnAt)) return conflict(store, previous);
  return productResponse(200, { status: 'ok', withdrawal: {
    declarationId, cloneId, worktreeId, declarationRevision: expected, reason: input.reason,
    state: 'withdrawn', withdrawnAt, committedHistoryPreserved: true,
  }, freshness: pending() });
}
