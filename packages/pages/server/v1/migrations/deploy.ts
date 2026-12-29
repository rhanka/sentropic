// Applied by a step of the release, before the server starts. The server applies none of this: its role creates nothing.
import { readFileSync } from 'node:fs';
import { buildInstallStatements } from './runner.ts';

/** Additive only: the former server keeps working on the same database. The files up to 0009 are older than this step. */
export const deployEntries = ['0010_public_pages.sql', '0011_public_checks.sql'].map((filename) =>
  ({ filename, sql: readFileSync(new URL(filename, import.meta.url), 'utf8') }));

/** For the role that owns the tables, in one transaction. A second run changes nothing. */
export const installSql = `BEGIN;
SET LOCAL lock_timeout = '5s';
DO $owner$BEGIN
  IF current_user <> 'pages_migration' THEN RAISE EXCEPTION 'expected the role pages_migration, not %', current_user; END IF;
  PERFORM pg_advisory_xact_lock(hashtext('pages_app/pages_app'));
END$owner$;
${buildInstallStatements('pages_app', deployEntries).join('\n')}
GRANT SELECT, INSERT, UPDATE, DELETE ON pages_app.public_pages TO pages_runtime;
GRANT SELECT, INSERT, UPDATE ON pages_app.public_checks TO pages_runtime;
COMMIT;
`;

/** For the role of the server: the changes that it makes for public pages. None is kept. */
export const checkSql = `BEGIN;
SET LOCAL lock_timeout = '5s';
INSERT INTO pages_app.public_pages (artifact_id, visibility, actor_id)
  SELECT a.id, 'neutral', 'deploy-check' FROM artifacts.artifacts a
  WHERE NOT EXISTS (SELECT 1 FROM pages_app.public_pages v WHERE v.artifact_id = a.id) LIMIT 1;
UPDATE pages_app.public_pages SET visibility = 'public', release_id = gen_random_uuid() WHERE actor_id = 'deploy-check';
DELETE FROM pages_app.public_pages WHERE actor_id = 'deploy-check';
INSERT INTO pages_app.public_checks (release_id, artifact_id, tries, decided_by)
  SELECT gen_random_uuid(), id, 1, 'deploy-check' FROM artifacts.artifacts LIMIT 1;
UPDATE pages_app.public_checks SET verdict = 'ok', reasons = '[]', rules = 1 WHERE decided_by = 'deploy-check';
INSERT INTO pages_app.access_audit (artifact_id, actor_id, action)
  SELECT gen_random_uuid(), 'deploy-check', action
  FROM unnest(ARRAY['public', 'neutral', 'private', 'block', 'unblock', 'accept', 'refuse', 'suspend', 'lift']) AS action;
ROLLBACK;
`;
