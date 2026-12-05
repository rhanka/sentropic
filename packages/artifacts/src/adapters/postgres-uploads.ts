/**
 * Files parity LOT 2 §A.5 — Postgres upload session store over the 0007 +
 * 0009 tables (mirrors the reader-consent adapter shape). Over an injected pg
 * Pool: no eager connections, no DDL at runtime. Quota-critical writes run in
 * one transaction holding the per-scope advisory lock, so the check and the
 * insert stay paired under concurrency.
 */
import type { Pool, PoolClient } from 'pg';
import type { StagedFileRecord, UploadSession, UploadSessionStore } from '../server/uploads.js';
import type { UploadPageRow as ServicePageRow, UploadPageStore } from '../server/upload-page.js';

type Db = Pick<Pool, 'query'>;

async function tx<T>(pool: Pool, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    try {
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    }
  } finally {
    client.release();
  }
}

interface UploadRow {
  id: string;
  artifact_id: string | null;
  storage_scope_id: string | null;
  owner_id: string | null;
  mime_type: string;
  max_size: number;
  state: string;
  expires_at: Date | null;
  created_at: Date;
  page_session_id: string | null;
}

interface StagedRow {
  upload_id: string;
  artifact_id: string;
  path: string;
  mime_type: string;
  digest: string;
  size: number;
  created_at: Date;
  page_session_id: string | null;
}

/**
 * A staged file's page is the page of its upload session: `uploads.page_session_id`
 * (0009) is the persisted source, and `staged_files.upload_id` cascades from it.
 */
const STAGED_SELECT = `SELECT s.upload_id, s.artifact_id, s.path, s.mime_type, s.digest, s.size,
  s.created_at, u.page_session_id
  FROM artifacts.staged_files s JOIN artifacts.uploads u ON u.id = s.upload_id`;

const toSession = (row: UploadRow): UploadSession => ({
  uploadId: row.id,
  artifactId: row.artifact_id ?? '',
  storageScopeId: row.storage_scope_id ?? '',
  ownerId: row.owner_id ?? '',
  mimeType: row.mime_type,
  maxSize: row.max_size,
  state: row.state as UploadSession['state'],
  expiresAt: (row.expires_at ?? row.created_at).toISOString(),
  createdAt: row.created_at.toISOString(),
  ...(row.page_session_id === null ? {} : { pageSessionId: row.page_session_id }),
});

const toStaged = (row: StagedRow): StagedFileRecord => ({
  uploadId: row.upload_id,
  artifactId: row.artifact_id,
  path: row.path,
  mimeType: row.mime_type,
  digest: row.digest,
  size: row.size,
  createdAt: row.created_at.toISOString(),
  ...(row.page_session_id === null ? {} : { pageSessionId: row.page_session_id }),
});

