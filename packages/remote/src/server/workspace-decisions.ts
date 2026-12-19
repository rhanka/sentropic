import { randomUUID } from 'node:crypto';
import type { EnrolmentSqlSession as Session } from '@sentropic/cluster-mesh/node-enrolment';
import type { BrowserSession } from '../broker/protocol.ts';
import type { CatalogueAttachment } from '../catalogue/read-model.ts';

export type ActiveNodeTransaction = <T>(source: CatalogueAttachment, act: (tx: Session, expiresAt: number) => Promise<T>) => Promise<T>;

type Choice = { decision: 'cancel' | 'create' } | { decision: 'link'; workspaceId: string };
export type WorkspaceRequest = { requestId: string; localWorkspaceId: string };

export type Reservation = {
  requestId: string;
  bindingId: string;
  bindingVersion: number;
  runId: string;
};

function check({ requestId, localWorkspaceId }: WorkspaceRequest) {
  if (typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/u.test(requestId) ||
      typeof localWorkspaceId !== 'string' || !/^ws:[0-9a-f]{64}$/u.test(localWorkspaceId)) {
    throw new Error('Invalid workspace request');
  }
}

const projection = 'decision, local_workspace_id as "localWorkspaceId", workspace_id as "workspaceId", ' +
  'binding_id as "bindingId", version';

