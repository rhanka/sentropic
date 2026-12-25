import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, type KeyObject } from 'node:crypto';
import pg from 'pg';
import {
  createEnrolmentStore as createStore, createPostgresEnrolmentAdapter as postgres,
  DEFAULT_ENROLMENT_SECURITY_CONFIG as defaults, EnrolmentAuthority as Authority,
  enrolmentFingerprint as fingerprint, publicKeyObject, rawPublicKeyBase64,
  DEFAULT_REPLAY_GUARD_CAPACITY, REPLAY_MAX_HORIZON_MS,
  type EnrolmentSqlSession as Session, type ReplayDecision,
} from '@sentropic/cluster-mesh/node-enrolment';
import { computeKeyFingerprint } from './control-state-store.ts';
import type { MondayServerConfig } from '../main.ts';
import type { CatalogueAttachment } from '../catalogue/read-model.ts';
import type { AuditSinkPort } from '../ports/remote.ts';
import type { BrokerReceipt } from '../audit/broker.ts';

export interface ApprovedKey {
  publicKey: KeyObject;
  /** The link may end before the pairing or the site's absolute deadline. */
  expiresAt: number;
  hardExpiresAt?: number;
  operate: boolean;
  workspaceScope?: string;
}

export function createEnrollmentStore(config: MondayServerConfig, connectionString: string,
  audit: AuditSinkPort<BrokerReceipt>, now: () => number, log: (message: string) => void,
  refreshNonceKey?: Uint8Array, canRenew = () => true, isKeyRevoked: (fingerprint: string) => boolean = () => false) {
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
    await pool.query('select digest, expires_at from remote.status_replays limit 0');
    return true;
  }

  async function bootstrap() {
    await store.applySchema(); // The migration Job owns DDL. Runtime only verifies v5.
    await store.bootstrapTenant({ meshId, tenantId, subjectUserId: userId, nowIso: authority.nowIso(),
      personalWorkspaceId: 'personal:' + userId, usagesEnabled: [...config.base.enrolmentUsagesEnabled] });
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

  // 0.48.x retries the signed trunk handshake but has no HTTP refresh client.
  // Only the last successful passkey release can authorize a new link window.
  // Its start is fixed at release, so retries never slide the deadline.
  async function reopenedUntil(key: KeyObject, approvedAt: number) {
    const fp = computeKeyFingerprint(key);
    const [release] = await adapter.all(
      `select receipt->>'reopenedAt' as opened, last_stop->>'at' as stopped, receipt->'resumeKeys' as keys,
         receipt->'attributed' as attributed
       from remote.v1_control_state, jsonb_each(control_orders) as orders(id, receipt)
       where singleton_id and not killed and not quarantined and not (? = any(revoked_node_fingerprints))
         and last_stop->>'reason'='owner-kill' and receipt->>'operation'='reactivate' and receipt->>'outcome'='applied'
       order by (receipt->>'generation')::bigint desc limit 1`, [fp]);
    // A release of an unnumbered stop has no attributable start. Never fall
    // back to an older release either.
    if (!release || release.attributed === false || !Array.isArray(release.keys) || !release.keys.includes(fp)) return 0;
    const opened = Date.parse(String(release.opened));
    const stopped = Number(release.stopped);
    if (!(approvedAt <= stopped && stopped <= opened && opened <= now())) return 0;
    return opened + security.refreshIntervalHours * 3_600_000;
  }

  async function approvedKey(nodeId: string, ref: string, renewing: boolean): Promise<ApprovedKey | undefined> {
    const [row] = await (context.getStore() ?? adapter).all(
      `select public_key, fingerprint, jsonb_exists(usages::jsonb,'sessions.operate') as operate,
          workspace_scope, approved_at, hard_expires_at, refresh_expires_at, link_auth_expires_at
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
    const hardExpiresAt = Math.min(config.v1ExpiresAtMs, Date.parse(row.approved_at) + days * 86_400_000,
      Date.parse(row.hard_expires_at), Date.parse(row.refresh_expires_at));
    const raw = Buffer.from(row.public_key, 'base64');
    if (!(now() < hardExpiresAt) || raw.length !== 32 || fingerprint(raw) !== row.fingerprint) return;
    const publicKey = publicKeyObject(raw);
    let expiresAt = renewing ? hardExpiresAt : Math.min(hardExpiresAt, Date.parse(row.link_auth_expires_at));
    if (expiresAt <= now()) {
      expiresAt = Math.min(hardExpiresAt, await reopenedUntil(publicKey, Date.parse(row.approved_at)));
    }
    if (now() < expiresAt) {
      return { publicKey, expiresAt, hardExpiresAt, operate: row.operate === true,
        workspaceScope: String(row.workspace_scope) };
    }
  }

  async function lookup(nodeId: string, ref: string) {
    // A cold boot may have reached a silent database. The first returning
    // workstation must not depend on an operator visiting diagnostics.
    await initialize();
    return approvedKey(nodeId, ref, false);
  }

  // The workspace of a session that names none. The scope comes from the live
  // enrolment that admitted the connection, and the mesh store must confirm that
  // this user owns the personal workspace. The row itself has no say.
  async function personalWorkspace(of: CatalogueAttachment): Promise<string | null> {
    if (of.meshId !== meshId || of.tenantId !== tenantId || of.userId !== userId) return null;
    const approved = await lookup(of.nodeId, of.enrolmentRef);
    if (approved?.workspaceScope !== 'personal') return null;
    const workspaceId = 'personal:' + userId;
    return await store.findWorkspaceOwner(meshId, tenantId, workspaceId) === userId ? workspaceId : null;
  }

  // Only the link deadline may lapse before a refresh. Lock service acceptance
  // across the check and the mesh transaction that consumes the signed nonce.
  // A failure before the mesh handler runs is unavailability, never a ban.
  async function withRenewableKey(nodeId: string, ref: string, act: () => Promise<Response>) {
    let acting = false;
    try {
      return await adapter.withTransaction(async tx => {
        await tx.all('select enrolment_ref from remote.cme_enrolments where enrolment_ref=? for update', [ref]);
        return context.run(tx, async () => {
          const approved = await approvedKey(nodeId, ref, true);
          // A completed lookup without an approved key, or a ban this process
          // already holds, refuses even when the control row is missing.
          if (!approved) return renewalRefused();
          const fp = computeKeyFingerprint(approved.publicKey);
          if (isKeyRevoked(fp)) return renewalRefused();
          // The mesh ban and the Remote stop are separate facts. Lock the
          // latter through the nonce rotation so a concurrent stop wins in order.
          const [control] = await tx.all(
            'select killed, quarantined, revoked_node_fingerprints from remote.v1_control_state where singleton_id for share');
          const refusal = renewalRefusal(fp, control, canRenew);
          if (refusal) return refusal;
          acting = true;
          return act();
        });
      });
    } catch (error) {
      if (acting) throw error;
      log('Remote renewal lookup unavailable');
      return renewalUnavailable();
    }
  }

  function serialized<T>(ref: string, act: (tx: Session) => Promise<T>) {
    return adapter.withTransaction(async tx => {
      await tx.all('select ceremony_ref from remote.cme_ceremonies where ceremony_ref=? for update', [ref]);
      return context.run(tx, act, tx);
    });
  }

  return { authority, ownerUserId: userId, enrolmentRef: config.enrollmentRef, withRenewableKey, acceptRemote, initialize, schemaCompatible, lookup, personalWorkspace, serialized,
    async close() { authority.stop(); await pool.end(); } };
}

export type Enrollment = ReturnType<typeof createEnrollmentStore>;

const renewalRefused = () => Response.json({ code: 'refresh-refused' }, { status: 403 });
const renewalUnavailable = () => Response.json({ code: 'refresh-unavailable', retryable: true, retryAfterSec: 5 },
  { status: 503, headers: { 'Retry-After': '5' } });

/**
 * The decision for an approved, not locally denied key, given the control row
 * read under its share lock. Independent denials come before availability: a
 * missing row or a site stop never hides a ban. Only a complete healthy row
 * lets the mesh handler consume the signed nonce.
 */
export function renewalRefusal(fingerprint: string, control: Record<string, unknown> | undefined,
  canRenew: () => boolean): Response | undefined {
  if (control && (control.quarantined || !Array.isArray(control.revoked_node_fingerprints) ||
      control.revoked_node_fingerprints.includes(fingerprint))) return renewalRefused();
  if (!control || control.killed || !canRenew()) return renewalUnavailable();
  return undefined;
}
