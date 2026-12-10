import { AsyncLocalStorage } from 'node:async_hooks';
import type { EnrolmentSqlAdapter, EnrolmentSqlSession } from './store-contract.js';

// Structural view of node-postgres pool and client, matching the surface
// declared by the tests. Values are always passed as arrays.

export interface PgEnrolmentQueryResult {
  rows: Record<string, unknown>[];
  rowCount?: number | null;
}

export interface PgEnrolmentClient {
  query(text: string, values?: readonly unknown[]): Promise<PgEnrolmentQueryResult>;
  release(): void;
}

export interface PgEnrolmentPool {
  query(text: string, values?: readonly unknown[]): Promise<PgEnrolmentQueryResult>;
  connect(): Promise<PgEnrolmentClient>;
}

export interface PostgresEnrolmentAdapterOptions {
  readonly pool: PgEnrolmentPool;
  readonly schema: string;
}

// The transaction context is created per adapter instance (inside
// the factory below), never module-global: a second adapter invoked
// inside the first adapter's transaction must open its own client.

/** Rewrites `?` placeholders to PostgreSQL `$n` ordinals. */
const toPgPlaceholders = (sql: string): string => {
  let index = 0;
  return sql.replace(/\?/g, () => `$${(index += 1)}`);
};

const pgClientSession = (client: PgEnrolmentClient): EnrolmentSqlSession => ({
  async all(sql, params = []) {
    const result = await client.query(toPgPlaceholders(sql), params);
    return result.rows;
  },
  async run(sql, params = []) {
    const result = await client.query(toPgPlaceholders(sql), params);
    return { changes: result.rowCount ?? 0 };
  },
});

const isPgUniqueViolation = (error: unknown): boolean =>
  typeof error === 'object' &&
  error !== null &&
  (error as { code?: unknown }).code === '23505';

/**
 * PostgreSQL adapter. DDL scripts run inside their own committed scope with
 * `SET LOCAL search_path` pointing at the enrolment schema; runtime queries
 * use fully-qualified table names. READ COMMITTED isolation is sufficient:
 * atomicity comes from unique constraints and conditional updates, not from
 * snapshot isolation.
 */
export const createPostgresEnrolmentAdapter = (
  options: PostgresEnrolmentAdapterOptions,
): EnrolmentSqlAdapter => {
  const clientContext = new AsyncLocalStorage<{ client: PgEnrolmentClient }>();
  const { pool, schema } = options;
  const poolSession: EnrolmentSqlSession = {
    async all(sql, params = []) {
      const result = await pool.query(toPgPlaceholders(sql), params);
      return result.rows;
    },
    async run(sql, params = []) {
      const result = await pool.query(toPgPlaceholders(sql), params);
      return { changes: result.rowCount ?? 0 };
    },
  };
  return {
    ...poolSession,
    async execDDL(sql) {
      // Serialize concurrent first-boots so racing pods cannot
      // interleave DROP/CREATE INDEX migrations.
      await pool.query(
        `BEGIN; SELECT pg_advisory_xact_lock(721408); SET LOCAL search_path = "${schema}";\n${sql}\nCOMMIT;`,
      );
    },
    async withTransaction<T>(operation: (session: EnrolmentSqlSession) => Promise<T>): Promise<T> {
      const outer = clientContext.getStore();
      if (outer) {
        return operation(pgClientSession(outer.client));
      }
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const result = await clientContext.run({ client }, () =>
          operation(pgClientSession(client)),
        );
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
    },
    qualify(table) {
      return `"${schema}"."${table}"`;
    },
    isUniqueViolation(error: unknown): boolean {
      return isPgUniqueViolation(error);
    },
  };
};
