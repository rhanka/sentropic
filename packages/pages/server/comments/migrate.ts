// CP1b: host migration for the comments store, over canonical core + comment assets.
import { readFileSync } from 'node:fs';
import { applyPgMigrations, loadPgAssets } from '@sentropic/cluster-mesh/storage/postgres';
import type { InjectedPgDriver, PgHostHistory, PgLayout, PgMigrationReceipt, PgSession } from '@sentropic/cluster-mesh/storage/postgres';
import { appendReceipt, readReceipts, type HostSession } from '../v1/migrations/host-history.ts';
import { buildInstallStatements, type LedgerEntry, sha256Hex } from '../v1/migrations/runner.ts';

// CP0 D6: two schemas, no "v0" name so v1 reuses the same database.
export const COMMENTS_LAYOUT: PgLayout = Object.freeze({
  dataSchema: 'cluster_mesh',
  projectionSchemas: Object.freeze({ comments: 'cluster_mesh' }),
  outboxSchema: 'cluster_mesh_outbox',
});

export const COMMENTS_HOST_FILE = '0003_comments_layout.sql';

function sqlFile(name: string, assets?: string) {
  return readFileSync(assets ? assets + '/' + name : new URL('../v1/migrations/' + name, import.meta.url), 'utf8');
}

export function commentsHostIdentity(assets?: string): { id: string; checksum: string } {
  const sql = sqlFile(COMMENTS_HOST_FILE, assets);
  return { id: `pages_app/${COMMENTS_HOST_FILE}`, checksum: sha256Hex(sql) };
}

const asHost = (session: PgSession): HostSession => session as unknown as HostSession;

// The receipts table keys per-chain order, so (asset_order, id) interleaves the
// core and comment chains while comments/001 requires core/006. Present the
// chronological application order the module checks (guide: read in order).
const inApplicationOrder = <T extends { id: string; requires: readonly string[] }>(rows: readonly T[]): T[] => {
  const seen = new Set<string>();
  let rest = [...rows];
  const ordered: T[] = [];
  while (rest.length) {
    const ready = rest.filter((row) => row.requires.every((id) => seen.has(id))).sort((a, b) => (a.id < b.id ? -1 : 1));
    if (!ready.length) throw new Error('Pages comments receipts have an unorderable dependency');
    for (const row of ready) { seen.add(row.id); ordered.push(row); }
    const done = new Set(ready.map((row) => row.id));
    rest = rest.filter((row) => !done.has(row.id));
  }
  return ordered;
};

// CP1c: the same receipts history the open verifies the installation against.
export const commentsHostHistory = (): PgHostHistory => ({
  read: async (session) => inApplicationOrder((await readReceipts(asHost(session))).map((row) => ({ ...row, schemaRole: row.schemaRole ?? undefined }))) as unknown as readonly PgMigrationReceipt[],
  complete: (session, receipt) => appendReceipt(asHost(session), receipt),
});

// The v1 deploy migration path journals pages_app 0004..0007 plus the
// artifacts and artifact_host packages, but never the comments host
// migrations 0002_receipts and 0003_comments_layout. On such a database there
// is no migration_receipts table and no cluster_mesh schemas, so the asset
// migration below fails with 42P01. Heal that here, in the same serializable
// transaction and under the same advisory lock: idempotent journal blocks
// (skip on matching sha, drift on mismatch), then the asset migrations.
const HOST_JOURNAL_FILES = ['0002_receipts.sql', '0003_comments_layout.sql'] as const;

const hostJournalEntries = (assets?: string): LedgerEntry[] => HOST_JOURNAL_FILES.map((filename) => ({
  filename,
  sql: sqlFile(filename, assets),
}));

async function ensureCommentsHostMigrations(session: PgSession, ledgerSql: string, journal: LedgerEntry[]): Promise<void> {
  // PostgreSQL refuses CREATE IF NOT EXISTS to a role without CREATE even when nothing is missing: ask first.
  const { rows: [found] } = await session.execute({ text: `SELECT to_regclass('pages_app.schema_migrations') AS ledger`, values: [] });
  if (found.ledger === null) await session.execute({ text: ledgerSql, values: [] });
  for (const statement of buildInstallStatements('pages_app', journal)) {
    await session.execute({ text: statement, values: [] });
  }
}

async function applyCommentsMigrationsOnce(driver: InjectedPgDriver, deadlineMs: number, directory?: string): Promise<void> {
  const assets = await loadPgAssets({ comments: true });
  const history: PgHostHistory = {
    read: async (session) => {
      const rows = await readReceipts(asHost(session));
      return inApplicationOrder(rows.map((row) => ({ ...row, schemaRole: row.schemaRole ?? undefined }))) as unknown as readonly PgMigrationReceipt[];
    },
    complete: (session, receipt) => appendReceipt(asHost(session), receipt),
  };
  const host = commentsHostIdentity(directory);
  // Read the migration files before entering the transaction, so the
  // advisory-locked section holds no filesystem latency.
  const ledgerSql = sqlFile('0001_ledger.sql', directory);
  const journal = hostJournalEntries(directory);
  await driver.transaction({ isolation: 'serializable', readOnly: false, deadlineMs }, async (session) => {
    await session.execute({ text: `SELECT pg_advisory_xact_lock(hashtext('pages_app/pages_app'))`, values: [] });
    await ensureCommentsHostMigrations(session, ledgerSql, journal);
    await applyPgMigrations(session, COMMENTS_LAYOUT, assets, history, host);
  });
}

// Two pods first-opening an unhealed database at once race on the advisory
// lock: under serializable isolation the loser's snapshot is taken before the
// winner commits, so its ledger write aborts (unique violation, serialization
// failure, duplicate object) or its lock wait is cancelled on deadline. Each
// retry runs the whole apply in a fresh transaction whose snapshot is taken
// after the winner committed, so it sees the healed rows and skips.
const HEAL_ATTEMPTS = 3;
const HEAL_RETRY_CODES = new Set(['23505', '40001', '42710', '57014']);

export async function applyCommentsMigrations(driver: InjectedPgDriver, deadlineMs = 30000, directory?: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await applyCommentsMigrationsOnce(driver, deadlineMs, directory);
    } catch (error) {
      const code = (error as { code?: string } | null)?.code;
      const retryable = (code !== undefined && HEAL_RETRY_CODES.has(code)) ||
        (error instanceof Error && error.message === 'Pages comments transaction deadline expired');
      if (!retryable || attempt >= HEAL_ATTEMPTS) throw error;
    }
  }
}
