// K1 profile catalogue and capability negotiation (L3a v4.1 frozen §3).
// Data-pure: no backend, no enforcement; enforcement lives in K3/composition.

import { createHash } from 'node:crypto';
import { errResult, okResult, type ValidationResult } from './contracts.js';
import { UnsupportedProfileError } from './errors.js';

export const PROFILE_IDS = [
  'atomic-units-v1',
  'immutable-chains-v1',
  'immutable-boundaries-v1',
  'scope-outbox-v1',
  'visibility-barriers-v1',
  'staged-units-v1',
  'purge-jobs-v1',
  'generations-v1',
  'leased-snapshots-v1',
  'fenced-writers-v1',
  'restore-witness-v1',
  'leased-snapshots-v2',
] as const;
export type ProfileId = (typeof PROFILE_IDS)[number];

export const isProfileId = (value: unknown): value is ProfileId =>
  typeof value === 'string' && (PROFILE_IDS as readonly string[]).includes(value);

export interface ProfileClaim {
  readonly profile: ProfileId;
  readonly version: string;
  readonly digest: string;
}

export const validateProfileClaim = (claim: unknown): ValidationResult => {
  if (typeof claim !== 'object' || claim === null) return errResult('profile claim must be an object');
  const candidate = claim as Record<string, unknown>;
  if (!isProfileId(candidate['profile'])) return errResult('unknown profile id');
  if (typeof candidate['version'] !== 'string' || candidate['version'].length === 0) {
    return errResult('profile claim requires a version');
  }
  if (typeof candidate['digest'] !== 'string' || candidate['digest'].length === 0) {
    return errResult('profile claim requires a digest');
  }
  return okResult();
};

export const CONSUMER_REQUIREMENTS = {
  'm1-adapter': ['atomic-units-v1', 'immutable-chains-v1', 'immutable-boundaries-v1'],
  'comments-operational': [
    'atomic-units-v1',
    'immutable-chains-v1',
    'immutable-boundaries-v1',
    'scope-outbox-v1',
    'visibility-barriers-v1',
  ],
  'comments-c4': [
    'atomic-units-v1',
    'immutable-chains-v1',
    'immutable-boundaries-v1',
    'scope-outbox-v1',
    'visibility-barriers-v1',
    'staged-units-v1',
  ],
  'comments-purge': [
    'atomic-units-v1',
    'immutable-chains-v1',
    'immutable-boundaries-v1',
    'scope-outbox-v1',
    'visibility-barriers-v1',
    'purge-jobs-v1',
    'fenced-writers-v1',
  ],
  'local-live': [
    'atomic-units-v1',
    'scope-outbox-v1',
    'generations-v1',
    'leased-snapshots-v2',
    'fenced-writers-v1',
  ],
  'product-live': [
    'atomic-units-v1',
    'scope-outbox-v1',
    'generations-v1',
    'leased-snapshots-v2',
    'fenced-writers-v1',
  ],
  'restore-witness': ['restore-witness-v1'],
} as const satisfies Record<string, readonly ProfileId[]>;

export type ConsumerClaim = keyof typeof CONSUMER_REQUIREMENTS;

export const missingProfiles = (
  advertised: readonly ProfileId[],
  required: readonly ProfileId[],
): readonly ProfileId[] => required.filter((profile) => !advertised.includes(profile));

export const satisfiesRequirements = (
  advertised: readonly ProfileId[],
  consumer: ConsumerClaim,
): boolean => missingProfiles(advertised, CONSUMER_REQUIREMENTS[consumer]).length === 0;

export const requireProfile = (advertised: readonly ProfileId[], profile: ProfileId): void => {
  if (!advertised.includes(profile)) throw new UnsupportedProfileError(profile);
};

// Frozen public catalogues (O6): PROFILE_IDS and CONSUMER_REQUIREMENTS are
// exported for adapters, so planting an entry through one handle must never
// widen negotiation on another. Every requirement list is frozen too.
Object.freeze(PROFILE_IDS);
for (const entry of Object.values(CONSUMER_REQUIREMENTS)) Object.freeze(entry);
Object.freeze(CONSUMER_REQUIREMENTS);

