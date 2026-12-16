import type { VerifiedInvocationContextPort } from './verified-invocation-context.js';

/** Frozen N-1 (0.3.0) closed namespace tuple preserved for compatibility checks. */
export const CLUSTER_MESH_NAMESPACES_V0_3_0 = Object.freeze([
  '/mcp',
  '/gw',
  '/focus',
  '/llm-mesh',
  '/track',
  '/memory',
  '/session',
  '/oauth',
  '/auth',
  '/workflows',
  '/agents',
  '/cli',
  '/chat',
  '/streams',
  '/comments',
  '/locks',
  '/business',
  '/analytics',
  '/workspaces',
  '/config',
  '/documents',
  '/transfers',
  '/connectors',
  '/clients',
  '/admin',
  '/health',
  '/apps',
  '/catalog',
  '/resources',
] as const);

export const CODE_GIT_NAMESPACE = '/code-git' as const;
export const MEMORY_NAMESPACE = '/memory' as const;

export const CLUSTER_MESH_NAMESPACES = Object.freeze([
  ...CLUSTER_MESH_NAMESPACES_V0_3_0,
  CODE_GIT_NAMESPACE,
] as const);

export type ClusterMeshNamespace = (typeof CLUSTER_MESH_NAMESPACES)[number];
export type LegacyClusterMeshNamespaceV030 = (typeof CLUSTER_MESH_NAMESPACES_V0_3_0)[number];

export const CLUSTER_MESH_NAMESPACE_CONTRACT_VERSION = 'cluster-mesh.namespace/0.3.1' as const;
export const CLUSTER_MESH_NAMESPACE_LEGACY_CONTRACT_VERSION = 'cluster-mesh.namespace/0.3.0' as const;
export const CODE_GIT_CONTRACT_VERSION = 'code-git.contract/1' as const;

export const CODE_GIT_CAPABILITIES = Object.freeze([
  'code-git.registry',
  'code-git.history',
  'code-git.pr',
  'code-git.code',
  'code-git.coverage',
] as const);

export type CodeGitCapability = (typeof CODE_GIT_CAPABILITIES)[number];

const NAMESPACE_SET: ReadonlySet<string> = new Set(CLUSTER_MESH_NAMESPACES);
const CODE_GIT_CAPABILITY_SET: ReadonlySet<string> = new Set(CODE_GIT_CAPABILITIES);

export function isClusterMeshNamespace(value: unknown): value is ClusterMeshNamespace {
  return typeof value === 'string' && NAMESPACE_SET.has(value);
}

export function isCodeGitCapability(value: unknown): value is CodeGitCapability {
  return typeof value === 'string' && CODE_GIT_CAPABILITY_SET.has(value);
}

export type NamespaceNegotiationRejectionReason =
  | 'unknown_namespace'
  | 'unsupported_namespace'
  | 'unsupported_capability'
  | 'incompatible_contract_version'
  | 'memory_namespace_isolation';

export interface NamespaceCapabilityNegotiationRequest {
  readonly namespace: string;
  readonly clientVersion?: string;
  readonly supportedNamespaces?: readonly string[];
  readonly requiredCapabilities?: readonly string[];
  readonly advertisedCapabilities?: readonly string[];
}

export type NamespaceCapabilityNegotiationResult =
  | {
      readonly ok: true;
      readonly status: 'compatible';
      readonly namespace: ClusterMeshNamespace;
      readonly contractVersion: string;
      readonly negotiatedCapabilities: readonly string[];
    }
  | {
      readonly ok: false;
      readonly status: 'incompatible';
      readonly reason: NamespaceNegotiationRejectionReason;
      readonly namespace: string;
      readonly contractVersion: string;
      readonly unsupportedCapabilities: readonly string[];
      readonly message: string;
    };

const rejectNegotiation = (
  reason: NamespaceNegotiationRejectionReason,
  namespace: string,
  contractVersion: string,
  unsupportedCapabilities: readonly string[],
  message: string,
): NamespaceCapabilityNegotiationResult =>
  Object.freeze({
    ok: false,
    status: 'incompatible',
    reason,
    namespace,
    contractVersion,
    unsupportedCapabilities: Object.freeze([...unsupportedCapabilities]),
    message,
  });

const hasCapabilityPrefix = (capabilities: readonly string[], prefix: string): boolean =>
  capabilities.some((cap) => cap.startsWith(prefix));

