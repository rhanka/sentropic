import { createHash } from 'node:crypto';
import type { EnrolmentSqlSession as Session } from '@sentropic/cluster-mesh/node-enrolment';
import type { ConnectionControlGrant } from '../ports/remote.ts';
import type { BrowserSession, ControlState } from '../broker/protocol.ts';
import type { LeaseState, TerminalTarget } from '../broker/predicates.ts';
import type { CatalogueAttachment } from '../catalogue/read-model.ts';
import type { ActiveNodeTransaction, Reservation } from './workspace-decisions.ts';

// Internal evidence only. The peer supplies neither the site decision nor the broker lease.
type Share = Reservation & Required<TerminalTarget> & {
  workspaceId: string; siteThreadId: string; pairId: string; pairVersion: number;
  liveChatRevision?: string; operate: boolean;
};
type Policy = { revision: string; observe: boolean; operate: boolean; expiresAt: number };
type Writer = {
  connectionId: string; control: ControlState; lease: LeaseState; grant: ConnectionControlGrant;
  clockQualified: boolean; active: boolean;
};
type Live = { pair: Share; policy: Policy; writer?: Writer };

function digest(s: Share) {
  return createHash('sha256').update(JSON.stringify([s.requestId, s.bindingId, s.bindingVersion, s.workspaceId,
    s.runId, s.siteThreadId, s.pairId, s.pairVersion, s.sid, s.generation, s.incarnation,
    s.shareRevision, s.liveChatRevision, s.operate])).digest('hex');
}

async function reserved(tx: Session, node: CatalogueAttachment, pair: Share) {
  const [row] = await tx.all(
    'select 1 from remote.pair_requests r join remote.private_run_pairs p on p.pair_id=r.pair_id ' +
    'join remote.workspace_decisions d on d.binding_id=p.binding_id and d.version=p.binding_version ' +
    'join remote.cme_workspaces w on w.workspace_id=d.workspace_id and w.user_id=d.decided_by ' +
    'where r.enrolment_ref=d.enrolment_ref and r.enrolment_ref=? and r.request_id=? ' +
    'and w.mesh_id=? and w.tenant_id=? and w.user_id=? and w.workspace_id=? ' +
    'and p.binding_id=? and p.binding_version=? and p.pair_id=? and p.version=? ' +
    'and p.run_id=? and p.site_thread_id=? for share of w',
    [node.enrolmentRef, pair.requestId, node.meshId, node.tenantId, node.userId, pair.workspaceId,
      pair.bindingId, pair.bindingVersion, pair.pairId, pair.pairVersion, pair.runId, pair.siteThreadId]);
  return !!row;
}

function eligible(node: CatalogueAttachment, owner: BrowserSession, policy: Policy, now: number) {
  return node.meshId === owner.meshId && node.tenantId === owner.tenantId && node.userId === owner.userId &&
    Number.isSafeInteger(owner.expiresAt) && now < owner.expiresAt && policy.observe === true &&
    !!policy.revision && Number.isSafeInteger(policy.expiresAt) && now < policy.expiresAt;
}

// The caller reads the broker's current writer after storage I/O, on every effect.
function writerMatches(owner: BrowserSession, pair: Share, writer: Writer | undefined, now: number) {
  if (!writer || writer.active !== true || writer.clockQualified !== true || !writer.connectionId ||
      !pair.operate || pair.liveChatRevision !== pair.shareRevision) return false;
  const { control, lease, connectionId, grant } = writer;
  if (!grant || !lease || !control || grant.siteSessionId !== owner.siteSessionId || grant.userId !== owner.userId ||
      grant.tenantId !== owner.tenantId || grant.meshId !== owner.meshId || grant.connectionId !== connectionId ||
      !Number.isSafeInteger(grant.grantedAtMs) || grant.grantedAtMs > now) return false;
  return control.t === 'term.ctl.state' && control.state === 'granted' &&
    Number.isSafeInteger(control.ch) && control.ch >= 2 &&
    control.sid === pair.sid && control.generation === pair.generation && control.incarnation === pair.incarnation &&
    control.shareRevision === pair.shareRevision && lease.sid === pair.sid && lease.connectionId === connectionId &&
    Number.isSafeInteger(control.epoch) && control.epoch > 0 && control.epoch === lease.epoch &&
    [lease.leaseExpiresAtMs, grant.expiresAtMs].every(end => Number.isSafeInteger(end) && now < end);
}

