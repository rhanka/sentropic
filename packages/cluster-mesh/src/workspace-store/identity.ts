import { createHash } from 'node:crypto';

export const WORKSPACE_STORE_VERSION = 1 as const;

export interface WorkspaceStoreScopeV1 {
  readonly tenant: string;
  readonly repo: string;
}

export interface WorkspaceStoreRecipeV1 {
  /** SHA-256 of sanitized workspace manifest bytes and their relative layout. */
  readonly manifestLayoutHash: string;
  readonly localInputsHash: string;
  readonly patchesHash: string;
  readonly workspaces: 'all' | readonly string[];
  readonly includeWorkspaceRoot: boolean;
  readonly nodeVersion: string;
  readonly nodeModuleAbi: string;
  readonly npmVersion: string;
  readonly os: string;
  readonly cpu: string;
  readonly libc: string;
  readonly builderImageDigest: string;
  readonly rebuildPolicyHash: string;
  /** SHA-256 of sanitized registry mapping, peer flags, NODE_ENV and include/omit settings. */
  readonly resolverSettingsHash: string;
}

export function workspaceStoreLockHashV1(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

const sha256 = /^[a-f0-9]{64}$/u;
const nonEmpty = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;

export function workspaceStoreKeyV1(lockHash: string, recipe: WorkspaceStoreRecipeV1, scope: WorkspaceStoreScopeV1): string {
  const hashes = [lockHash, recipe.manifestLayoutHash, recipe.localInputsHash, recipe.patchesHash,
    recipe.rebuildPolicyHash, recipe.resolverSettingsHash];
  if (!hashes.every((hash) => typeof hash === 'string' && sha256.test(hash))
    || typeof recipe.builderImageDigest !== 'string' || !/^sha256:[a-f0-9]{64}$/u.test(recipe.builderImageDigest)) {
    throw new TypeError('Workspace store identity requires SHA-256 evidence');
  }
  const coordinates = [scope.tenant, scope.repo, recipe.nodeVersion, recipe.nodeModuleAbi, recipe.npmVersion,
    recipe.os, recipe.cpu, recipe.libc];
  const { workspaces, includeWorkspaceRoot } = recipe;
  if (!coordinates.every(nonEmpty) || typeof includeWorkspaceRoot !== 'boolean'
    || (workspaces !== 'all' && (!Array.isArray(workspaces) || ![...workspaces].every(nonEmpty)))) {
    throw new TypeError('Workspace store identity requires complete scope, toolchain and workspace selection');
  }
  const input = JSON.stringify(['workspace-store', WORKSPACE_STORE_VERSION, coordinates, hashes,
    recipe.builderImageDigest, workspaces === 'all' ? workspaces : [...workspaces], includeWorkspaceRoot]);
  return createHash('sha256').update(input).digest('hex');
}
