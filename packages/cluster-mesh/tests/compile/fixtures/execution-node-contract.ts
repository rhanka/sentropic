/**
 * Local snapshot fixture mirroring the frozen S1-T0 declarations from
 * apps/sandbox-node/src/contract.ts asserted by tests/compile/contract.spec.ts.
 * Keeps @sentropic/cluster-mesh tests free of reverse imports into apps/ until
 * PR 3 packages the contract module.
 */

export const EXECUTION_NODE_CONTRACT_VERSION = 'execution-node.v1' as const;

export const EXECUTION_NODE_V1_AMD_ISO = {
  amendment: 'AMD-ISO',
  profile: 'isolate.local-isolated-vm.compile-only.v1',
  apiVersion: 1,
  recipeVersion: 1,
  contractModule: '@sentropic/cluster-mesh/compile/contract',
  trustLane: 'isolate-untrusted',
  execution: 'compile-only',
  network: 'none',
  executesUserCode: false,
  hostTrustedFirstParty: false,
} as const;

export interface ExecutionNodeInfoContractSnapshot {
  readonly classes: readonly ['sandbox'];
}

export interface DsRecipeKeyV1ContractSnapshot {
  schemaVersion: 'ds-recipe-key.v1';
  importMapManifestDigest: `sha256:${string}` | 'none';
}
