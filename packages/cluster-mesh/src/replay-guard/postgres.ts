import { performance } from 'node:perf_hooks';
import {
  DEFAULT_PURGE_BATCH_SIZE,
  ReplayGuardConfigError,
  ReplayGuardUnavailableError,
  resolveReplayPolicy,
  type ReplayDecision,
  type ReplayGuard,
  type ReplayMetricsSnapshot,
  type ReplayPolicy,
  type ReplaySqlSession,
  type ResolvedReplayPolicy,
  type VerifiedReplayProof,
} from './contract.js';
import {
  digestReplayIdentifier,
  evaluateReplayFreshness,
  isValidVerifiedReplayProof,
  parseCanonicalReplayTimestampMs,
  replayExpiresAtMs,
} from './freshness.js';
import { replayStatement } from './postgres-statement.js';
import {
  REPLAY_CLOCK_TABLE,
  REPLAY_LEDGER_DDL,
  REPLAY_LEDGER_TABLE,
  REPLAY_META_TABLE,
  REPLAY_POLICY_TABLE,
} from './schema.js';

// Structural node-postgres surface, as in node-enrolment's PG adapter.
export interface PgReplayQueryResult {
  rows: Record<string, unknown>[];
  rowCount?: number | null;
  command?: string;
}
export interface PgReplayClient {
  query(
    statement: string | { text: string; values: readonly unknown[]; queryMode: 'extended' },
    values?: readonly unknown[],
  ): Promise<PgReplayQueryResult>;
  release(error?: unknown): void;
}
export interface PgReplayPool {
  query(text: string, values?: readonly unknown[]): Promise<PgReplayQueryResult>;
  connect(): Promise<PgReplayClient>;
}
export interface PostgresReplayGuardOptions {
  readonly pool: PgReplayPool;
  readonly schema: string;
}
/**
 * One observation of the authoritative time and the independent process
 * reference, both expressed as milliseconds since the Unix epoch.
 */
export interface ReplayGuardClockReading {
  readonly nowMs: number;
  readonly referenceNowMs: number;
}
export type ReplayGuardClockSource = () => ReplayGuardClockReading;

const toPgPlaceholders = (sql: string): string => {
  let index = 0;
  return sql.replace(/\?/g, () => `$${(index += 1)}`);
};
const quoteIdent = (identifier: string): string => `"${identifier.replace(/"/g, '""')}"`;
/**
 * The monotonic reference anchored at process startup bounds database clock
 * skew even before this guard has made a qualified observation.
 */
const CLOCK_CONTINUITY_TOLERANCE_MS = 5_000;
/** Bounded scheduling range: below 100ms is a busy loop, above a day is a typo. */
const MIN_PURGE_INTERVAL_MS = 100;
const MAX_PURGE_INTERVAL_MS = 86_400_000;
class FreshnessRecheckError extends Error {
  constructor(
    readonly kind: 'expired' | 'invalid',
    message: string,
  ) {
    super(message);
    this.name = 'FreshnessRecheckError';
  }
}

interface TxMeta {
  active: boolean;
  readonly inFlight: Set<Promise<unknown>>;
  readonly pending: ReplayDecision[];
  /**
   * Set when the transaction must not commit: a freshness revalidation failed
   * after this transaction inserted its consumption row. An application
   * exception is not a PostgreSQL transaction failure, so the state is
   * enforced here rather than left to the caller.
   */
  rollbackOnly?: Error;
}
type ReplayLedgerKey = readonly [
  tenantId: string, meshId: string, domain: string, principalDigest: string, nonceDigest: string,
];
const trackOperation = <T>(meta: TxMeta, operation: Promise<T>): Promise<T> => {
  const tracked = operation.finally(() => meta.inFlight.delete(tracked));
  meta.inFlight.add(tracked);
  return tracked;
};

const beginTransaction = async (pool: PgReplayPool): Promise<PgReplayClient> => {
  const client = await pool.connect();
  try {
    const result = await client.query('BEGIN');
    if (result.command !== 'BEGIN') throw new Error(`unexpected BEGIN tag ${String(result.command)}`);
    return client;
  } catch (cause) {
    const error = new ReplayGuardUnavailableError('transaction begin not confirmed', { cause });
    client.release(error);
    throw error;
  }
};

const confirmRollback = async (client: PgReplayClient): Promise<void> => {
  const result = await client.query('ROLLBACK');
  if (result.command !== 'ROLLBACK') {
    throw new ReplayGuardUnavailableError(`transaction rollback not confirmed (tag ${String(result.command)})`);
  }
};
const parseDbNow = (value: unknown): number => {
  if (value instanceof Date) {
    const ms = value.getTime();
    if (!Number.isFinite(ms)) throw new ReplayGuardUnavailableError('database clock unreadable');
    return ms;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new ReplayGuardUnavailableError('database clock unreadable');
    return value;
  }
  const ms = Date.parse(String(value));
  if (!Number.isFinite(ms)) throw new ReplayGuardUnavailableError('database clock unreadable');
  return ms;
};

