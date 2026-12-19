import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const control = 'public.__drizzle_control_migrations';
const archive = 'control.artifact_image_rollback_receipts';
const prefix = '@sentropic/artifacts/migrations/';
const assets = [
  ['0009_upload_pages.sql', '692d13ae0cabff0c0bd0977c1c083db561b120e89d5539b41bd58d981f315532'],
  ['0010_git_bindings.sql', '896947eec4898a0918bab2f5d236718095296952ea37c1012fa448c779041de1'],
  ['0011_live_drafts.sql', 'cc5399440c5531224fdd99337703cf3caebdd39d0f79df527efe3b6d6edf3fa4'],
  ['0012_git_attach_intents.sql', '8cfb72c5337dcf6305909af52d789940d1944bcf5fca4e4e2d845d745c8d19f8'],
  ['0013_live_invitations.sql', 'fb839f4579df640032a16cadc7cf66a987542701ba853a78e5889d0a2a31f65b'],
  ['0014_db_blob_placement.sql', 'ef3ae125f9831ea5bae793868d7564bffb7d737610929ce370fe4b0bc3c14906'],
];
// The activation asset takes slot -4 in host-storage.ts.
const expected = assets.map(([name, hash], i) => `('${prefix}${name}', '${hash}', ${-10-i}::bigint)`).join(',\n');
const active = `asset_id ~ '^@sentropic/artifacts/migrations/00(09|1[0-4])_' OR created_at BETWEEN -15 AND -10`;

function qualified(table) {
  const rows = `SELECT asset_id, hash, created_at FROM ${table}${table === control ? ' WHERE ' + active : ''}`;
  return `(SELECT count(*) FROM (${rows}) r) = 6 AND NOT EXISTS (VALUES ${expected} EXCEPT ALL ${rows})`;
}

// Bind both the timestamp and hash. Reject duplicate slots even if one copy matches.
export const migrated = `
WITH expected_public(ts, digest) AS (VALUES
 (1794000000000, '808af4c07c386a5200d5b0bed626250058852e5bbb632500df4d903ea275297f'),
 (1796094395408, '81e5e2e8457fba3cdebb7d4348f6e3b516ec29ff30415e60894eed7e461e07c9'),
 (1797269600000, 'c5477e1bcec7ed978bc8d473c52a943dfd464948faba43aba72441480385c82c')),
expected_control(ts, digest) AS (VALUES
 (1793923200000, '2a666194301f413529958f21092fc052259274460ba4a9f4f15d74542247cb58'),
 (1794009600000, 'dac856b01442be8db032322e176992ab2cc24fd4e675b1e5e46d282b38adcd90'))
SELECT NOT EXISTS (
 SELECT FROM expected_public e LEFT JOIN drizzle.__drizzle_migrations m ON m.created_at=e.ts
 GROUP BY e.ts,e.digest HAVING count(*) <> 1 OR min(m.hash) IS DISTINCT FROM e.digest
) AND NOT EXISTS (
 SELECT FROM expected_control e LEFT JOIN ${control} m ON m.created_at=e.ts
 GROUP BY e.ts,e.digest HAVING count(*) <> 1 OR min(m.hash) IS DISTINCT FROM e.digest OR count(m.asset_id) <> 0
) AND ${qualified(control)};`;

export const unlocked = `SELECT NOT EXISTS (SELECT FROM pg_locks
 WHERE database = (SELECT oid FROM pg_database WHERE datname = current_database())
 AND relation = 'public.oauth_clients'::regclass AND pid IS DISTINCT FROM pg_backend_pid());`;

// api/ is hashed into API_VERSION. Insert checkout-only checks inside the original
// transaction after its advisory lock. Fail closed if the recipe changes shape.
export function offlineSql(action) {
  assert(['rollback', 'resume'].includes(action));
  const sql = readFileSync(`api/src/services/artifacts/image-${action}.sql`, 'utf8');
  const lock = "SELECT pg_advisory_xact_lock(hashtext('sentropic:artifact-package-migrations'));";
  const parts = sql.split(lock);
  assert.equal(parts.length, 2);
  assert(parts[0].includes('BEGIN;') && parts[1].trimEnd().endsWith('COMMIT;'));
  const check = action === 'resume'
    ? readFileSync(new URL('./image-resume.sql', import.meta.url), 'utf8').replace('/* qualified archive */', () => qualified(archive))
    : `DO $$ BEGIN IF NOT (${qualified(control)}) THEN RAISE EXCEPTION 'Unexpected active receipts'; END IF; END $$;`;
  return `${parts[0]}${lock}
LOCK TABLE ${control} IN SHARE ROW EXCLUSIVE MODE;
${check}
${parts[1]}`;
}
