import type { SiteSessionRevocationStore } from './types.js';

export const siteSessionRevocationMigrationUrl = new URL(
  '../../assets/storage/postgres/001-site-session-revocations.sql',
  import.meta.url,
);

/** A pg Pool or Client connected to the primary, outside a long-lived transaction. */
export interface SiteSessionRevocationPgClient {
  query(text: string, values: (string | number)[]): Promise<{ readonly rows: readonly unknown[] }>;
}

/** Apply the migration to the client's search path before serving traffic. */
export function createPostgresSiteSessionRevocationStore(
  client: SiteSessionRevocationPgClient,
): SiteSessionRevocationStore & { purgeExpired(cutoffMs: number): Promise<void> } {
  return {
    async revoke(siteSessionId, expiresAt) {
      await client.query(
        `INSERT INTO site_session_revocations (site_session_id, expires_at_ms)
         VALUES ($1, $2)
         ON CONFLICT (site_session_id) DO UPDATE
         SET expires_at_ms = GREATEST(site_session_revocations.expires_at_ms, EXCLUDED.expires_at_ms)`,
        [siteSessionId, Math.ceil(expiresAt)],
      );
    },
    async isRevoked(siteSessionId) {
      const result = await client.query(
        'SELECT 1 FROM site_session_revocations WHERE site_session_id = $1',
        [siteSessionId],
      );
      return result.rows.length > 0;
    },
    /** Use a cutoff at or before the current time on every router that can read these sessions. */
    async purgeExpired(cutoffMs) {
      await client.query(
        'DELETE FROM site_session_revocations WHERE expires_at_ms <= $1',
        [Math.floor(cutoffMs)],
      );
    },
  };
}