const PRODUCTION_OPTION_KEYS = ['pool', 'schema'] as const;

/**
 * Production construction: the database clock is the only time source, so any
 * extra option (a clock override above all) is a configuration error rather
 * than a silently ignored seam.
 */
export const createPostgresReplayGuard = (options: PostgresReplayGuardOptions): ReplayGuard => {
  if (options && typeof options === 'object') {
    for (const key of Object.keys(options)) {
      if (!(PRODUCTION_OPTION_KEYS as readonly string[]).includes(key)) {
        throw new ReplayGuardConfigError(
          `replay guard does not accept the ${key} option; the database clock is authoritative`,
        );
      }
    }
  }
  return createPostgresReplayGuardCore(options);
};

/** Internal assembly shared with the test-only clock seam; not a public export. */
export const createPostgresReplayGuardCore = (
  options: PostgresReplayGuardOptions,
  clockSource?: ReplayGuardClockSource,
): ReplayGuard => {
  if (!options || typeof options.pool?.connect !== 'function' || typeof options.pool?.query !== 'function') {
    throw new ReplayGuardConfigError('replay guard requires a PostgreSQL pool');
  }
  if (typeof options.schema !== 'string' || options.schema.length === 0) {
    throw new ReplayGuardConfigError('replay guard requires a schema');
  }
  const { pool, schema } = options;
  const table = `${quoteIdent(schema)}.${quoteIdent(REPLAY_LEDGER_TABLE)}`;
  const clockTable = `${quoteIdent(schema)}.${quoteIdent(REPLAY_CLOCK_TABLE)}`;
  const policyTable = `${quoteIdent(schema)}.${quoteIdent(REPLAY_POLICY_TABLE)}`;
  const policies = new Map<string, ResolvedReplayPolicy>();
  const decisions = new Map<string, number>();
  const txMetas = new WeakMap<ReplaySqlSession, TxMeta>();
  /** Previous qualified observation of this guard, for continuity checking. */
  let lastObservation: ReplayGuardClockReading | undefined;
  const clientSession = (client: PgReplayClient): { session: ReplaySqlSession; meta: TxMeta } => {
    const meta: TxMeta = { active: true, inFlight: new Set(), pending: [] };
    const query = async (sql: string, values: readonly unknown[]): Promise<PgReplayQueryResult> => {
      if (!meta.active) throw new ReplayGuardUnavailableError('replay transaction was released');
      if (meta.rollbackOnly) throw meta.rollbackOnly;
      const text = replayStatement(sql);
      return trackOperation(meta, client.query({ text, values, queryMode: 'extended' }));
    };
    const session: ReplaySqlSession = {
      async all(sql, params = []) {
        return (await query(sql, params)).rows;
      },
      async run(sql, params = []) {
        const result = await query(sql, params);
        return { changes: result.rowCount ?? 0 };
      },
    };
    txMetas.set(session, meta);
    return { session, meta };
  };
  const insertLedgerEntry = (
    session: ReplaySqlSession, key: ReplayLedgerKey, consumedAtIso: string, expiresAtIso: string,
  ) => session.run(
    `INSERT INTO ${table} (tenant_id, mesh_id, replay_domain, principal_digest, nonce_digest, consumed_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
    [...key, consumedAtIso, expiresAtIso],
  );
  const record = (domain: string, outcome: ReplayDecision['outcome']): void => {
    const bucket = policies.has(domain) ? domain : 'unregistered';
    const key = `${bucket}:${outcome}`;
    decisions.set(key, (decisions.get(key) ?? 0) + 1);
  };
  const DURATION_BUCKETS_MS = [1, 5, 10, 25, 50, 100, 250, 1000] as const;
  const newDurationBuckets = (): Map<string, number> =>
    new Map<string, number>([...DURATION_BUCKETS_MS.map((b) => [String(b), 0] as const), ['+Inf', 0]]);
  const durationBuckets = newDurationBuckets();
  // Purge durations are a separate histogram: the published consumption
  // latency must not be contaminated by maintenance work.
  const purgeDurationBuckets = newDurationBuckets();
  const recordInto = (buckets: Map<string, number>, ms: number): void => {
    const threshold = DURATION_BUCKETS_MS.find((b) => ms <= b);
    const key = threshold === undefined ? '+Inf' : String(threshold);
    buckets.set(key, (buckets.get(key) ?? 0) + 1);
  };
  const recordDuration = (ms: number): void => recordInto(durationBuckets, ms);
  const recordPurgeDuration = (ms: number): void => recordInto(purgeDurationBuckets, ms);
  let purgeRuns = 0;
  let purgeFailures = 0;
  let purgeRunning = false;
  const finish = (session: ReplaySqlSession, decision: ReplayDecision): ReplayDecision => {
    const meta = txMetas.get(session);
    if (meta) meta.pending.push(decision);
    else record(decision.domain, decision.outcome);
    return decision;
  };
  const poolSession: ReplaySqlSession = {
    async all(sql, params = []) {
      return (await pool.query(toPgPlaceholders(sql), params)).rows;
    },
    async run(sql, params = []) {
      const result = await pool.query(toPgPlaceholders(sql), params);
      return { changes: result.rowCount ?? 0 };
    },
  };
  /** Sample the authoritative clock (database, or the test seam) once. */
  const readClock = (dbNowValue?: unknown): ReplayGuardClockReading => {
    const reading = clockSource?.() ?? {
      nowMs: parseDbNow(dbNowValue),
      referenceNowMs: performance.timeOrigin + performance.now(),
    };
    if (!Number.isFinite(reading.nowMs) || !Number.isFinite(reading.referenceNowMs)) {
      throw new ReplayGuardUnavailableError('database clock reading is not finite');
    }
    return reading;
  };
  const dbNow = async (session: ReplaySqlSession): Promise<number> => {
    if (clockSource) return readClock().nowMs;
    const rows = await session.all('SELECT clock_timestamp() AS now');
    return parseDbNow(rows[0]?.now);
  };
  const observeQualifiedClock = async (session: ReplaySqlSession, lock: boolean): Promise<ReplayGuardClockReading> => {
    // Locking observations sample after the lock is acquired. The lock
    // remains held through COMMIT or ROLLBACK, including protected writes.
    const rows = await session.all(
      `WITH clock_state AS MATERIALIZED (
         SELECT high_water_at FROM ${clockTable} WHERE id = 1 ${lock ? 'FOR UPDATE' : ''}
       )
       SELECT high_water_at, ${clockSource ? 'NULL' : "date_trunc('milliseconds', clock_timestamp())"} AS db_now
         FROM clock_state`,
    );
    if (rows.length === 0) throw new ReplayGuardUnavailableError('replay clock state missing');
    const reading = readClock(rows[0].db_now);
    if (reading.nowMs < parseDbNow(rows[0].high_water_at)) {
      throw new ReplayGuardUnavailableError('database clock regression detected');
    }
    const offset = reading.nowMs - reading.referenceNowMs;
    const priorOffset = lastObservation && lastObservation.nowMs - lastObservation.referenceNowMs;
    if (Math.abs(offset) > CLOCK_CONTINUITY_TOLERANCE_MS ||
        (priorOffset !== undefined && offset - priorOffset > CLOCK_CONTINUITY_TOLERANCE_MS)) {
      throw new ReplayGuardUnavailableError('database clock discontinuity detected');
    }
    return reading;
  };
  const ensureClockQualified = async (session: ReplaySqlSession): Promise<number> => {
    const reading = await observeQualifiedClock(session, true);
    const timestamp = new Date(reading.nowMs).toISOString();
    const updated = await session.run(
      `UPDATE ${clockTable} SET high_water_at = ? WHERE id = 1 AND high_water_at <= ?`,
      [timestamp, timestamp],
    );
    if (updated.changes !== 1) throw new ReplayGuardUnavailableError('database clock regression detected');
    lastObservation = reading;
    return reading.nowMs;
  };
  const withTransaction = async <T>(
    operation: (tx: ReplaySqlSession) => Promise<T>,
    accountAbortedDecisions = true,
  ): Promise<T> => {
    const client = await beginTransaction(pool);
    let meta: TxMeta | undefined;
    let commitAttempted = false;
    let discard = false;
    try {
      const owned = clientSession(client);
      meta = owned.meta;
      const session = owned.session;
      const result = await operation(session);
      meta.active = false;
      if (meta.inFlight.size > 0) {
        throw new ReplayGuardUnavailableError('replay transaction callback left unsettled operations');
      }
      if (meta.rollbackOnly) throw meta.rollbackOnly;
      commitAttempted = true;
      const commit = await client.query('COMMIT');
      if (commit.command !== 'COMMIT') {
        throw new ReplayGuardUnavailableError(`transaction commit not confirmed (tag ${String(commit.command)})`);
      }
      for (const decision of meta.pending) record(decision.domain, decision.outcome);
      return result;
    } catch (error) {
      if (meta) {
        meta.active = false;
        // A started operation must stop using the client before we roll back
        // and release it. Sealing also stops later statements in that operation.
        await Promise.allSettled(meta.inFlight);
        if (accountAbortedDecisions) {
          for (const decision of meta.pending) record(decision.domain, 'unavailable');
        }
      }
      if (commitAttempted) discard = true;
      try {
        await confirmRollback(client);
      } catch {
        discard = true;
      }
      throw error;
    } finally {
      client.release(discard ? new Error('replay transaction connection discarded') : undefined);
    }
  };
  const loadDbPolicy = async (session: ReplaySqlSession, local: ResolvedReplayPolicy): Promise<ResolvedReplayPolicy> => {
    await session.run(
      `INSERT INTO ${policyTable} (domain, window_ms, safety_margin_ms, max_live_per_principal, max_live_global, max_identifier_length) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (domain) DO NOTHING`,
      [
        local.domain,
        local.windowMs,
        local.safetyMarginMs,
        local.maxLiveEntriesPerPrincipal ?? null,
        local.maxLiveEntriesGlobal ?? null,
        local.maxIdentifierLength,
      ],
    );
    const rows = await session.all(
      `SELECT window_ms, safety_margin_ms, max_live_per_principal, max_live_global, max_identifier_length FROM ${policyTable} WHERE domain = ?`,
      [local.domain],
    );
    const row = rows[0];
    if (!row) throw new ReplayGuardUnavailableError('replay namespace policy unavailable');
    const dbPolicy: ResolvedReplayPolicy = {
      domain: local.domain,
      windowMs: Number(row.window_ms),
      safetyMarginMs: Number(row.safety_margin_ms),
      maxIdentifierLength: Number(row.max_identifier_length),
      ...(row.max_live_per_principal != null ? { maxLiveEntriesPerPrincipal: Number(row.max_live_per_principal) } : {}),
      ...(row.max_live_global != null ? { maxLiveEntriesGlobal: Number(row.max_live_global) } : {}),
    };
    if (
      dbPolicy.windowMs !== local.windowMs ||
      dbPolicy.safetyMarginMs !== local.safetyMarginMs ||
      dbPolicy.maxIdentifierLength !== local.maxIdentifierLength ||
      dbPolicy.maxLiveEntriesPerPrincipal !== local.maxLiveEntriesPerPrincipal ||
      dbPolicy.maxLiveEntriesGlobal !== local.maxLiveEntriesGlobal
    ) {
      throw new ReplayGuardUnavailableError(`replay policy ${local.domain} does not match the database-stored namespace policy`);
    }
    return dbPolicy;
  };
  const decide = async (session: ReplaySqlSession, proof: VerifiedReplayProof): Promise<ReplayDecision> => {
    const domain = typeof proof?.domain === 'string' ? proof.domain : '';
    const localPolicy = policies.get(domain);
    if (!localPolicy || !isValidVerifiedReplayProof(proof, localPolicy)) {
      return finish(session, { outcome: 'invalid', domain });
    }
    let nowMs = await ensureClockQualified(session);
    const policy = await loadDbPolicy(session, localPolicy);
    const signedAtMs = parseCanonicalReplayTimestampMs(proof.signedAtIso) ?? Number.NaN;
    const freshness = evaluateReplayFreshness({ signedAtMs, nowMs, windowMs: policy.windowMs });
    if (freshness === 'expired') {
      return finish(session, { outcome: 'expired', domain });
    }
    if (freshness === 'future') {
      return finish(session, { outcome: 'invalid', domain });
    }
    const principalDigest = digestReplayIdentifier('principal', proof.principalId);
    const nonceDigest = digestReplayIdentifier('nonce', proof.nonceId);
    if (policy.maxLiveEntriesPerPrincipal !== undefined || policy.maxLiveEntriesGlobal !== undefined) {
      if (policy.maxLiveEntriesGlobal !== undefined) {
        await session.run(`SELECT pg_advisory_xact_lock(727370, hashtext(?))`, [`cm-replay-global:${domain}`]);
      }
      if (policy.maxLiveEntriesPerPrincipal !== undefined) {
        await session.run(`SELECT pg_advisory_xact_lock(727370, hashtext(?))`, [
          `cm-replay:${domain}:${proof.tenantId}:${proof.meshId}:${principalDigest}`,
        ]);
      }
      const nowIso = new Date(nowMs).toISOString();
      if (policy.maxLiveEntriesPerPrincipal !== undefined) {
        const rows = await session.all(
          `SELECT count(*) AS live_count FROM ${table} WHERE tenant_id = ? AND mesh_id = ? AND replay_domain = ? AND principal_digest = ? AND expires_at >= ?`,
          [proof.tenantId, proof.meshId, domain, principalDigest, nowIso],
        );
        if (Number(rows[0]?.live_count ?? 0) >= policy.maxLiveEntriesPerPrincipal) {
          return finish(session, { outcome: 'unavailable', domain });
        }
      }
      if (policy.maxLiveEntriesGlobal !== undefined) {
        const rows = await session.all(
          `SELECT count(*) AS live_count FROM ${table} WHERE replay_domain = ? AND expires_at >= ?`,
          [domain, nowIso],
        );
        if (Number(rows[0]?.live_count ?? 0) >= policy.maxLiveEntriesGlobal) {
          return finish(session, { outcome: 'unavailable', domain });
        }
      }
      nowMs = await ensureClockQualified(session);
      const afterLock = evaluateReplayFreshness({ signedAtMs, nowMs, windowMs: policy.windowMs });
      if (afterLock === 'expired') return finish(session, { outcome: 'expired', domain });
      if (afterLock === 'future') return finish(session, { outcome: 'invalid', domain });
    }
    const expiresAtIso = new Date(replayExpiresAtMs(signedAtMs, policy)).toISOString();
    const inserted = await insertLedgerEntry(
      session, [proof.tenantId, proof.meshId, domain, principalDigest, nonceDigest],
      new Date(nowMs).toISOString(), expiresAtIso,
    );
    if (inserted.changes === 1) {
      const recheckNowMs = await ensureClockQualified(session);
      const recheck = evaluateReplayFreshness({ signedAtMs, nowMs: recheckNowMs, windowMs: policy.windowMs });
      // The caller-facing boundary (`consumeInTransaction`) marks the
      // transaction rollback-only; here the throw already forces the rollback.
      if (recheck === 'expired') throw new FreshnessRecheckError('expired', 'proof expired while waiting for consumption');
      if (recheck === 'future') throw new FreshnessRecheckError('invalid', 'proof future-dated at consumption recheck');
      return finish(session, { outcome: 'accepted', domain, expiresAtIso });
    }
    return finish(session, { outcome: 'replay', domain });
  };
  const metaTable = `${quoteIdent(schema)}.${quoteIdent(REPLAY_META_TABLE)}`;
  /**
   * Verify the ledger shape, not just its column names: type *and* nullability
   * of every column, the primary key of every table the guard writes (a dropped
   * key silently duplicates or blocks consumption), the purge index and the
   * schema version. Read-only catalog reads only, so `snapshot()` can afford it.
   */
  const verifySchema = async (): Promise<void> => {
    const columns = (entries: Record<string, [string, boolean]>): Record<string, [string, boolean]> => entries;
    const expectedColumns: Record<string, Record<string, [string, boolean]>> = {
      [REPLAY_LEDGER_TABLE]: columns({
        tenant_id: ['text', false],
        mesh_id: ['text', false],
        replay_domain: ['text', false],
        principal_digest: ['text', false],
        nonce_digest: ['text', false],
        consumed_at: ['timestamp with time zone', false],
        expires_at: ['timestamp with time zone', false],
      }),
      [REPLAY_POLICY_TABLE]: columns({
        domain: ['text', false],
        window_ms: ['bigint', false],
        safety_margin_ms: ['bigint', false],
        max_live_per_principal: ['integer', true],
        max_live_global: ['integer', true],
        max_identifier_length: ['integer', false],
      }),
      [REPLAY_CLOCK_TABLE]: columns({
        id: ['integer', false],
        high_water_at: ['timestamp with time zone', false],
      }),
      [REPLAY_META_TABLE]: columns({
        key: ['text', false],
        value: ['text', false],
      }),
    };
    const { rows } = await pool.query(
      'SELECT table_name, column_name, data_type, is_nullable FROM information_schema.columns WHERE table_schema = $1 AND table_name = ANY($2)',
      [schema, Object.keys(expectedColumns)],
    );
    const seen = new Map<string, Map<string, { type: string; nullable: boolean }>>();
    for (const row of rows) {
      const tableName = String(row.table_name);
      const cols = seen.get(tableName) ?? new Map<string, { type: string; nullable: boolean }>();
      cols.set(String(row.column_name), {
        type: String(row.data_type),
        nullable: String(row.is_nullable) === 'YES',
      });
      seen.set(tableName, cols);
    }
    for (const [tableName, expected] of Object.entries(expectedColumns)) {
      for (const [column, [type, nullable]] of Object.entries(expected)) {
        const actual = seen.get(tableName)?.get(column);
        if (!actual || actual.type !== type || actual.nullable !== nullable) {
          throw new ReplayGuardUnavailableError(`replay ledger schema mismatch at ${tableName}.${column}`);
        }
      }
    }
    const expectedKeys: Record<string, string> = {
      [REPLAY_LEDGER_TABLE]: 'tenant_id,mesh_id,replay_domain,principal_digest,nonce_digest',
      [REPLAY_POLICY_TABLE]: 'domain',
      [REPLAY_CLOCK_TABLE]: 'id',
      [REPLAY_META_TABLE]: 'key',
    };
    const keys = await pool.query(
      `SELECT t.relname AS table_name, col.attname AS column_name
         FROM pg_class t
         JOIN pg_namespace n ON n.oid = t.relnamespace
         JOIN pg_index pk ON pk.indrelid = t.oid AND pk.indisprimary
         CROSS JOIN LATERAL unnest(pk.indkey) WITH ORDINALITY AS k(attnum, position)
         JOIN pg_attribute col ON col.attrelid = t.oid AND col.attnum = k.attnum
        WHERE n.nspname = $1 AND t.relname = ANY($2)
          AND t.relpersistence = 'p' AND t.relkind = 'r'
          AND pk.indimmediate AND pk.indisvalid AND pk.indisready AND k.position <= pk.indnkeyatts
          AND (t.relname <> $3 OR NOT EXISTS (
            SELECT 1 FROM pg_index arbiter
             WHERE arbiter.indrelid = t.oid AND NOT arbiter.indimmediate
               AND (arbiter.indisunique OR arbiter.indisexclusion)
          ))
        ORDER BY t.relname, k.position`,
      [schema, Object.keys(expectedKeys), REPLAY_LEDGER_TABLE],
    );
    const primaryKeys = new Map<string, string[]>();
    for (const row of keys.rows) {
      const tableName = String(row.table_name);
      primaryKeys.set(tableName, [...(primaryKeys.get(tableName) ?? []), String(row.column_name)]);
    }
    for (const [tableName, expected] of Object.entries(expectedKeys)) {
      if ((primaryKeys.get(tableName) ?? []).join(',') !== expected) {
        throw new ReplayGuardUnavailableError(
          `replay ledger schema mismatch: primary key of ${tableName} must be immediate on a durable table (${expected})`,
        );
      }
    }
    const indexes = await pool.query(
      `SELECT 1 FROM pg_index i
         JOIN pg_class t ON t.oid = i.indrelid
         JOIN pg_namespace n ON n.oid = t.relnamespace
         JOIN pg_class ix ON ix.oid = i.indexrelid
         JOIN pg_am am ON am.oid = ix.relam
         JOIN pg_attribute col ON col.attrelid = t.oid AND col.attnum = i.indkey[0]
        WHERE n.nspname = $1 AND t.relname = $2 AND ix.relname = $3
          AND am.amname = 'btree' AND col.attname = 'expires_at'
          AND i.indisvalid AND i.indisready AND i.indpred IS NULL`,
      [schema, REPLAY_LEDGER_TABLE, 'cm_replay_ledger_expires_idx'],
    );
    if (indexes.rows.length === 0) {
      throw new ReplayGuardUnavailableError('replay ledger schema mismatch: expires_at index missing');
    }
    const version = await pool.query(`SELECT value FROM ${metaTable} WHERE key = 'schema_version'`);
    if (String(version.rows[0]?.value ?? '') !== '1') {
      throw new ReplayGuardUnavailableError('replay ledger schema mismatch: schema version missing');
    }
  };
  /**
   * Prove the ledger is writable, not merely readable: a read-only role reports
   * a perfect schema while refusing every consumption. The probe runs in a
   * rolled-back transaction with a bounded lock wait, so it cannot disturb the
   * ledger or stall startup.
   */
  const probeLedgerWrites = async (): Promise<void> => {
    const client = await beginTransaction(pool);
    let discard = false;
    let probeSucceeded = false;
    try {
      await client.query("SET LOCAL lock_timeout = '2s'");
      const { session } = clientSession(client);
      const probe = '__replay_probe__';
      const key = [probe, probe, probe, probe, probe] as const;
      const timestamp = new Date(await dbNow(session)).toISOString();
      const inserted = await insertLedgerEntry(session, key, timestamp, timestamp);
      if (inserted.changes !== 1) throw new ReplayGuardUnavailableError('readiness probe did not insert one ledger row');
      const deleted = await session.run(
        `DELETE FROM ${table} WHERE tenant_id = ? AND mesh_id = ?
         AND replay_domain = ? AND principal_digest = ? AND nonce_digest = ?`,
        key,
      );
      if (deleted.changes !== 1) throw new ReplayGuardUnavailableError('readiness probe did not delete one ledger row');
      await client.query(`UPDATE ${clockTable} SET high_water_at = high_water_at WHERE id = 1`);
      await client.query(
        `INSERT INTO ${policyTable} (domain, window_ms, safety_margin_ms, max_live_per_principal, max_live_global, max_identifier_length)
         VALUES ('__replay_probe__', 1, 1, NULL, NULL, 1) ON CONFLICT (domain) DO NOTHING`,
      );
      probeSucceeded = true;
      await confirmRollback(client);
    } catch (error) {
      discard = true;
      if (probeSucceeded) {
        throw new ReplayGuardUnavailableError('replay readiness probe rollback not confirmed', { cause: error });
      }
      await confirmRollback(client).catch(() => undefined);
      throw new ReplayGuardUnavailableError('replay ledger is not writable', { cause: error });
    } finally {
      client.release(discard ? new Error('replay readiness probe discarded the connection') : undefined);
    }
  };
  /**
   * One readiness definition shared by the startup gate and the metrics
   * snapshot: schema shape, namespace policies, clock state and clock
   * monotonicity. Only the startup gate additionally proves writability.
   */
  const checkReadiness = async (options: { readonly probeWrites: boolean }): Promise<number> => {
    await verifySchema();
    if (options.probeWrites) await probeLedgerWrites();
    for (const policy of policies.values()) await loadDbPolicy(poolSession, policy);
    return (await observeQualifiedClock(poolSession, false)).nowMs;
  };
  const runPurge = async (batchSize: number = DEFAULT_PURGE_BATCH_SIZE): Promise<number> => {
    if (!Number.isInteger(batchSize) || batchSize <= 0 || batchSize > 10000) {
      throw new ReplayGuardConfigError('purge batchSize must be an integer in 1..10000');
    }
    if (purgeRunning) throw new ReplayGuardUnavailableError('a replay ledger purge is already in progress');
    purgeRunning = true;
    const started = performance.now();
    try {
      const deleted = await withTransaction(async (tx) => {
        const nowMs = await ensureClockQualified(tx);
        const result = await tx.run(
          `DELETE FROM ${table} WHERE ctid IN (SELECT ctid FROM ${table} WHERE expires_at < ? ORDER BY expires_at LIMIT ?)`,
          [new Date(nowMs).toISOString(), batchSize],
        );
        return result.changes;
      });
      purgeRuns += 1;
      return deleted;
    } catch (error) {
      purgeFailures += 1;
      // A clock refusal is the diagnosis itself; wrapping it would hide the cause.
      if (error instanceof ReplayGuardUnavailableError && /clock (regression|discontinuity|state)/.test(error.message)) {
        throw error;
      }
      throw new ReplayGuardUnavailableError('replay ledger purge failed', { cause: error });
    } finally {
      purgeRunning = false;
      recordPurgeDuration(performance.now() - started);
    }
  };
  return {
    registerPolicy(policy: ReplayPolicy) {
      const resolved = resolveReplayPolicy(policy);
      const existing = policies.get(resolved.domain);
      if (existing && JSON.stringify(existing) !== JSON.stringify(resolved)) {
        throw new ReplayGuardConfigError(`replay policy ${resolved.domain} already registered with different rules`);
      }
      policies.set(resolved.domain, resolved);
    },
    hasPolicy: (domain) => policies.has(domain),
    async applySchema() {
      const client = await beginTransaction(pool);
      let discard = false;
      try {
        await client.query('SELECT pg_advisory_xact_lock(721409, hashtext($1))', [schema]);
        await client.query(`SET LOCAL search_path = ${quoteIdent(schema)}`);
        const existing = await client.query(
          `SELECT relname FROM pg_class t JOIN pg_namespace n ON n.oid = t.relnamespace
            WHERE n.nspname = $1 AND t.relname = ANY($2)`,
          [schema, [REPLAY_LEDGER_TABLE, REPLAY_POLICY_TABLE, REPLAY_CLOCK_TABLE, REPLAY_META_TABLE]],
        );
        if (existing.rows.length > 0) {
          if (!existing.rows.some((row) => row.relname === REPLAY_CLOCK_TABLE) ||
              (await client.query(`SELECT 1 FROM ${clockTable} WHERE id = 1`)).rows.length !== 1) {
            throw new ReplayGuardUnavailableError('replay clock state missing from existing schema');
          }
          if (existing.rows.length !== 4) {
            throw new ReplayGuardUnavailableError('replay ledger schema incomplete');
          }
        }
        await client.query(REPLAY_LEDGER_DDL);
        if (existing.rows.length === 0) {
          await client.query(`INSERT INTO ${clockTable} (id, high_water_at)
            VALUES (1, date_trunc('milliseconds', clock_timestamp()))`);
        }
        const commit = await client.query('COMMIT');
        if (commit.command !== 'COMMIT') {
          discard = true;
          throw new ReplayGuardUnavailableError(`schema commit not confirmed (tag ${String(commit.command)})`);
        }
      } catch (error) {
        // A failed apply, or an unconfirmed commit, leaves the connection in an
        // unknown state: discard it rather than reuse it for consumption.
        discard = true;
        await confirmRollback(client).catch(() => undefined);
        if (error instanceof ReplayGuardUnavailableError) throw error;
        throw new ReplayGuardUnavailableError('replay ledger schema apply failed', { cause: error });
      } finally {
        client.release(discard ? new Error('replay schema connection discarded') : undefined);
      }
    },
    async assertReady() {
      try {
        await checkReadiness({ probeWrites: true });
      } catch (error) {
        if (error instanceof ReplayGuardUnavailableError) throw error;
        throw new ReplayGuardUnavailableError('replay ledger not ready', { cause: error });
      }
    },
    async consume(proof) {
      const domain = typeof proof?.domain === 'string' ? proof.domain : '';
      const started = performance.now();
      try {
        return await withTransaction((tx) => decide(tx, proof), false);
      } catch (error) {
        if (error instanceof FreshnessRecheckError) {
          const outcome = error.kind === 'expired' ? 'expired' : 'invalid';
          record(domain, outcome);
          return { outcome, domain };
        }
        record(domain, 'unavailable');
        return { outcome: 'unavailable', domain };
      } finally {
        recordDuration(performance.now() - started);
      }
    },
    async consumeInTransaction(tx, proof) {
      const domain = typeof proof?.domain === 'string' ? proof.domain : '';
      const started = performance.now();
      const meta = tx ? txMetas.get(tx) : undefined;
      if (!meta?.active) {
        record(domain, 'unavailable');
        recordDuration(performance.now() - started);
        throw new ReplayGuardUnavailableError('consumeInTransaction requires an open transaction issued by this guard');
      }
      const decision = meta.rollbackOnly ? Promise.reject(meta.rollbackOnly) : decide(tx, proof);
      return trackOperation(meta, decision
        .catch((error: unknown) => {
          const failure = error instanceof ReplayGuardUnavailableError ? error : new ReplayGuardUnavailableError(
            error instanceof FreshnessRecheckError
              ? 'freshness revalidation failed after contention'
              : 'transactional replay consumption failed',
            { cause: error },
          );
          meta.rollbackOnly ??= failure;
          finish(tx, { outcome: 'unavailable', domain });
          throw failure;
        })
        .finally(() => recordDuration(performance.now() - started)));
    },
    withTransaction,
    purgeExpired: (options?: { readonly batchSize?: number }) => runPurge(options?.batchSize),
    startPeriodicPurge({ intervalMs = 60_000, batchSize = DEFAULT_PURGE_BATCH_SIZE } = {}) {
      if (!Number.isInteger(intervalMs) || intervalMs < MIN_PURGE_INTERVAL_MS || intervalMs > MAX_PURGE_INTERVAL_MS) {
        throw new ReplayGuardConfigError(
          `purge intervalMs must be an integer in ${MIN_PURGE_INTERVAL_MS}..${MAX_PURGE_INTERVAL_MS}`,
        );
      }
      if (!Number.isInteger(batchSize) || batchSize <= 0 || batchSize > 10000) {
        throw new ReplayGuardConfigError('purge batchSize must be an integer in 1..10000');
      }
      const tick = (): void => {
        if (!purgeRunning) void runPurge(batchSize).catch(() => undefined);
      };
      const timer = setInterval(tick, intervalMs);
      (timer as { unref?: () => void }).unref?.();
      return { stop: () => clearInterval(timer) };
    },
    async snapshot(): Promise<ReplayMetricsSnapshot> {
      const snapshotDecisions = Object.fromEntries(decisions);
      let qualifiedNowMs: number | undefined;
      try {
        // Same readiness definition as the startup gate, minus the write
        // probe: an incompatible schema or a divergent namespace policy must
        // never report ready while every valid consumption is refused.
        qualifiedNowMs = await checkReadiness({ probeWrites: false });
      } catch {
        // Keep ledger gauges available when the clock refuses readiness.
      }
      try {
        const nowMs = qualifiedNowMs ?? await dbNow(poolSession);
        const nowIso = new Date(nowMs).toISOString();
        const rows = await poolSession.all(
          `SELECT count(*) FILTER (WHERE expires_at >= ?::timestamptz) AS live_entries, COALESCE(max(EXTRACT(EPOCH FROM (?::timestamptz - expires_at))) FILTER (WHERE expires_at < ?::timestamptz), 0) AS purge_lag_seconds FROM ${table}`,
          [nowIso, nowIso, nowIso],
        );
        return {
          decisions: snapshotDecisions,
          liveEntries: Number(rows[0]?.live_entries ?? 0),
          purgeLagSeconds: Number(rows[0]?.purge_lag_seconds ?? 0),
          ready: qualifiedNowMs !== undefined,
          durationBucketsMs: Object.fromEntries(durationBuckets),
          purgeDurationBucketsMs: Object.fromEntries(purgeDurationBuckets),
          purgeRuns,
          purgeFailures,
        };
      } catch {
        return {
          decisions: snapshotDecisions,
          liveEntries: 0,
          purgeLagSeconds: 0,
          ready: false,
          durationBucketsMs: Object.fromEntries(durationBuckets),
          purgeDurationBucketsMs: Object.fromEntries(purgeDurationBuckets),
          purgeRuns,
          purgeFailures,
        };
      }
    },
  };
};
