// Row 18 (L3a-L1) — Engram live module descriptor, key-space rules,
// view naming, and exact generation-family claim bindings
// (SPEC_L3A v4.2 §§3, 6, 12.1–12.2, 17.3–17.4; plan/09 L3a-L1).

import {
  generationDescriptorDigest,
  validateGenerationDescriptorConfig,
  type GenerationDescriptorConfig,
} from '../storage/descriptor.js';
import { StorageInvalidCommandError } from '../storage/errors.js';
import {
  CONSUMER_CLAIM_REQUIREMENTS,
  GENERATION_FAMILY_CATALOGUE,
  type GenerationFamilyClaim,
} from '../storage/profiles.js';
import { ID_PREFIXES } from '../live-storage/registration.js';

export const LIVE_MODULE_ID = 'engram-live' as const;
export const LIVE_COMMITTED_VIEW_PREFIX = 'committed:' as const;
export const LIVE_PRIVATE_VIEW_PREFIX = 'priv:' as const;
export const LIVE_MANIFEST_RECORD_KEY = 'idx:manifest' as const;
export const LIVE_INDEX_META_KEY = 'idx:meta' as const;
export const LIVE_INDEX_CHUNK_PREFIX = 'idx:chunk:' as const;
export const LIVE_INDEX_CHUNK_SIZE = 200 as const;

export const liveIndexChunkKey = (chunkIndex: number): string =>
  `${LIVE_INDEX_CHUNK_PREFIX}${String(chunkIndex).padStart(6, '0')}`;

/** Exact ratified generation-family claims for live consumers (K5b-2 Rule 7.4). */
export const LIVE_GENERATIONS_V1_CLAIM: GenerationFamilyClaim = GENERATION_FAMILY_CATALOGUE.find(
  (c) => c.profile === 'generations-v1',
)!;
export const LIVE_LEASED_V1_CLAIM: GenerationFamilyClaim = GENERATION_FAMILY_CATALOGUE.find(
  (c) => c.profile === 'leased-snapshots-v1',
)!;
export const LIVE_LEASED_V2_CLAIM: GenerationFamilyClaim = GENERATION_FAMILY_CATALOGUE.find(
  (c) => c.profile === 'leased-snapshots-v2',
)!;

export const LIVE_LOCAL_REQUIRED_CLAIMS: readonly GenerationFamilyClaim[] =
  CONSUMER_CLAIM_REQUIREMENTS['local-live'];

export const LIVE_PRODUCT_REQUIRED_CLAIMS: readonly GenerationFamilyClaim[] =
  CONSUMER_CLAIM_REQUIREMENTS['product-live'];

/**
 * Frozen GenerationDescriptorConfig classifying every live fact key-space,
 * membership, projection, relationship, observation domain and private view prefix.
 * Every record prefix ends with ':' and is mutually prefix-free.
 */
