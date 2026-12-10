// CP1a: host InjectedPgDriver over pg. Serializable transactions with a
// deadline, session release, and an uncertain commit kept as such.
import { createRequire } from 'node:module';
import type { InjectedPgDriver, PgSession, SqlResult, SqlStatement } from '@sentropic/cluster-mesh/storage/postgres';

export interface CommentsPgClient {
  readonly processID: number;
  query(text: string, values?: readonly unknown[]): Promise<SqlResult>;
  release(destroy?: boolean): void;
}

export interface CommentsPgPool {
  connect(): Promise<CommentsPgClient>;
  query(text: string, values?: readonly unknown[]): Promise<SqlResult>;
  end(): Promise<void>;
}

export const createDriverWithPool = (pool: CommentsPgPool, openControl?: () => CommentsPgPool): InjectedPgDriver => ({
  transaction: async (options, operation) => {
    const client = await pool.connect();
    let phase: 'statement' | 'commit' = 'statement';
    let expired = false;
    let cancellation: Promise<SqlResult> | undefined;
    const timer = setTimeout(() => {
      expired = true;
      cancellation = openControl?.().query('SELECT pg_cancel_backend($1)', [client.processID]);
      void cancellation?.catch(() => undefined);
    }, options.deadlineMs);
    try {
      await client.query(`BEGIN ISOLATION LEVEL SERIALIZABLE ${options.readOnly ? 'READ ONLY' : 'READ WRITE'}`);
      const session: PgSession = { execute: (statement: SqlStatement) => {
        if (expired) throw new Error('Pages comments transaction deadline expired');
        return client.query(statement.text, statement.values);
      } };
      const result = await operation(session);
      if (expired) throw new Error('Pages comments transaction deadline expired');
      phase = 'commit';
      await client.query('COMMIT');
      if (expired) throw new Error('Pages comments transaction deadline expired');
      return result;
    } catch (error) {
      try { await cancellation; } finally { await client.query('ROLLBACK').catch(() => undefined); }
      if (error && typeof error === 'object' && phase === 'commit' && !('code' in error)) Object.assign(error, { phase, outcome: 'unknown' });
      throw error;
    } finally { clearTimeout(timer); client.release(expired); }
  },
});

export const createCommentsPgDriver = (connectionString: string | undefined = process.env.DATABASE_URL): {
  driver: InjectedPgDriver; close(): Promise<void>;
  withAdvisoryLock<T>(key: string, run: () => Promise<T>): Promise<T>;
} => {
  if (!connectionString) throw new Error('DATABASE_URL is required');
  const pg = createRequire(import.meta.url)('pg') as { Pool: new (options: unknown) => CommentsPgPool };
  const pool = new pg.Pool({ connectionString, max: 8, connectionTimeoutMillis: 2000 });
  let control: CommentsPgPool | undefined;
  // Session-level advisory lock held across `run`, acquired before any
  // transaction so a waiting caller's later snapshot cannot predate the
  // lock holder's commits. The wait is bounded by a transaction-local
  // statement timeout; the lock itself survives the COMMIT (session scope).
  const withAdvisoryLock = async <T>(key: string, run: () => Promise<T>): Promise<T> => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      try {
        await client.query(`SET LOCAL statement_timeout = '30000'`);
        await client.query('SELECT pg_advisory_lock(hashtext($1))', [key]);
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      }
      try {
        return await run();
      } finally {
        await client.query('SELECT pg_advisory_unlock(hashtext($1))', [key]).catch(() => undefined);
      }
    } finally { client.release(); }
  };
  return {
    close: async () => { try { await pool.end(); } finally { await control?.end(); } },
    driver: createDriverWithPool(pool, () => (control ??= new pg.Pool({ connectionString, max: 1, connectionTimeoutMillis: 2000 }))),
    withAdvisoryLock,
  };
};