// K5b-1 (AMEND-L3A-2 §12.2 B, Rule 7.2): generation-family catalogue under
// owner-ratified Q1-A and Q2-A. PROFILE_IDS and CONSUMER_REQUIREMENTS stay
// untouched in K5b-1 (SF-2).
export type GenerationFamilyProfile = 'generations-v1' | 'leased-snapshots-v1' | 'leased-snapshots-v2';

export interface GenerationFamilyClaim {
  readonly profile: GenerationFamilyProfile;
  readonly version: string;
  readonly digest: string;
}

const K5B_GENERATIONS_V1_MEANING =
  'kernel-issued ids;begin captures generation and pointer version;caller cannot refresh base;bounded typed seal freezes input;atomic pointer metadata projections receipt journal publication;stale base cas-conflict;bounded rebase keeps newer observations under guarded heads entry-bound observation frontiers and typed closures;canonical dedup before closure eviction;lineage-tip recovery evidence;producer binding fixed at begin released on abort consumed on publish;composition-registered descriptor classifies records memberships projections relationships;qualified commit authority;composition maintenance fence;descriptor-authorized mutable visibility tombstones';

const K5_LEASED_V1_MEANING =
  'generation-vector pins;explicit release;kernel-clock expiry;no renewal;read-only;superseded writers never extended;unpinned disposal';

const K5B_LEASED_V2_MEANING =
  'generation-vector pins;explicit release;backend-clock expiry;bounded pin lifetime;no renewal;read-only;superseded writers never extended;unpinned disposal;typed denial reasons released expired not-retained;durable retention evidence;restart-durable pin metadata with bounded horizon;profile-bound pin provenance;authenticated boundary reopening';

const familyDigest = (domainPrefix: string, profile: GenerationFamilyProfile, meaning: string): string =>
  createHash('sha256').update(`${domainPrefix}:${profile}:${meaning}`, 'utf8').digest('hex');

export const GENERATION_FAMILY_CATALOGUE: readonly GenerationFamilyClaim[] = Object.freeze([
  Object.freeze({
    profile: 'generations-v1' as const,
    version: '1',
    digest: familyDigest('k5b-generations', 'generations-v1', K5B_GENERATIONS_V1_MEANING),
  }),
  Object.freeze({
    profile: 'leased-snapshots-v1' as const,
    version: '1',
    digest: familyDigest('k5-generations-v1', 'leased-snapshots-v1', K5_LEASED_V1_MEANING),
  }),
  Object.freeze({
    profile: 'leased-snapshots-v2' as const,
    version: '2',
    digest: familyDigest('k5b-generations', 'leased-snapshots-v2', K5B_LEASED_V2_MEANING),
  }),
]);

export const matchesGenerationClaim = (
  declared: GenerationFamilyClaim,
  expected: GenerationFamilyClaim,
): boolean =>
  declared.profile === expected.profile &&
  declared.version === expected.version &&
  declared.digest === expected.digest;

// K5b-2 (Rule 7.4): exact generation-family claim requirements for live consumers.
const RATIFIED_LIVE_CLAIMS: readonly GenerationFamilyClaim[] = Object.freeze([
  GENERATION_FAMILY_CATALOGUE[0]!,
  GENERATION_FAMILY_CATALOGUE[2]!,
]);

export const CONSUMER_CLAIM_REQUIREMENTS: Readonly<Record<'local-live' | 'product-live', readonly GenerationFamilyClaim[]>> =
  Object.freeze({
    'local-live': RATIFIED_LIVE_CLAIMS,
    'product-live': RATIFIED_LIVE_CLAIMS,
  });

export const satisfiesClaimRequirements = (
  advertised: readonly GenerationFamilyClaim[],
  consumer: 'local-live' | 'product-live',
): boolean =>
  CONSUMER_CLAIM_REQUIREMENTS[consumer].every((required) =>
    advertised.some((declared) => matchesGenerationClaim(declared, required)),
  );
