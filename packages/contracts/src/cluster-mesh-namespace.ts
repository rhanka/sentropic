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
export const PAGES_NAMESPACE = '/pages' as const;
export const FEEDBACKS_NAMESPACE = '/feedbacks' as const;

/**
 * Frozen at 0.3.1, unlike the unfrozen readonly-typed 0.3.0 export: third-party
 * mutation that worked at 0.3.0 now throws. Recorded in the R-C release evidence.
 * `/pages` (contracts 0.3.3) is appended after `/code-git`, so every earlier index
 * keeps its position and the frozen 0.3.0 tuple is unchanged. `/feedbacks` is
 * appended after `/pages` for the same reason; no earlier index moves.
 */
export const CLUSTER_MESH_NAMESPACES = Object.freeze([
  ...CLUSTER_MESH_NAMESPACES_V0_3_0,
  CODE_GIT_NAMESPACE,
  PAGES_NAMESPACE,
  FEEDBACKS_NAMESPACE,
] as const);

/**
 * Closed 0.3.1 set as the `/code-git` R-C fixtures captured it (before `/pages`), so the
 * pinned fixture digest stays byte-identical when a later namespace is appended.
 */
const CODE_GIT_FIXTURE_NAMESPACES = Object.freeze([
  ...CLUSTER_MESH_NAMESPACES_V0_3_0,
  CODE_GIT_NAMESPACE,
] as const);

export type ClusterMeshNamespace = (typeof CLUSTER_MESH_NAMESPACES)[number];
export type LegacyClusterMeshNamespaceV030 = (typeof CLUSTER_MESH_NAMESPACES_V0_3_0)[number];

export const CLUSTER_MESH_NAMESPACE_CONTRACT_VERSION = 'cluster-mesh.namespace/0.3.1' as const;
export const CLUSTER_MESH_NAMESPACE_LEGACY_CONTRACT_VERSION = 'cluster-mesh.namespace/0.3.0' as const;
export const CODE_GIT_CONTRACT_VERSION = 'code-git.contract/1' as const;

export const SUPPORTED_LEGACY_NAMESPACE_CONTRACT_VERSIONS = Object.freeze([
  CLUSTER_MESH_NAMESPACE_LEGACY_CONTRACT_VERSION,
  CLUSTER_MESH_NAMESPACE_CONTRACT_VERSION,
] as const);

/**
 * One-dimensional version mapping until a split-field lot: for `/code-git` a
 * single `clientVersion` may carry `code-git.contract/*` or the 0.3.1 namespace
 * version, and the answer is always `code-git.contract/1`. Legacy namespaces
 * accept only `cluster-mesh.namespace/*`. Negotiating a future
 * `code-git.contract/2` over namespace 0.3.1 requires splitting
 * `namespaceContractVersion` from `capabilityContractVersion` first.
 */
export const SUPPORTED_CODE_GIT_CONTRACT_VERSIONS = Object.freeze([
  CODE_GIT_CONTRACT_VERSION,
  CLUSTER_MESH_NAMESPACE_CONTRACT_VERSION,
] as const);

/** Core L7b-R capabilities of the `/code-git` namespace. */
export const CODE_GIT_CORE_CAPABILITIES = Object.freeze([
  'code-git.registry',
  'code-git.history',
  'code-git.pr',
  'code-git.diff',
  'code-git.code',
  'code-git.coverage',
  'code-git.cross-repository',
] as const);

/** Optional read-side capabilities (Δ-G1-S, Δ-G2-S, Δ-G3-S) negotiated per peer. */
export const CODE_GIT_READ_SIDE_CAPABILITIES = Object.freeze([
  'code-git.line-attribution',
  'code-git.symbol-history',
  'code-git.reasons',
] as const);

/** Closed set of recognized `/code-git` capabilities. */
export const CODE_GIT_CAPABILITIES = Object.freeze([
  ...CODE_GIT_CORE_CAPABILITIES,
  ...CODE_GIT_READ_SIDE_CAPABILITIES,
] as const);

