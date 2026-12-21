import { createHash } from 'node:crypto';

export interface LedgerEntry { filename: string; sql: string; }

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function checkEntry(entry: LedgerEntry): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*\.sql$/.test(entry.filename)) throw new Error(`bad migration filename: ${entry.filename}`);
  if (!entry.sql.trim()) throw new Error(`empty migration: ${entry.filename}`);
  if (entry.sql.includes('$migration$') || entry.sql.includes('$ledger$')) throw new Error(`reserved delimiter in ${entry.filename}`);
}

export function buildInstallScript(pkg: string, entries: LedgerEntry[], bootstrap = ''): string {
  if (!/^[a-z][a-z0-9_]*$/.test(pkg)) throw new Error(`bad package: ${pkg}`);
  return [`BEGIN;`, `SELECT pg_advisory_xact_lock(hashtext('pages_app/${pkg}'));`, ...(bootstrap ? [bootstrap] : []),
    ...buildInstallStatements(pkg, entries), `COMMIT;`].join('\n');
}

export function buildInstallStatements(pkg: string, entries: LedgerEntry[]): string[] {
  if (!/^[a-z][a-z0-9_]*$/.test(pkg)) throw new Error(`bad package: ${pkg}`);
  const sorted = [...entries].sort((a, b) => (a.filename < b.filename ? -1 : 1));
  if (new Set(sorted.map((e) => e.filename)).size !== sorted.length) throw new Error(`duplicate migration in ${pkg}`);
  return sorted.map((entry) => {
    checkEntry(entry);
    const sha = sha256Hex(entry.sql);
    return `DO $ledger$DECLARE _sha text;BEGIN SELECT m.sha256 INTO _sha FROM pages_app.schema_migrations m WHERE m.package='${pkg}' AND m.filename='${entry.filename}';IF _sha IS NULL THEN EXECUTE $migration$${entry.sql}$migration$;INSERT INTO pages_app.schema_migrations(package,filename,sha256) VALUES('${pkg}','${entry.filename}','${sha}');ELSIF _sha<>'${sha}' THEN RAISE EXCEPTION 'migration drift: ${pkg}/${entry.filename}';END IF;END$ledger$;`;
  });
}
