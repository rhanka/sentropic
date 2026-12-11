import {
  DEFAULT_ENROLMENT_SECURITY_CONFIG,
} from './config.js';
import {
  ENROLMENT_MIGRATIONS,
  ENROLMENT_SCHEMA_VERSION,
  ENROLMENT_TABLE_PREFIX,
} from './store-schema.js';
import {
  EnrolmentSchemaError,
  type CeremonyRecord,
  type EnrolmentFieldPatch,
  type NewCeremonyRecord,
  type RevokeRecordResult,
  type TenantBootstrapInput,
  type TenantBootstrapResult,
  type TenantPolicy,
  type AllowRuleInput,
  type BlacklistInput,
  type EnrolmentSqlAdapter,
  type EnrolmentSqlSession,
  type EnrolmentStore,
  type EnrolmentStoreOptions,
  type EnrolmentTuple,
  type EnrolmentUpsertResult,
  type FirstEnrolmentClock,
  type HabitCapacityResult,
  type HabitScope,
  type InstanceBindResult,
  type InstanceRevokeResult,
  type MintedStepUpProof,
  type RefreshNonceInput,
  type RefreshNonceResult,
  type StepUpJtiInput,
  type StepUpJtiResult,
  type UserGrantInput,
} from './store-contract.js';
import { canonicalPublicKeyBase64, decodePublicKey } from './signing.js';
import {
  ENROLMENT_MAX_INSTANCES_PER_RECORD,
  PROPAGATION_MAX_GRANT_TUPLES,
  enrolmentFingerprint,
  isoAddDays,
  type ClientMetaTuple,
  type EnrolmentRecord,
  type HabitProfile,
  type InstanceIdentity,
  type NewEnrolmentRecord,
  type NewInstanceIdentity,
  type PropagationAllowRule,
  type PropagationUserGrant,
  type ReviewClock,
} from './types.js';

const INSTANCE_INSERT_BATCH = 128;

const jsonText = (value: unknown): string => JSON.stringify(value);

const parseJson = <T>(text: unknown): T =>
  typeof text === 'string' ? (JSON.parse(text) as T) : (undefined as never);

const number = (value: unknown): number => Number(value ?? 0);

const text = (value: unknown): string | undefined =>
  value === null || value === undefined ? undefined : String(value);

const flag = (value: unknown): boolean => value === 1 || value === '1' || value === true;

const oneHourBefore = (iso: string): string =>
  new Date(Date.parse(iso) - 3_600_000).toISOString();

// Clause 18 keys rest only in canonical raw-32 base64 form; an
// undecodable value (never produced by the authority) is kept verbatim
// so direct store fixtures stay readable.
const canonicalKey = (value: string): string =>
  canonicalPublicKeyBase64(value) ?? value;

/**
 * WET-2.2 clause 8 enrolment store over a dialect-neutral SQL adapter.
 * Concurrency discipline: uniqueness from constraints, atomicity from
 * conditional statements and row locks inside transactions.
 */
class EnrolmentStoreImpl implements EnrolmentStore {
  private readonly adapter: EnrolmentSqlAdapter;
  private readonly options: EnrolmentStoreOptions;
  private readonly session: EnrolmentSqlSession;
  private readonly config: typeof DEFAULT_ENROLMENT_SECURITY_CONFIG;
  private savepointSeq = 0;

  // Runs one statement under a savepoint so a unique violation can be
  // classified without poisoning a PostgreSQL transaction (25P02).
  private async runSavepointed(
    tx: EnrolmentSqlSession,
    sql: string,
    params: readonly unknown[],
  ): Promise<{ changes: number }> {
    this.savepointSeq += 1;
    const name = `cme_sp_${this.savepointSeq}`;
    await tx.run(`SAVEPOINT ${name}`);
    try {
      const result = await tx.run(sql, params);
      await tx.run(`RELEASE SAVEPOINT ${name}`);
      return result;
    } catch (error) {
      await tx.run(`ROLLBACK TO SAVEPOINT ${name}`);
      await tx.run(`RELEASE SAVEPOINT ${name}`);
      throw error;
    }
  }

  constructor(
    adapter: EnrolmentSqlAdapter,
    options: EnrolmentStoreOptions,
    session: EnrolmentSqlSession,
  ) {
    this.adapter = adapter;
    this.options = options;
    this.session = session;
    this.config = options.config ?? DEFAULT_ENROLMENT_SECURITY_CONFIG;
  }

  private table(name: string): string {
    return this.adapter.qualify(`${ENROLMENT_TABLE_PREFIX}${name}`);
  }

  private async all(sql: string, params?: readonly unknown[]) {
    return this.session.all(sql, params);
  }

  private async run(sql: string, params?: readonly unknown[]) {
    return this.session.run(sql, params);
  }

  // -- schema ---------------------------------------------------------------

