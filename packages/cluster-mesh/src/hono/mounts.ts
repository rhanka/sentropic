import type { ClusterMeshNamespace } from '@sentropic/contracts';

/** Public mount overrides handed to the plugin and to the upgrade bridge. */
export type ClusterMeshMountMap = Partial<Record<ClusterMeshNamespace, string>>;

/**
 * Resolve one namespace's public path prefix. The HTTP plugin and the upgrade
 * bridge both call this function, so a namespace that answers `/apps/auth`
 * also answers upgrades under `/apps`: a host that overrides the mount moves
 * both seams together, and a host that overrides nothing keeps the namespace
 * prefix on both.
 *
 * Returns `''` for the root mount, otherwise a leading-slash prefix with no
 * trailing slash.
 */
export function resolveNamespaceMount(
  mounts: ClusterMeshMountMap | undefined,
  namespace: ClusterMeshNamespace,
): string {
  const mount = mounts?.[namespace] ?? namespace;
  if (mount === '/') return '';
  return mount.endsWith('/') ? mount.slice(0, -1) : mount;
}
