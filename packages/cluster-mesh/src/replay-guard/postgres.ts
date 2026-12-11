import {
  ReplayGuardConfigError,
  ReplayGuardUnavailableError,
  resolveReplayPolicy,
  type ReplayDecision,
  type ReplayGuard,
  type ReplayPolicy,
  type ReplaySqlSession,
  type ResolvedReplayPolicy,
  type VerifiedReplayProof,
} from './contract.js';
import {
  digestReplayIdentifier,
  evaluateReplayFreshness,
  isValidVerifiedReplayProof,
  replayExpiresAtMs,
} from './freshness.js';
import { REPLAY_LEDGER_DDL, REPLAY_LEDGER_TABLE } from './schema.js';

// Structural node-postgres surface, as in node-enrolment's PG adapter.
export interface PgReplayQueryResult {
  rows: Record<string, unknown>[];
  rowCount?: number | null;
}
export interface PgReplayClient {
  query(text: string, values?: readonly unknown[]): Promise<PgReplayQueryResult>;
  release(): void;
}
export interface PgReplayPool {
  query(text: string, values?: readonly unknown[]): Promise<PgReplayQueryResult>;
  connect(): Promise<PgReplayClient>;
}
export interface PostgresReplayGuardOptions {
  readonly pool: PgReplayPool;
  readonly schema: string;
  /** Authoritative-time provider; production default is the database clock. */
  readonly dbNowMs?: () => number;
}

const toPgPlaceholders = (sql: string): string => {
  let index = 0;
  return sql.replace(/\?/g, () => `$${(index += 1)}`);
};
const quoteIdent = (identifier: string): string => `"${identifier.replace(/"/g, '""')}"`;
const clientSession = (client: PgReplayClient): ReplaySqlSession => ({
  async all(sql, params = []) {
    return (await client.query(toPgPlaceholders(sql), params)).rows;
  },
  async run(sql, params = []) {
    const result = await client.query(toPgPlaceholders(sql), params);
    return { changes: result.rowCount ?? 0 };
  },
});
const parseDbNow = (value: unknown): number => {
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number') return value;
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
  const policies = new Map<string, ResolvedReplayPolicy>();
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
    if (options.dbNowMs) return options.dbNowMs();
    const rows = await session.all('SELECT clock_timestamp() AS now');
    return parseDbNow(rows[0]?.now);
  };
  const withTransaction = async <T>(operation: (tx: ReplaySqlSession) => Promise<T>): Promise<T> => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await operation(clientSession(client));
      await client.query('COMMIT');
      return result;
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // The original error is the one to surface.
      }
      throw error;
    } finally {
      client.release();
    }
  };
  const decide = async (session: ReplaySqlSession, proof: VerifiedReplayProof): Promise<ReplayDecision> => {
    const domain = typeof proof?.domain === 'string' ? proof.domain : '';
    const policy = policies.get(domain);
    if (!policy || !isValidVerifiedReplayProof(proof, policy)) return { outcome: 'invalid', domain };
    const nowMs = await dbNow(session);
    const signedAtMs = Date.parse(proof.signedAtIso);
    const freshness = evaluateReplayFreshness({ signedAtMs, nowMs, windowMs: policy.windowMs });
    if (freshness === 'expired') return { outcome: 'expired', domain };
    if (freshness === 'future') return { outcome: 'invalid', domain };
    const expiresAtIso = new Date(replayExpiresAtMs(signedAtMs, policy)).toISOString();
    const inserted = await session.run(
      `INSERT INTO ${table} (tenant_id, mesh_id, replay_domain, principal_digest, nonce_digest, expires_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
      [
        proof.tenantId,
        proof.meshId,
        domain,
        digestReplayIdentifier('principal', proof.principalId),
        digestReplayIdentifier('nonce', proof.nonceId),
        expiresAtIso,
      ],
    );
    return inserted.changes === 1 ? { outcome: 'accepted', domain, expiresAtIso } : { outcome: 'replay', domain };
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
        await client.query('SELECT pg_advisory_xact_lock(721409)');
        await client.query(`SET LOCAL search_path = ${quoteIdent(schema)}`);
        await client.query(REPLAY_LEDGER_DDL);
        await client.query('COMMIT');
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
        await pool.query(`SELECT 1 FROM ${table} LIMIT 1`);
      } catch (error) {
        throw new ReplayGuardUnavailableError('replay ledger not ready', { cause: error });
      }
    },
    async consume(proof) {
      try {
        return await withTransaction((tx) => decide(tx, proof));
      } catch {
        return { outcome: 'unavailable', domain: typeof proof?.domain === 'string' ? proof.domain : '' };
      }
    },
    async consumeInTransaction(tx, proof) {
      try {
        return await decide(tx, proof);
      } catch (error) {
        throw new ReplayGuardUnavailableError('transactional replay consumption failed', { cause: error });
      }
    },
    withTransaction,
  };
};
