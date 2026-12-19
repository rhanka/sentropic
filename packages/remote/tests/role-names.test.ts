import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { REMOTE_ROLE_NAMES, REMOTE_ROLES, remoteRoleName } from './fixtures/role-names.ts';

const deploy = (path: string) => readFileSync(new URL(`../deploy/${path}`, import.meta.url), 'utf8');
const auditSchema = deploy('sql/audit-schema.sql');
const stepUpSchema = deploy('sql/step-up-schema.sql');
const migrationJob = deploy('k8s/base/migration-job.yaml');
const request = deploy('requests/sentropic-remote.md');

test('role fixture names are unique identifiers', () => {
  assert.equal(new Set(REMOTE_ROLE_NAMES).size, REMOTE_ROLES.length);
  for (const name of REMOTE_ROLE_NAMES) assert.match(name, /^[a-z_][a-z0-9_]*$/);
  assert.equal(remoteRoleName('auditWriter'), 'remote_audit_writer');
  assert.throws(() => remoteRoleName('bogus'));
});

test('role fixture matches the reviewed deploy assets', () => {
  assert.match(auditSchema, /create role audit_owner nologin/);
  assert.match(auditSchema, /create role remote_audit_writer login/);
  assert.match(stepUpSchema, /create role remote_owner nologin/);
  assert.match(migrationJob, /remote_migration/);
  assert.match(migrationJob, /remote_app/);
  for (const name of REMOTE_ROLE_NAMES) assert.ok(request.includes(name), name);
});

test('owner roles never log in and writers are login roles', () => {
  const loginByName = new Map(REMOTE_ROLES.map((role) => [role.name, role.login]));
  assert.deepEqual([loginByName.get('remote_owner'), loginByName.get('audit_owner')], [false, false]);
  assert.deepEqual(
    [loginByName.get('remote_migration'), loginByName.get('remote_app'), loginByName.get('remote_audit_writer')],
    [true, true, true],
  );
});
