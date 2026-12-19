import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, type KeyObject } from 'node:crypto';
import pg from 'pg';
import { pairAuthority } from './pair-authority.ts';
import { workspaceDecisions, type ActiveNodeTransaction } from './workspace-decisions.ts';
import {
  createEnrolmentStore as createStore, createPostgresEnrolmentAdapter as postgres,
  DEFAULT_ENROLMENT_SECURITY_CONFIG as defaults, EnrolmentAuthority as Authority,
  enrolmentFingerprint as fingerprint, publicKeyObject, rawPublicKeyBase64,
  DEFAULT_REPLAY_GUARD_CAPACITY, REPLAY_MAX_HORIZON_MS,
  type EnrolmentSqlSession as Session, type ReplayDecision,
} from '@sentropic/cluster-mesh/node-enrolment';
import type { MondayServerConfig } from '../main.ts';
import type { AuditSinkPort } from '../ports/remote.ts';
import type { BrokerReceipt } from '../audit/broker.ts';

export interface ApprovedKey {
  publicKey: KeyObject;
  expiresAt: number;
  operate: boolean;
}

export function createEnrollmentStore(config: MondayServerConfig, connectionString: string,
  audit: AuditSinkPort<BrokerReceipt>, now: () => number, log: (message: string) => void,
  refreshNonceKey?: Uint8Array, disconnect?: (ref: string) => void) {
  const { meshId, endpoint, oidcClientId, maxStepUpProofAge, maxEnrolmentAgeDays: days } = config.base;
  const { tenantId, ownerUserId: userId } = config;
  const pool = new pg.Pool({ connectionString, max: 6, connectionTimeoutMillis: 2000,
    statement_timeout: 4000, query_timeout: 5000 });
  pool.on('error', () => log('Remote enrollment database unavailable'));
  const adapter = postgres({ pool, schema: 'remote' });
  // Include the initial read and nonce rotation in the same row lock, even
  // across replicas. The mesh adapter joins nested authority transactions.
  const context = new AsyncLocalStorage<Session>();
  const security = { ...defaults, maxEnrolmentAgeDays: days, maxStepUpProofAgeSec: maxStepUpProofAge,
    refreshWindowDays: Math.min(days, defaults.refreshWindowDays),
    expiryWarningThresholdsDays: defaults.expiryWarningThresholdsDays.filter(d => d < days) };
  const store = createStore({
    ...adapter,
    async execDDL() { throw new Error('Run the Remote migration Job before startup'); },
    all: (...args) => (context.getStore() ?? adapter).all(...args),
    run: (...args) => (context.getStore() ?? adapter).run(...args),
  }, { config: security });
  const authority = new Authority({
    store, refreshNonceKey, config: security, binding: { meshId, endpoint }, siteClient: 'remote',
    onLinkClose: ({ enrolmentRef }) => disconnect?.(enrolmentRef),
    onLifecycle: ({ kind, enrolmentRef }) => {
      if (kind === 'step-up-required' || kind === 'hard-expired') disconnect?.(enrolmentRef);
    },
    replayGuard: {
      async consume({ namespace, nonce, acceptUntilMs, nowMs }): Promise<ReplayDecision> {
        if (!Number.isSafeInteger(acceptUntilMs) || !Number.isSafeInteger(nowMs) ||
            acceptUntilMs - nowMs > REPLAY_MAX_HORIZON_MS) return 'invalid';
        if (acceptUntilMs <= nowMs) return 'expired';
        const digest = createHash('sha256').update(JSON.stringify([namespace, nonce])).digest();
        try {
          return await adapter.withTransaction(async tx => {
            // Serialize capacity accounting across replicas. A full ledger never
            // evicts an unexpired proof to admit another one.
            await tx.all('select pg_advisory_xact_lock(721409)');
            await tx.run('delete from remote.status_replays where expires_at <= ?', [new Date(nowMs)]);
            const [size] = await tx.all('select count(*)::integer as n from remote.status_replays');
            if (Number(size.n) >= DEFAULT_REPLAY_GUARD_CAPACITY) return 'unavailable' as const;
            const { changes } = await tx.run('insert into remote.status_replays (digest,expires_at) ' +
              'values (?,?) on conflict do nothing', [digest, new Date(acceptUntilMs)]);
            return changes === 1 ? 'accepted' as const : 'replay' as const;
          });
        } catch {
          return 'unavailable';
        }
      },
    },
    ownerClientId: oidcClientId, now: () => new Date(now()),
    audit: { append: async event => {
      const receipt = { event: 'enrollment' as const, count: 1, decision: event.kind.slice(event.kind.indexOf('.') + 1),
        ...(event.actor === 'user' ? { userId } : {}), fingerprint: event.fingerprint,
        occurredAt: new Date(now()).toISOString() };
      await audit.append(receipt);
    } },
  });

  let startup: Promise<void> | undefined;
  function initialize() {
    startup ??= bootstrap().catch(error => {
      startup = undefined;
      throw error;
    });
    return startup;
  }

  async function schemaCompatible() {
    await initialize();
    await pool.query('select accepted_services from remote.cme_enrolments limit 0');
    await pool.query('select confirmation_digest,outcome from remote.pair_decisions limit 0');
    await pool.query('select enrolment_ref,decision from remote.workspace_decisions limit 0');
    await pool.query('select digest, expires_at from remote.status_replays limit 0');
    return true;
  }

  async function bootstrap() {
    await store.applySchema(); // The migration Job owns DDL. Runtime only verifies v5.
    await store.bootstrapTenant({ meshId, tenantId, subjectUserId: userId, nowIso: authority.nowIso(),
      personalWorkspaceId: 'personal:' + userId, usagesEnabled: ['sessions.observe'] });
    if (config.base.profile === 'qualification') await adapter.withTransaction(seed);
    await authority.start();
  }

  async function acceptRemote(tx: Session, ref: string) {
    const result = await tx.run(
      "update remote.cme_enrolments set accepted_services=array['remote'] " +
      "where enrolment_ref=? and mesh_id=? and endpoint=? and tenant_id=? and user_id=? " +
      "and status='live' and cardinality(accepted_services)=0", [ref, meshId, endpoint, tenantId, userId]);
    if (result.changes !== 1) throw new Error('Remote service acceptance unavailable');
  }

  async function seed(tx: Session) {
    const key = rawPublicKeyBase64(config.publicKey);
    const at = authority.nowIso();
    const expiry = new Date(now() + days * 86_400_000).toISOString();
    // A duplicate reference or live tuple never changes a prior decision.
    const inserted = await store.insertEnrolment({
      meshId, tenantId, userId, endpoint, nodeId: config.nodeId, enrolmentRef: config.enrollmentRef,
      publicKey: key, fingerprint: fingerprint(Buffer.from(key, 'base64')), deviceName: config.nodeId,
      usages: ['sessions.observe', 'sessions.operate'], workspaceScope: 'personal', instances: [],
      approval: { client: 'remote', acr: 'provisioned', amr: [], authTime: at, jti: config.enrollmentRef },
      approvedAt: at, lastRefreshedAt: at, hardExpiresAt: expiry, refreshExpiresAt: expiry,
      linkAuthExpiresAt: expiry, status: 'live', stepUpRequired: false,
    });
    if (inserted.ok) await acceptRemote(tx, config.enrollmentRef);
  }

  async function approvedKey(nodeId: string, ref: string, renewing: boolean): Promise<ApprovedKey | undefined> {
    const [row] = await (context.getStore() ?? adapter).all(
      `select public_key, fingerprint, jsonb_exists(usages::jsonb,'sessions.operate') as operate,
          approved_at, hard_expires_at, refresh_expires_at, link_auth_expires_at
       from remote.cme_enrolments e where enrolment_ref=? and node_id=?
         and mesh_id=? and endpoint=? and tenant_id=? and user_id=?
         and (? or approval::jsonb->>'acr' <> 'provisioned')
         and status='live' and step_up_required=0 and 'remote'=any(accepted_services)
         and jsonb_exists(usages::jsonb,'sessions.observe')
         and not exists (select 1 from remote.cme_revoked_public_keys b where b.public_key=e.public_key or b.fingerprint=e.fingerprint)`,
      [ref, nodeId, meshId, endpoint, tenantId, userId, config.base.profile === 'qualification']);
    if (!row || typeof row.public_key !== 'string' || typeof row.approved_at !== 'string' ||
        typeof row.hard_expires_at !== 'string' || typeof row.refresh_expires_at !== 'string' ||
        typeof row.link_auth_expires_at !== 'string') return;
    const expiresAt = Math.min(config.v1ExpiresAtMs, Date.parse(row.approved_at) + days * 86_400_000,
      Date.parse(row.hard_expires_at), Date.parse(row.refresh_expires_at),
      renewing ? Infinity : Date.parse(row.link_auth_expires_at));
    const raw = Buffer.from(row.public_key, 'base64');
    if (now() < expiresAt && raw.length === 32 && fingerprint(raw) === row.fingerprint) {
      return { publicKey: publicKeyObject(raw), expiresAt, operate: row.operate === true };
    }
  }

  const lookup = (nodeId: string, ref: string) => approvedKey(nodeId, ref, false);

  // Only the link deadline may lapse before a refresh. Lock service acceptance
  // across the check and the mesh transaction that consumes the signed nonce.
  function withRenewableKey(nodeId: string, ref: string, act: () => Promise<Response>) {
    return adapter.withTransaction(async tx => {
      await tx.all('select enrolment_ref from remote.cme_enrolments where enrolment_ref=? for update', [ref]);
      return context.run(tx, async () => {
        if (!await approvedKey(nodeId, ref, true)) return Response.json({ code: 'refresh-refused' }, { status: 403 });
        return act();
      });
    });
  }

  async function ownerNode(enrolmentRef: string) {
    await initialize();
    const [row] = await adapter.all(
      'select node_id from remote.cme_enrolments where enrolment_ref=? and mesh_id=? and endpoint=? ' +
      "and tenant_id=? and user_id=? and status='live' and 'remote'=any(accepted_services) " +
      "and approval::jsonb->>'acr' <> 'provisioned'", [enrolmentRef, meshId, endpoint, tenantId, userId]);
    if (typeof row?.node_id === 'string') return { meshId, tenantId, userId, enrolmentRef, nodeId: row.node_id };
  }

  async function ownerWorkstations() {
    await initialize();
    return adapter.all(
      'select enrolment_ref as "enrolmentRef", device_name as "deviceName", fingerprint, ' +
      `step_up_challenge_id as "challengeId", step_up_snapshot::jsonb->'clientMeta' as "clientMeta" ` +
      ', exists(select 1 from remote.workspace_decisions d where d.enrolment_ref=e.enrolment_ref ' +
      'and d.decision is null) as "workspacePending" ' +
      'from remote.cme_enrolments e where mesh_id=? and endpoint=? and tenant_id=? and user_id=? ' +
      "and status in ('live','step-up-required') and 'remote'=any(accepted_services) " +
      "and approval::jsonb->>'acr' <> 'provisioned' order by approved_at desc",
      [meshId, endpoint, tenantId, userId]);
  }

  function withOwnerRecord(ref: string, act: () => Promise<Response>) {
    return adapter.withTransaction(async tx => {
      const rows = await tx.all(
        'select enrolment_ref from remote.cme_enrolments where enrolment_ref=? and mesh_id=? and endpoint=? ' +
        "and tenant_id=? and user_id=? and status in ('live','step-up-required') for update",
        [ref, meshId, endpoint, tenantId, userId]);
      if (rows.length !== 1) return Response.json({ code: 'unknown-enrolment' }, { status: 403 });
      return context.run(tx, act);
    });
  }

  function serialized<T>(ref: string, act: (tx: Session) => Promise<T>) {
    return adapter.withTransaction(async tx => {
      await tx.all('select ceremony_ref from remote.cme_ceremonies where ceremony_ref=? for update', [ref]);
      return context.run(tx, act, tx);
    });
  }

  const active: ActiveNodeTransaction = (source, act) => adapter.withTransaction(async tx => {
    if (source.meshId !== meshId || source.tenantId !== tenantId || source.userId !== userId) {
      throw new Error('Wrong workspace authority');
    }
    const { nodeId, enrolmentRef } = source;
    await tx.all('select enrolment_ref from remote.cme_enrolments where enrolment_ref=? for update', [enrolmentRef]);
    return context.run(tx, async () => {
      const key = await lookup(nodeId, enrolmentRef);
      if (!key) throw new Error('Inactive workstation');
      return act(tx, key.expiresAt);
    });
  });

  return { pairs: pairAuthority(active, now), ownerNode, workspaces: workspaceDecisions(active, now),
    authority, ownerUserId: userId, ownerWorkstations, withOwnerRecord, withRenewableKey, acceptRemote, initialize, schemaCompatible, lookup, serialized,
    async close() { authority.stop(); await pool.end(); } };
}

export type Enrollment = ReturnType<typeof createEnrollmentStore>;
