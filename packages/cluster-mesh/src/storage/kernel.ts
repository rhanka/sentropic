// K3 neutral kernel factory (L3a v4.1 frozen §4, §5, §8, §17.1 K3).
// G3: readChainPage (via ScopedRuntime.readPage) uses the HMAC exact-head
// boundary provider: self-contained opaque cursors, exact head, immutable
// boundary. No pg, no drizzle, no engram imports. Public types documented
// for the engram adapter.
//
// Authority model (§4.1, §4.4): grant issuance belongs to the composition
// root through an injected ScopeAuthorityPort. The adapter-facing handle
// exposes binding only. Rights always derive from the server-side issuance
// record, never from the caller-supplied object: a divergent re-issuance
// under a known token is refused instead of overwriting it.

import { randomBytes } from 'node:crypto';
import { StorageDeniedError, StorageInvalidCommandError, UnsupportedProfileError } from './errors.js';
import { validateScopeGrant, type ScopeGrant } from './authority.js';
import { MemoryBackend } from './backend.js';
import type { GenerationCompositionOptions } from './contracts.js';
import { generationDescriptorDigest, validateGenerationDescriptorConfig, type GenerationDescriptorConfig } from './descriptor.js';
import { generationClaims } from './generations.js';
import { indexedGenerationClaims, isValidLeasePolicyV2 } from './generations-indexed.js';
import { GENERATION_FAMILY_CATALOGUE, matchesGenerationClaim, type GenerationFamilyClaim } from './profiles.js';
import { ScopedRuntime, type ScopedGenerationConfig, type ScopedRuntimeDeps } from './scope-runtime.js';
import { HmacExactHeadBoundaryProvider, createOpaqueIssuer, type ChainBoundaryProvider } from './tokens.js';
import type { PredicateEvaluator } from './record-runtime.js';
import type { RootMutationCoordinator } from './mutation-coordinator.js';

export interface ScopeAuthorityPort {
  attest(grant: ScopeGrant<unknown>): void;
}

export const createStaticAuthorityPort = (expectations: {
  readonly issuer?: string;
  readonly authorityRevision?: string;
  readonly policyRevision?: string;
} = {}): ScopeAuthorityPort => ({
  attest: (grant: ScopeGrant<unknown>): void => {
    if (expectations.issuer !== undefined && grant.issuer !== expectations.issuer) {
      throw new StorageDeniedError('unexpected grant issuer');
    }
    if (expectations.authorityRevision !== undefined && grant.authorityRevision !== expectations.authorityRevision) {
      throw new StorageDeniedError('unexpected authority revision');
    }
    if (expectations.policyRevision !== undefined && grant.policyRevision !== expectations.policyRevision) {
      throw new StorageDeniedError('unexpected policy revision');
    }
  },
});

export interface KernelOptions {
  /** Trusted composition only: supply a shared root-aware backend/coordinator. */
  readonly backend?: MemoryBackend;
  readonly coordinator?: RootMutationCoordinator;
  /** Owning module id (for example 'comments'). */
  readonly moduleId: string;
  /** Stable store incarnation bound into every cursor. Defaults to a random
   * per-kernel value: cursor portability across restarts needs an explicit
   * incarnation plus a shared cursorSecret. */
  readonly incarnation?: string;
  /** Clock for grant lifetimes and receipts. Defaults to live time. */
  readonly now?: () => string;
  /** Grant issuer. Defaults to a structural port with no revision pinning. */
  readonly authority?: ScopeAuthorityPort;
  /** Cursor seal secret. Kernels sharing it verify each other's cursors. */
  readonly cursorSecret?: string;
  /** Boundary provider override (tests, S1/P1 adapters). Defaults to HMAC. */
  readonly boundaryProvider?: ChainBoundaryProvider;
  /** Registered predicate evaluators by predicate id. */
  readonly predicates?: Readonly<Record<string, PredicateEvaluator>>;
  /** Trusted composition-root generation configuration (Rule 9.1). */
  readonly generation?: GenerationCompositionOptions;
}

/** Adapter-facing handle: binding only, no issuance, no revocation. */
export interface KernelHandle {
  readonly moduleId: string;
  readonly incarnation: string;
  bind(grant: ScopeGrant<unknown>): ScopedRuntime;
}

/** Composition-root handle: issuance, binding, revocation, adapter view. */
export interface KernelRoot extends KernelHandle {
  bindNew(grant: ScopeGrant<unknown>): ScopedRuntime;
  revoke(token: string): void | Promise<void>;
  adapter(): KernelHandle;
}

const deepFreezeValue = (value: unknown): void => {
  if (typeof value !== 'object' || value === null || Object.isFrozen(value)) return;
  for (const entry of Object.values(value)) deepFreezeValue(entry);
  Object.freeze(value);
};

