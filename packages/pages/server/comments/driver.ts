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

/**
 * `condition` is the word of the store for it: a read is made again, and the log says why. No `code`: with one, a COMMIT
 * that ends too late would no longer be reported as an unknown outcome (below).
 */
class DeadlineExpiredError extends Error {
  readonly condition = 'timeout';
  constructor() { super('Pages comments transaction deadline expired'); }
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
        if (expired) throw new DeadlineExpiredError();
        return client.query(statement.text, statement.values);
      } };
      const result = await operation(session);
      if (expired) throw new DeadlineExpiredError();
      phase = 'commit';
      await client.query('COMMIT');
      if (expired) throw new DeadlineExpiredError();
      return result;
    } catch (error) {
      try { await cancellation; } finally { await client.query('ROLLBACK').catch(() => undefined); }
      if (error && typeof error === 'object' && phase === 'commit' && !('code' in error)) Object.assign(error, { phase, outcome: 'unknown' });
      throw error;
    } finally { clearTimeout(timer); client.release(expired); }
  },
});

export const createCommentsPgDriver = (connectionString: string | undefined = process.env.DATABASE_URL,
  log: (message: string) => void = console.error): {
  driver: InjectedPgDriver; close(): Promise<void>;
  withAdvisoryLock<T>(key: string, run: () => Promise<T>): Promise<T>;
} => {
  if (!connectionString) throw new Error('DATABASE_URL is required');
  const pg = createRequire(import.meta.url)('pg') as { Pool: new (options: unknown) => CommentsPgPool & {
    on(event: 'error', listener: () => void): void;
    on(event: 'connect', listener: (client: { on(event: 'error', listener: () => void): void }) => void): void;
  } };
  const openPool = (max: number): CommentsPgPool => {
    const opened = new pg.Pool({ connectionString, max, connectionTimeoutMillis: 2000 });
    // pg emits 'error' when the server cuts a connection, and an 'error' without
    // a listener stops the process. The error itself is never logged.
    opened.on('error', () => log('Pages comments database connection failed'));
    // The pool only listens to idle connections. A connection lost while it is
    // checked out fails its next query, which reports the loss to the caller.
    opened.on('connect', (client) => client.on('error', () => undefined));
    return opened;
  };
  const pool = openPool(8);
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
    driver: createDriverWithPool(pool, () => (control ??= openPool(1))),
    withAdvisoryLock,
  };
};