function using(pool: Pool, db: Db, inTx: boolean): UploadSessionStore {
  return {
    async create(session) {
      await db.query(
        `INSERT INTO artifacts.uploads (id, artifact_id, storage_scope_id, owner_id, mime_type,
          max_size, state, expires_at, created_at, page_session_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [session.uploadId, session.artifactId, session.storageScopeId, session.ownerId,
          session.mimeType, session.maxSize, session.state, session.expiresAt,
          session.createdAt, session.pageSessionId ?? null],
      );
    },
    async get(uploadId) {
      const { rows } = await db.query<UploadRow>(
        'SELECT * FROM artifacts.uploads WHERE id = $1', [uploadId]);
      return rows[0] === undefined ? undefined : toSession(rows[0]);
    },
    async countOpen(storageScopeId, ownerId) {
      const { rows } = await db.query<{ n: string }>(
        `SELECT COUNT(*) AS n FROM artifacts.uploads
         WHERE storage_scope_id = $1 AND owner_id = $2 AND state = 'open'`,
        [storageScopeId, ownerId]);
      return Number(rows[0]?.n ?? 0);
    },
    async listExpiredOpen(at) {
      const { rows } = await db.query<UploadRow>(
        `SELECT * FROM artifacts.uploads WHERE state = 'open' AND expires_at <= $1 ORDER BY expires_at, id`,
        [at.toISOString()]);
      return rows.map(toSession);
    },
    async markCommitted(uploadId) {
      const { rowCount } = await db.query(
        `UPDATE artifacts.uploads SET state = 'committed' WHERE id = $1`, [uploadId]);
      if (rowCount === 0) throw new Error(`unknown upload: ${uploadId}`);
    },
    async markExpired(uploadId) {
      const { rowCount } = await db.query(
        `UPDATE artifacts.uploads SET state = 'expired' WHERE id = $1`, [uploadId]);
      if (rowCount === 0) throw new Error(`unknown upload: ${uploadId}`);
    },
    async recordStagedFile(record) {
      await db.query(
        `INSERT INTO artifacts.staged_files (upload_id, artifact_id, path, mime_type, digest, size, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (upload_id) DO UPDATE SET artifact_id = EXCLUDED.artifact_id, path = EXCLUDED.path,
           mime_type = EXCLUDED.mime_type, digest = EXCLUDED.digest, size = EXCLUDED.size,
           created_at = EXCLUDED.created_at`,
        [record.uploadId, record.artifactId, record.path, record.mimeType,
          record.digest, record.size, record.createdAt],
      );
    },
    async getStagedFile(uploadId) {
      const { rows } = await db.query<StagedRow>(
        `${STAGED_SELECT} WHERE s.upload_id = $1`, [uploadId]);
      return rows[0] === undefined ? undefined : toStaged(rows[0]);
    },
    async listStagedFiles(artifactId) {
      const { rows } = await db.query<StagedRow>(
        `${STAGED_SELECT} WHERE s.artifact_id = $1 ORDER BY s.path`, [artifactId]);
      return rows.map(toStaged);
    },
    async sumOpenMaxSize(storageScopeId) {
      const { rows } = await db.query<{ total: string }>(
        `SELECT COALESCE(SUM(max_size), 0) AS total FROM artifacts.uploads
         WHERE storage_scope_id = $1 AND state = 'open'`,
        [storageScopeId]);
      return Number(rows[0]?.total ?? 0);
    },
    async sumStagedBytesByScope(storageScopeId) {
      const { rows } = await db.query<{ total: string }>(
        `SELECT COALESCE(SUM(s.size), 0) AS total FROM artifacts.staged_files s
         JOIN artifacts.uploads u ON u.id = s.upload_id
         WHERE u.storage_scope_id = $1`,
        [storageScopeId]);
      return Number(rows[0]?.total ?? 0);
    },
    async listPageSessions(pageSessionId) {
      const { rows } = await db.query<UploadRow>(
        'SELECT * FROM artifacts.uploads WHERE page_session_id = $1 ORDER BY created_at, id',
        [pageSessionId]);
      return rows.map(toSession);
    },
    withScopeLock(storageScopeId, action) {
      // A tx-bound facade inherits the outer lock: never nest transactions.
      if (inTx) return action(using(pool, db, true));
      return tx(pool, async (client) => {
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
          [`artifacts-uploads:${storageScopeId}`]);
        return action(using(pool, client, true));
      });
    },
    async listExpiredStaged(at, ttlMs) {
      const cutoff = new Date(at.getTime() - ttlMs).toISOString();
      const { rows } = await db.query<StagedRow>(
        `${STAGED_SELECT} WHERE s.created_at <= $1 ORDER BY s.created_at`,
        [cutoff]);
      return rows.map(toStaged);
    },
    async deleteStagedFile(uploadId) {
      await db.query('DELETE FROM artifacts.staged_files WHERE upload_id = $1', [uploadId]);
    },
  };
}

/** Postgres upload session ledger; quota writes hold the scope advisory lock. */
export function createPostgresUploadSessionStore(pool: Pool): UploadSessionStore {
  return using(pool, pool, false);
}

interface PgUploadPageRow {
  id: string;
  artifact_id: string;
  storage_scope_id: string;
  owner_id: string;
  token_hash: string;
  state: string;
  max_files: number;
  created_at: Date;
  expires_at: Date;
  exchanged_at: Date | null;
}

/** Postgres upload-page rows over the 0009 table; rows are kept after expiry. */
export function createPostgresUploadPageStore(pool: Pool): UploadPageStore {
  const toRow = (row: PgUploadPageRow): ServicePageRow => ({
    pageSessionId: row.id,
    artifactId: row.artifact_id,
    storageScopeId: row.storage_scope_id,
    ownerId: row.owner_id,
    tokenHash: row.token_hash,
    state: row.state as ServicePageRow['state'],
    maxFiles: row.max_files,
    createdAt: row.created_at.toISOString(),
    expiresAt: row.expires_at.toISOString(),
    ...(row.exchanged_at === null ? {} : { exchangedAt: row.exchanged_at.toISOString() }),
  });
  return {
    async create(row) {
      await pool.query(
        `INSERT INTO artifacts.upload_pages (id, artifact_id, storage_scope_id, owner_id,
          token_hash, state, max_files, expires_at, created_at, exchanged_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [row.pageSessionId, row.artifactId, row.storageScopeId, row.ownerId, row.tokenHash,
          row.state, row.maxFiles, row.expiresAt, row.createdAt, row.exchangedAt ?? null],
      );
    },
    async get(pageSessionId) {
      const { rows } = await pool.query<PgUploadPageRow>(
        'SELECT * FROM artifacts.upload_pages WHERE id = $1', [pageSessionId]);
      return rows[0] === undefined ? undefined : toRow(rows[0]);
    },
    async countActiveByOwner(ownerId) {
      const { rows } = await pool.query<{ n: string }>(
        `SELECT COUNT(*) AS n FROM artifacts.upload_pages
         WHERE owner_id = $1 AND state IN ('open', 'exchanged')`,
        [ownerId]);
      return Number(rows[0]?.n ?? 0);
    },
    async listExpiredPages(at) {
      const { rows } = await pool.query<PgUploadPageRow>(
        `SELECT * FROM artifacts.upload_pages
         WHERE state IN ('open', 'exchanged') AND expires_at <= $1 ORDER BY expires_at`,
        [at.toISOString()]);
      return rows.map(toRow);
    },
    async markExchanged(pageSessionId, at) {
      const current = await pool.query<PgUploadPageRow>(
        'SELECT * FROM artifacts.upload_pages WHERE id = $1', [pageSessionId]);
      if (current.rows[0] === undefined) throw new Error(`unknown upload page: ${pageSessionId}`);
      if (current.rows[0].state !== 'open') {
        throw new Error(`upload page not open (${current.rows[0].state}): ${pageSessionId}`);
      }
      await pool.query(
        `UPDATE artifacts.upload_pages SET state = 'exchanged', exchanged_at = $2 WHERE id = $1`,
        [pageSessionId, at]);
    },
    async markExpired(pageSessionId) {
      await pool.query(
        `UPDATE artifacts.upload_pages SET state = 'expired' WHERE id = $1`, [pageSessionId]);
    },
  };
}
