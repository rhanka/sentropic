import type { Pool } from 'pg';
import { transaction } from './sharing.ts';

// Who follows a page, kept as rows of the sign-in table: one live row per
// person and page (`follow:<page>:<key>`, seven days; the key itself names
// the session) and one stop row per person and page
// (`follow-stop:<person>:<page>`, no expiry). A new key replaces the former
// key of the same person only. Every query names the scope, requires a live
// row itself, and never uses LIKE: a key can hold `_`, a LIKE wildcard.
export const FOLLOW_LIMIT = 10;

export interface FollowRow { principal: string; expiresAt: Date }
export type FollowAccept = { ok: true; until: Date } | { ok: false; code: 'follow_limit' };
export interface FollowPageState { stopped: boolean; accepted: boolean }
export interface FollowRows {
  accept(input: { artifactId: string; key: string; principal: string }): Promise<FollowAccept>;
  find(artifactId: string, key: string): Promise<FollowRow | null>;
  /** The stop row and the accepted session of one person on a page, in one query. */
  pageState(artifactId: string, principal: string): Promise<FollowPageState>;
  setStopped(artifactId: string, principal: string, stopped: boolean): Promise<void>;
}

export function createFollowRows(pool: Pool, storageScopeId: string): FollowRows {
  const prefix = (artifactId: string) => `follow:${artifactId}:`;
  const stopId = (artifactId: string, principal: string) => `follow-stop:${principal}:${artifactId}`;
  const live = 'expires_at>clock_timestamp() AND revoked_at IS NULL';
  return {
    async accept({ artifactId, key, principal }) {
      return transaction(pool, async (client) => {
        // Serialize the accepts of one account, as the binding lock does.
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
          [JSON.stringify([storageScopeId, principal, 'pages-follow'])]);
        const { rows: [count] } = await client.query<{ n: string }>(
          `SELECT count(DISTINCT substring(session_id FROM 8 FOR 36)) AS n FROM pages_app.reader_sessions
            WHERE storage_scope_id=$1 AND principal_id=$2 AND starts_with(session_id, 'follow:')
              AND substring(session_id FROM 8 FOR 36)<>$3 AND ${live}`,
          [storageScopeId, principal, artifactId]);
        if (Number(count.n) >= FOLLOW_LIMIT) return { ok: false, code: 'follow_limit' } as const;
        await client.query('DELETE FROM pages_app.reader_sessions WHERE storage_scope_id=$1 AND principal_id=$2 AND starts_with(session_id, $3)',
          [storageScopeId, principal, prefix(artifactId)]);
        const { rows: [row] } = await client.query<{ expires_at: Date }>(
          `INSERT INTO pages_app.reader_sessions (storage_scope_id, session_id, principal_id, expires_at)
            VALUES ($1, $2, $3, clock_timestamp()+interval '7 days') RETURNING expires_at`,
          [storageScopeId, prefix(artifactId) + key, principal]);
        return { ok: true, until: row.expires_at };
      });
    },
    async find(artifactId, key) {
      const { rows } = await pool.query<{ principal_id: string; expires_at: Date }>(
        `SELECT principal_id, expires_at FROM pages_app.reader_sessions
          WHERE storage_scope_id=$1 AND session_id=$2 AND ${live}`,
        [storageScopeId, prefix(artifactId) + key]);
      const row = rows[0];
      return row ? { principal: row.principal_id, expiresAt: row.expires_at } : null;
    },
    async pageState(artifactId, principal) {
      const { rows } = await pool.query<{ stopped: boolean; accepted: boolean }>(
        `SELECT COALESCE(bool_or(session_id=$2), false) AS stopped,
                COALESCE(bool_or(starts_with(session_id, $3) AND principal_id=$4), false) AS accepted
           FROM pages_app.reader_sessions
          WHERE storage_scope_id=$1 AND ${live} AND (session_id=$2 OR starts_with(session_id, $3))`,
        [storageScopeId, stopId(artifactId, principal), prefix(artifactId), principal]);
      return rows[0] ?? { stopped: false, accepted: false };
    },
    async setStopped(artifactId, principal, stopped) {
      if (!stopped) {
        await pool.query('DELETE FROM pages_app.reader_sessions WHERE storage_scope_id=$1 AND session_id=$2',
          [storageScopeId, stopId(artifactId, principal)]);
        return;
      }
      await pool.query(
        `INSERT INTO pages_app.reader_sessions (storage_scope_id, session_id, principal_id, expires_at)
          VALUES ($1, $2, $3, 'infinity')
          ON CONFLICT (storage_scope_id, session_id) DO UPDATE
            SET principal_id=EXCLUDED.principal_id, expires_at='infinity', revoked_at=NULL`,
        [storageScopeId, stopId(artifactId, principal), principal]);
    },
  };
}