const RAW_LIVE_DESCRIPTOR: GenerationDescriptorConfig = {
  recordRules: [
    {
      prefix: 'commit:',
      mutability: 'immutable-canonical',
      dependentMemberships: ['m:commit:'],
      dependentProjections: ['p:commit:'],
    },
    {
      prefix: 'file:',
      mutability: 'immutable-canonical',
      dependentMemberships: ['m:file:'],
      dependentProjections: ['p:file:'],
    },
    {
      prefix: 'code:',
      mutability: 'immutable-canonical',
      dependentMemberships: ['m:code:'],
      dependentProjections: ['p:code:'],
    },
    {
      prefix: 'pr-obs:',
      mutability: 'immutable-canonical',
      dependentMemberships: ['m:pr:'],
      dependentProjections: ['p:pr:'],
    },
    {
      prefix: 'pr-attr:',
      mutability: 'immutable-canonical',
    },
    {
      prefix: 'ret:',
      mutability: 'immutable-canonical',
    },
    {
      prefix: 'cmp:',
      mutability: 'immutable-canonical',
    },
    {
      prefix: 'attr:',
      mutability: 'immutable-canonical',
    },
    {
      prefix: 'sym:',
      mutability: 'immutable-canonical',
    },
    {
      prefix: 'reason:',
      mutability: 'immutable-canonical',
    },
    {
      prefix: 'ref-obs:',
      mutability: 'immutable-canonical',
    },
    {
      prefix: 'ref:',
      mutability: 'mutable-visibility',
      observationDomain: 'refs',
      dependentMemberships: ['m:ref:'],
      dependentProjections: ['p:ref:'],
    },
    {
      prefix: 'cov:',
      mutability: 'mutable-visibility',
      observationDomain: 'coverage',
    },
    {
      prefix: 'prog:',
      mutability: 'mutable-visibility',
      observationDomain: 'progress',
    },
    {
      prefix: 'pr-job:',
      mutability: 'mutable-visibility',
      observationDomain: 'pr',
    },
    {
      prefix: 'pr-cur:',
      mutability: 'mutable-visibility',
      observationDomain: 'pr',
    },
    {
      prefix: 'priv-snap:',
      mutability: 'mutable-visibility',
      observationDomain: 'worktree',
      dependentMemberships: ['m:wt:'],
      dependentProjections: ['p:wt:'],
    },
    {
      prefix: 'priv-diff:',
      mutability: 'mutable-visibility',
      observationDomain: 'worktree',
    },
    {
      prefix: 'priv-cov:',
      mutability: 'mutable-visibility',
      observationDomain: 'worktree',
    },
    {
      prefix: 'priv-code:',
      mutability: 'mutable-visibility',
      observationDomain: 'worktree',
      dependentMemberships: ['m:priv-code:'],
      dependentProjections: ['p:priv-code:'],
    },
    {
      prefix: 'idx:',
      mutability: 'mutable-visibility',
    },
  ],
  membershipRules: [
    { prefix: 'm:commit:', allowRemoval: false },
    { prefix: 'm:file:', allowRemoval: false },
    { prefix: 'm:code:', allowRemoval: false },
    { prefix: 'm:pr:', allowRemoval: false },
    { prefix: 'm:ref:', allowRemoval: true, observationDomain: 'refs' },
    { prefix: 'm:wt:', allowRemoval: true, observationDomain: 'worktree' },
    { prefix: 'm:priv-code:', allowRemoval: true, observationDomain: 'worktree' },
  ],
  projectionRules: [
    { prefix: 'p:commit:', allowTombstone: false },
    { prefix: 'p:file:', allowTombstone: false },
    { prefix: 'p:code:', allowTombstone: false },
    { prefix: 'p:pr:', allowTombstone: false },
    { prefix: 'p:ref:', allowTombstone: true, observationDomain: 'refs' },
    { prefix: 'p:wt:', allowTombstone: true, observationDomain: 'worktree' },
    { prefix: 'p:priv-code:', allowTombstone: true, observationDomain: 'worktree' },
  ],
  relationshipRules: [
    { relationshipType: 'parent', mutability: 'immutable-canonical' },
    { relationshipType: 'touches', mutability: 'immutable-canonical' },
    { relationshipType: 'code-rel', mutability: 'immutable-canonical' },
    { relationshipType: 'points-to', mutability: 'mutable-visibility', observationDomain: 'refs' },
    { relationshipType: 'worktree-edge', mutability: 'mutable-visibility', observationDomain: 'worktree' },
  ],
  observationDomains: ['refs', 'worktree', 'pr', 'coverage', 'progress'],
  privateViewPrefixes: [LIVE_PRIVATE_VIEW_PREFIX],
  allowMutableProjectionTombstones: true,
};

const deepFreeze = <T>(value: T): T => {
  if (typeof value !== 'object' || value === null || Object.isFrozen(value)) return value;
  for (const entry of Object.values(value as Record<string, unknown>)) deepFreeze(entry);
  return Object.freeze(value);
};

const descriptorCheck = validateGenerationDescriptorConfig(RAW_LIVE_DESCRIPTOR);
if (!descriptorCheck.ok) {
  throw new StorageInvalidCommandError(`invalid live generation descriptor: ${descriptorCheck.errors.join('; ')}`);
}

export const LIVE_GENERATION_DESCRIPTOR: GenerationDescriptorConfig = deepFreeze(RAW_LIVE_DESCRIPTOR);
export const LIVE_GENERATION_DESCRIPTOR_DIGEST: string = generationDescriptorDigest(LIVE_GENERATION_DESCRIPTOR);

const assertValidId = (value: string, prefix: string, label: string): void => {
  if (typeof value !== 'string' || value.length <= prefix.length || !value.startsWith(prefix) || value.includes('\0') || value.includes('/')) {
    throw new StorageInvalidCommandError(`invalid ${label}: must start with "${prefix}" without NUL or "/"`);
  }
};

/** Canonical committed view name per clone (SPEC_L3A §12.1). */
export const committedViewName = (cloneId: string): string => {
  assertValidId(cloneId, ID_PREFIXES.clone, 'cloneId');
  return `${LIVE_COMMITTED_VIEW_PREFIX}${cloneId}`;
};

/** Canonical private view name per clone/worktree (SPEC_L3A §12.1). */
export const privateViewName = (cloneId: string, worktreeId: string): string => {
  assertValidId(cloneId, ID_PREFIXES.clone, 'cloneId');
  assertValidId(worktreeId, ID_PREFIXES.worktree, 'worktreeId');
  return `${LIVE_PRIVATE_VIEW_PREFIX}${cloneId}/${worktreeId}`;
};

export const isPrivateViewName = (view: string): boolean =>
  typeof view === 'string' && view.startsWith(LIVE_PRIVATE_VIEW_PREFIX);
