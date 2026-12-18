// Shared DL2 role names for database tests (annex B4-R4, B5-R2).
// Single source for the role literals the catalog, privilege and
// provisioning tests assert on. Names are pinned against the reviewed
// deploy assets by tests/role-names.test.ts; change them together.
export interface RemoteRoleName {
  readonly key: string;
  readonly name: string;
  readonly login: boolean;
  readonly purpose: string;
}
export const REMOTE_ROLES: readonly RemoteRoleName[] = Object.freeze([
  Object.freeze({ key: 'owner', name: 'remote_owner', login: false, purpose: 'owns remote schema objects' }),
  Object.freeze({ key: 'auditOwner', name: 'audit_owner', login: false, purpose: 'owns audit schema objects' }),
  Object.freeze({ key: 'migration', name: 'remote_migration', login: true, purpose: 'applies migrations as member of both owners' }),
  Object.freeze({ key: 'app', name: 'remote_app', login: true, purpose: 'serving runtime role' }),
  Object.freeze({ key: 'auditWriter', name: 'remote_audit_writer', login: true, purpose: 'append-only canonical audit writer' }),
]);
export const REMOTE_ROLE_NAMES: readonly string[] = Object.freeze(REMOTE_ROLES.map((role) => role.name));
export function remoteRoleName(key: string): string {
  const role = REMOTE_ROLES.find((candidate) => candidate.key === key);
  if (!role) throw new Error(`unknown remote role key: ${key}`);
  return role.name;
}