export const createKernel = (options: KernelOptions): KernelRoot => {
  if (options.coordinator && options.coordinator.backend !== options.backend) {
    throw new StorageInvalidCommandError('coordinator backend mismatch');
  }
  if (typeof options.moduleId !== 'string' || options.moduleId.length === 0) {
    throw new StorageInvalidCommandError('kernel requires a moduleId');
  }
  const moduleId = options.moduleId;
  const clock = options.now ?? (() => new Date().toISOString());
  // No constant default: a restarted kernel with a lost backend must report
  // its cursors as an unknown boundary (§8.2), never resume silently under a
  // recycled incarnation (m2).
  const backend = options.backend ?? new MemoryBackend();
  if (backend.generationStore && backend.generationBackend) {
    throw new StorageInvalidCommandError('backend declares both legacy and indexed generation stores');
  }
  if (backend.generationBackend?.leasePolicyV2 !== undefined && !isValidLeasePolicyV2(backend.generationBackend.leasePolicyV2)) {
    throw new StorageInvalidCommandError('invalid leased-snapshots-v2 lease policy');
  }

  let frozenDescriptor: GenerationDescriptorConfig | null = null;
  let descriptorDigest: string | null = null;
  if (options.generation?.descriptor !== undefined) {
    const validity = validateGenerationDescriptorConfig(options.generation.descriptor);
    if (!validity.ok) throw new StorageInvalidCommandError(validity.errors.join('; '));
    frozenDescriptor = structuredClone(options.generation.descriptor);
    deepFreezeValue(frozenDescriptor);
    descriptorDigest = generationDescriptorDigest(frozenDescriptor);
  }
  const fencing = options.generation?.fencing ?? 'none';
  if (fencing === 'required' && !options.generation?.maintenance) {
    throw new StorageInvalidCommandError('fenced generations require a maintenance authority');
  }
  // A fenced writer lane is only decidable against a fence registry. Without
  // one, the linearization-point gate can only check the fence shape and would
  // accept a fence that went stale while queued, so refuse the composition.
  if (fencing === 'required' && !options.coordinator?.hooks.fence) {
    throw new StorageInvalidCommandError('fenced generations require a fence authority');
  }
  const requiredClaims: readonly GenerationFamilyClaim[] | undefined = options.generation?.requiredClaims
    ? Object.freeze(options.generation.requiredClaims.map((c) => Object.freeze({ ...c })))
    : undefined;

  const checkRequiredClaims = (): void => {
    if (!requiredClaims || requiredClaims.length === 0) return;
    const advertised = backend.generationBackend
      ? indexedGenerationClaims(backend.generationBackend)
      : generationClaims(backend.generationStore);
    for (const req of requiredClaims) {
      const inCatalogue = GENERATION_FAMILY_CATALOGUE.some((cat) => matchesGenerationClaim(cat, req));
      const matched = inCatalogue && advertised.some((adv) => matchesGenerationClaim(adv as GenerationFamilyClaim, req));
      if (!matched) throw new UnsupportedProfileError(req.profile);
    }
  };
  checkRequiredClaims();

  const incarnation = backend.bindIdentity(moduleId, options.incarnation, () => `store-${randomBytes(8).toString('hex')}`);
  // Unique owning-kernel identity (Sol-2): two kernels never share a
  // transaction overlay even with equal module and scope.
  const kernelId = `kernel-${randomBytes(8).toString('hex')}`;
  const provider = options.boundaryProvider ?? new HmacExactHeadBoundaryProvider(options.cursorSecret);
  const authority = options.authority ?? createStaticAuthorityPort();
  const { revoked, issued } = backend.controlState({ tenantId: '$kernel', workspaceId: '$authority' }, 'grant-issuance-v1', () => ({
    revoked: new Set<string>(), issued: new Map<string, string>(),
  }));
  const nextCommitId = createOpaqueIssuer('commit');
  const generationConfig: ScopedGenerationConfig = Object.freeze({
    descriptor: frozenDescriptor,
    descriptorDigest,
    fencing,
    maintenance: options.generation?.maintenance,
  });
  const deps: ScopedRuntimeDeps = {
    moduleId, kernelId, backend, provider, incarnation, clock, revoked, issued, nextCommitId, authority,
    predicates: options.predicates, coordinator: options.coordinator, generation: generationConfig,
  };

  const admit = (grant: ScopeGrant<unknown>): void => {
    const validity = validateScopeGrant(grant, { nowIso: clock() });
    if (!validity.ok) throw new StorageDeniedError(validity.errors.join('; '));
    if (grant.moduleId !== moduleId) throw new StorageDeniedError('wrong module');
    if (revoked.has(grant.token)) throw new StorageDeniedError('grant revoked');
    authority.attest(grant);
  };

  // Rights derive from the server-side issuance record: the handle is built
  // from the recorded copy, never from the caller-supplied object.
  const bindRecorded = (token: string): ScopedRuntime => {
    const recorded = issued.get(token);
    if (!recorded) throw new StorageDeniedError('unknown grant token');
    return new ScopedRuntime(JSON.parse(recorded) as ScopeGrant<unknown>, moduleId, deps);
  };

  const bind = (grant: ScopeGrant<unknown>): ScopedRuntime => {
    checkRequiredClaims();
    admit(grant);
    const recorded = issued.get(grant.token);
    if (!recorded) throw new StorageDeniedError('unknown grant token');
    if (recorded !== JSON.stringify(grant)) throw new StorageDeniedError('grant tampered');
    return bindRecorded(grant.token);
  };

  const bindNew = (grant: ScopeGrant<unknown>): ScopedRuntime => {
    checkRequiredClaims();
    admit(grant);
    const recorded = issued.get(grant.token);
    if (recorded !== undefined && recorded !== JSON.stringify(grant)) {
      throw new StorageDeniedError('divergent grant re-issuance');
    }
    if (recorded === undefined) issued.set(grant.token, JSON.stringify(grant));
    return bindRecorded(grant.token);
  };

  const root: KernelRoot = {
    moduleId,
    incarnation,
    revoke: (token: string): void => {
      revoked.add(token);
    },
    bindNew,
    bind,
    adapter: (): KernelHandle => ({ moduleId, incarnation, bind }),
  };
  return root;
};