/**
 * Negotiates closed namespace membership and N/N-1 capability compatibility.
 * Rejects unknown namespaces, `/memory` reuse, mismatched contract versions,
 * and unsupported capabilities explicitly rather than accepting silently.
 */
export function negotiateNamespaceCapabilities(
  request: NamespaceCapabilityNegotiationRequest,
): NamespaceCapabilityNegotiationResult {
  const required = request.requiredCapabilities ?? [];
  const defaultContractVersion =
    request.namespace === CODE_GIT_NAMESPACE
      ? CODE_GIT_CONTRACT_VERSION
      : CLUSTER_MESH_NAMESPACE_CONTRACT_VERSION;

  if (!isClusterMeshNamespace(request.namespace)) {
    return rejectNegotiation(
      'unknown_namespace',
      request.namespace,
      defaultContractVersion,
      required,
      `Namespace "${request.namespace}" is not in the closed cluster-mesh namespace contract.`,
    );
  }

  const advertised =
    request.advertisedCapabilities ??
    (request.namespace === CODE_GIT_NAMESPACE ? CODE_GIT_CAPABILITIES : []);

  if (
    (request.namespace === MEMORY_NAMESPACE &&
      (hasCapabilityPrefix(required, 'code-git.') || hasCapabilityPrefix(advertised, 'code-git.'))) ||
    (request.namespace === CODE_GIT_NAMESPACE &&
      (hasCapabilityPrefix(required, 'memory.') || hasCapabilityPrefix(advertised, 'memory.')))
  ) {
    return rejectNegotiation(
      'memory_namespace_isolation',
      request.namespace,
      defaultContractVersion,
      required,
      `Namespace "${request.namespace}" cannot cross the /memory and /code-git boundary.`,
    );
  }

  if (
    request.supportedNamespaces !== undefined &&
    !request.supportedNamespaces.includes(request.namespace)
  ) {
    return rejectNegotiation(
      'unsupported_namespace',
      request.namespace,
      request.clientVersion ?? defaultContractVersion,
      required,
      `Client namespace set does not support "${request.namespace}".`,
    );
  }

  if (
    request.namespace === CODE_GIT_NAMESPACE &&
    request.clientVersion !== undefined &&
    request.clientVersion !== CODE_GIT_CONTRACT_VERSION
  ) {
    return rejectNegotiation(
      'incompatible_contract_version',
      request.namespace,
      CODE_GIT_CONTRACT_VERSION,
      required,
      `Client contract version "${request.clientVersion}" is incompatible with "${CODE_GIT_CONTRACT_VERSION}".`,
    );
  }

  const advertisedSet = new Set(advertised);
  const unsupported = required.filter((cap) => !advertisedSet.has(cap));
  if (unsupported.length > 0) {
    return rejectNegotiation(
      'unsupported_capability',
      request.namespace,
      defaultContractVersion,
      unsupported,
      `Unsupported capabilities for "${request.namespace}": ${unsupported.join(', ')}.`,
    );
  }

  const resolvedVersion =
    request.namespace === CODE_GIT_NAMESPACE
      ? CODE_GIT_CONTRACT_VERSION
      : (request.clientVersion ?? CLUSTER_MESH_NAMESPACE_CONTRACT_VERSION);

  return Object.freeze({
    ok: true,
    status: 'compatible',
    namespace: request.namespace,
    contractVersion: resolvedVersion,
    negotiatedCapabilities: Object.freeze([...required]),
  });
}

export interface CodeGitNegotiationFixture {
  readonly id: string;
  readonly description: string;
  readonly request: NamespaceCapabilityNegotiationRequest;
  readonly expected: Partial<NamespaceCapabilityNegotiationResult> & {
    readonly ok: boolean;
    readonly status: 'compatible' | 'incompatible';
  };
}

