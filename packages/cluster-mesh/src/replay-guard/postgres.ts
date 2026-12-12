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
  query(text: string, values?: readonly unknown[]): Promise<PgReplayQueryResult>;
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
 * One clock reading: the authoritative time and the process monotonic
 * counter sampled for the same observation. Production always samples the
 * database clock plus `performance.now()`; the test seam substitutes both.
 */
export interface ReplayGuardClockReading {
  readonly nowMs: number;
  readonly monotonicMs: number;
}
export type ReplayGuardClockSource = () => ReplayGuardClockReading;

const toPgPlaceholders = (sql: string): string => {
  let index = 0;
  return sql.replace(/\?/g, () => `$${(index += 1)}`);
};
const quoteIdent = (identifier: string): string => `"${identifier.replace(/"/g, '""')}"`;
/**
 * Largest forward disagreement tolerated between the authoritative clock and
 * the process monotonic counter sampled for the same observation. Both cover
 * the same interval, so only read skew (sampling jitter, scheduling) can
 * differ; a genuine clock jump shows up as a disagreement far above this.
 */
const CLOCK_CONTINUITY_TOLERANCE_MS = 5_000;
/** Bounded scheduling range: below 100ms is a busy loop, above a day is a typo. */
const MIN_PURGE_INTERVAL_MS = 100;
const MAX_PURGE_INTERVAL_MS = 86_400_000;
/**
 * Statements that would hand transaction ownership back to the callback. The
 * guard's session may issue statements *inside* its transaction only, so a
 * caller-controlled COMMIT/ROLLBACK/BEGIN is refused at the boundary.
 */
