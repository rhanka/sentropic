// An in-memory cm_identity behind the client the Cluster Mesh stores query.
import assert from 'node:assert/strict';

type Row = Record<string, unknown>;
export type Tables = Record<'cm_tenants' | 'cm_tenant_memberships' | 'cm_workspaces' | 'cm_workspace_members', Row[]>;

const at = '2026-12-21T00:00:00.000Z';

export function identityTables(): Tables {
  return {
    cm_tenants: [{ tenant_id: 'sentropic', slug: 'sentropic', status: 'active', created_at: at }],
    cm_tenant_memberships: [{ user_id: 'owner-1', tenant_id: 'sentropic', status: 'approved', tenant_role: 'member',
      decided_by: null, decided_at: null, updated_at: at }],
    cm_workspaces: [{ workspace_id: 'ws-1', tenant_id: 'sentropic', repo_identity: 'github.com/acme/core',
      aliases: '["Core API"]', enrolled_at: at }],
    cm_workspace_members: [{ workspace_id: 'ws-1', user_id: 'owner-1', role: 'editor' }],
  };
}

/** Answers the reads the Cluster Mesh stores issue, and refuses anything else. */
export function identityClient(data: Tables) {
  const reads: string[] = [];
  return {
    reads,
    async query(text: string, values: readonly unknown[] = []) {
      const parsed = /^SELECT \* FROM "cm_identity"\."(\w+)" WHERE (.+)$/u.exec(text);
      assert.ok(parsed, 'expected a read of cm_identity: ' + text);
      const [, table, where] = parsed;
      reads.push(table);
      const terms = where.split(' AND ').map((term) => /^(\w+) = (?:\$(\d+)|'(\w+)')$/u.exec(term)!);
      const rows = data[table as keyof Tables].filter((row) => terms.every(([, column, index, literal]) =>
        row[column] === (index ? values[Number(index) - 1] : literal)));
      return { rows, rowCount: rows.length };
    },
  };
}
