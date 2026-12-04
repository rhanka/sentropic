import type { WORKSPACE_STORE_VERSION, WorkspaceStoreScopeV1 } from './identity.js';

export interface WorkspaceStorePackageV1 {
  readonly name: string;
  /** Resolved package path relative to the dependency tree root. */
  readonly path: string;
  readonly version: string;
}

export type WorkspaceStoreFileV1 =
  | { readonly kind: 'file'; readonly path: string; readonly sha256: string; readonly mode: number }
  | { readonly kind: 'directory'; readonly path: string; readonly mode: number }
  | { readonly kind: 'symlink'; readonly path: string; readonly target: string };

export type WorkspaceStoreScriptV1 = WorkspaceStorePackageV1 & (
  | { readonly disposition: 'rebuilt'; readonly recipeId: string }
  | { readonly disposition: 'lane_provisioned'; readonly recipeId: string }
  | { readonly disposition: 'skipped' | 'inapplicable'; readonly reason: string }
);

export interface WorkspaceStoreReceiptV1 {
  readonly version: typeof WORKSPACE_STORE_VERSION;
  readonly scope: WorkspaceStoreScopeV1;
  readonly storeKey: string;
  /** Immutable tree generation, separate from the h2a lane generation. */
  readonly treeGeneration: string;
  readonly tarballs: readonly (WorkspaceStorePackageV1 & { readonly integrity: string })[];
  readonly files: readonly WorkspaceStoreFileV1[];
  readonly installScripts: readonly WorkspaceStoreScriptV1[];
  readonly workspaceClosure: readonly WorkspaceStorePackageV1[];
  readonly workspaceLinks?: Readonly<Record<string, string>>;
  readonly workspaceLocal?: readonly string[];
}
