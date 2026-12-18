// Synthetic baseline in a fresh disposable database. Run the real pending SQL
// and derive journal hashes from disk independently of the operator's pins.
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { migrated, unlocked, offlineSql } from './journals.mjs';

const script = [];
const add = sql => script.push(sql);
const read = file => readFileSync(file, 'utf8');
const hash = sql => createHash('sha256').update(sql).digest('hex');
const control = 'public.__drizzle_control_migrations';
const archive = 'control.artifact_image_rollback_receipts';
const check = (sql, label) => add(`DO $$ BEGIN IF (${sql}) IS DISTINCT FROM TRUE THEN
  RAISE EXCEPTION '${label}'; END IF; END $$;\n\\echo PASS ${label}`);

add(`CREATE SCHEMA control;
CREATE SCHEMA drizzle;
CREATE TABLE drizzle.__drizzle_migrations (id serial PRIMARY KEY, hash text NOT NULL, created_at bigint);
CREATE TABLE ${control} (LIKE drizzle.__drizzle_migrations INCLUDING ALL, asset_id text);
CREATE TABLE oauth_clients (client_id text PRIMARY KEY, allowed_user_ids text[], resource_indicators text[], allowed_scopes text[]);
INSERT INTO oauth_clients VALUES ('h2a-cli', '{fixture}', '{https://sentropic.sent-tech.ca/api/v1}', '{}');`);
check(unlocked.slice(0,-1), 'unlocked');
for (const [folder, table, count] of [['api/drizzle', 'drizzle.__drizzle_migrations', 3], ['api/drizzle/control', control, 2]]) {
  for (const {tag, when} of JSON.parse(read(`${folder}/meta/_journal.json`)).entries.slice(-count)) {
    const sql = read(`${folder}/${tag}.sql`);
    add(sql);
    add(`INSERT INTO ${table} (created_at, hash) VALUES (${when}, '${hash(sql)}');`);
  }
}
const files = readdirSync('packages/artifacts/migrations').filter(name => /^00(0[1-9]|1[0-3])_|^0014_db_blob_placement.sql$/.test(name))
  .sort().map(name => 'migrations/' + name);
files.splice(3, 0, 'sql/0001_activation.sql');
for (const [i, path] of files.entries()) {
  const sql = read('packages/artifacts/' + path);
  add(sql);
  add(`INSERT INTO ${control} (created_at, hash, asset_id) VALUES (${-1-i}, '${hash(sql)}', '@sentropic/artifacts/${path}');`);
}
check(migrated.slice(0,-1), 'all migration hashes and slots');
add(`CREATE TEMP TABLE original AS SELECT asset_id,hash,created_at FROM ${control};`);
add(offlineSql('rollback'));
check(`SELECT (SELECT count(*) FROM ${archive})=6 AND (SELECT count(*) FROM ${control} WHERE asset_id IS NOT NULL)=9`,
  'rollback archives six and leaves nine');
check(`SELECT NOT (${migrated.slice(0,-1)})`, 'migration gate blocks retired receipts');
add(offlineSql('resume'));
check(`SELECT NOT EXISTS ((TABLE original EXCEPT ALL SELECT asset_id,hash,created_at FROM ${control})
 UNION ALL (SELECT asset_id,hash,created_at FROM ${control} EXCEPT ALL TABLE original))`, 'resume restores original journal');
add(offlineSql('resume')); // The caller requires the specific duplicate refusal.
console.log(script.join('\n'));
