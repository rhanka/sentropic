import { readFileSync } from 'node:fs';
import type { Pool } from 'pg';
import { buildInstallScript } from './runner.ts';

const filename = '0010_public_pages.sql';

/** Applied when Pages starts with public pages, and skipped once it is in the ledger. */
export async function applyPublicPagesMigration(pool: Pick<Pool, 'connect'>, assets?: string) {
  const sql = readFileSync(assets ? assets + '/' + filename : new URL(filename, import.meta.url), 'utf8');
  const client = await pool.connect();
  let failed = true;
  try {
    // A busy table must not make the requests that use it wait behind this change.
    await client.query(buildInstallScript('pages_app', [{ filename, sql }], `SET LOCAL lock_timeout = '5s';`));
    failed = false;
  } finally {
    // A failed script leaves its transaction open: drop the connection with it.
    client.release(failed);
  }
}
