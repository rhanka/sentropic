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
  /**
   * TEST SEAM ONLY: overrides the database clock for deterministic tests.
   * Production construction must omit it; the database clock is then the
   * only time source. Non-finite readings are refused as unavailable.
   */
  readonly testNowMs?: () => number;
}

const toPgPlaceholders = (sql: string): string => {
  let index = 0;
  return sql.replace(/\?/g, () => `$${(index += 1)}`);
};
const quoteIdent = (identifier: string): string => `"${identifier.replace(/"/g, '""')}"`;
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

export const createPostgresReplayGuard = (options: PostgresReplayGuardOptions): ReplayGuard => {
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
  const clientSession = (client: PgReplayClient): ReplaySqlSession => {
    const session: ReplaySqlSession = {
      async all(sql, params = []) {
        return (await client.query(toPgPlaceholders(sql), params)).rows;
      },
      async run(sql, params = []) {
        const result = await client.query(toPgPlaceholders(sql), params);
        return { changes: result.rowCount ?? 0 };
      },
    };
    txMetas.set(session, { token: guardToken, active: true, pending: [] });
    return session;
  };
  const record = (domain: string, outcome: ReplayDecision['outcome']): void => {
    const bucket = policies.has(domain) ? domain : 'unregistered';
    const key = `${bucket}:${outcome}`;
    decisions.set(key, (decisions.get(key) ?? 0) + 1);
  };
  const DURATION_BUCKETS_MS = [1, 5, 10, 25, 50, 100, 250, 1000] as const;
  const durationBuckets = new Map<string, number>([
    ...DURATION_BUCKETS_MS.map((b) => [String(b), 0] as const),
    ['+Inf', 0],
  ]);
  const recordDuration = (ms: number): void => {
    const threshold = DURATION_BUCKETS_MS.find((b) => ms <= b);
    const key = threshold === undefined ? '+Inf' : String(threshold);
    durationBuckets.set(key, (durationBuckets.get(key) ?? 0) + 1);
  };
  let purgeRuns = 0;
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
  const dbNow = async (session: ReplaySqlSession): Promise<number> => {
    if (options.testNowMs) {
      const ms = options.testNowMs();
      if (!Number.isFinite(ms)) throw new ReplayGuardUnavailableError('test clock reading is not finite');
      return ms;
    }
    const rows = await session.all('SELECT clock_timestamp() AS now');
    return parseDbNow(rows[0]?.now);
  };
  const readHighWater = async (session: ReplaySqlSession): Promise<number | undefined> => {
    const rows = await session.all(`SELECT high_water_at FROM ${clockTable} WHERE id = 1`);
    if (rows.length === 0) return undefined;
    return parseDbNow(rows[0]?.high_water_at);
  };
  /**
   * Qualify the database clock against the persisted high-water mark.
   * The singleton row is locked for the rest of the transaction: a clock
   * reading behind the mark is a regression and refuses the operation.
   */
  const ensureClockQualified = async (session: ReplaySqlSession, updateHighWater = true): Promise<number> => {
    const rows = await session.all(
      `SELECT high_water_at, clock_timestamp() AS db_now FROM ${clockTable} WHERE id = 1 FOR UPDATE`,
    );
    let nowMs: number;
    if (options.testNowMs) {
      nowMs = options.testNowMs();
      if (!Number.isFinite(nowMs)) throw new ReplayGuardUnavailableError('test clock reading is not finite');
    } else if (rows.length > 0) {
      nowMs = parseDbNow(rows[0]?.db_now);
    } else {
      const clockRows = await session.all('SELECT clock_timestamp() AS now');
      nowMs = parseDbNow(clockRows[0]?.now);
    }
    const nowIso = new Date(nowMs).toISOString();
    if (rows.length === 0) {
      await session.run(`INSERT INTO ${clockTable} (id, high_water_at) VALUES (1, ?) ON CONFLICT (id) DO NOTHING`, [nowIso]);
      return nowMs;
    }
    const highWaterMs = parseDbNow(rows[0]?.high_water_at);
    if (nowMs < highWaterMs) throw new ReplayGuardUnavailableError('database clock regression detected');
    if (updateHighWater) await session.run(`UPDATE ${clockTable} SET high_water_at = ? WHERE id = 1`, [nowIso]);
    return nowMs;
  };
  const withTransaction = async <T>(operation: (tx: ReplaySqlSession) => Promise<T>): Promise<T> => {
    const client = await pool.connect();
    let session: ReplaySqlSession | undefined;
    let commitAttempted = false;
    let discard = false;
    try {
      await client.query('BEGIN');
      session = clientSession(client);
      const result = await operation(session);
      commitAttempted = true;
      const commit = await client.query('COMMIT');
      if (commit.command && commit.command !== 'COMMIT') {
        discard = true;
        throw new ReplayGuardUnavailableError(`transaction commit not confirmed (tag ${commit.command})`);
      }
      const meta = txMetas.get(session);
      if (meta) for (const decision of meta.pending) record(decision.domain, decision.outcome);
      return result;
    } catch (error) {
      if (commitAttempted) discard = true;
      try {
        await client.query('ROLLBACK');
      } catch {
        // The original error is the one to surface.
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
      nowMs = await ensureClockQualified(session, false);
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
      const recheckNowMs = await ensureClockQualified(session, false);
      const recheck = evaluateReplayFreshness({ signedAtMs, nowMs: recheckNowMs, windowMs: policy.windowMs });
      if (recheck === 'expired') throw new FreshnessRecheckError('expired', 'proof expired while waiting for consumption');
      if (recheck === 'future') throw new FreshnessRecheckError('invalid', 'proof future-dated at consumption recheck');
      return finish(session, { outcome: 'accepted', domain, expiresAtIso });
    }
    return finish(session, { outcome: 'replay', domain });
  };
  const metaTable = `${quoteIdent(schema)}.${quoteIdent(REPLAY_META_TABLE)}`;
  const verifySchema = async (): Promise<void> => {
    const expectedColumns: Record<string, Record<string, string>> = {
      [REPLAY_LEDGER_TABLE]: {
        tenant_id: 'text',
        mesh_id: 'text',
        replay_domain: 'text',
        principal_digest: 'text',
        nonce_digest: 'text',
        consumed_at: 'timestamp with time zone',
        expires_at: 'timestamp with time zone',
      },
      [REPLAY_POLICY_TABLE]: {
        domain: 'text',
        window_ms: 'bigint',
        safety_margin_ms: 'bigint',
        max_live_per_principal: 'integer',
        max_live_global: 'integer',
        max_identifier_length: 'integer',
      },
      [REPLAY_CLOCK_TABLE]: { id: 'integer', high_water_at: 'timestamp with time zone' },
      [REPLAY_META_TABLE]: { key: 'text', value: 'text' },
    };
    const { rows } = await pool.query(
      'SELECT table_name, column_name, data_type FROM information_schema.columns WHERE table_schema = $1 AND table_name = ANY($2)',
      [schema, Object.keys(expectedColumns)],
    );
    const seen = new Map<string, Map<string, string>>();
    for (const row of rows) {
      const tableName = String(row.table_name);
      const cols = seen.get(tableName) ?? new Map<string, string>();
      cols.set(String(row.column_name), String(row.data_type));
      seen.set(tableName, cols);
    }
    for (const [tableName, expected] of Object.entries(expectedColumns)) {
      for (const [column, type] of Object.entries(expected)) {
        if (seen.get(tableName)?.get(column) !== type) {
          throw new ReplayGuardUnavailableError(`replay ledger schema mismatch at ${tableName}.${column}`);
        }
      }
    }
    const pk = await pool.query(
      `SELECT kcu.column_name AS column_name FROM information_schema.table_constraints tc
       JOIN information_schema.key_column_usage kcu
         ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema AND tc.table_name = kcu.table_name
       WHERE tc.table_schema = $1 AND tc.table_name = $2 AND tc.constraint_type = 'PRIMARY KEY' ORDER BY kcu.ordinal_position`,
      [schema, REPLAY_LEDGER_TABLE],
    );
    const pkColumns = pk.rows.map((r) => String(r.column_name)).join(',');
    if (pkColumns !== 'tenant_id,mesh_id,replay_domain,principal_digest,nonce_digest') {
      throw new ReplayGuardUnavailableError('replay ledger schema mismatch: composite primary key missing');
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
      if (error instanceof ReplayGuardUnavailableError && error.message.includes('clock regression')) throw error;
      throw new ReplayGuardUnavailableError('replay ledger purge failed', { cause: error });
    } finally {
      recordDuration(performance.now() - started);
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
      try {
        await client.query('BEGIN');
        await client.query('SELECT pg_advisory_xact_lock(721409, hashtext($1))', [schema]);
        await client.query(`SET LOCAL search_path = ${quoteIdent(schema)}`);
        await client.query(REPLAY_LEDGER_DDL);
        const commit = await client.query('COMMIT');
        if (commit.command && commit.command !== 'COMMIT') {
          throw new ReplayGuardUnavailableError(`schema commit not confirmed (tag ${commit.command})`);
        }
      } catch (error) {
        try {
          await client.query('ROLLBACK');
        } catch {
          // Preserve the original failure.
        }
        throw new ReplayGuardUnavailableError('replay ledger schema apply failed', { cause: error });
      } finally {
        client.release();
      }
    },
    async assertReady() {
      try {
        await verifySchema();
        for (const policy of policies.values()) await loadDbPolicy(poolSession, policy);
        const nowMs = await dbNow(poolSession);
        const highWaterMs = await readHighWater(poolSession);
        if (highWaterMs !== undefined && nowMs < highWaterMs) {
          throw new ReplayGuardUnavailableError('database clock regression detected');
        }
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
        if (error instanceof ReplayGuardUnavailableError) throw error;
        if (error instanceof FreshnessRecheckError) {
          throw new ReplayGuardUnavailableError('freshness revalidation failed after contention', { cause: error });
        }
        throw new ReplayGuardUnavailableError('transactional replay consumption failed', { cause: error });
      } finally {
        recordDuration(performance.now() - started);
      }
    },
    withTransaction,
    purgeExpired: (options?: { readonly batchSize?: number }) => runPurge(options?.batchSize),
    startPeriodicPurge({ intervalMs = 60_000, batchSize = DEFAULT_PURGE_BATCH_SIZE } = {}) {
      if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
        throw new ReplayGuardConfigError('purge intervalMs must be positive');
      }
      if (!Number.isInteger(batchSize) || batchSize <= 0 || batchSize > 10000) {
        throw new ReplayGuardConfigError('purge batchSize must be an integer in 1..10000');
      }
      const timer = setInterval(() => {
        void runPurge(batchSize).catch(() => undefined);
      }, intervalMs);
      (timer as { unref?: () => void }).unref?.();
      return { stop: () => clearInterval(timer) };
    },
    async snapshot(): Promise<ReplayMetricsSnapshot> {
      const snapshotDecisions = Object.fromEntries(decisions);
      try {
        const nowMs = await dbNow(poolSession);
        const nowIso = new Date(nowMs).toISOString();
        const highWaterMs = await readHighWater(poolSession);
        const rows = await poolSession.all(
          `SELECT count(*) FILTER (WHERE expires_at >= ?::timestamptz) AS live_entries, COALESCE(max(EXTRACT(EPOCH FROM (?::timestamptz - expires_at))) FILTER (WHERE expires_at < ?::timestamptz), 0) AS purge_lag_seconds FROM ${table}`,
          [nowIso, nowIso, nowIso],
        );
        return {
          decisions: snapshotDecisions,
          liveEntries: Number(rows[0]?.live_entries ?? 0),
          purgeLagSeconds: Number(rows[0]?.purge_lag_seconds ?? 0),
          ready: highWaterMs === undefined || nowMs >= highWaterMs,
          durationBucketsMs: Object.fromEntries(durationBuckets),
          purgeRuns,
        };
      } catch {
        return { decisions: snapshotDecisions, liveEntries: 0, purgeLagSeconds: 0, ready: false, durationBucketsMs: Object.fromEntries(durationBuckets), purgeRuns };
      }
    },
  };
};