export type CodeGitCoreCapability = (typeof CODE_GIT_CORE_CAPABILITIES)[number];
export type CodeGitReadSideCapability = (typeof CODE_GIT_READ_SIDE_CAPABILITIES)[number];
export type CodeGitCapability = (typeof CODE_GIT_CAPABILITIES)[number];

const LEGACY_NAMESPACE_SET: ReadonlySet<string> = new Set(CLUSTER_MESH_NAMESPACES_V0_3_0);
const NAMESPACE_SET: ReadonlySet<string> = new Set(CLUSTER_MESH_NAMESPACES);
const CODE_GIT_CAPABILITY_SET: ReadonlySet<string> = new Set(CODE_GIT_CAPABILITIES);
const SUPPORTED_LEGACY_VERSION_SET: ReadonlySet<string> = new Set(
  SUPPORTED_LEGACY_NAMESPACE_CONTRACT_VERSIONS,
);
const SUPPORTED_CODE_GIT_VERSION_SET: ReadonlySet<string> = new Set(
  SUPPORTED_CODE_GIT_CONTRACT_VERSIONS,
);
const FORBIDDEN_CAPABILITY_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

export function isClusterMeshNamespace(value: unknown): value is ClusterMeshNamespace {
  return typeof value === 'string' && NAMESPACE_SET.has(value);
}

export function isLegacyClusterMeshNamespaceV030(
  value: unknown,
): value is LegacyClusterMeshNamespaceV030 {
  return typeof value === 'string' && LEGACY_NAMESPACE_SET.has(value);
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

const isCodeGitDomainCapability = (capability: string): boolean =>
  capability === CODE_GIT_NAMESPACE ||
  capability === 'code-git' ||
  capability.startsWith('code-git.') ||
  capability.startsWith('code-git:') ||
  capability.startsWith('code-git/');

const isMemoryDomainCapability = (capability: string): boolean =>
  capability === MEMORY_NAMESPACE ||
  capability === 'memory' ||
  capability.startsWith('memory.') ||
  capability.startsWith('memory:') ||
  capability.startsWith('memory/');

const isValidCapabilityToken = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && !FORBIDDEN_CAPABILITY_KEYS.has(value);

const dedupeStrings = (values: readonly string[]): string[] => {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    if (!seen.has(value)) {
      seen.add(value);
      out.push(value);
    }
  }
  return out;
};

/**
 * Negotiates closed namespace membership and N/N-1 capability compatibility.
 * Rejects unknown namespaces, `/memory` <-> `/code-git` boundary crossings,
 * mismatched or unknown contract versions, and unknown or unadvertised
 * capabilities explicitly rather than accepting silently.
 * `advertisedCapabilities` defaults to empty for every namespace: the closed
 * capability set is validation vocabulary only, and callers inject what they
 * actually deliver. Legacy namespaces carry no capability vocabulary, so a
 * required capability there is unsupported unless explicitly advertised.
 */