// The caller supplies a verified trunk attachment and, only for a decision,
// a fresh owner session. Neither identity is a workstation request field.
export function workspaceDecisions(active: ActiveNodeTransaction, now: () => number) {
  return {
    async propose(source: CatalogueAttachment, input: WorkspaceRequest) {
      check(input);
      const { requestId, localWorkspaceId } = input;
      return active(source, async tx => {
        const params = [source.enrolmentRef, requestId];
        await tx.run('insert into remote.workspace_decisions ' +
          '(enrolment_ref,request_id,local_workspace_id,requested_at) values (?,?,?,?) on conflict do nothing',
          [...params, localWorkspaceId, new Date(now())]);
        const [row] = await tx.all('select ' + projection + ' from remote.workspace_decisions ' +
          'where enrolment_ref=? and request_id=? and local_workspace_id=?', [...params, localWorkspaceId]);
        if (!row) throw new Error('Workspace request conflict');
        return row;
      });
    },

    async review(source: CatalogueAttachment, owner: BrowserSession) {
      return active(source, async tx => {
        const { meshId, tenantId, userId, enrolmentRef } = source;
        if (owner.meshId !== meshId || owner.tenantId !== tenantId || owner.userId !== userId ||
            !(owner.expiresAt > now())) throw new Error('Workspace owner required');
        const [proposal] = await tx.all('select request_id as "requestId", local_workspace_id as "localWorkspaceId" ' +
          'from remote.workspace_decisions where enrolment_ref=? and decision is null ' +
          'order by requested_at,request_id limit 1', [enrolmentRef]);
        const rows = proposal ? await tx.all('select workspace_id from remote.cme_workspaces ' +
          'where mesh_id=? and tenant_id=? and user_id=? order by workspace_id', [meshId, tenantId, userId]) : [];
        return { proposal: proposal ?? null, targets: rows.map(row => row.workspace_id) };
      });
    },

    async decide(source: CatalogueAttachment, owner: BrowserSession, input: WorkspaceRequest, choice: Choice) {
      check(input);
      const { requestId, localWorkspaceId } = input;
      const { decision } = choice;
      const target = choice.decision === 'link' ? choice.workspaceId : undefined;
      if (!['create', 'link', 'cancel'].includes(decision) ||
          (decision === 'link' && (typeof target !== 'string' || !target || target.length > 256))) {
        throw new Error('Invalid workspace decision');
      }
      return active(source, async tx => {
        const { meshId, tenantId, userId, enrolmentRef } = source;
        if (owner.meshId !== meshId || owner.tenantId !== tenantId || owner.userId !== userId ||
            !(owner.expiresAt > now())) throw new Error('Workspace owner required');
        const key = [enrolmentRef, requestId, localWorkspaceId];
        const where = ' where enrolment_ref=? and request_id=? and local_workspace_id=?';
        const [row] = await tx.all('select ' + projection + ' from remote.workspace_decisions' + where, key);
        if (!row) throw new Error('Workspace proposal required');
        if (row.decision !== null) {
          if (row.decision !== decision || (decision === 'link' && target !== row.workspaceId)) {
            throw new Error('Workspace already decided');
          }
          return row;
        }
        const workspace = decision === 'create' ? randomUUID() : target ?? null;
        const at = new Date(now());
        if (decision === 'create') {
          await tx.run('insert into remote.cme_workspaces (mesh_id,tenant_id,workspace_id,user_id,kind,created_at) ' +
            "values (?,?,?,?,'personal',?)", [meshId, tenantId, workspace, userId, at.toISOString()]);
        } else if (decision === 'link') {
          const [owned] = await tx.all('select 1 from remote.cme_workspaces ' +
            'where mesh_id=? and tenant_id=? and workspace_id=? and user_id=? for share',
            [meshId, tenantId, workspace, userId]);
          if (!owned) throw new Error('Workspace owner required');
        }
        const [receipt] = await tx.all('update remote.workspace_decisions set decision=?,decided_by=?,decided_at=?, ' +
          'workspace_id=?,binding_id=?' + where + ' and decision is null returning ' + projection,
          [decision, userId, at, workspace, workspace ? randomUUID() : null, ...key]);
        if (!receipt) throw new Error('Workspace decision conflict');
        return receipt;
      });
    },

    // A reservation has no view, share or control rights.
    async reserve(source: CatalogueAttachment, input: Reservation) {
      const { requestId, bindingId, bindingVersion, runId } = input;
      if (typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/u.test(requestId) ||
          typeof bindingId !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(bindingId) ||
          !Number.isSafeInteger(bindingVersion) || bindingVersion < 1 ||
          typeof runId !== 'string' || !/^run_[A-Za-z0-9_-]{43}$/u.test(runId)) {
        throw new Error('Invalid reservation');
      }
      return active(source, async tx => {
        const { meshId, tenantId, userId, enrolmentRef } = source;
        const [binding] = await tx.all('select d.workspace_id from remote.workspace_decisions d ' +
          'join remote.cme_workspaces w on w.workspace_id=d.workspace_id ' +
          'where w.mesh_id=? and w.tenant_id=? and w.user_id=? and d.enrolment_ref=? ' +
          'and d.binding_id=? and d.version=? and d.decided_by=w.user_id for share of w',
          [meshId, tenantId, userId, enrolmentRef, bindingId, bindingVersion]);
        if (!binding) throw new Error('Workspace binding required');
        const at = new Date(now());
        await tx.run('insert into remote.private_run_pairs ' +
          '(pair_id,binding_id,binding_version,run_id,site_thread_id,reserved_at) values (?,?,?,?,?,?) ' +
          'on conflict (binding_id,run_id) do nothing', [randomUUID(), bindingId, bindingVersion, runId, randomUUID(), at]);
        const [pair] = await tx.all('select pair_id as "pairId",site_thread_id as "siteThreadId",version ' +
          'from remote.private_run_pairs where binding_id=? and binding_version=? and run_id=?',
          [bindingId, bindingVersion, runId]);
        if (!pair) throw new Error('Stale reservation');
        const key = [enrolmentRef, requestId, pair.pairId];
        await tx.run('insert into remote.pair_requests (enrolment_ref,request_id,pair_id,requested_at) ' +
          'values (?,?,?,?) on conflict do nothing', [...key, at]);
        const [receipt] = await tx.all('select 1 from remote.pair_requests ' +
          'where enrolment_ref=? and request_id=? and pair_id=?', key);
        if (!receipt) throw new Error('Reservation conflict');
        return { requestId, bindingId, bindingVersion, runId, workspaceId: binding.workspace_id,
          pairId: pair.pairId, siteThreadId: pair.siteThreadId, pairVersion: pair.version };
      });
    },
  };
}