export function pairAuthority(active: ActiveNodeTransaction, now: () => number) {
  return {
    async confirm(node: CatalogueAttachment, owner: BrowserSession, site: Share, peer: Share, policy: Policy) {
      site = { ...site };
      peer = { ...peer };
      policy = { ...policy };
      return active(node, async (tx, expiresAt) => {
        if (owner.userId !== node.userId || owner.tenantId !== node.tenantId || owner.meshId !== node.meshId ||
            !await reserved(tx, node, site)) return 'denied';
        const [used] = await tx.all('select 1 from remote.pair_decisions where enrolment_ref=? and share_revision=?',
          [node.enrolmentRef, site.shareRevision]);
        const hash = digest(site);
        const at = now();
        const agree = !used && at < expiresAt && eligible(node, owner, policy, at) && hash === digest(peer) &&
          [site.sid, site.generation, site.incarnation].every(id => typeof id === 'string' && id.length > 0) &&
          typeof site.operate === 'boolean' && typeof site.shareRevision === 'string' &&
          /^[A-Za-z0-9_-]{22}$/u.test(site.shareRevision) &&
          (site.liveChatRevision === undefined || site.liveChatRevision === site.shareRevision);
        const outcome = !agree ? 'denied' : site.operate && policy.operate === true ? 'sessions.operate' : 'sessions.observe';
        const result = await tx.run('insert into remote.pair_decisions ' +
          '(enrolment_ref,request_id,pair_id,decided_by,policy_revision,share_revision,confirmation_digest,' +
          'outcome,decided_at,expires_at) values (?,?,?,?,?,?,?,?,?,?) on conflict do nothing',
          [node.enrolmentRef, site.requestId, site.pairId, owner.userId, policy.revision, site.shareRevision, hash,
            outcome, new Date(at), new Date(Math.min(expiresAt, policy.expiresAt))]);
        return result.changes === 1 ? outcome : 'denied';
      });
    },

    async allows(node: CatalogueAttachment, owner: BrowserSession, expected: Share,
      readLive: () => Live | undefined, action: 'sessions.observe' | 'sessions.operate' = 'sessions.observe') {
      const stored = await active(node, async (tx, expiresAt) => {
        if (!await reserved(tx, node, expected)) return;
        const [row] = await tx.all('select request_id,confirmation_digest,outcome,policy_revision,' +
          'floor(extract(epoch from expires_at)*1000)::bigint as deadline from remote.pair_decisions ' +
          'where enrolment_ref=? and pair_id=? and decided_by=? order by ordinal desc limit 1',
          [node.enrolmentRef, expected.pairId, owner.userId]);
        return row && { row, expiresAt };
      });
      if (!stored) return false;
      const { row: decision, expiresAt } = stored;
      const live = readLive();
      const at = now();
      if (!live || !(at < expiresAt) || !eligible(node, owner, live.policy, at) ||
          !(at < Number(decision.deadline)) || decision.policy_revision !== live.policy.revision ||
          decision.request_id !== expected.requestId || decision.confirmation_digest !== digest(expected) ||
          decision.confirmation_digest !== digest(live.pair)) return false;
      if (action === 'sessions.observe') return decision.outcome === 'sessions.observe' || decision.outcome === 'sessions.operate';
      return action === 'sessions.operate' && decision.outcome === action &&
        live.policy.operate === true && writerMatches(owner, live.pair, live.writer, at);
    },
  };
}