const TX_CONTROL_KEYWORDS = new Set(['BEGIN', 'START', 'COMMIT', 'ROLLBACK', 'ABORT', 'END', 'SAVEPOINT', 'RELEASE', 'PREPARE']);
const assertCallerStatement = (sql: string): void => {
  const withoutComments = sql.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\n]*/g, ' ');
  for (const statement of withoutComments.split(';')) {
    const [head] = statement.trim().split(/\s+/);
    if (head && TX_CONTROL_KEYWORDS.has(head.toUpperCase())) {
      throw new ReplayGuardConfigError(
        `${head.toUpperCase()} is not permitted through the replay transaction session; the guard owns the transaction`,
      );
    }
  }
};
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
  readonly token: object;
  active: boolean;
  readonly pending: ReplayDecision[];
  /**
   * Set when the transaction must not commit: a freshness revalidation failed
   * after this transaction inserted its consumption row. An application
   * exception is not a PostgreSQL transaction failure, so the state is
   * enforced here rather than left to the caller.
   */
  rollbackOnly?: Error;
}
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
  const guardToken = {};
  const txMetas = new WeakMap<ReplaySqlSession, TxMeta>();
  /** Previous qualified observation of this guard, for continuity checking. */
  let lastObservation: ReplayGuardClockReading | undefined;
  const clientSession = (client: PgReplayClient): ReplaySqlSession => {
    const meta: TxMeta = { token: guardToken, active: true, pending: [] };
    const assertUsable = (sql: string): void => {
      if (!meta.active) throw new ReplayGuardUnavailableError('replay transaction was released');
      if (meta.rollbackOnly) throw meta.rollbackOnly;
      assertCallerStatement(sql);
    };
    const session: ReplaySqlSession = {
      async all(sql, params = []) {
        assertUsable(sql);
        return (await client.query(toPgPlaceholders(sql), params)).rows;
      },
      async run(sql, params = []) {
        assertUsable(sql);
        const result = await client.query(toPgPlaceholders(sql), params);
        return { changes: result.rowCount ?? 0 };
      },
    };
    txMetas.set(session, meta);
    return session;
  };
  const markRollbackOnly = (session: ReplaySqlSession, reason: Error): void => {
    const meta = txMetas.get(session);
    if (meta) meta.rollbackOnly ??= reason;
  };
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
    const reading = clockSource?.();
    if (reading) {
      if (!Number.isFinite(reading.nowMs)) throw new ReplayGuardUnavailableError('test clock reading is not finite');
      return reading;
    }
    return { nowMs: parseDbNow(dbNowValue), monotonicMs: performance.now() };
  };
  const dbNow = async (session: ReplaySqlSession): Promise<number> => {
    if (clockSource) return readClock().nowMs;
    const rows = await session.all('SELECT clock_timestamp() AS now');
    return parseDbNow(rows[0]?.now);
  };
  const readHighWater = async (session: ReplaySqlSession): Promise<number | undefined> => {
    const rows = await session.all(`SELECT high_water_at FROM ${clockTable} WHERE id = 1`);
    if (rows.length === 0) return undefined;
    return parseDbNow(rows[0]?.high_water_at);
  };
  /**
   * Qualify the observed clock against the persisted high-water mark and the
   * process monotonic counter, then persist the observation.
   *
   * - The mark is read and advanced by a single statement: `GREATEST` keeps it
   *   monotonic, so a concurrent consumer can never move it backwards, and
   *   nothing comparable is lost by not locking the row until commit — the
   *   reverse would serialize every consumption in the mesh on that one row.
   * - A missing row is never initialised here: clock state is created only by
   *   the explicit, operator-driven `applySchema()`. Consuming without clock
   *   state fails closed instead of silently opening a fresh window.
   * - A reading behind the mark is a regression; a reading that outruns the
   *   monotonic counter by more than the tolerance is a forward discontinuity.
   *   Neither is persisted, so a bad clock cannot poison the mark and later
   *   resurrect a purged proof.
   */
  const ensureClockQualified = async (session: ReplaySqlSession): Promise<number> => {
    const seam = clockSource ? readClock() : undefined;
    const nowExpr = seam ? '?::timestamptz' : 'clock_timestamp()';
    const params = seam ? [new Date(seam.nowMs).toISOString()] : [];
    const rows = await session.all(
      `UPDATE ${clockTable} SET high_water_at = GREATEST(high_water_at, ${nowExpr}) WHERE id = 1
       RETURNING high_water_at, ${nowExpr} AS db_now`,
      [...params, ...params],
    );
    if (rows.length === 0) throw new ReplayGuardUnavailableError('replay clock state missing');
    const monotonicMs = seam?.monotonicMs ?? performance.now();
    const nowMs = seam ? seam.nowMs : parseDbNow(rows[0]?.db_now);
    if (nowMs < parseDbNow(rows[0]?.high_water_at)) {
      throw new ReplayGuardUnavailableError('database clock regression detected');
    }
    if (lastObservation) {
      const advance = nowMs - lastObservation.nowMs;
      const elapsed = monotonicMs - lastObservation.monotonicMs;
      if (advance > elapsed + CLOCK_CONTINUITY_TOLERANCE_MS) {
        throw new ReplayGuardUnavailableError('database clock discontinuity detected');
      }
    }
    lastObservation = { nowMs, monotonicMs };
    return nowMs;
  };
  const withTransaction = async <T>(operation: (tx: ReplaySqlSession) => Promise<T>): Promise<T> => {
    const client = await pool.connect();
    let session: ReplaySqlSession | undefined;
    let commitAttempted = false;
    let committed = false;
    let discard = false;
    try {
      await client.query('BEGIN');
      session = clientSession(client);
      const result = await operation(session);
      // A failed revalidation is an application exception, not a PostgreSQL
      // failure: refuse the commit here so a callback that caught the error
      // cannot commit the expired consumption together with its mutations.
      const settled = txMetas.get(session);
      if (settled?.rollbackOnly) throw settled.rollbackOnly;
      commitAttempted = true;
      const commit = await client.query('COMMIT');
      if (commit.command !== 'COMMIT') {
        // A missing tag is as unconfirmed as a wrong one: never report success.
        discard = true;
        throw new ReplayGuardUnavailableError(`transaction commit not confirmed (tag ${String(commit.command)})`);
      }
      const meta = txMetas.get(session);
      if (meta) for (const decision of meta.pending) record(decision.domain, decision.outcome);
      committed = true;
      return result;
    } catch (error) {
      // Once COMMIT was attempted the outcome is uncertain, and a failed
      // ROLLBACK leaves the connection in an unknown state: discard instead of
      // returning either to the pool.
      if (commitAttempted) discard = true;
      if (commitAttempted && !committed) {
        // An ambiguous commit is an outcome, not a silence: the provisional
        // acceptances are unconfirmed and must be accounted as unavailable.
        const uncertain = session ? txMetas.get(session) : undefined;
        for (const decision of uncertain?.pending ?? []) record(decision.domain, 'unavailable');
      }
      try {
        await client.query('ROLLBACK');
      } catch {
        // The original error is the one to surface.
        discard = true;
      }
      throw error;
    } finally {
      const meta = session ? txMetas.get(session) : undefined;
      if (meta) meta.active = false;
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
    const inserted = await session.run(
      `INSERT INTO ${table} (tenant_id, mesh_id, replay_domain, principal_digest, nonce_digest, expires_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
      [proof.tenantId, proof.meshId, domain, principalDigest, nonceDigest, expiresAtIso],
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
      `SELECT tc.table_name, kcu.column_name FROM information_schema.table_constraints tc
       JOIN information_schema.key_column_usage kcu
         ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema AND tc.table_name = kcu.table_name
       WHERE tc.table_schema = $1 AND tc.table_name = ANY($2) AND tc.constraint_type = 'PRIMARY KEY'
       ORDER BY tc.table_name, kcu.ordinal_position`,
      [schema, Object.keys(expectedKeys)],
    );
    const primaryKeys = new Map<string, string[]>();
    for (const row of keys.rows) {
      const tableName = String(row.table_name);
      primaryKeys.set(tableName, [...(primaryKeys.get(tableName) ?? []), String(row.column_name)]);
    }
    for (const [tableName, expected] of Object.entries(expectedKeys)) {
      if ((primaryKeys.get(tableName) ?? []).join(',') !== expected) {
        throw new ReplayGuardUnavailableError(`replay ledger schema mismatch: primary key of ${tableName} is not ${expected}`);
      }
    }
    const indexes = await pool.query(
      'SELECT indexdef FROM pg_indexes WHERE schemaname = $1 AND tablename = $2 AND indexname = $3',
      [schema, REPLAY_LEDGER_TABLE, 'cm_replay_ledger_expires_idx'],
    );
    if (!String(indexes.rows[0]?.indexdef ?? '').includes('expires_at')) {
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
    const client = await pool.connect();
    let discard = false;
    try {
      await client.query('BEGIN');
      await client.query("SET LOCAL lock_timeout = '2s'");
      await client.query(
        `INSERT INTO ${table} (tenant_id, mesh_id, replay_domain, principal_digest, nonce_digest, expires_at)
         VALUES ('__replay_probe__', '__replay_probe__', '__replay_probe__', '__replay_probe__', '__replay_probe__', clock_timestamp())`,
      );
      await client.query(`DELETE FROM ${table} WHERE tenant_id = '__replay_probe__'`);
      await client.query(`UPDATE ${clockTable} SET high_water_at = high_water_at WHERE id = 1`);
      await client.query(
        `INSERT INTO ${policyTable} (domain, window_ms, safety_margin_ms, max_live_per_principal, max_live_global, max_identifier_length)
         VALUES ('__replay_probe__', 1, 1, NULL, NULL, 1) ON CONFLICT (domain) DO NOTHING`,
      );
      await client.query('ROLLBACK');
    } catch (error) {
      discard = true;
      try {
        await client.query('ROLLBACK');
      } catch {
        // Uncertain either way; the probe failure is what matters.
      }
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
  const checkReadiness = async (options: { readonly probeWrites: boolean }): Promise<void> => {
    await verifySchema();
    if (options.probeWrites) await probeLedgerWrites();
    for (const policy of policies.values()) await loadDbPolicy(poolSession, policy);
    const nowMs = await dbNow(poolSession);
    const highWaterMs = await readHighWater(poolSession);
    if (highWaterMs === undefined) throw new ReplayGuardUnavailableError('replay clock state missing');
    if (nowMs < highWaterMs) throw new ReplayGuardUnavailableError('database clock regression detected');
  };
  const runPurge = async (batchSize: number = DEFAULT_PURGE_BATCH_SIZE): Promise<number> => {
    if (!Number.isInteger(batchSize) || batchSize <= 0 || batchSize > 10000) {
      throw new ReplayGuardConfigError('purge batchSize must be an integer in 1..10000');
    }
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
      // A clock refusal is the diagnosis itself; wrapping it would hide the cause.
      if (error instanceof ReplayGuardUnavailableError && /clock (regression|discontinuity|state)/.test(error.message)) {
        throw error;
      }
      throw new ReplayGuardUnavailableError('replay ledger purge failed', { cause: error });
    } finally {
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
      const client = await pool.connect();
      let discard = false;
      try {
        await client.query('BEGIN');
        await client.query('SELECT pg_advisory_xact_lock(721409, hashtext($1))', [schema]);
        await client.query(`SET LOCAL search_path = ${quoteIdent(schema)}`);
        await client.query(REPLAY_LEDGER_DDL);
        const commit = await client.query('COMMIT');
        if (commit.command !== 'COMMIT') {
          discard = true;
          throw new ReplayGuardUnavailableError(`schema commit not confirmed (tag ${String(commit.command)})`);
        }
      } catch (error) {
        // A failed apply, or an unconfirmed commit, leaves the connection in an
        // unknown state: discard it rather than reuse it for consumption.
        discard = true;
        try {
          await client.query('ROLLBACK');
        } catch {
          // Preserve the original failure.
        }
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
        return await withTransaction((tx) => decide(tx, proof));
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
      const meta = tx ? txMetas.get(tx) : undefined;
      if (!meta || meta.token !== guardToken || !meta.active) {
        throw new ReplayGuardUnavailableError('consumeInTransaction requires an open transaction issued by this guard');
      }
      const started = performance.now();
      try {
        return await decide(tx, proof);
      } catch (error) {
        const failure =
          error instanceof ReplayGuardUnavailableError
            ? error
            : error instanceof FreshnessRecheckError
              ? new ReplayGuardUnavailableError('freshness revalidation failed after contention', { cause: error })
              : new ReplayGuardUnavailableError('transactional replay consumption failed', { cause: error });
        // The caller's transaction may not commit anything after a refused
        // consumption, even if the callback swallows this error.
        markRollbackOnly(tx, failure);
        throw failure;
      } finally {
        recordDuration(performance.now() - started);
      }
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
      let running = false;
      const tick = (): void => {
        // Single-flight: a contended purge must never queue another run behind
        // itself, otherwise a slow database accumulates unbounded work.
        if (running) return;
        running = true;
        void runPurge(batchSize)
          .catch(() => {
            purgeFailures += 1;
          })
          .finally(() => {
            running = false;
          });
      };
      const timer = setInterval(tick, intervalMs);
      (timer as { unref?: () => void }).unref?.();
      return { stop: () => clearInterval(timer) };
    },
    async snapshot(): Promise<ReplayMetricsSnapshot> {
      const snapshotDecisions = Object.fromEntries(decisions);
      let ready = false;
      try {
        // Same readiness definition as the startup gate, minus the write
        // probe: an incompatible schema or a divergent namespace policy must
        // never report ready while every valid consumption is refused.
        await checkReadiness({ probeWrites: false });
        ready = true;
      } catch {
        ready = false;
      }
      try {
        const nowMs = await dbNow(poolSession);
        const nowIso = new Date(nowMs).toISOString();
        const rows = await poolSession.all(
          `SELECT count(*) FILTER (WHERE expires_at >= ?::timestamptz) AS live_entries, COALESCE(max(EXTRACT(EPOCH FROM (?::timestamptz - expires_at))) FILTER (WHERE expires_at < ?::timestamptz), 0) AS purge_lag_seconds FROM ${table}`,
          [nowIso, nowIso, nowIso],
        );
        return {
          decisions: snapshotDecisions,
          liveEntries: Number(rows[0]?.live_entries ?? 0),
          purgeLagSeconds: Number(rows[0]?.purge_lag_seconds ?? 0),
          ready,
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