/** Public frozen N/N-1 negotiation fixtures for R-C contract evidence. */
export const CODE_GIT_N_N1_NEGOTIATION_FIXTURES: readonly CodeGitNegotiationFixture[] = Object.freeze([
  Object.freeze({
    id: 'n-client-code-git-compatible',
    description: 'N client negotiates /code-git with full capability set',
    request: Object.freeze({
      namespace: CODE_GIT_NAMESPACE,
      clientVersion: CODE_GIT_CONTRACT_VERSION,
      supportedNamespaces: CLUSTER_MESH_NAMESPACES,
      requiredCapabilities: CODE_GIT_CAPABILITIES,
      advertisedCapabilities: CODE_GIT_CAPABILITIES,
    }),
    expected: Object.freeze({
      ok: true,
      status: 'compatible',
      namespace: CODE_GIT_NAMESPACE,
      contractVersion: CODE_GIT_CONTRACT_VERSION,
      negotiatedCapabilities: CODE_GIT_CAPABILITIES,
    }),
  }),
  Object.freeze({
    id: 'n-minus-1-client-rejects-code-git-namespace',
    description: 'N-1 client knowing only 0.3.0 namespaces explicitly rejects /code-git',
    request: Object.freeze({
      namespace: CODE_GIT_NAMESPACE,
      supportedNamespaces: CLUSTER_MESH_NAMESPACES_V0_3_0,
      requiredCapabilities: Object.freeze(['code-git.registry']),
    }),
    expected: Object.freeze({
      ok: false,
      status: 'incompatible',
      reason: 'unsupported_namespace',
      namespace: CODE_GIT_NAMESPACE,
    }),
  }),
  Object.freeze({
    id: 'n-minus-1-client-rejects-incompatible-version',
    description: 'N-1 client advertising 0.3.0 contract version is explicitly rejected on /code-git',
    request: Object.freeze({
      namespace: CODE_GIT_NAMESPACE,
      clientVersion: CLUSTER_MESH_NAMESPACE_LEGACY_CONTRACT_VERSION,
      requiredCapabilities: Object.freeze(['code-git.history']),
    }),
    expected: Object.freeze({
      ok: false,
      status: 'incompatible',
      reason: 'incompatible_contract_version',
      namespace: CODE_GIT_NAMESPACE,
    }),
  }),
  Object.freeze({
    id: 'n-minus-1-peer-rejects-unsupported-capabilities',
    description: 'Peer advertising only a subset explicitly rejects missing /code-git capabilities',
    request: Object.freeze({
      namespace: CODE_GIT_NAMESPACE,
      clientVersion: CODE_GIT_CONTRACT_VERSION,
      requiredCapabilities: Object.freeze(['code-git.registry', 'code-git.history', 'code-git.code']),
      advertisedCapabilities: Object.freeze(['code-git.registry']),
    }),
    expected: Object.freeze({
      ok: false,
      status: 'incompatible',
      reason: 'unsupported_capability',
      namespace: CODE_GIT_NAMESPACE,
      unsupportedCapabilities: Object.freeze(['code-git.history', 'code-git.code']),
    }),
  }),
  Object.freeze({
    id: 'n-minus-1-client-preserves-legacy-session-namespace',
    description: 'N-1 client continues to negotiate existing namespaces cleanly',
    request: Object.freeze({
      namespace: '/session',
      clientVersion: CLUSTER_MESH_NAMESPACE_LEGACY_CONTRACT_VERSION,
      supportedNamespaces: CLUSTER_MESH_NAMESPACES_V0_3_0,
    }),
    expected: Object.freeze({
      ok: true,
      status: 'compatible',
      namespace: '/session',
      contractVersion: CLUSTER_MESH_NAMESPACE_LEGACY_CONTRACT_VERSION,
    }),
  }),
  Object.freeze({
    id: 'unknown-namespace-rejected',
    description: 'Unknown namespace is never implicitly accepted',
    request: Object.freeze({
      namespace: '/unknown-git',
    }),
    expected: Object.freeze({
      ok: false,
      status: 'incompatible',
      reason: 'unknown_namespace',
      namespace: '/unknown-git',
    }),
  }),
  Object.freeze({
    id: 'memory-namespace-reuse-rejected',
    description: '/memory cannot carry /code-git capabilities',
    request: Object.freeze({
      namespace: MEMORY_NAMESPACE,
      requiredCapabilities: Object.freeze(['code-git.history']),
    }),
    expected: Object.freeze({
      ok: false,
      status: 'incompatible',
      reason: 'memory_namespace_isolation',
      namespace: MEMORY_NAMESPACE,
    }),
  }),
]);

export interface ClusterMeshRouterFactoryInput<
  TContextPort = VerifiedInvocationContextPort,
  TReceiptPort = unknown,
> {
  readonly context: TContextPort;
  readonly receipts: TReceiptPort;
}

export interface ClusterMeshNamespaceModule<
  TRouter = unknown,
  TContextPort = VerifiedInvocationContextPort,
  TReceiptPort = unknown,
> {
  readonly namespace: ClusterMeshNamespace;
  readonly enabled: boolean;
  createRouter(input: ClusterMeshRouterFactoryInput<TContextPort, TReceiptPort>): TRouter;
}