  async applySchema(): Promise<void> {
    const through = this.options.migrationsThrough ?? ENROLMENT_SCHEMA_VERSION;
    if (through < 1 || through > ENROLMENT_SCHEMA_VERSION) {
      throw new EnrolmentSchemaError('enrolment-schema-through-invalid');
    }
    const current = await this.readMetaVersion();
    if (current > through) {
      throw new EnrolmentSchemaError('enrolment-schema-newer-than-code');
    }
    for (const migration of ENROLMENT_MIGRATIONS) {
      if (migration.version > through) {
        break;
      }
      if (migration.version <= current) {
        continue;
      }
      await this.adapter.execDDL(migration.sql);
      await this.adapter.run(
        `INSERT INTO ${this.table('schema_meta')} (key, value) VALUES ('version', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        [String(migration.version)],
      );
    }
  }

  private async readMetaVersion(): Promise<number> {
    try {
      const rows = await this.adapter.all(
        `SELECT value FROM ${this.table('schema_meta')} WHERE key = 'version'`,
      );
      if (rows.length === 0) {
        return 0;
      }
      const version = Number(rows[0].value);
      return Number.isInteger(version) && version >= 0 ? version : 0;
    } catch (error) {
      // Only a missing meta table means a fresh database:
      // PostgreSQL 42P01 (undefined table) or SQLite "no such
      // table". Matching the message text instead would also
      // swallow 3D000 (unknown database) and 42703 (undefined
      // column), which must surface like every other failure.
      const message = error instanceof Error ? error.message : String(error);
      const code = (error as { code?: unknown } | null)?.code;
      if (code === '42P01' || message.includes('no such table')) {
        return 0;
      }
      throw error;
    }
  }

  // -- transactions ----------------------------------------------------------

  async transaction<T>(operation: (txStore: EnrolmentStore) => Promise<T>): Promise<T> {
    return this.adapter.withTransaction(
      (txSession) => operation(new EnrolmentStoreImpl(this.adapter, this.options, txSession)),
    );
  }

  // -- enrolment records -----------------------------------------------------

  async insertEnrolment(record: NewEnrolmentRecord): Promise<EnrolmentUpsertResult> {
    if (record.instances.length > ENROLMENT_MAX_INSTANCES_PER_RECORD) {
      return { ok: false, code: 'instance-quota-exceeded' };
    }
    return this.adapter.withTransaction(async (tx) => {
      const byRef = await tx.all(
        `SELECT enrolment_ref FROM ${this.table('enrolments')} WHERE enrolment_ref = ?`,
        [record.enrolmentRef],
      );
      if (byRef.length > 0) {
        return { ok: false as const, code: 'duplicate-ref' as const };
      }
      const byTuple = await tx.all(
        `SELECT enrolment_ref FROM ${this.table('enrolments')}
         WHERE mesh_id = ? AND tenant_id = ? AND user_id = ? AND node_id = ?
           AND status <> 'revoked'`,
        [record.meshId, record.tenantId, record.userId, record.nodeId],
      );
      if (byTuple.length > 0) {
        return { ok: false as const, code: 'duplicate-tuple' as const };
      }
      try {
        await this.runSavepointed(tx,
          `INSERT INTO ${this.table('enrolments')} (
             enrolment_ref, mesh_id, endpoint, tenant_id, user_id, node_id,
             public_key, fingerprint, device_name, usages, workspace_scope,
             approval, approved_at, hard_expires_at, last_refreshed_at,
             refresh_expires_at, link_auth_expires_at, status,
             step_up_required, step_up_challenge_id, step_up_set_at,
             step_up_snapshot, anomaly_action, anomaly_signal_codes,
             anomaly_last_evaluated_at, previous_enrolment_ref,
             revoked_at, revoked_by
           ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          [
            record.enrolmentRef,
            record.meshId,
            record.endpoint,
            record.tenantId,
            record.userId,
            record.nodeId,
            canonicalKey(record.publicKey),
            record.fingerprint,
            record.deviceName,
            jsonText(record.usages),
            record.workspaceScope,
            jsonText(record.approval),
            record.approvedAt,
            record.hardExpiresAt,
            record.lastRefreshedAt,
            record.refreshExpiresAt,
            record.linkAuthExpiresAt,
            record.status,
            record.stepUpRequired ? 1 : 0,
            record.stepUpChallengeId ?? null,
            record.stepUpSetAt ?? null,
            record.stepUpSnapshot ? jsonText(record.stepUpSnapshot) : null,
            record.anomalyAction ?? null,
            record.anomalySignalCodes ? jsonText(record.anomalySignalCodes) : null,
            record.anomalyLastEvaluatedAt ?? null,
            record.previousEnrolmentRef ?? null,
            null,
            null,
          ],
        );
      } catch (error) {
        if (!this.adapter.isUniqueViolation(error)) {
          throw error;
        }
        const refAgain = await tx.all(
          `SELECT enrolment_ref FROM ${this.table('enrolments')} WHERE enrolment_ref = ?`,
          [record.enrolmentRef],
        );
        if (refAgain.length > 0) {
          return { ok: false as const, code: 'duplicate-ref' as const };
        }
        return { ok: false as const, code: 'duplicate-tuple' as const };
      }
      await this.insertInstanceRows(tx, record);
      return { ok: true as const };
    });
  }

  private async insertInstanceRows(
    tx: EnrolmentSqlSession,
    record: NewEnrolmentRecord,
  ): Promise<void> {
    const rows = record.instances;
    for (let offset = 0; offset < rows.length; offset += INSTANCE_INSERT_BATCH) {
      const batch = rows.slice(offset, offset + INSTANCE_INSERT_BATCH);
      const values = batch.map(() => '(?,?,?,?,?,?)').join(',');
      const params: unknown[] = [];
      for (const instance of batch) {
        params.push(
          record.enrolmentRef,
          instance.instanceId,
          canonicalKey(instance.instancePublicKey),
          instance.instanceFingerprint,
          'live',
          instance.boundAt,
        );
      }
      await tx.run(
        `INSERT INTO ${this.table('enrolment_instances')} (
           enrolment_ref, instance_id, instance_public_key, instance_fingerprint,
           status, bound_at
         ) VALUES ${values}`,
        params,
      );
    }
  }

  async findEnrolment(enrolmentRef: string): Promise<EnrolmentRecord | null> {
    const rows = await this.all(
      `SELECT * FROM ${this.table('enrolments')} WHERE enrolment_ref = ?`,
      [enrolmentRef],
    );
    if (rows.length === 0) {
      return null;
    }
    return this.mapEnrolment(rows[0]);
  }

  async findEnrolmentByTuple(tuple: EnrolmentTuple): Promise<EnrolmentRecord | null> {
    const rows = await this.all(
      `SELECT * FROM ${this.table('enrolments')}
       WHERE mesh_id = ? AND tenant_id = ? AND user_id = ? AND node_id = ?`,
      [tuple.meshId, tuple.tenantId, tuple.userId, tuple.nodeId],
    );
    if (rows.length === 0) {
      return null;
    }
    // Prefer the live (non-revoked) record when a revoked predecessor exists.
    const row = rows.find((entry) => String(entry.status) !== 'revoked') ?? rows[0];
    return this.mapEnrolment(row);
  }

  private mapInstance(instance: Record<string, unknown>): InstanceIdentity {
    return {
      instanceId: String(instance.instance_id),
      instancePublicKey: String(instance.instance_public_key),
      instanceFingerprint: String(instance.instance_fingerprint),
      status: String(instance.status) === 'revoked' ? 'revoked' : 'live',
      boundAt: String(instance.bound_at),
      revokedAt: text(instance.revoked_at),
      revokedBy: text(instance.revoked_by) as InstanceIdentity['revokedBy'],
    };
  }

  private async mapEnrolment(row: Record<string, unknown>): Promise<EnrolmentRecord> {
    const instanceRows = await this.all(
      `SELECT * FROM ${this.table('enrolment_instances')}
       WHERE enrolment_ref = ? ORDER BY instance_id`,
      [String(row.enrolment_ref)],
    );
    return this.mapEnrolmentRow(row, instanceRows.map((instance) => this.mapInstance(instance)));
  }

  // List reads fetch every instance row in one query; sweeps run
  // over all records on a fixed cadence, so per-row reads are 1+N.
  private async mapEnrolments(rows: Record<string, unknown>[]): Promise<EnrolmentRecord[]> {
    if (rows.length === 0) {
      return [];
    }
    const refs = rows.map((row) => String(row.enrolment_ref));
    const placeholders = refs.map(() => '?').join(', ');
    const instanceRows = await this.all(
      `SELECT * FROM ${this.table('enrolment_instances')}
       WHERE enrolment_ref IN (${placeholders}) ORDER BY enrolment_ref, instance_id`,
      refs,
    );
    const byRef = new Map<string, InstanceIdentity[]>();
    for (const instance of instanceRows) {
      const ref = String(instance.enrolment_ref);
      const list = byRef.get(ref) ?? [];
      list.push(this.mapInstance(instance));
      byRef.set(ref, list);
    }
    return rows.map((row) => this.mapEnrolmentRow(row, byRef.get(String(row.enrolment_ref)) ?? []));
  }

  private mapEnrolmentRow(row: Record<string, unknown>, instances: InstanceIdentity[]): EnrolmentRecord {
    return {
      enrolmentRef: String(row.enrolment_ref),
      meshId: String(row.mesh_id),
      endpoint: String(row.endpoint),
      tenantId: String(row.tenant_id),
      userId: String(row.user_id),
      nodeId: String(row.node_id),
      publicKey: String(row.public_key),
      fingerprint: String(row.fingerprint),
      deviceName: String(row.device_name),
      usages: parseJson<EnrolmentRecord['usages']>(row.usages) ?? [],
      workspaceScope: String(row.workspace_scope),
      approval: parseJson<EnrolmentRecord['approval']>(row.approval),
      approvedAt: String(row.approved_at),
      hardExpiresAt: String(row.hard_expires_at),
      lastRefreshedAt: String(row.last_refreshed_at),
      refreshExpiresAt: String(row.refresh_expires_at),
      linkAuthExpiresAt: String(row.link_auth_expires_at),
      status: String(row.status) as EnrolmentRecord['status'],
      stepUpRequired: flag(row.step_up_required),
      stepUpChallengeId: text(row.step_up_challenge_id),
      stepUpSetAt: text(row.step_up_set_at),
      stepUpSnapshot: text(row.step_up_snapshot)
        ? parseJson<NonNullable<EnrolmentRecord['stepUpSnapshot']>>(row.step_up_snapshot)
        : undefined,
      anomalyAction: text(row.anomaly_action) as EnrolmentRecord['anomalyAction'],
      anomalySignalCodes: text(row.anomaly_signal_codes)
        ? parseJson<string[]>(row.anomaly_signal_codes)
        : undefined,
      anomalyLastEvaluatedAt: text(row.anomaly_last_evaluated_at),
      previousEnrolmentRef: text(row.previous_enrolment_ref),
      revokedAt: text(row.revoked_at),
      revokedBy: text(row.revoked_by) as EnrolmentRecord['revokedBy'],
      instances,
    };
  }

  async bindInstance(
    enrolmentRef: string,
    instance: NewInstanceIdentity,
  ): Promise<InstanceBindResult> {
    return this.adapter.withTransaction(async (tx) => {
      const locked = await this.lockEnrolmentRow(tx, enrolmentRef);
      if (!locked) {
        return { ok: false as const, code: 'unknown-enrolment' as const };
      }
      const ownerRows = await tx.all(
        `SELECT status FROM ${this.table('enrolments')} WHERE enrolment_ref = ?`,
        [enrolmentRef],
      );
      if (ownerRows.length > 0 && String(ownerRows[0].status) === 'revoked') {
        return { ok: false as const, code: 'enrolment-revoked' as const };
      }
      const existing = await tx.all(
        `SELECT status FROM ${this.table('enrolment_instances')}
         WHERE enrolment_ref = ? AND instance_id = ?`,
        [enrolmentRef, instance.instanceId],
      );
      if (existing.length > 0) {
        return String(existing[0].status) === 'revoked'
          ? { ok: false as const, code: 'instance-revoked' as const }
          : { ok: false as const, code: 'instance-already-bound' as const };
      }
      const counted = await tx.all(
        `SELECT COUNT(*) AS total FROM ${this.table('enrolment_instances')}
         WHERE enrolment_ref = ?`,
        [enrolmentRef],
      );
      if (number(counted[0]?.total) >= ENROLMENT_MAX_INSTANCES_PER_RECORD) {
        return { ok: false as const, code: 'instance-quota-exceeded' as const };
      }
      await tx.run(
        `INSERT INTO ${this.table('enrolment_instances')} (
           enrolment_ref, instance_id, instance_public_key, instance_fingerprint,
           status, bound_at
         ) VALUES (?,?,?,?,?,?)`,
        [
          enrolmentRef,
          instance.instanceId,
          canonicalKey(instance.instancePublicKey),
          instance.instanceFingerprint,
          'live',
          instance.boundAt,
        ],
      );
      return { ok: true as const };
    });
  }

  async revokeInstance(
    enrolmentRef: string,
    instanceId: string,
    revokedAt: string,
    revokedBy: string,
  ): Promise<InstanceRevokeResult> {
    return this.adapter.withTransaction(async (tx) => {
      const locked = await this.lockEnrolmentRow(tx, enrolmentRef);
      if (!locked) {
        return { ok: false as const, code: 'unknown-enrolment' as const };
      }
      const existing = await tx.all(
        `SELECT status FROM ${this.table('enrolment_instances')}
         WHERE enrolment_ref = ? AND instance_id = ?`,
        [enrolmentRef, instanceId],
      );
      if (existing.length === 0) {
        return { ok: false as const, code: 'unknown-instance' as const };
      }
      if (String(existing[0].status) === 'revoked') {
        return { ok: false as const, code: 'already-revoked' as const };
      }
      await tx.run(
        `UPDATE ${this.table('enrolment_instances')}
         SET status = 'revoked', revoked_at = ?, revoked_by = ?
         WHERE enrolment_ref = ? AND instance_id = ?`,
        [revokedAt, revokedBy, enrolmentRef, instanceId],
      );
      return { ok: true as const };
    });
  }

  /** Serializes concurrent writers on one enrolment record (row lock). */
  private async lockEnrolmentRow(
    tx: EnrolmentSqlSession,
    enrolmentRef: string,
  ): Promise<boolean> {
    const result = await tx.run(
      `UPDATE ${this.table('enrolments')} SET device_name = device_name
       WHERE enrolment_ref = ?`,
      [enrolmentRef],
    );
    return result.changes > 0;
  }

  // -- single-use credentials -------------------------------------------------

  async consumeStepUpJti(input: StepUpJtiInput): Promise<StepUpJtiResult> {
    const inserted = await this.run(
      `INSERT INTO ${this.table('consumed_step_up_jtis')} (
         jti, purpose, target_id, site_session_id, user_id, consumed_at, expires_at
       ) VALUES (?,?,?,?,?,?,?)
       ON CONFLICT(jti) DO NOTHING`,
      [
        input.jti,
        input.purpose,
        input.targetId,
        input.siteSessionId,
        input.userId,
        input.consumedAt,
        input.expiresAt,
      ],
    );
    if (inserted.changes > 0) {
      return { ok: true };
    }
    const rows = await this.all(
      `SELECT purpose, target_id, site_session_id, user_id
       FROM ${this.table('consumed_step_up_jtis')} WHERE jti = ?`,
      [input.jti],
    );
    const row = rows[0];
    if (
      row &&
      String(row.purpose) === input.purpose &&
      String(row.target_id) === input.targetId &&
      String(row.site_session_id) === input.siteSessionId &&
      String(row.user_id) === input.userId
    ) {
      return { ok: false, code: 'step-up-already-consumed' };
    }
    return { ok: false, code: 'step-up-target-mismatch' };
  }

  async registerMintedStepUpProof(proof: MintedStepUpProof) {
    const inserted = await this.run(
      `INSERT INTO ${this.table('minted_step_up_proofs')} (
         jti, purpose, target_id, site_session_id, user_id, client, tenant_id, acr, amr,
         auth_time, step_up_issued_at, expires_at
       ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(jti) DO NOTHING`,
      [
        proof.jti, proof.purpose, proof.targetId, proof.siteSessionId,
        proof.userId, proof.client, proof.tenantId, proof.acr, jsonText(proof.amr),
        proof.authTime, proof.stepUpIssuedAt, proof.expiresAt,
      ],
    );
    return inserted.changes > 0
      ? { ok: true as const }
      : { ok: false as const, code: 'step-up-proof-duplicate-jti' as const };
  }

  async findMintedStepUpProof(jti: string): Promise<MintedStepUpProof | null> {
    const rows = await this.all(
      `SELECT * FROM ${this.table('minted_step_up_proofs')} WHERE jti = ?`,
      [jti],
    );
    if (rows.length === 0) {
      return null;
    }
    const row = rows[0];
    return {
      jti: String(row.jti), purpose: String(row.purpose),
      targetId: String(row.target_id), siteSessionId: String(row.site_session_id),
      userId: String(row.user_id), client: String(row.client),
      tenantId: String(row.tenant_id), acr: String(row.acr),
      amr: parseJson<string[]>(row.amr) ?? [],
      authTime: String(row.auth_time), stepUpIssuedAt: String(row.step_up_issued_at),
      expiresAt: String(row.expires_at),
    };
  }

  async sweepExpiredMintedStepUpProofs(nowIso: string): Promise<number> {
    const swept = await this.run(
      `DELETE FROM ${this.table('minted_step_up_proofs')} WHERE expires_at <= ?`,
      [nowIso],
    );
    return swept.changes;
  }

  async sweepExpiredStepUpJtis(nowIso: string): Promise<number> {
    const swept = await this.run(
      `DELETE FROM ${this.table('consumed_step_up_jtis')} WHERE expires_at <= ?`,
      [nowIso],
    );
    return swept.changes;
  }

  async insertRefreshNonce(input: RefreshNonceInput): Promise<RefreshNonceResult> {
    const inserted = await this.run(
      `INSERT INTO ${this.table('consumed_refresh_nonces')} (
         enrolment_ref, nonce_id, expires_at, consumed_at
       ) VALUES (?,?,?,?)
       ON CONFLICT(enrolment_ref, nonce_id) DO NOTHING`,
      [input.enrolmentRef, input.nonceId, input.expiresAt, input.consumedAt],
    );
    return inserted.changes > 0
      ? { ok: true }
      : { ok: false, code: 'refresh-nonce-replay' };
  }

  async countCommittedRefreshes(
    enrolmentRef: string,
    committedSinceIso: string,
  ): Promise<number> {
    const rows = await this.all(
      `SELECT COUNT(*) AS total FROM ${this.table('consumed_refresh_nonces')}
       WHERE enrolment_ref = ? AND consumed_at >= ?`,
      [enrolmentRef, committedSinceIso],
    );
    return number(rows[0]?.total);
  }

  async sweepExpiredRefreshNonces(nowIso: string): Promise<number> {
    const swept = await this.run(
      `DELETE FROM ${this.table('consumed_refresh_nonces')}
       WHERE expires_at < ? AND consumed_at < ?`,
      [nowIso, oneHourBefore(nowIso)],
    );
    return swept.changes;
  }

  // -- per-node habit profile (clause 27) --------------------------------------

  async readHabitProfile(scope: HabitScope): Promise<HabitProfile> {
    const networks = await this.all(
      `SELECT asn, country, first_seen_at, last_seen_at
       FROM ${this.table('habit_networks')} WHERE enrolment_ref = ? ORDER BY asn, country`,
      [scope.enrolmentRef],
    );
    const fingerprints = await this.all(
      `SELECT client_family, platform, arch, first_seen_at, last_seen_at
       FROM ${this.table('habit_fingerprints')} WHERE enrolment_ref = ?
       ORDER BY client_family, platform, arch`,
      [scope.enrolmentRef],
    );
    const observed = await this.all(
      `SELECT observed_at, asn, country, client_meta
       FROM ${this.table('habit_last_observed')} WHERE enrolment_ref = ?`,
      [scope.enrolmentRef],
    );
    return {
      knownNetworks: networks.map((row) => ({
        asn: String(row.asn),
        country: String(row.country),
        firstSeenAt: String(row.first_seen_at),
        lastSeenAt: String(row.last_seen_at),
      })),
      knownFingerprints: fingerprints.map((row) => ({
        clientFamily: String(row.client_family),
        platform: String(row.platform),
        arch: String(row.arch),
        firstSeenAt: String(row.first_seen_at),
        lastSeenAt: String(row.last_seen_at),
      })),
      lastObserved:
        observed.length > 0
          ? {
              observedAt: String(observed[0].observed_at),
              asn: text(observed[0].asn),
              country: text(observed[0].country),
              clientMeta: parseJson<ClientMetaTuple>(observed[0].client_meta),
            }
          : null,
    };
  }

  async insertKnownFingerprint(
    scope: HabitScope,
    entry: {
      clientFamily: string;
      platform: string;
      arch: string;
      firstSeenAt: string;
      lastSeenAt: string;
    },
  ): Promise<HabitCapacityResult> {
    return this.adapter.withTransaction(async (tx) => {
      const exists = await tx.all(
        `SELECT 1 AS found FROM ${this.table('habit_fingerprints')}
         WHERE enrolment_ref = ? AND client_family = ? AND platform = ? AND arch = ?`,
        [scope.enrolmentRef, entry.clientFamily, entry.platform, entry.arch],
      );
      if (exists.length === 0) {
        const counted = await tx.all(
          `SELECT COUNT(*) AS total FROM ${this.table('habit_fingerprints')}
           WHERE enrolment_ref = ?`,
          [scope.enrolmentRef],
        );
        if (number(counted[0]?.total) >= this.config.knownFingerprintsCapacity) {
          return 'capacity-exceeded' as const;
        }
      }
      await tx.run(
        `INSERT INTO ${this.table('habit_fingerprints')} (
           enrolment_ref, client_family, platform, arch, first_seen_at, last_seen_at
         ) VALUES (?,?,?,?,?,?)
         ON CONFLICT(enrolment_ref, client_family, platform, arch)
         DO UPDATE SET last_seen_at = excluded.last_seen_at`,
        [
          scope.enrolmentRef,
          entry.clientFamily,
          entry.platform,
          entry.arch,
          entry.firstSeenAt,
          entry.lastSeenAt,
        ],
      );
      return 'ok' as const;
    });
  }

  async touchKnownFingerprint(
    scope: HabitScope,
    key: { clientFamily: string; platform: string; arch: string },
    lastSeenAt: string,
  ): Promise<boolean> {
    const result = await this.run(
      `UPDATE ${this.table('habit_fingerprints')} SET last_seen_at = ?
       WHERE enrolment_ref = ? AND client_family = ? AND platform = ? AND arch = ?`,
      [lastSeenAt, scope.enrolmentRef, key.clientFamily, key.platform, key.arch],
    );
    return result.changes > 0;
  }

  async insertKnownNetwork(
    scope: HabitScope,
    entry: {
      asn: string;
      country: string;
      firstSeenAt: string;
      lastSeenAt: string;
    },
  ): Promise<HabitCapacityResult> {
    return this.adapter.withTransaction(async (tx) => {
      const exists = await tx.all(
        `SELECT 1 AS found FROM ${this.table('habit_networks')}
         WHERE enrolment_ref = ? AND asn = ? AND country = ?`,
        [scope.enrolmentRef, entry.asn, entry.country],
      );
      if (exists.length === 0) {
        const counted = await tx.all(
          `SELECT COUNT(*) AS total FROM ${this.table('habit_networks')}
           WHERE enrolment_ref = ?`,
          [scope.enrolmentRef],
        );
        if (number(counted[0]?.total) >= this.config.knownNetworksCapacity) {
          return 'capacity-exceeded' as const;
        }
      }
      await tx.run(
        `INSERT INTO ${this.table('habit_networks')} (
           enrolment_ref, asn, country, first_seen_at, last_seen_at
         ) VALUES (?,?,?,?,?)
         ON CONFLICT(enrolment_ref, asn, country)
         DO UPDATE SET last_seen_at = excluded.last_seen_at`,
        [
          scope.enrolmentRef,
          entry.asn,
          entry.country,
          entry.firstSeenAt,
          entry.lastSeenAt,
        ],
      );
      return 'ok' as const;
    });
  }

  async touchKnownNetwork(
    scope: HabitScope,
    key: { asn: string; country: string },
    lastSeenAt: string,
  ): Promise<boolean> {
    const result = await this.run(
      `UPDATE ${this.table('habit_networks')} SET last_seen_at = ?
       WHERE enrolment_ref = ? AND asn = ? AND country = ?`,
      [lastSeenAt, scope.enrolmentRef, key.asn, key.country],
    );
    return result.changes > 0;
  }

  async recordLastObserved(
    scope: HabitScope,
    lastObserved: {
      observedAt: string;
      asn?: string;
      country?: string;
      clientMeta: ClientMetaTuple;
    },
  ): Promise<void> {
    await this.run(
      `INSERT INTO ${this.table('habit_last_observed')} (
         enrolment_ref, observed_at, asn, country, client_meta
       ) VALUES (?,?,?,?,?)
       ON CONFLICT(enrolment_ref) DO UPDATE SET
         observed_at = excluded.observed_at, asn = excluded.asn,
         country = excluded.country, client_meta = excluded.client_meta`,
      [
        scope.enrolmentRef,
        lastObserved.observedAt,
        lastObserved.asn ?? null,
        lastObserved.country ?? null,
        jsonText(lastObserved.clientMeta),
      ],
    );
  }

  async wipeHabitProfile(scope: HabitScope): Promise<void> {
    await this.run(
      `DELETE FROM ${this.table('habit_networks')} WHERE enrolment_ref = ?`,
      [scope.enrolmentRef],
    );
    await this.run(
      `DELETE FROM ${this.table('habit_fingerprints')} WHERE enrolment_ref = ?`,
      [scope.enrolmentRef],
    );
    await this.run(
      `DELETE FROM ${this.table('habit_last_observed')} WHERE enrolment_ref = ?`,
      [scope.enrolmentRef],
    );
  }

  async sweepHabitRetention(nowIso: string): Promise<number> {
    const cutoff = isoAddDays(nowIso, -this.config.habitRetentionDays);
    const networks = await this.run(
      `DELETE FROM ${this.table('habit_networks')} WHERE last_seen_at < ?`,
      [cutoff],
    );
    const fingerprints = await this.run(
      `DELETE FROM ${this.table('habit_fingerprints')} WHERE last_seen_at < ?`,
      [cutoff],
    );
    // Coarse location in lastObserved rests under the same retention.
    const observed = await this.run(
      `DELETE FROM ${this.table('habit_last_observed')} WHERE observed_at < ?`,
      [cutoff],
    );
    // Clause 27: purge the whole profile 30 days after an unrenewed
    // hard expiry, snapshot included.
    const purgeBefore = isoAddDays(nowIso, -30);
    const expiredRefs = `SELECT enrolment_ref FROM ${this.table('enrolments')}
       WHERE status = 'hard-expired' AND hard_expires_at <= ?`;
    const purgedNetworks = await this.run(
      `DELETE FROM ${this.table('habit_networks')} WHERE enrolment_ref IN (${expiredRefs})`,
      [purgeBefore],
    );
    const purgedFingerprints = await this.run(
      `DELETE FROM ${this.table('habit_fingerprints')} WHERE enrolment_ref IN (${expiredRefs})`,
      [purgeBefore],
    );
    const purgedObserved = await this.run(
      `DELETE FROM ${this.table('habit_last_observed')} WHERE enrolment_ref IN (${expiredRefs})`,
      [purgeBefore],
    );
    await this.run(
      `UPDATE ${this.table('enrolments')}
       SET step_up_required = 0, step_up_challenge_id = NULL,
           step_up_set_at = NULL, step_up_snapshot = NULL
       WHERE status = 'hard-expired' AND hard_expires_at <= ?`,
      [purgeBefore],
    );
    return networks.changes + fingerprints.changes + observed.changes
      + purgedNetworks.changes + purgedFingerprints.changes + purgedObserved.changes;
  }

  // -- revoked public keys (clause 18) -----------------------------------------

  async blacklistPublicKey(input: BlacklistInput): Promise<void> {
    await this.run(
      `INSERT INTO ${this.table('revoked_public_keys')} (
         public_key, fingerprint, revoked_at, reason
       ) VALUES (?,?,?,?)
       ON CONFLICT(public_key) DO NOTHING`,
      [canonicalKey(input.publicKey), input.fingerprint, input.revokedAt, input.reason],
    );
  }

  async isPublicKeyBlacklisted(publicKey: string): Promise<boolean> {
    // Canonical key match, with the clause 24 fingerprint as fallback so
    // rows written before canonicalisation (either encoding) still hit.
    const raw = decodePublicKey(publicKey);
    const fingerprint = raw === null ? null : enrolmentFingerprint(raw);
    const rows = await this.all(
      `SELECT 1 AS found FROM ${this.table('revoked_public_keys')}
       WHERE public_key = ? OR fingerprint = ?`,
      [canonicalKey(publicKey), fingerprint],
    );
    return rows.length > 0;
  }

  // -- clause 19 propagation policy --------------------------------------------

  async upsertPropagationAllowRule(input: AllowRuleInput): Promise<HabitCapacityResult> {
    return this.adapter.withTransaction(async (tx) => {
      await this.ensureRevisionRow(tx, input.meshId, input.tenantId);
      const existing = await tx.all(
        `SELECT resource_kinds FROM ${this.table('propagation_allow_rules')}
         WHERE mesh_id = ? AND tenant_id = ? AND from_mesh_id = ? AND from_tenant_id = ?`,
        [input.meshId, input.tenantId, input.fromMeshId, input.fromTenantId],
      );
      if (existing.length === 0) {
        const counted = await tx.all(
          `SELECT COUNT(*) AS total FROM ${this.table('propagation_allow_rules')}
           WHERE mesh_id = ? AND tenant_id = ?`,
          [input.meshId, input.tenantId],
        );
        if (number(counted[0]?.total) >= PROPAGATION_MAX_GRANT_TUPLES) {
          return 'propagation-quota-exceeded' as const;
        }
        await tx.run(
          `INSERT INTO ${this.table('propagation_allow_rules')} (
             mesh_id, tenant_id, from_mesh_id, from_tenant_id,
             resource_kinds, updated_at
           ) VALUES (?,?,?,?,?,?)`,
          [
            input.meshId,
            input.tenantId,
            input.fromMeshId,
            input.fromTenantId,
            jsonText(input.resourceKinds),
            input.updatedAt,
          ],
        );
      } else {
        await tx.run(
          `UPDATE ${this.table('propagation_allow_rules')}
           SET resource_kinds = ?, updated_at = ?
           WHERE mesh_id = ? AND tenant_id = ? AND from_mesh_id = ? AND from_tenant_id = ?`,
          [
            jsonText(input.resourceKinds),
            input.updatedAt,
            input.meshId,
            input.tenantId,
            input.fromMeshId,
            input.fromTenantId,
          ],
        );
      }
      await this.advanceRevisionInside(tx, input.meshId, input.tenantId);
      return 'ok' as const;
    });
  }

  async removePropagationAllowRule(
    meshId: string,
    tenantId: string,
    fromMeshId: string,
    fromTenantId: string,
  ): Promise<boolean> {
    return this.adapter.withTransaction(async (tx) => {
      const removed = await tx.run(
        `DELETE FROM ${this.table('propagation_allow_rules')}
         WHERE mesh_id = ? AND tenant_id = ? AND from_mesh_id = ? AND from_tenant_id = ?`,
        [meshId, tenantId, fromMeshId, fromTenantId],
      );
      if (removed.changes === 0) {
        return false;
      }
      await this.ensureRevisionRow(tx, meshId, tenantId);
      await this.advanceRevisionInside(tx, meshId, tenantId);
      return true;
    });
  }

  async readPropagationRules(
    meshId: string,
    tenantId: string,
  ): Promise<PropagationAllowRule[]> {
    const rows = await this.all(
      `SELECT from_mesh_id, from_tenant_id, resource_kinds, updated_at
       FROM ${this.table('propagation_allow_rules')}
       WHERE mesh_id = ? AND tenant_id = ?
       ORDER BY from_mesh_id, from_tenant_id`,
      [meshId, tenantId],
    );
    return rows.map((row) => ({
      fromMeshId: String(row.from_mesh_id),
      fromTenantId: String(row.from_tenant_id),
      resourceKinds: parseJson<string[]>(row.resource_kinds) ?? [],
      updatedAt: String(row.updated_at),
    }));
  }

  async upsertPropagationUserGrant(input: UserGrantInput): Promise<HabitCapacityResult> {
    return this.adapter.withTransaction(async (tx) => {
      await this.ensureRevisionRow(tx, input.meshId, input.tenantId);
      const existing = await tx.all(
        `SELECT validated FROM ${this.table('propagation_user_grants')}
         WHERE mesh_id = ? AND tenant_id = ? AND user_id = ?
           AND from_mesh_id = ? AND from_tenant_id = ?`,
        [
          input.meshId,
          input.tenantId,
          input.userId,
          input.fromMeshId,
          input.fromTenantId,
        ],
      );
      if (existing.length === 0) {
        const counted = await tx.all(
          `SELECT COUNT(*) AS total FROM ${this.table('propagation_user_grants')}
           WHERE mesh_id = ? AND tenant_id = ? AND user_id = ?`,
          [input.meshId, input.tenantId, input.userId],
        );
        if (number(counted[0]?.total) >= PROPAGATION_MAX_GRANT_TUPLES) {
          return 'propagation-quota-exceeded' as const;
        }
        await tx.run(
          `INSERT INTO ${this.table('propagation_user_grants')} (
             mesh_id, tenant_id, user_id, from_mesh_id, from_tenant_id,
             validated, updated_at
           ) VALUES (?,?,?,?,?,?,?)`,
          [
            input.meshId,
            input.tenantId,
            input.userId,
            input.fromMeshId,
            input.fromTenantId,
            input.validated ? 1 : 0,
            input.updatedAt,
          ],
        );
      } else {
        await tx.run(
          `UPDATE ${this.table('propagation_user_grants')}
           SET validated = ?, updated_at = ?
           WHERE mesh_id = ? AND tenant_id = ? AND user_id = ?
             AND from_mesh_id = ? AND from_tenant_id = ?`,
          [
            input.validated ? 1 : 0,
            input.updatedAt,
            input.meshId,
            input.tenantId,
            input.userId,
            input.fromMeshId,
            input.fromTenantId,
          ],
        );
      }
      await this.advanceRevisionInside(tx, input.meshId, input.tenantId);
      return 'ok' as const;
    });
  }

  async removePropagationUserGrant(
    meshId: string,
    tenantId: string,
    userId: string,
    fromMeshId: string,
    fromTenantId: string,
  ): Promise<boolean> {
    return this.adapter.withTransaction(async (tx) => {
      const removed = await tx.run(
        `DELETE FROM ${this.table('propagation_user_grants')}
         WHERE mesh_id = ? AND tenant_id = ? AND user_id = ?
           AND from_mesh_id = ? AND from_tenant_id = ?`,
        [meshId, tenantId, userId, fromMeshId, fromTenantId],
      );
      if (removed.changes === 0) {
        return false;
      }
      await this.ensureRevisionRow(tx, meshId, tenantId);
      await this.advanceRevisionInside(tx, meshId, tenantId);
      return true;
    });
  }

  async readPropagationUserGrants(
    meshId: string,
    tenantId: string,
    userId: string,
  ): Promise<PropagationUserGrant[]> {
    const rows = await this.all(
      `SELECT from_mesh_id, from_tenant_id, validated, updated_at
       FROM ${this.table('propagation_user_grants')}
       WHERE mesh_id = ? AND tenant_id = ? AND user_id = ?
       ORDER BY from_mesh_id, from_tenant_id`,
      [meshId, tenantId, userId],
    );
    return rows.map((row) => ({
      fromMeshId: String(row.from_mesh_id),
      fromTenantId: String(row.from_tenant_id),
      validated: flag(row.validated),
      updatedAt: String(row.updated_at),
    }));
  }

  // -- attachment state revision (clause 19) -----------------------------------

  async readStateRevision(meshId: string, tenantId: string): Promise<number> {
    const rows = await this.all(
      `SELECT state_revision FROM ${this.table('state_revisions')}
       WHERE mesh_id = ? AND tenant_id = ?`,
      [meshId, tenantId],
    );
    return rows.length === 0 ? 0 : number(rows[0].state_revision);
  }

  async advanceStateRevision(meshId: string, tenantId: string): Promise<number> {
    return this.adapter.withTransaction(async (tx) => {
      await this.ensureRevisionRow(tx, meshId, tenantId);
      return this.advanceRevisionInside(tx, meshId, tenantId);
    });
  }

  private async ensureRevisionRow(
    tx: EnrolmentSqlSession,
    meshId: string,
    tenantId: string,
  ): Promise<void> {
    await tx.run(
      `INSERT INTO ${this.table('state_revisions')} (mesh_id, tenant_id, state_revision)
       VALUES (?,?,0)
       ON CONFLICT(mesh_id, tenant_id) DO NOTHING`,
      [meshId, tenantId],
    );
    await tx.run(
      `UPDATE ${this.table('state_revisions')} SET state_revision = state_revision
       WHERE mesh_id = ? AND tenant_id = ?`,
      [meshId, tenantId],
    );
  }

  private async advanceRevisionInside(
    tx: EnrolmentSqlSession,
    meshId: string,
    tenantId: string,
  ): Promise<number> {
    await tx.run(
      `UPDATE ${this.table('state_revisions')}
       SET state_revision = state_revision + 1
       WHERE mesh_id = ? AND tenant_id = ?`,
      [meshId, tenantId],
    );
    const rows = await tx.all(
      `SELECT state_revision FROM ${this.table('state_revisions')}
       WHERE mesh_id = ? AND tenant_id = ?`,
      [meshId, tenantId],
    );
    return number(rows[0]?.state_revision);
  }

  // -- first-approval review clock (§5.5) ---------------------------------------

  async recordFirstEnrolment(nowIso: string): Promise<FirstEnrolmentClock> {
    const writeReviewDays = this.options.writeReviewDays ?? 60;
    const writeReviewAt = isoAddDays(nowIso, writeReviewDays);
    const inserted = await this.run(
      `INSERT INTO ${this.table('review_clock')} (
         review_clock_id, first_enrolled_at, write_review_at
       ) VALUES (1,?,?)
       ON CONFLICT(review_clock_id) DO NOTHING`,
      [nowIso, writeReviewAt],
    );
    const rows = await this.all(
      `SELECT first_enrolled_at, write_review_at FROM ${this.table('review_clock')}
       WHERE review_clock_id = 1`,
    );
    const row = rows[0];
    return {
      created: inserted.changes > 0,
      firstEnrolledAt: String(row.first_enrolled_at),
      writeReviewAt: String(row.write_review_at),
    };
  }

  async readReviewClock(): Promise<ReviewClock | null> {
    const rows = await this.all(
      `SELECT first_enrolled_at, write_review_at FROM ${this.table('review_clock')}
       WHERE review_clock_id = 1`,
    );
    if (rows.length === 0) {
      return null;
    }
    return {
      firstEnrolledAt: String(rows[0].first_enrolled_at),
      writeReviewAt: String(rows[0].write_review_at),
    };
  }

  // -- ceremonies (clauses 9-12) ----------------------------------------------

  private mapCeremony(row: Record<string, unknown>): CeremonyRecord {
    return {
      ceremonyRef: String(row.ceremony_ref),
      meshId: String(row.mesh_id),
      endpoint: String(row.endpoint),
      tenantId: String(row.tenant_id),
      userId: String(row.user_id),
      nodeId: String(row.node_id),
      publicKey: String(row.public_key),
      fingerprint: String(row.fingerprint),
      deviceName: String(row.device_name),
      clientMeta: parseJson(row.client_meta),
      requestedUsages: parseJson<string[]>(row.requested_usages) ?? [],
      workspaceScope: String(row.workspace_scope),
      instances: parseJson<CeremonyRecord['instances']>(row.instances) ?? [],
      codeHash: String(row.code_hash),
      createdAt: String(row.created_at),
      expiresAt: String(row.expires_at),
      pollNonce: String(row.poll_nonce),
      asn: text(row.asn),
      country: text(row.country),
      wrongAttempts: number(row.wrong_attempts),
      status: String(row.status) as CeremonyRecord['status'],
      approvedEnrolmentRef: text(row.approved_enrolment_ref),
    };
  }

  async insertCeremony(record: NewCeremonyRecord) {
    try {
      await this.run(
        `INSERT INTO ${this.table('ceremonies')} (
           ceremony_ref, mesh_id, endpoint, tenant_id, user_id, node_id,
           public_key, fingerprint, device_name, client_meta, requested_usages,
           workspace_scope, instances, code_hash, created_at, expires_at,
           poll_nonce, status, asn, country
         ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [
          record.ceremonyRef, record.meshId, record.endpoint, record.tenantId,
          record.userId, record.nodeId, canonicalKey(record.publicKey), record.fingerprint,
          record.deviceName, jsonText(record.clientMeta),
          jsonText(record.requestedUsages), record.workspaceScope,
          jsonText(record.instances), record.codeHash, record.createdAt,
          record.expiresAt, record.pollNonce, 'pending',
          record.asn ?? null, record.country ?? null,
        ],
      );
      return { ok: true as const };
    } catch (error) {
      if (this.adapter.isUniqueViolation(error)) {
        return { ok: false as const, code: 'duplicate-ref' as const };
      }
      throw error;
    }
  }

  async findCeremony(ceremonyRef: string): Promise<CeremonyRecord | null> {
    const rows = await this.all(
      `SELECT * FROM ${this.table('ceremonies')} WHERE ceremony_ref = ?`,
      [ceremonyRef],
    );
    return rows.length === 0 ? null : this.mapCeremony(rows[0]);
  }

  async countPendingCeremonies(scope: {
    readonly nowIso: string;
    readonly meshId?: string;
    readonly publicKey?: string;
    readonly userId?: string;
  }): Promise<number> {
    const clauses = [`status = 'pending'`, 'expires_at > ?'];
    const params: unknown[] = [scope.nowIso];
    if (scope.meshId !== undefined) { clauses.push('mesh_id = ?'); params.push(scope.meshId); }
    if (scope.publicKey !== undefined) { clauses.push('public_key = ?'); params.push(scope.publicKey); }
    if (scope.userId !== undefined) { clauses.push('user_id = ?'); params.push(scope.userId); }
    const rows = await this.all(
      `SELECT COUNT(*) AS total FROM ${this.table('ceremonies')} WHERE ${clauses.join(' AND ')}`,
      params,
    );
    return number(rows[0]?.total);
  }

  async sweepExpiredCeremonies(nowIso: string): Promise<number> {
    const swept = await this.run(
      `DELETE FROM ${this.table('ceremonies')}
       WHERE expires_at <= ? AND status <> 'approved'`,
      [nowIso],
    );
    const approved = await this.run(
      `DELETE FROM ${this.table('ceremonies')}
       WHERE expires_at <= ? AND status = 'approved'`,
      [nowIso],
    );
    return swept.changes + approved.changes;
  }

  async recordCeremonyWrongAttempt(ceremonyRef: string): Promise<number> {
    await this.run(
      `UPDATE ${this.table('ceremonies')} SET wrong_attempts = wrong_attempts + 1
       WHERE ceremony_ref = ?`,
      [ceremonyRef],
    );
    const rows = await this.all(
      `SELECT wrong_attempts FROM ${this.table('ceremonies')} WHERE ceremony_ref = ?`,
      [ceremonyRef],
    );
    return rows.length === 0 ? 0 : number(rows[0].wrong_attempts);
  }

  async countCeremonyWrongAttempts(userId: string, sinceIso: string): Promise<number> {
    const rows = await this.all(
      `SELECT COUNT(*) AS total FROM ${this.table('ceremony_wrong_attempts')}
       WHERE user_id = ? AND attempted_at >= ?`,
      [userId, sinceIso],
    );
    return number(rows[0]?.total);
  }

  async recordCeremonyWrongAttemptForUser(
    userId: string, ceremonyRef: string, attemptedAt: string,
  ): Promise<void> {
    await this.run(
      `DELETE FROM ${this.table('ceremony_wrong_attempts')} WHERE attempted_at < ?`,
      [oneHourBefore(attemptedAt)],
    );
    await this.run(
      `INSERT INTO ${this.table('ceremony_wrong_attempts')} (user_id, ceremony_ref, attempted_at)
       VALUES (?,?,?)`,
      [userId, ceremonyRef, attemptedAt],
    );
  }

  async setCeremonyPollNonce(ceremonyRef: string, pollNonce: string): Promise<void> {
    await this.run(
      `UPDATE ${this.table('ceremonies')} SET poll_nonce = ? WHERE ceremony_ref = ?`,
      [pollNonce, ceremonyRef],
    );
  }

  async markCeremonyApproved(ceremonyRef: string, enrolmentRef: string): Promise<void> {
    await this.run(
      `UPDATE ${this.table('ceremonies')}
       SET status = 'approved', approved_enrolment_ref = ?, asn = NULL, country = NULL
       WHERE ceremony_ref = ?`,
      [enrolmentRef, ceremonyRef],
    );
  }

  async markCeremonyDenied(ceremonyRef: string): Promise<void> {
    await this.run(
      `UPDATE ${this.table('ceremonies')}
       SET status = 'denied', asn = NULL, country = NULL
       WHERE ceremony_ref = ?`,
      [ceremonyRef],
    );
  }

  async deleteCeremony(ceremonyRef: string): Promise<void> {
    await this.run(
      `DELETE FROM ${this.table('ceremonies')} WHERE ceremony_ref = ?`,
      [ceremonyRef],
    );
  }

  // -- record mutation (clauses 17-18, 25-27) ----------------------------------

  async updateEnrolmentFields(enrolmentRef: string, patch: EnrolmentFieldPatch): Promise<boolean> {
    const sets: string[] = [];
    const params: unknown[] = [];
    const add = (column: string, value: unknown): void => { sets.push(`${column} = ?`); params.push(value); };
    if (patch.status !== undefined) add('status', patch.status);
    if (patch.stepUpRequired !== undefined) add('step_up_required', patch.stepUpRequired ? 1 : 0);
    if (patch.stepUpChallengeId !== undefined) add('step_up_challenge_id', patch.stepUpChallengeId);
    if (patch.stepUpSetAt !== undefined) add('step_up_set_at', patch.stepUpSetAt);
    if (patch.stepUpSnapshot !== undefined) {
      add('step_up_snapshot', patch.stepUpSnapshot === null ? null : jsonText(patch.stepUpSnapshot));
    }
    if (patch.anomalyAction !== undefined) add('anomaly_action', patch.anomalyAction);
    if (patch.anomalySignalCodes !== undefined) {
      add('anomaly_signal_codes', patch.anomalySignalCodes === null ? null : jsonText(patch.anomalySignalCodes));
    }
    if (patch.anomalyLastEvaluatedAt !== undefined) add('anomaly_last_evaluated_at', patch.anomalyLastEvaluatedAt);
    if (patch.lastRefreshedAt !== undefined) add('last_refreshed_at', patch.lastRefreshedAt);
    if (patch.refreshExpiresAt !== undefined) add('refresh_expires_at', patch.refreshExpiresAt);
    if (patch.linkAuthExpiresAt !== undefined) add('link_auth_expires_at', patch.linkAuthExpiresAt);
    if (patch.hardExpiresAt !== undefined) add('hard_expires_at', patch.hardExpiresAt);
    if (patch.revokedAt !== undefined) add('revoked_at', patch.revokedAt);
    if (patch.revokedBy !== undefined) add('revoked_by', patch.revokedBy);
    if (sets.length === 0) {
      return (await this.findEnrolment(enrolmentRef)) !== null;
    }
    params.push(enrolmentRef);
    // Clause 19: status/step-up/revocation and hard-expiry
    // rewrite (clause 26) patches advance the attachment revision
    // atomically; lease-only patches never do.
    const advancesRevision = patch.status !== undefined
      || patch.stepUpRequired !== undefined
      || patch.hardExpiresAt !== undefined
      || patch.revokedAt !== undefined || patch.revokedBy !== undefined;
    return this.adapter.withTransaction(async (tx) => {
      const result = await tx.run(
        `UPDATE ${this.table('enrolments')} SET ${sets.join(', ')} WHERE enrolment_ref = ?`,
        params,
      );
      if (result.changes === 0) {
        return false;
      }
      if (advancesRevision) {
        const owner = await tx.all(
          `SELECT mesh_id, tenant_id FROM ${this.table('enrolments')} WHERE enrolment_ref = ?`,
          [enrolmentRef],
        );
        if (owner.length > 0) {
          await this.ensureRevisionRow(tx, String(owner[0].mesh_id), String(owner[0].tenant_id));
          await this.advanceRevisionInside(tx, String(owner[0].mesh_id), String(owner[0].tenant_id));
        }
      }
      return true;
    });
  }

  private async revokeRecordInside(
    tx: EnrolmentSqlSession,
    enrolmentRef: string,
    revokedAt: string,
    revokedBy: string,
    blacklistReason: string | null,
  ): Promise<RevokeRecordResult> {
    if (!(await this.lockEnrolmentRow(tx, enrolmentRef))) {
      return { ok: false, code: 'unknown-enrolment' };
    }
    const rows = await tx.all(
      `SELECT * FROM ${this.table('enrolments')} WHERE enrolment_ref = ?`,
      [enrolmentRef],
    );
    if (rows.length === 0) {
      return { ok: false, code: 'unknown-enrolment' };
    }
    if (String(rows[0].status) === 'revoked') {
      return { ok: false, code: 'already-revoked' };
    }
    await tx.run(
      `UPDATE ${this.table('enrolments')}
       SET status = 'revoked', revoked_at = ?, revoked_by = ?,
           step_up_required = 0, step_up_challenge_id = NULL, step_up_set_at = NULL,
           step_up_snapshot = NULL
       WHERE enrolment_ref = ?`,
      [revokedAt, revokedBy, enrolmentRef],
    );
    await tx.run(
      `UPDATE ${this.table('enrolment_instances')}
       SET status = 'revoked', revoked_at = ?, revoked_by = ?
       WHERE enrolment_ref = ? AND status <> 'revoked'`,
      [revokedAt, revokedBy, enrolmentRef],
    );
    if (blacklistReason !== null) {
      await tx.run(
        `INSERT INTO ${this.table('revoked_public_keys')} (
           public_key, fingerprint, revoked_at, reason
         ) VALUES (?,?,?,?)
         ON CONFLICT(public_key) DO NOTHING`,
        [canonicalKey(String(rows[0].public_key)), String(rows[0].fingerprint), revokedAt, blacklistReason],
      );
    }
    await tx.run(
      `DELETE FROM ${this.table('habit_networks')} WHERE enrolment_ref = ?`,
      [enrolmentRef],
    );
    await tx.run(
      `DELETE FROM ${this.table('habit_fingerprints')} WHERE enrolment_ref = ?`,
      [enrolmentRef],
    );
    await tx.run(
      `DELETE FROM ${this.table('habit_last_observed')} WHERE enrolment_ref = ?`,
      [enrolmentRef],
    );
    await this.ensureRevisionRow(tx, String(rows[0].mesh_id), String(rows[0].tenant_id));
    await this.advanceRevisionInside(tx, String(rows[0].mesh_id), String(rows[0].tenant_id));
    const record = await new EnrolmentStoreImpl(this.adapter, this.options, tx).mapEnrolment(rows[0]);
    return { ok: true, record: { ...record, status: 'revoked', revokedAt, revokedBy: revokedBy as EnrolmentRecord['revokedBy'], stepUpRequired: false } };
  }

  async lockEnrolment(enrolmentRef: string): Promise<boolean> {
    return this.lockEnrolmentRow(this.session, enrolmentRef);
  }

  async revokeEnrolmentRecord(enrolmentRef: string, input: { readonly revokedAt: string; readonly revokedBy: string; readonly reason: string }) {
    return this.adapter.withTransaction((tx) =>
      this.revokeRecordInside(tx, enrolmentRef, input.revokedAt, input.revokedBy, input.reason));
  }

  async supersedeEnrolmentRecord(enrolmentRef: string, input: { readonly revokedAt: string; readonly revokedBy: string }) {
    return this.adapter.withTransaction((tx) =>
      this.revokeRecordInside(tx, enrolmentRef, input.revokedAt, input.revokedBy, null));
  }

  async listEnrolmentsForUser(meshId: string, tenantId: string, userId: string): Promise<EnrolmentRecord[]> {
    const rows = await this.all(
      `SELECT * FROM ${this.table('enrolments')}
       WHERE mesh_id = ? AND tenant_id = ? AND user_id = ?
       ORDER BY approved_at, enrolment_ref`,
      [meshId, tenantId, userId],
    );
    return this.mapEnrolments(rows);
  }

  async listNonRevokedEnrolments(): Promise<EnrolmentRecord[]> {
    const rows = await this.all(
      `SELECT * FROM ${this.table('enrolments')}
       WHERE status <> 'revoked' ORDER BY approved_at, enrolment_ref`,
    );
    return this.mapEnrolments(rows);
  }

  async markExpiryWarningFired(enrolmentRef: string, thresholdDays: number, firedAt: string): Promise<boolean> {
    const inserted = await this.run(
      `INSERT INTO ${this.table('expiry_warnings')} (enrolment_ref, threshold_days, fired_at)
       VALUES (?,?,?)
       ON CONFLICT(enrolment_ref, threshold_days) DO NOTHING`,
      [enrolmentRef, thresholdDays, firedAt],
    );
    return inserted.changes > 0;
  }

  // -- tenant bootstrap and policy (clauses 1, 13-16) --------------------------

  async bootstrapTenant(input: TenantBootstrapInput): Promise<TenantBootstrapResult> {
    return this.adapter.withTransaction(async (tx) => {
      const inserted = await tx.run(
        `INSERT INTO ${this.table('tenants')} (mesh_id, tenant_id, created_at, created_by_subject)
         VALUES (?,?,?,?)
         ON CONFLICT(mesh_id, tenant_id) DO NOTHING`,
        [input.meshId, input.tenantId, input.nowIso, input.subjectUserId],
      );
      if (inserted.changes === 0) {
        return { created: false };
      }
      await tx.run(
        `INSERT INTO ${this.table('tenant_members')} (mesh_id, tenant_id, user_id, role, created_at)
         VALUES (?,?,?,'tenant-admin',?)`,
        [input.meshId, input.tenantId, input.subjectUserId, input.nowIso],
      );
      await tx.run(
        `INSERT INTO ${this.table('workspaces')} (mesh_id, tenant_id, workspace_id, user_id, kind, created_at)
         VALUES (?,?,?,?,?,?)`,
        [input.meshId, input.tenantId, input.personalWorkspaceId, input.subjectUserId, 'personal', input.nowIso],
      );
      await tx.run(
        `INSERT INTO ${this.table('tenant_policies')} (
           mesh_id, tenant_id, usages_enabled, max_nodes_per_user, created_at, updated_at
         ) VALUES (?,?,?,?,?,?)`,
        [
          input.meshId, input.tenantId,
          jsonText(input.usagesEnabled ?? ['sessions.observe', 'sessions.operate', 'artifacts.publish']),
          input.maxNodesPerUser ?? 10, input.nowIso, input.nowIso,
        ],
      );
      return { created: true };
    });
  }

  async hasTenant(meshId: string, tenantId: string): Promise<boolean> {
    const rows = await this.all(
      `SELECT 1 AS found FROM ${this.table('tenants')} WHERE mesh_id = ? AND tenant_id = ?`,
      [meshId, tenantId],
    );
    return rows.length > 0;
  }

  async findTenantMemberRole(meshId: string, tenantId: string, userId: string): Promise<string | null> {
    const rows = await this.all(
      `SELECT role FROM ${this.table('tenant_members')}
       WHERE mesh_id = ? AND tenant_id = ? AND user_id = ?`,
      [meshId, tenantId, userId],
    );
    return rows.length === 0 ? null : String(rows[0].role);
  }

  async findWorkspaceOwner(meshId: string, tenantId: string, workspaceId: string): Promise<string | null> {
    const rows = await this.all(
      `SELECT user_id FROM ${this.table('workspaces')}
       WHERE mesh_id = ? AND tenant_id = ? AND workspace_id = ?`,
      [meshId, tenantId, workspaceId],
    );
    return rows.length === 0 ? null : String(rows[0].user_id);
  }

  async readTenantPolicy(meshId: string, tenantId: string): Promise<TenantPolicy | null> {
    const rows = await this.all(
      `SELECT usages_enabled, max_nodes_per_user FROM ${this.table('tenant_policies')}
       WHERE mesh_id = ? AND tenant_id = ?`,
      [meshId, tenantId],
    );
    if (rows.length === 0) {
      return null;
    }
    return {
      usagesEnabled: parseJson<string[]>(rows[0].usages_enabled) ?? [],
      maxNodesPerUser: number(rows[0].max_nodes_per_user),
    };
  }

  async setTenantUsageEnabled(meshId: string, tenantId: string, usage: string, enabled: boolean, nowIso: string): Promise<void> {
    const policy = await this.readTenantPolicy(meshId, tenantId);
    const current = new Set(policy?.usagesEnabled ?? []);
    if (enabled) {
      current.add(usage);
    } else {
      current.delete(usage);
    }
    await this.run(
      `UPDATE ${this.table('tenant_policies')}
       SET usages_enabled = ?, updated_at = ?
       WHERE mesh_id = ? AND tenant_id = ?`,
      [jsonText([...current]), nowIso, meshId, tenantId],
    );
  }
}

/**
 * Creates a WET-2.2 clause 8 enrolment store over a PostgreSQL or SQLite
 * adapter. Call `applySchema` before the first use.
 */
export const createEnrolmentStore = (
  adapter: EnrolmentSqlAdapter,
  options: EnrolmentStoreOptions = {},
): EnrolmentStore => new EnrolmentStoreImpl(adapter, options, adapter);
