import { readFileSync } from 'node:fs';
import type { Pool } from 'pg';
import { buildInstallScript } from './runner.ts';

const packageFiles = [
  '0001_artifacts.sql', '0002_lifecycle.sql', '0003_coordinator.sql', '0004_terminal_controls.sql',
  '0005_metadata.sql', '0006_sharing.sql', '0007_uploads.sql', '0008_reader_consent.sql',
  '0009_upload_pages.sql', '0014_db_blob_placement.sql',
];

export async function applyPagesArtifactsMigrations(pool: Pool, assets?: string) {
  const ledger = readFileSync(assets ? assets + '/0001_ledger.sql' : new URL('0001_ledger.sql', import.meta.url), 'utf8');
  const filename = '0004_artifacts_policy.sql';
  const hostSql = readFileSync(assets ? assets + '/' + filename : new URL(filename, import.meta.url), 'utf8');
  const entries = packageFiles.map((name) => ({
    filename: name,
    sql: readFileSync(assets ? assets + '/artifacts/' + name : new URL(import.meta.resolve(`@sentropic/artifacts/migrations/${name}`)), 'utf8'),
  }));
  const client = await pool.connect();
  try {
    await client.query(buildInstallScript('pages_app', [{ filename, sql: hostSql }], ledger));
    await client.query(buildInstallScript('artifacts', entries));
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
