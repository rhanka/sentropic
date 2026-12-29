import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { FinalizeTxClient } from '@sentropic/artifacts/server/commit-contract';
import type { ArtifactConfirmationPort } from '@sentropic/artifacts/server/management';
import { buildInstallScript } from './migrations/runner.ts';

export const deleteConfirmationPath = '/api/v1/artifacts/control/delete-confirmations/';

export function deleteConfirmationInstallScript(assets?: string) {
  const filename = '0005_delete_confirmations.sql';
  const sql = readFileSync(assets ? assets + '/' + filename : new URL(`migrations/${filename}`, import.meta.url), 'utf8');
  return buildInstallScript('pages_app', [{ filename, sql }]);
}

type Challenge = {
  ref: string;
  artifactId: string;
  title: string | null;
  expectedCurrentReleaseId: string | null;
  expiresAt: Date;
  approved: boolean;
};

export function createPagesDeleteConfirmation(db: Pick<FinalizeTxClient, 'query'>, scope: string, site: string) {
  const table = 'pages_app.artifact_delete_confirmations';
  const currentOwner = `
    EXISTS (SELECT 1 FROM pages_app.artifact_principals p
      WHERE p.storage_scope_id = d.storage_scope_id AND p.actor_id = d.actor_id AND p.approved)
    AND EXISTS (SELECT 1 FROM artifacts.artifacts a LEFT JOIN artifacts.artifact_current c ON c.artifact_id = a.id
      WHERE a.id = d.artifact_id AND a.owner_id = d.actor_id AND a.storage_scope_id = d.storage_scope_id
        AND a.terminal_deleted_at IS NULL AND c.release_id IS NOT DISTINCT FROM d.expected_release_id)`;
  const active = `d.ref = $1 AND d.storage_scope_id = $2 AND d.actor_id = $3
    AND d.consumed_at IS NULL AND d.expires_at > clock_timestamp() AND ${currentOwner}`;

  const port: ArtifactConfirmationPort = {
    async request(context) {
      if (context.storageScopeId !== scope) throw new Error('Invalid confirmation scope');
      const { rows: [row] } = await db.query<{ ref: string; expiresAt: Date }>(`
        INSERT INTO ${table} AS d (ref, storage_scope_id, actor_id, artifact_id, expected_release_id,
          command_hash, internal_key, expires_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, statement_timestamp() + interval '10 minutes')
        ON CONFLICT (storage_scope_id, internal_key, command_hash) DO UPDATE
        SET ref = CASE WHEN d.expires_at <= statement_timestamp() THEN excluded.ref ELSE d.ref END,
            expires_at = CASE WHEN d.expires_at <= statement_timestamp() THEN excluded.expires_at ELSE d.expires_at END,
            approved_at = CASE WHEN d.expires_at <= statement_timestamp() THEN NULL ELSE d.approved_at END
        RETURNING ref, expires_at AS "expiresAt"`,
      [randomUUID(), scope, context.actorId, context.artifactId, context.expectedCurrentReleaseId,
        context.commandHash, context.internalKey]);
      return { confirmationRef: row.ref, managementUrl: site + deleteConfirmationPath + row.ref,
        expiresAt: row.expiresAt.toISOString() };
    },
    async consume(client, context, ref) {
      if (context.storageScopeId !== scope || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(ref)) return 'invalid';
      const { rows: [row] } = await client.query<{ expired: boolean; approved: boolean; stale: boolean }>(`
        SELECT expires_at <= clock_timestamp() AS expired, approved_at IS NOT NULL AS approved,
          expected_release_id IS DISTINCT FROM $7::uuid AS stale
        FROM ${table} WHERE ref = $1 AND storage_scope_id = $2 AND actor_id = $3 AND artifact_id = $4
          AND command_hash = $5 AND internal_key = $6 AND consumed_at IS NULL FOR UPDATE`,
      [ref, scope, context.actorId, context.artifactId, context.commandHash, context.internalKey,
        context.expectedCurrentReleaseId]);
      if (!row) return 'invalid';
      if (row.stale) return 'stale';
      if (row.expired) return 'expired';
      if (!row.approved) return 'invalid';
      const { rowCount } = await client.query(`
        UPDATE ${table} SET consumed_at = clock_timestamp() WHERE ref = $1 AND expires_at > clock_timestamp()`, [ref]);
      return rowCount === 1 ? 'valid' : 'expired';
    },
  };

  return {
    port,
    async install() {
      await db.query(deleteConfirmationInstallScript(), []);
    },
    async read(ref: string, actorId: string): Promise<Challenge | undefined> {
      const { rows } = await db.query<Challenge>(`SELECT d.ref, d.artifact_id AS "artifactId",
        d.expected_release_id AS "expectedCurrentReleaseId", d.expires_at AS "expiresAt",
        (SELECT a.metadata->>'title' FROM artifacts.artifacts a WHERE a.id = d.artifact_id) AS title,
        d.approved_at IS NOT NULL AS approved FROM ${table} d WHERE ${active}`,
      [ref, scope, actorId]);
      return rows[0];
    },
    async approve(ref: string, actorId: string) {
      const { rowCount } = await db.query(`UPDATE ${table} d SET approved_at = clock_timestamp() WHERE ${active}`,
        [ref, scope, actorId]);
      return rowCount === 1;
    },
  };
}

export type DeleteConfirmation = ReturnType<typeof createPagesDeleteConfirmation>;
