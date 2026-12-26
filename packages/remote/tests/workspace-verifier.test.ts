import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createClusterMeshWorkspaceVerifier, createWorkspaceAuthority } from '../src/server/workspace-verifier.ts';
import { identityClient as client, identityTables as tables, type Tables } from './fixtures/identity-client.ts';

const input = { userId: 'owner-1', tenantId: 'sentropic', workspaceId: 'ws-1' };

const verify = (data: Tables, over: Partial<typeof input> = {}) =>
  createClusterMeshWorkspaceVerifier(client(data))({ ...input, ...over });

test('an approved member with any workspace role is verified under the server label', async () => {
  for (const role of ['viewer', 'commenter', 'editor', 'admin']) {
    const data = tables();
    data.cm_workspace_members[0].role = role;
    assert.deepEqual(await verify(data), { workspaceId: 'ws-1', name: 'Core API' }, role);
  }
});

test('the label is the first non-empty alias, else the repository, else the workspace id', async () => {
  for (const [aliases, repository, name] of [
    ['["", "  ", "Second"]', 'github.com/acme/core', 'Second'],
    ['[]', 'github.com/acme/core', 'github.com/acme/core'],
    ['[" "]', ' ', 'ws-1'],
    ['[]', null, 'ws-1'],
  ]) {
    const data = tables();
    Object.assign(data.cm_workspaces[0], { aliases, repo_identity: repository });
    assert.deepEqual(await verify(data), { workspaceId: 'ws-1', name });
  }
});

const refusals: [string, (data: Tables) => void][] = [
  ['an unknown workspace', (data) => { data.cm_workspaces = []; }],
  ['a workspace of another tenant', (data) => {
    data.cm_workspaces[0].tenant_id = 'other';
    data.cm_tenants.push({ ...data.cm_tenants[0], tenant_id: 'other', slug: 'other' });
    data.cm_tenant_memberships.push({ ...data.cm_tenant_memberships[0], tenant_id: 'other' });
  }],
  ['an unknown tenant', (data) => { data.cm_tenants = []; }],
  ...['suspended', 'offboarded', ''].map((status): [string, (data: Tables) => void] =>
    [`a tenant with status "${status}"`, (data) => { data.cm_tenants[0].status = status; }]),
  ['a user outside the tenant', (data) => { data.cm_tenant_memberships = []; }],
  ...['invited', 'requested', 'rejected', 'suspended'].map((status): [string, (data: Tables) => void] =>
    [`a tenant membership "${status}"`, (data) => { data.cm_tenant_memberships[0].status = status; }]),
  ['a tenant member outside the workspace', (data) => { data.cm_workspace_members = []; }],
  ['the workspace role of another user', (data) => { data.cm_workspace_members[0].user_id = 'owner-2'; }],
  ['an unknown workspace role', (data) => { data.cm_workspace_members[0].role = 'guest'; }],
  ['a malformed alias list', (data) => { data.cm_workspaces[0].aliases = '{"name":"x"}'; }],
];
for (const [label, change] of refusals) {
  test(label + ' is refused', async () => {
    const data = tables();
    change(data);
    assert.equal(await verify(data), null);
  });
}

test('an empty identifier is refused before any read', async () => {
  for (const key of ['userId', 'tenantId', 'workspaceId']) {
    const db = client(tables());
    assert.equal(await createClusterMeshWorkspaceVerifier(db)({ ...input, [key]: '' }), null);
    assert.deepEqual(db.reads, []);
  }
});

test('a membership removed between two calls is refused by the second one', async () => {
  const data = tables();
  const check = createClusterMeshWorkspaceVerifier(client(data));
  assert.ok(await check(input));
  data.cm_workspace_members = [];
  assert.equal(await check(input), null);
});

test('a database failure returns no answer, fails the probe and never logs its detail', async () => {
  const logs: string[] = [];
  let ended = 0;
  const authority = createWorkspaceAuthority({
    log: (message) => logs.push(message),
    pool: {
      query: async () => { throw new Error('connect postgres://remote_app:secret@db/remote'); },
      end: async () => { ended += 1; },
    },
  });
  assert.equal(await authority.verify(input), undefined);
  assert.equal(await authority.schemaCompatible(), false);
  assert.ok(logs.length > 0);
  assert.doesNotMatch(logs.join('\n'), /postgres:|secret/u);
  await authority.close();
  assert.equal(ended, 1);
});