export function negotiateNamespaceCapabilities(
  request: NamespaceCapabilityNegotiationRequest,
): NamespaceCapabilityNegotiationResult {
  const rawNamespace = typeof request?.namespace === 'string' ? request.namespace : '';
  const rawRequired = Array.isArray(request?.requiredCapabilities)
    ? request.requiredCapabilities
    : [];
  const requiredStrings = dedupeStrings(
    rawRequired.map((entry) => (typeof entry === 'string' ? entry : String(entry))),
  );

  if (!isClusterMeshNamespace(request?.namespace)) {
    return rejectNegotiation(
      'unknown_namespace',
      rawNamespace,
      CLUSTER_MESH_NAMESPACE_CONTRACT_VERSION,
      requiredStrings,
      `Namespace "${rawNamespace}" is not in the closed cluster-mesh namespace contract.`,
    );
  }

  const namespace = request.namespace;
  const defaultContractVersion =
    namespace === CODE_GIT_NAMESPACE
      ? CODE_GIT_CONTRACT_VERSION
      : CLUSTER_MESH_NAMESPACE_CONTRACT_VERSION;

  const rawAdvertised =
    request.advertisedCapabilities !== undefined && Array.isArray(request.advertisedCapabilities)
      ? request.advertisedCapabilities
      : [];
  const advertisedStrings = dedupeStrings(
    rawAdvertised.filter((entry): entry is string => isValidCapabilityToken(entry)),
  );

  if (namespace === MEMORY_NAMESPACE) {
    const crossed = dedupeStrings([
      ...requiredStrings.filter(isCodeGitDomainCapability),
      ...advertisedStrings.filter(isCodeGitDomainCapability),
    ]);
    if (crossed.length > 0) {
      return rejectNegotiation(
        'memory_namespace_isolation',
        namespace,
        defaultContractVersion,
        crossed,
        `Namespace "${namespace}" cannot cross the /memory and /code-git boundary.`,
      );
    }
  } else if (namespace === CODE_GIT_NAMESPACE) {
    const crossed = dedupeStrings([
      ...requiredStrings.filter(isMemoryDomainCapability),
      ...advertisedStrings.filter(isMemoryDomainCapability),
    ]);
    if (crossed.length > 0) {
      return rejectNegotiation(
        'memory_namespace_isolation',
        namespace,
        defaultContractVersion,
        crossed,
        `Namespace "${namespace}" cannot cross the /memory and /code-git boundary.`,
      );
    }
  }

  if (request.supportedNamespaces !== undefined) {
    const supportsNamespace =
      Array.isArray(request.supportedNamespaces) &&
      request.supportedNamespaces.some((entry) => typeof entry === 'string' && entry === namespace);
    if (!supportsNamespace) {
      return rejectNegotiation(
        'unsupported_namespace',
        namespace,
        defaultContractVersion,
        requiredStrings,
        `Client namespace set does not support "${namespace}".`,
      );
    }
  }

  if (request.clientVersion !== undefined) {
    const isCompatibleVersion =
      typeof request.clientVersion === 'string' &&
      (namespace === CODE_GIT_NAMESPACE
        ? SUPPORTED_CODE_GIT_VERSION_SET.has(request.clientVersion)
        : SUPPORTED_LEGACY_VERSION_SET.has(request.clientVersion));
    if (!isCompatibleVersion) {
      return rejectNegotiation(
        'incompatible_contract_version',
        namespace,
        defaultContractVersion,
        requiredStrings,
        `Client contract version "${String(request.clientVersion)}" is incompatible with "${defaultContractVersion}" for "${namespace}".`,
      );
    }
  }

  const advertisedSet = new Set(advertisedStrings);
  const unsupported: string[] = [];
  const unsupportedSeen = new Set<string>();
  for (const entry of rawRequired) {
    const token = typeof entry === 'string' ? entry : String(entry);
    const valid = isValidCapabilityToken(entry);
    const supported =
      valid &&
      (namespace === CODE_GIT_NAMESPACE
        ? isCodeGitCapability(entry) && advertisedSet.has(entry)
        : !isCodeGitDomainCapability(entry) && advertisedSet.has(entry));
    if (!supported && !unsupportedSeen.has(token)) {
      unsupportedSeen.add(token);
      unsupported.push(token);
    }
  }

  if (namespace === CODE_GIT_NAMESPACE) {
    for (const entry of rawAdvertised) {
      const token = typeof entry === 'string' ? entry : String(entry);
      if (
        (!isValidCapabilityToken(entry) || !CODE_GIT_CAPABILITY_SET.has(entry)) &&
        !unsupportedSeen.has(token)
      ) {
        unsupportedSeen.add(token);
        unsupported.push(token);
      }
    }
  }

  if (unsupported.length > 0) {
    return rejectNegotiation(
      'unsupported_capability',
      namespace,
      defaultContractVersion,
      unsupported,
      `Unsupported capabilities for "${namespace}": ${unsupported.join(', ')}.`,
    );
  }

  const resolvedVersion =
    namespace === CODE_GIT_NAMESPACE
      ? CODE_GIT_CONTRACT_VERSION
      : (request.clientVersion ?? CLUSTER_MESH_NAMESPACE_CONTRACT_VERSION);

  return Object.freeze({
    ok: true,
    status: 'compatible',
    namespace,
    contractVersion: resolvedVersion,
    negotiatedCapabilities: Object.freeze([...requiredStrings]),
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
export const CODE_GIT_N_N1_NEGOTIATION_FIXTURES: readonly CodeGitNegotiationFixture[] =
  Object.freeze([
    Object.freeze({
      id: 'n-client-code-git-compatible',
      description: 'N client negotiates /code-git with full capability set',
      request: Object.freeze({
        namespace: CODE_GIT_NAMESPACE,
        clientVersion: CODE_GIT_CONTRACT_VERSION,
        supportedNamespaces: CODE_GIT_FIXTURE_NAMESPACES,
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
      id: 'n-client-code-git-namespace-version-compatible',
      description:
        'One-dimensional mapping: 0.3.1 namespace version in, code-git.contract/1 out, for /code-git core capabilities',
      request: Object.freeze({
        namespace: CODE_GIT_NAMESPACE,
        clientVersion: CLUSTER_MESH_NAMESPACE_CONTRACT_VERSION,
        supportedNamespaces: CODE_GIT_FIXTURE_NAMESPACES,
        requiredCapabilities: CODE_GIT_CORE_CAPABILITIES,
        advertisedCapabilities: CODE_GIT_CORE_CAPABILITIES,
      }),
      expected: Object.freeze({
        ok: true,
        status: 'compatible',
        namespace: CODE_GIT_NAMESPACE,
        contractVersion: CODE_GIT_CONTRACT_VERSION,
        negotiatedCapabilities: CODE_GIT_CORE_CAPABILITIES,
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
      id: 'n-plus-1-client-rejects-unknown-code-git-version',
      description: 'Future or unknown /code-git contract version is explicitly rejected',
      request: Object.freeze({
        namespace: CODE_GIT_NAMESPACE,
        clientVersion: 'code-git.contract/2',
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
        requiredCapabilities: Object.freeze([
          'code-git.registry',
          'code-git.diff',
          'code-git.reasons',
        ]),
        advertisedCapabilities: Object.freeze(['code-git.registry']),
      }),
      expected: Object.freeze({
        ok: false,
        status: 'incompatible',
        reason: 'unsupported_capability',
        namespace: CODE_GIT_NAMESPACE,
        unsupportedCapabilities: Object.freeze(['code-git.diff', 'code-git.reasons']),
      }),
    }),
    Object.freeze({
      id: 'closed-code-git-capability-rejects-unknown-capability',
      description: 'Unknown /code-git capability is rejected even when advertised by both peers',
      request: Object.freeze({
        namespace: CODE_GIT_NAMESPACE,
        clientVersion: CODE_GIT_CONTRACT_VERSION,
        requiredCapabilities: Object.freeze(['code-git.unknown']),
        advertisedCapabilities: Object.freeze(['code-git.unknown']),
      }),
      expected: Object.freeze({
        ok: false,
        status: 'incompatible',
        reason: 'unsupported_capability',
        namespace: CODE_GIT_NAMESPACE,
        unsupportedCapabilities: Object.freeze(['code-git.unknown']),
      }),
    }),
    Object.freeze({
      id: 'closed-code-git-capability-rejects-unknown-advertised',
      description: 'Unknown advertised /code-git token is rejected even when nothing is required',
      request: Object.freeze({
        namespace: CODE_GIT_NAMESPACE,
        clientVersion: CODE_GIT_CONTRACT_VERSION,
        advertisedCapabilities: Object.freeze(['bogus.cap']),
      }),
      expected: Object.freeze({
        ok: false,
        status: 'incompatible',
        reason: 'unsupported_capability',
        namespace: CODE_GIT_NAMESPACE,
        unsupportedCapabilities: Object.freeze(['bogus.cap']),
      }),
    }),
    Object.freeze({
      id: 'closed-code-git-capability-rejects-invalid-advertised',
      description: 'Invalid advertised /code-git token is rejected even when nothing is required',
      request: Object.freeze({
        namespace: CODE_GIT_NAMESPACE,
        clientVersion: CODE_GIT_CONTRACT_VERSION,
        advertisedCapabilities: Object.freeze(['__proto__']),
      }),
      expected: Object.freeze({
        ok: false,
        status: 'incompatible',
        reason: 'unsupported_capability',
        namespace: CODE_GIT_NAMESPACE,
        unsupportedCapabilities: Object.freeze(['__proto__']),
      }),
    }),
    Object.freeze({
      id: 'code-git-capability-without-advertisement-rejected',
      description: 'Required read-side capability with no advertisement is explicitly unsupported',
      request: Object.freeze({
        namespace: CODE_GIT_NAMESPACE,
        clientVersion: CODE_GIT_CONTRACT_VERSION,
        requiredCapabilities: Object.freeze(['code-git.reasons']),
      }),
      expected: Object.freeze({
        ok: false,
        status: 'incompatible',
        reason: 'unsupported_capability',
        namespace: CODE_GIT_NAMESPACE,
        unsupportedCapabilities: Object.freeze(['code-git.reasons']),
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
      id: 'legacy-namespace-rejects-unknown-version',
      description: 'Existing namespaces reject unknown contract versions explicitly',
      request: Object.freeze({
        namespace: '/session',
        clientVersion: 'cluster-mesh.namespace/9.9.9',
        supportedNamespaces: CLUSTER_MESH_NAMESPACES_V0_3_0,
      }),
      expected: Object.freeze({
        ok: false,
        status: 'incompatible',
        reason: 'incompatible_contract_version',
        namespace: '/session',
      }),
    }),
    Object.freeze({
      id: 'legacy-namespace-without-advertisement-rejected',
      description: 'Legacy namespaces carry no capability vocabulary: required without advertisement is unsupported',
      request: Object.freeze({
        namespace: '/session',
        requiredCapabilities: Object.freeze(['session.read']),
      }),
      expected: Object.freeze({
        ok: false,
        status: 'incompatible',
        reason: 'unsupported_capability',
        namespace: '/session',
        unsupportedCapabilities: Object.freeze(['session.read']),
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
        unsupportedCapabilities: Object.freeze(['code-git.history']),
      }),
    }),
    Object.freeze({
      id: 'code-git-memory-piggyback-rejected',
      description: '/code-git cannot carry /memory capabilities',
      request: Object.freeze({
        namespace: CODE_GIT_NAMESPACE,
        clientVersion: CODE_GIT_CONTRACT_VERSION,
        requiredCapabilities: Object.freeze(['memory.read']),
      }),
      expected: Object.freeze({
        ok: false,
        status: 'incompatible',
        reason: 'memory_namespace_isolation',
        namespace: CODE_GIT_NAMESPACE,
        unsupportedCapabilities: Object.freeze(['memory.read']),
      }),
    }),
    Object.freeze({
      id: 'non-code-git-namespace-rejects-code-git-capability',
      description: 'Other existing namespaces cannot carry /code-git capabilities',
      request: Object.freeze({
        namespace: '/session',
        requiredCapabilities: Object.freeze(['code-git.history']),
        advertisedCapabilities: Object.freeze(['code-git.history']),
      }),
      expected: Object.freeze({
        ok: false,
        status: 'incompatible',
        reason: 'unsupported_capability',
        namespace: '/session',
        unsupportedCapabilities: Object.freeze(['code-git.history']),
      }),
    }),
  ]);

const compareCodeUnits = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const canonicalJsonStringify = (value: unknown): string => {
  if (
    value === null ||
    typeof value === 'boolean' ||
    typeof value === 'number' ||
    typeof value === 'string'
  ) {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJsonStringify(item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort(compareCodeUnits);
  return `{${keys
    .map((key) => `${JSON.stringify(key)}:${canonicalJsonStringify(record[key])}`)
    .join(',')}}`;
};

/**
 * Deterministic canonical JSON serialization of the public N/N-1 fixtures
 * for R-C contract digest verification across Node and non-Node runtimes.
 */
export function serializeCodeGitNegotiationFixtures(): string {
  return canonicalJsonStringify(CODE_GIT_N_N1_NEGOTIATION_FIXTURES);
}

/** Pinned SHA-256 hex digest of `serializeCodeGitNegotiationFixtures()` for R-C evidence. */
export const CODE_GIT_N_N1_FIXTURE_DIGEST =
  'a05a0938028e770c6d9952b5fe3600fa9088535ff6a6ef839bec60d96e649537' as const;

export interface CodeGitNamespaceContractManifest {
  readonly packageName: '@sentropic/contracts';
  readonly packageVersion: '0.3.3';
  readonly namespace: typeof CODE_GIT_NAMESPACE;
  readonly namespaceContractVersion: typeof CLUSTER_MESH_NAMESPACE_CONTRACT_VERSION;
  readonly legacyNamespaceContractVersion: typeof CLUSTER_MESH_NAMESPACE_LEGACY_CONTRACT_VERSION;
  readonly codeGitContractVersion: typeof CODE_GIT_CONTRACT_VERSION;
  readonly namespaceCount: number;
  readonly legacyNamespaceCount: number;
  readonly capabilities: readonly CodeGitCapability[];
  readonly fixtureCount: number;
  readonly fixtureIds: readonly string[];
  readonly fixtureDigest: typeof CODE_GIT_N_N1_FIXTURE_DIGEST;
}

/** Public frozen R-C contract metadata and fixture digest manifest. */
export const CODE_GIT_NAMESPACE_CONTRACT_MANIFEST: CodeGitNamespaceContractManifest = Object.freeze({
  packageName: '@sentropic/contracts',
  packageVersion: '0.3.3',
  namespace: CODE_GIT_NAMESPACE,
  namespaceContractVersion: CLUSTER_MESH_NAMESPACE_CONTRACT_VERSION,
  legacyNamespaceContractVersion: CLUSTER_MESH_NAMESPACE_LEGACY_CONTRACT_VERSION,
  codeGitContractVersion: CODE_GIT_CONTRACT_VERSION,
  namespaceCount: CLUSTER_MESH_NAMESPACES.length,
  legacyNamespaceCount: CLUSTER_MESH_NAMESPACES_V0_3_0.length,
  capabilities: CODE_GIT_CAPABILITIES,
  fixtureCount: CODE_GIT_N_N1_NEGOTIATION_FIXTURES.length,
  fixtureIds: Object.freeze(CODE_GIT_N_N1_NEGOTIATION_FIXTURES.map((fixture) => fixture.id)),
  fixtureDigest: CODE_GIT_N_N1_FIXTURE_DIGEST,
});

export interface ClusterMeshRouterFactoryInput<
  TContextPort = VerifiedInvocationContextPort,
  TReceiptPort = unknown,
> {
  readonly context: TContextPort;
  readonly receipts: TReceiptPort;
  readonly generationId?: string;
}

/**
 * One protocol upgrade (WebSocket or equivalent) the mesh routes to a
 * namespace. The mesh host owns the listener and the socket; the namespace
 * only decides what happens on the paths it declares.
 */
export interface ClusterMeshUpgradeRequest {
  /** Request target as received, query string included. */
  readonly url: string;
  readonly method: string;
  /** Absolute pathname of the upgrade request. */
  readonly path: string;
  /** The namespace-relative declared path that matched (e.g. `/ws/v1`). */
  readonly route: string;
  readonly headers: Readonly<Record<string, string | readonly string[] | undefined>>;
}

/**
 * The namespace-side upgrade surface. A host with no upgrade support (or a
 * disabled namespace) simply has none, so nothing is mounted on that seam.
 */
export interface ClusterMeshNamespaceUpgrade<TSocket = unknown> {
  /** Namespace-relative paths this namespace answers upgrades for. */
  readonly paths: readonly string[];
  handle(request: ClusterMeshUpgradeRequest, socket: TSocket): void | Promise<void>;
}

export interface ClusterMeshNamespaceModule<
  TRouter = unknown,
  TContextPort = VerifiedInvocationContextPort,
  TReceiptPort = unknown,
  TSocket = unknown,
> {
  readonly namespace: ClusterMeshNamespace;
  readonly enabled: boolean;
  createRouter(input: ClusterMeshRouterFactoryInput<TContextPort, TReceiptPort>): TRouter;
  /**
   * Optional upgrade seam, resolved only for an enabled namespace: a disabled
   * feature exposes nothing and the host mounts nothing on its paths.
   */
  createUpgrade?(
    input: ClusterMeshRouterFactoryInput<TContextPort, TReceiptPort>,
  ): ClusterMeshNamespaceUpgrade<TSocket> | undefined;
}
