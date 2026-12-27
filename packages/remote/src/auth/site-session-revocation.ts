import {
  createPostgresSiteSessionRevocationStore,
} from '@sentropic/auth-hono/site-login';
import type {
  SiteSessionRevocationPgClient,
  SiteSessionRevocationStore,
} from '@sentropic/auth-hono/site-login';
import pg from 'pg';

/**
 * Durable logout revocations on the writer primary (`remote_app` DSN),
 * behind the `@sentropic/auth-hono` 0.19.8 PostgreSQL adapter.
 *
 * The adapter addresses `site_session_revocations` unqualified, so every
 * checkout of this store's dedicated pool first puts the `remote` schema
 * on the session search path. The pool stays outside any long-lived
 * transaction (single autocommit statements). The pool bounds connection
 * and query waits, and the library separately bounds the whole operation.
 *
 * Purge runs through `remote.remote_purge_expired_session_revocations`:
 * `remote_app` holds no table DELETE (see `deploy/sql/
 * session-revocations.sql`), and the cutoff handed to the
 * function subtracts the same bounded clock skew the adapter's own
 * `purgeExpired` subtracts — five seconds by default, far above the
 * operator-verified UTC error bound every Remote clock already carries.
 */

export const sessionRevocationClockSkewSeconds = 5;

const queryTimeoutMs = 2_000;
const searchPathSql = 'set search_path to pg_catalog, remote, pg_temp';
const purgeSql = 'select remote.remote_purge_expired_session_revocations($1)';
export const sessionRevocationSchemaCheckSql =
  'select site_session_id, expires_at_ms from remote.site_session_revocations limit 0';

export type SessionRevocationPool = Pick<pg.Pool, 'query'> & {
  connect?(): Promise<Pick<pg.PoolClient, 'query' | 'release'>>;
  end?(): Promise<void>;
  on?(event: 'error', listener: (error: Error) => void): unknown;
};

export interface PgSiteSessionRevocationStoreOptions {
  readonly connectionString?: string;
  readonly pool?: SessionRevocationPool;
  readonly clockSkewSeconds?: number;
  readonly log?: (message: string) => void;
}

export class PgSiteSessionRevocationStore implements SiteSessionRevocationStore {
  readonly #pool: SessionRevocationPool;
  readonly #store: SiteSessionRevocationStore;
  readonly #clockSkewMs: number;

  constructor(options: PgSiteSessionRevocationStoreOptions = {}) {
    const clockSkewSeconds = options.clockSkewSeconds ?? sessionRevocationClockSkewSeconds;
    this.#clockSkewMs = clockSkewSeconds * 1000;
    if (!Number.isFinite(this.#clockSkewMs) || this.#clockSkewMs < 0) {
      throw new Error('Remote session revocation: clockSkewSeconds must be finite and non-negative');
    }
    this.#pool = options.pool ?? new pg.Pool({
      ...(options.connectionString === undefined ? {} : { connectionString: options.connectionString }),
      max: 4,
      connectionTimeoutMillis: 2_000,
      query_timeout: queryTimeoutMs,
      statement_timeout: queryTimeoutMs,
    });
    const log = options.log ?? (() => {});
    // Discard the raw error object so a DSN never enters logs.
    this.#pool.on?.('error', () => log('Remote session-revocation pool error'));
    const pool = this.#pool;
    const client: SiteSessionRevocationPgClient = {
      async query(text, values) {
        // An injected query-only pool (tests) is already schema-ready;
        // a real pool takes the search path explicitly per checkout.
        if (!pool.connect) return pool.query(text, values);
        const checkedOut = await pool.connect();
        let failure: Error | undefined;
        try {
          await checkedOut.query(searchPathSql);
          return await checkedOut.query(text, values);
        } catch (error) {
          failure = error instanceof Error ? error : new Error('Remote revocation query failed', { cause: error });
          throw error;
        } finally {
          checkedOut.release(failure);
        }
      },
    };
    this.#store = createPostgresSiteSessionRevocationStore(client, { clockSkewSeconds });
  }

  revoke(siteSessionId: string, expiresAt: number): Promise<void> {
    return this.#store.revoke(siteSessionId, expiresAt);
  }

  isRevoked(siteSessionId: string): Promise<boolean> {
    return this.#store.isRevoked(siteSessionId);
  }

  /**
   * Deletes revocations expired at `cutoffMs` minus the configured skew,
   * through the owner purge function — the library adapter's semantics
   * without a table DELETE grant for the application role.
   */
  async purgeExpired(cutoffMs: number): Promise<void> {
    await this.#pool.query(purgeSql, [Math.floor(cutoffMs - this.#clockSkewMs)]);
  }

  async schemaCompatible(): Promise<boolean> {
    try {
      await this.#pool.query(sessionRevocationSchemaCheckSql);
      return true;
    } catch {
      return false;
    }
  }

  async isReady(): Promise<boolean> {
    try {
      await this.#pool.query('select 1');
      return true;
    } catch {
      return false;
    }
  }

  async close(): Promise<void> {
    await this.#pool.end?.();
  }
}
