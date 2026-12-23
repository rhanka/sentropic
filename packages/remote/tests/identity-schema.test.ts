import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { identityA22PostgresDdl } from '@sentropic/cluster-mesh';

const sql = readFileSync(new URL('../deploy/sql/identity-tenancy.sql', import.meta.url), 'utf8');
const tables = ['cm_tenants', 'cm_tenant_memberships', 'cm_workspaces', 'cm_workspace_members'];

test('rollout carries the frozen Cluster Mesh tenancy and workspace tables', () => {
  const compact = (s: string) => s.trim().replace(/\s+/gu, ' ');
  const body = sql.split('-- Begin mesh tables')[1].split('-- End mesh tables')[0];
  // The mesh DDL is one transaction: skip its header, stop before the OAuth
  // tables, which Remote does not read.
  const mesh = identityA22PostgresDdl('cm_identity');
  const first = mesh.indexOf('CREATE TABLE');
  const oauth = mesh.indexOf('CREATE TABLE IF NOT EXISTS "cm_identity".cm_oauth_consents');
  assert.ok(first > 0 && oauth > first);
  assert.equal(compact(body), compact(mesh.slice(first, oauth)));
  assert.deepEqual([...body.matchAll(/CREATE TABLE IF NOT EXISTS "cm_identity"\.(\w+)/gu)].map(([, name]) => name), tables);
});

test('the application role only reads the identity tables', () => {
  const grants = [...sql.matchAll(/^grant ([\s\S]+?) to (\w+);$/gmu)].map(([, what, role]) => [what.replace(/\s+/gu, ' '), role]);
  assert.deepEqual(grants, [
    ['usage on schema cm_identity', 'remote_app'],
    ['select on ' + tables.join(', '), 'remote_app'],
  ]);
});
